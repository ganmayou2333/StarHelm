# Windows 开发与验收

在 Windows PowerShell 中从 StarHelm 独立工作树运行。准备 Git、Node.js 24 或更高版本和 npm。普通开发检查只用临时仓库和测试数据。使用未设置真实桥接和启动器专项变量的 shell 运行常规回归。

## PowerShell 执行策略前提

本页脚本是 `.ps1` 文件，需要当前 PowerShell 会话允许运行本地脚本。先检查生效策略：

```powershell
Get-ExecutionPolicy -List
```

仓库验证环境 LocalMachine 为 `RemoteSigned`，本地创建的脚本可以直接运行。若有效策略为 `Restricted` 或 `AllSigned` 且阻止本地脚本，由操作者选择一种处理方式：

- 仅当前会话放开：`Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned`（关闭该终端后失效）。
- 对当前用户设置：`Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`。
- 单次显式绕过：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-windows-dev.ps1`（只对这次调用生效）。

从网络下载的脚本若带有远程标记，先核对来源再执行 `Unblock-File <脚本路径>`。不要为了通过预检而降低机器范围的执行策略。Windows PowerShell 5.1 与 PowerShell 7 都遵守执行策略。

## 环境预检

```powershell
npm ci
powershell -NoProfile -File scripts/check-windows-dev.ps1
```

预检读取本机 Git、Node.js、npm、开发依赖（`typescript`、`@types/node`）和本仓库锁定的 Claude Code ACP 桥接包（`@agentclientprotocol/claude-agent-acp`，以 `package.json` 与 `package-lock.json` 记录的版本为准）。开发依赖不只检查包清单，还确认 TypeScript 编译器入口 `node_modules\typescript\lib\tsc.js` 与 `@types/node` 的声明入口（清单的 `types` 或 `typings`，默认 `index.d.ts`）存在。缺少必需项、包只有清单而入口残缺、包版本与仓库锁定值不一致或清单本身损坏时，脚本向标准错误输出可操作的修复命令并以非零退出。它只读本机状态：不安装依赖、不启动 Hub、不启动 Claude Code、不调用模型。预检通过只证明依赖可定位，不代表账户、权限边界、受控写入或退出证据已经验证。

缺少可选桥接包时普通预检仍然通过，并提示该包只影响桥接冒烟和受控任务验收。准备真实 Claude Code 会话的机器再运行严格模式；桥接包缺失、入口残缺或版本不一致时返回非零：

```powershell
powershell -NoProfile -File scripts/check-windows-dev.ps1 -RequireClaudeBridge
```

## 三条验证路径

| 路径 | 入口 | 覆盖范围 | 不覆盖 |
| --- | --- | --- | --- |
| 普通回归 | `npm ci`、普通预检、`npm test` | 编译后端，并在临时 Git 仓库和临时数据目录上运行普通回归；未配置的可选原生专项和真实桥接测试由测试自身条件跳过 | 真实账户、真实桥接调用、受控任务写入隔离、退出证据绑定 |
| 桥接冒烟 | 严格预检、`npm run build`，再按下方命令启用 `STARHELM_CLAUDE_CODE_E2E=1` | 真实账户下经 ACP 桥接启动一次 Claude Code 普通会话，并在临时仓库写入（已登录场景）；无账户时返回可读的未登录错误（登录失败场景） | 受控任务入口、权限闸门、受控退出证据和独立检查 |
| 正式受控任务验收 | [首版总任务 #116](https://github.com/ganmayou2333/StarHelm/issues/116) 及 #118、#119、#121、#122 | Hub 直接新建经批准的受控任务、真实写入边界、独立检查、证据审阅与历史对话复用 | — |

普通回归失败时保留命令、退出码和失败摘要，先区分环境缺失与仓库既有失败；不要把跳过的真实桥接或原生专项记成通过。缺少可选桥接时可按下方命令安装并复核：

```powershell
npm ci --omit=optional
powershell -NoProfile -File scripts/check-windows-dev.ps1
```

重新安装完整依赖（含桥接包）：

```powershell
npm ci
```

## 桥接冒烟（真实账户与模型）

普通会话的桥接冒烟测试使用真实账户和模型，仅在操作者明确选择运行时执行。以下命令在已执行 `npm ci` 的工作树中用 Windows PowerShell 5.1 运行，也可以从仓库外的目录调用；预检、`npm run build` 与测试都从脚本所在的仓库根目录执行，测试产物固定为该工作树的 `dist/test/hub-claude-code-e2e.test.js`。脚本先执行严格预检，显式检查退出码，非零立即停止；再执行 `npm run build`，退出码非零同样立即停止。两种前置失败都不会进入 `node --test` 或触发模型。前置通过后，脚本把严格预检确认的仓库内桥接入口 `node_modules\@agentclientprotocol\claude-agent-acp\dist\index.js` 通过现有 `STARHELM_CLAUDE_CODE_BRIDGE` 传给测试进程，并仅在这次测试进程中设置 `STARHELM_CLAUDE_CODE_E2E=1`。已登录的真实写入场景与登录失败场景分开运行：

```powershell
powershell -NoProfile -File scripts/run-claude-code-bridge-smoke.ps1 -Scenario write
powershell -NoProfile -File scripts/run-claude-code-bridge-smoke.ps1 -Scenario login-failure
```

- `-Scenario write` 只筛选 `dist/test/hub-claude-code-e2e.test.js` 中的「a real Claude Code session changes a file in a temporary repository」，需要已登录的 Claude Code 账户并在临时仓库写入文件。
- `-Scenario login-failure` 只筛选「the real bridge without an account is a readable error, not a crash」，使用不存在的主目录验证未登录错误可读。该场景仅在测试子进程中移除从当前终端继承的 Claude Code 凭据变量（`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`、`CLAUDE_CONFIG_DIR`、`CLAUDE_CODE_OAUTH_TOKEN`、`CLAUDE_CODE_USE_BEDROCK`、`CLAUDE_CODE_USE_VERTEX`、`CLAUDE_CODE_USE_FOUNDRY`），结束后恢复；应看到未登录错误而不是借用当前终端身份。
- `-Scenario write` 保留从当前终端继承的凭据与配置环境变量，供已登录账户完成真实写入。
- 脚本用 `--test-name-pattern` 过滤，并在退出码为零但没有任何测试实际通过时返回非零。其他受 `STARHELM_CLAUDE_CODE_E2E` 控制的测试（如 `dist/test/hub-usage-quota-e2e.test.js`）不在这两个冒烟场景内，按需单独选择。
- 脚本行为由 `test/windows-bridge-smoke.test.ts` 的替身覆盖：从仓库外目录调用时构建目录与测试产物仍指向脚本所在仓库；严格预检失败时不运行构建和测试，构建失败时不运行测试，两种前置失败都不会触发模型；登录失败场景不继承假凭据变量，写入场景保留它们。替身结果不代表真实账户冒烟已经通过。

如果 Bash 或 PowerShell 中已有独立的 Claude Code ACP 安装，先检查应用实际选中的桥接版本。上述严格预检和冒烟脚本使用本仓库通过 `npm ci` 安装的桥接包。桥接测试只覆盖普通会话链路；正式 Hub 受控任务入口与真实边界见首版总任务 #116。

## 普通回归超时复跑

普通全套受既有 Windows 清理或退出问题阻塞时（主线对照沿用 #41），按以下步骤复跑并保留证据，不要把超时或失败记为通过：

1. 重新安装锁定依赖并构建：

```powershell
npm ci
npm run build
```

2. 限时 240 秒复跑完整命令，超时后终止整个进程树，并查看日志尾部：

```powershell
$out = Join-Path $env:TEMP 'starhelm-npm-test.log'
$err = Join-Path $env:TEMP 'starhelm-npm-test.err.log'
$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/d','/c','npm test' -WorkingDirectory (Get-Location) -PassThru -NoNewWindow -RedirectStandardOutput $out -RedirectStandardError $err
if (-not $p.WaitForExit(240000)) {
    taskkill.exe /PID $p.Id /T /F
    Write-Output 'npm test timed out after 240 seconds; the process tree was killed.'
}
Get-Content -LiteralPath $out -Tail 80
```

3. 逐文件复跑超时文件，每个文件限时 120 秒并保留退出码与日志。`--test-force-exit` 仅用于在测试已失败后强制结束进程以查看失败摘要，不会把失败或超时变成通过：

```powershell
node --test --test-force-exit dist/test/hub-api.test.js
node --test --test-force-exit dist/test/hub-lifecycle.test.js
node --test --test-force-exit dist/test/hub-ws.test.js
```

4. 记录受测提交、命令、退出码、失败或超时摘要及日志路径；既有失败由 #41 对照复验。

如需查看当前 Hub：

```powershell
npm run build
npm run starhelm -- hub --no-open
```

浏览器使用终端给出的本机地址，令牌存于 Hub 数据目录。分享日志前只保留脱敏结果。

## 受控 Claude Code 验收（Issue #118）

受控 Claude Code 真实回归 `dist/test/claude-code-e2e.test.ts` 只在操作者显式提供三个用途的已安装启动器快照与真实 CLI 路径时运行；未设置以下变量时整组跳过（替身与拒绝路径回归 `dist/test/claude-code.test.js` 不受影响）：

- `STARHELM_CLAUDE_CHECKS_LAUNCHER` / `STARHELM_CLAUDE_CHECKS_MANIFEST` / `STARHELM_CLAUDE_CHECKS_CONFIG`
- `STARHELM_CLAUDE_READONLY_LAUNCHER` / `STARHELM_CLAUDE_READONLY_MANIFEST` / `STARHELM_CLAUDE_READONLY_CONFIG`
- `STARHELM_CLAUDE_WRITE_LAUNCHER` / `STARHELM_CLAUDE_WRITE_MANIFEST` / `STARHELM_CLAUDE_WRITE_CONFIG`
- `STARHELM_CLAUDE_CLI`（绝对路径的 Claude Code CLI）
- `STARHELM_CLAUDE_SNAPSHOT_ROOT`（位于启动器 `allowedRoots` 内的受信任目录）

```powershell
npm run build
$env:STARHELM_CLAUDE_CLI = 'C:\path\to\claude.exe'
# ...其余 STARHELM_CLAUDE_* 指向三个用途各自的安装快照
node --test dist/test/claude-code-e2e.test.js
```

覆盖：真实拟单 → 人工批准 → 受控写入（允许文件写出，工作树内未获准文件与树外探针写入被拒且内容不变）→ StarHelm 独立必需检查 → 真实验收；必需检查失败时不进入人工审阅且日志脱敏；正常停止写入绑定 `cancelled` 收据；用途不匹配或边界证据不足在任何启动之前拒绝。真实宿主中断（强制结束宿主进程树后重启仍保留阻塞）由实机验收脚本验证，结果记入 [Issue #118 验收记录](acceptance/issue-118-controlled-claude-code.md)。

## 验收记录

保存受测提交、Windows 与 Node.js 版本、桥接版本、脱敏配置标识、每个场景的验证命令、结果与证据路径。分别记录普通回归、桥接冒烟和正式端到端验收。遇到环境错误、失败或跳过时记下受影响的场景、原因及下一步。历史对话用人工构造的本地记录做回归夹具，单独验证真实允许的数据来源。

当前预检脚本、桥接冒烟替身与普通测试基线的实测记录见 [Issue #117 Windows 环境与验收入口记录](acceptance/issue-117-windows-environment.md)。
