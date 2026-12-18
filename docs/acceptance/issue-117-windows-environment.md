# Issue #117 Windows 环境与验收入口记录

- 候选分支：`feat/issue-117-windows-env-pr`，基线 `origin/main` `68f3ed569404c0cb7dbc46b355db295a86efd82d`，本记录行为受测提交 `42f8d3a`（候选分支第一个提交），本记录为候选分支第二个提交
- 原分支：`feat/issue-117-windows-env` 保留供追溯（历史提交 `08bcb53`、`a9a60dc`、`4bed568`、`3bb61ce`、`fd4cdff`、`50d83b6`）
- 普通测试基线记录提交：`08bcb53`（既有测试文件未在本轮改动，基线证据继续沿用并按 #41 对照复验）
- 交付文件：`scripts/check-windows-dev.ps1`、`scripts/run-claude-code-bridge-smoke.ps1`、`docs/windows-development.md`、`test/windows-dev-preflight.test.ts`、`test/windows-bridge-smoke.test.ts`，以及本记录与 `issue-117/` 下的脱敏证据
- 验证环境：Windows 10.0.26200 x64；Windows PowerShell 5.1.26100.9818；PowerShell 7.6.10；Git 2.56.0.windows.3；Node.js v24.18.0；npm 11.16.0；TypeScript 5.9.3；@types/node 24.19.2；`@agentclientprotocol/claude-agent-acp` 0.117.0；LocalMachine 执行策略 `RemoteSigned`
- 验证范围：只使用临时工作树、临时 Git 仓库、临时数据目录和人工构造夹具；**未运行真实 Claude Code 账户冒烟，未调用模型，未运行正式受控任务验收**。证据日志中的本机用户目录、临时目录和绝对工作树路径已统一脱敏为 `[TEMP]`、`[WORKTREE]`、`[NO_BRIDGE_WORKTREE]`、`[EVIDENCE]` 等占位符，保留命令、退出码、结果与失败摘要。

## 逐项验收

| 验收项 | 预期 | 命令 | 实测结果 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- |
| 必需项齐备：Windows PowerShell 5.1 | 普通与严格预检通过 | `powershell.exe -NoProfile -File scripts/check-windows-dev.ps1`；`powershell.exe -NoProfile -File scripts/check-windows-dev.ps1 -RequireClaudeBridge` | 输出 Git 2.56.0.windows.3、Node.js v24.18.0、npm 11.16.0、TypeScript 5.9.3、@types/node 24.19.2、Claude Code ACP bridge 0.117.0，两次均 `Preflight passed`，退出码均为 0 | 通过 | [preflight-ready.txt](issue-117/preflight-ready.txt) |
| 必需项齐备：PowerShell 7.6.10 | 普通与严格预检通过 | `pwsh.exe -NoProfile -File scripts/check-windows-dev.ps1`；`pwsh.exe -NoProfile -File scripts/check-windows-dev.ps1 -RequireClaudeBridge` | 两次输出同上并 `Preflight passed`，退出码均为 0 | 通过 | [preflight-ready.txt](issue-117/preflight-ready.txt) |
| Windows PowerShell 5.1 替身夹具 | 预检回归 12 项、桥接冒烟替身 8 项全部通过 | `$env:STARHELM_TEST_POWERSHELL='powershell.exe'; node --test dist/test/windows-dev-preflight.test.js dist/test/windows-bridge-smoke.test.js` | 20 项：20 通过，0 失败，0 跳过，退出码 0 | 通过 | [fixtures-ps5.1.log](issue-117/fixtures-ps5.1.log) |
| PowerShell 7.6.10 替身夹具 | 同上，在 PowerShell 7 运行 | `$env:STARHELM_TEST_POWERSHELL='pwsh.exe'; node --test dist/test/windows-dev-preflight.test.js dist/test/windows-bridge-smoke.test.js` | 20 项：20 通过，0 失败，0 跳过，退出码 0 | 通过 | [fixtures-pwsh7.log](issue-117/fixtures-pwsh7.log) |
| 缺少可选桥接仍可普通回归 | 普通预检通过；严格预检失败；定向普通回归通过 | 在 `42f8d3a` 的 detached 临时工作树执行 `npm ci --omit=optional`；分别运行两版 PowerShell 的普通/严格预检、`npm run build`、`node --test dist/test/approval.test.js dist/test/cli.test.js dist/test/windows-dev-preflight.test.js dist/test/windows-bridge-smoke.test.js` | 桥接清单缺失；Windows PowerShell 5.1 与 PowerShell 7 普通预检均输出 `missing; optional for ordinary regression` 并退出 0；两版严格预检均输出缺失与 `Run 'npm ci'` 并退出 1；build 退出 0；31 项测试 31 通过 0 失败，退出码 0 | 通过 | [no-bridge-preflight.txt](issue-117/no-bridge-preflight.txt)、[no-bridge-targeted-regression.txt](issue-117/no-bridge-targeted-regression.txt) |
| 开发依赖入口检查 | 只有包清单、缺少入口文件时失败 | 预检夹具：TypeScript 仅保留 `package.json` 无 `lib/tsc.js`；@types/node 仅保留 `package.json` 无 `index.d.ts` | 预检退出 1，提示 `TypeScript package is incomplete: the compiler entry lib/tsc.js is missing` / `@types/node package is incomplete: the declaration entry index.d.ts is missing` 与 `Run 'npm ci'`；完整依赖时通过 | 通过 | [fixtures-ps5.1.log](issue-117/fixtures-ps5.1.log)、[fixtures-pwsh7.log](issue-117/fixtures-pwsh7.log)、[check-windows-dev.ps1](../../scripts/check-windows-dev.ps1) |
| 桥接冒烟前置失败不触发模型 | 严格预检或构建失败时立即停止，不运行构建（预检失败时）或 `node --test`，不启动模型 | 替身夹具 `test/windows-bridge-smoke.test.ts`：伪造严格预检脚本、`npm`/`node` shim 与标记文件 | 严格预检退出 1 时：退出 1，`npm` 与 `node` 标记文件均不存在；构建退出 1 时：`npm` 被调用，`node` 标记文件不存在；两版 PowerShell 夹具均通过 | 通过 | [fixtures-ps5.1.log](issue-117/fixtures-ps5.1.log)、[fixtures-pwsh7.log](issue-117/fixtures-pwsh7.log) |
| 桥接冒烟场景筛选与入口注入 | 写入场景与登录失败场景分开运行；`STARHELM_CLAUDE_CODE_BRIDGE` 指向仓库内桥接入口 | 替身夹具：`-Scenario write` 与 `-Scenario login-failure`；另用真实 Node 24.18 在不设置 `STARHELM_CLAUDE_CODE_E2E` 时核对两个 `--test-name-pattern` 各只匹配 1 项且被跳过 | 替身验证分别传入两个测试名模式，`STARHELM_CLAUDE_CODE_E2E=1`，`STARHELM_CLAUDE_CODE_BRIDGE` 指向 `node_modules\@agentclientprotocol\claude-agent-acp\dist\index.js`；真实 Node 过滤各匹配 1 项（跳过，退出码 0，未启动桥接或模型） | 通过（仅替身与名称核对） | [pattern-filter-check.log](issue-117/pattern-filter-check.log)、[fixtures-ps5.1.log](issue-117/fixtures-ps5.1.log) |
| 桥接冒烟从仓库外目录调用 | 预检、构建与测试产物都来自脚本所在工作树 | 替身夹具从仓库外目录调用 `-Scenario write`，记录 npm 与 node 的当前目录及测试产物路径 | 两版 PowerShell 夹具均通过：`npm` 与 `node` 当前目录归一化后等于夹具仓库根目录，node 参数中的测试产物路径等于夹具仓库的 `dist/test/hub-claude-code-e2e.test.js` | 通过（替身） | [fixtures-ps5.1.log](issue-117/fixtures-ps5.1.log)、[fixtures-pwsh7.log](issue-117/fixtures-pwsh7.log) |
| 登录失败场景凭据隔离 | 仅 login-failure 移除子进程继承的凭据变量；write 保留原有行为 | 替身夹具注入 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`、`CLAUDE_CONFIG_DIR`、`CLAUDE_CODE_OAUTH_TOKEN` 与 Bedrock/Vertex/Foundry 开关的假值，分别运行两个场景 | login-failure：测试子进程环境中这些变量为空（未继承假值）；write：测试子进程保留全部假值；两版 PowerShell 夹具均通过 | 通过（仅替身） | [fixtures-ps5.1.log](issue-117/fixtures-ps5.1.log)、[fixtures-pwsh7.log](issue-117/fixtures-pwsh7.log) |
| 预检只读边界 | 不安装依赖、不启动 Hub、不启动 Claude Code、不调用模型、不改动工作树 | 静态复核脚本；首项预检夹具比较运行前后目录文件清单 | 脚本只调用 `git/node/npm --version` 与 `node -e` 解析清单；夹具文件清单不变 | 通过 | [check-windows-dev.ps1](../../scripts/check-windows-dev.ps1)、[windows-dev-preflight.test.ts](../../test/windows-dev-preflight.test.ts) |
| 静态检查 | 类型检查、构建、差异检查通过 | `npx tsc --noEmit -p tsconfig.json`；`npm run build`；`git diff --check origin/main..HEAD` | 三项退出码均为 0 | 通过 | [static-checks.txt](issue-117/static-checks.txt) |
| 真实桥接冒烟（真实账户与模型） | 操作者明确启用后运行 | `powershell -NoProfile -File scripts/run-claude-code-bridge-smoke.ps1 -Scenario write`；`... -Scenario login-failure` | **未运行**：需要真实 Claude Code 账户与模型调用，由操作者按文档主动开启；本次仅用替身验证前置和参数 | 未运行 | [windows-development.md](../windows-development.md) |
| 正式受控任务验收 | Hub 受控任务真实写入边界与证据审阅 | 见首版总任务 #116、#118、#119、#121、#122 | **未运行** | 未运行 | — |
| 普通测试基线 | 在临时工作树记录普通测试基线与阻塞证据 | 完整 `npm test` 限时 240 秒；逐文件 `node --test dist/test/<file>.test.js` 每文件限时 120 秒 | 完整命令 240 秒未结束被终止；既有 47 个测试文件中 40 通过、4 失败、3 超时；记录于历史候选提交 `08bcb53`，既有测试未在本轮改动 | 已记录基线；未通过，阻塞保留，主线对照 #41 | [npm-test-240s-attempt.log](issue-117/npm-test-240s-attempt.log)、[baseline-per-file-summary.json](issue-117/baseline-per-file-summary.json)、[logs/](issue-117/logs) |

## 普通测试基线明细与 #41 主线对照

全套回归的主线对照沿用 #41。ACP 清理 `EPERM` 已在此前主线复现；其余结果先按候选提交 `08bcb53` 实测记录，归 #41 对照复验，本卡不修改既有测试或 `src/`。

完整 `npm test` 在 240 秒时仍未结束，日志停在 hub-acp 的多条失败之后；命令被连同进程树终止，没有最终汇总（[npm-test-240s-attempt.log](issue-117/npm-test-240s-attempt.log)）。

逐文件基线：47 个既有测试文件，40 个退出码 0；已完成文件汇总为 412 项测试中 341 通过、22 失败、49 跳过（跳过的是未配置的可选原生存项与受 `STARHELM_CLAUDE_CODE_E2E` 控制的真实桥接测试）。新增的两个替身测试文件在候选提交 `42f8d3a` 单独以两版 PowerShell 运行均通过（20 项）。未通过文件如下：

| 文件 | 状态 | 摘要 | 失败原因与证据 |
| --- | --- | --- | --- |
| `hub-acp.test.js` | FAIL | 14 项：3 通过，11 失败 | `after` 钩子 `rmSync` 清理临时目录报 `EPERM`；[logs/hub-acp.test.js.log](issue-117/logs/hub-acp.test.js.log) |
| `hub-api.test.js` | TIMEOUT（120722ms） | 日志中 7 项测试均标记失败后进程未退出，被终止 | `node --test --test-force-exit` 复跑：7 项失败，均为 `after` 钩子 `rmSync` 报 `EPERM`；[logs/hub-api.test.js.log](issue-117/logs/hub-api.test.js.log)、[logs/hub-api.force-exit.log](issue-117/logs/hub-api.force-exit.log) |
| `hub-auth.test.js` | FAIL | 6 项：5 通过，1 失败 | `the token file is not readable by anyone else`：文件模式实测 438（0o666），断言期望 384（0o600）；[logs/hub-auth.test.js.log](issue-117/logs/hub-auth.test.js.log) |
| `hub-lifecycle.test.js` | TIMEOUT（120818ms） | 前 5 项结束后进程未退出，被终止 | `--test-force-exit` 复跑：3 通过，2 失败（`rmSync` 报 `EPERM`；Ctrl+C 退出码实测 -1，断言期望 0）；[logs/hub-lifecycle.test.js.log](issue-117/logs/hub-lifecycle.test.js.log)、[logs/hub-lifecycle.force-exit.log](issue-117/logs/hub-lifecycle.force-exit.log) |
| `hub-migrations.test.js` | FAIL | 5 项：0 通过，5 失败 | 每一项均在 `after` 钩子 `rmSync` 清理临时目录时报 `EPERM`；[logs/hub-migrations.test.js.log](issue-117/logs/hub-migrations.test.js.log) |
| `hub-store.test.js` | FAIL | 5 项：0 通过，5 失败 | 每一项均在 `after` 钩子 `rmSync` 清理临时目录时报 `EPERM`；[logs/hub-store.test.js.log](issue-117/logs/hub-store.test.js.log) |
| `hub-ws.test.js` | TIMEOUT（120686ms） | 日志中 4 项测试均标记失败后进程未退出，被终止 | `--test-force-exit` 复跑：4 项失败，均为 `after` 钩子 `rmSync` 报 `EPERM`；[logs/hub-ws.test.js.log](issue-117/logs/hub-ws.test.js.log)、[logs/hub-ws.force-exit.log](issue-117/logs/hub-ws.force-exit.log) |

### 普通回归超时复跑步骤

1. 安装锁定依赖并构建：`npm ci`，`npm run build`。
2. 限时 240 秒复跑完整命令，超时后终止进程树并查看日志尾部（与 [Windows 开发与验收](../windows-development.md) 的「普通回归超时复跑」一致）：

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

3. 逐文件复跑超时文件，每个文件限时 120 秒并保留退出码与日志；`--test-force-exit` 只用于强制结束已失败的进程以查看失败摘要，不会让基线通过：

```powershell
node --test --test-force-exit dist/test/hub-api.test.js
node --test --test-force-exit dist/test/hub-lifecycle.test.js
node --test --test-force-exit dist/test/hub-ws.test.js
```

4. 将结果记为通过、失败、超时或未运行，并附日志路径；全套回归主线对照交由 #41 复验。

## 开源选型记录

- 复用候选入口：本卡没有另建第二套预检入口，而是在 Lead 本地分支 `codex/starhelm-controlled-task-focus`（`0f13d8c`）已有 `scripts/check-windows-dev.ps1` 与 `docs/windows-development.md` 基础上复核补齐；本轮新增 `scripts/run-claude-code-bridge-smoke.ps1` 作为文档中的桥接冒烟执行入口，严格复用现有预检脚本、`npm run build` 与 `dist/test/hub-claude-code-e2e.test.js`，不引入新依赖。
- [check-node-version](https://github.com/lgtm-migrator/check-node-version)：npm 包 4.2.1，许可证 Unlicense，仓库最近推送时间 2022-11-09。它检查 Node/npm/npx/yarn/pnpm 的 semver 范围，不检查仓库锁定的可选桥接包、开发依赖安装状态或 Windows `node_modules` 布局；集成需新增 npm 依赖并承担维护成本，故未采用。
- [npm doctor](https://docs.npmjs.org/cli/v11/commands/npm-doctor)（npm CLI 11 内置）：检查 registry 连通性、缓存、权限与版本，会访问网络/缓存且不核对仓库锁定的桥接版本；本卡要求预检只读、不安装、不调用模型，故未采用。
- 采用的既有上游入口：`git --version`、`node --version`、`npm --version`、Node 内置 JSON 解析（`node -e`）、`npm ci`、`node --test`、`npm test` 与 `node --test --test-name-pattern`。未新增依赖或 fork，无额外维护成本。

## PR 候选摘要

- 标题建议：`feat(env): add Windows development preflight and bridge smoke entry (Refs #117)`
- 基线：`origin/main` `68f3ed569404c0cb7dbc46b355db295a86efd82d`；候选分支：`feat/issue-117-windows-env-pr`
- 提交：`42f8d3a`（`scripts/check-windows-dev.ps1`、`scripts/run-claude-code-bridge-smoke.ps1`、`docs/windows-development.md`、`test/windows-dev-preflight.test.ts`、`test/windows-bridge-smoke.test.ts`）与本记录提交（`docs/acceptance/issue-117-windows-environment.md` 与 `docs/acceptance/issue-117/` 脱敏证据）
- 内容：新增 Windows 环境预检（Git、Node.js 24+、npm、开发依赖入口、仓库锁定 ACP 桥接版本）、桥接冒烟入口（仓库根目录预检/构建/测试、严格预检与构建失败即停、写入与登录失败场景分离、登录失败场景隔离继承凭据）、两版 PowerShell 替身测试、可直接复制运行的 Windows 文档与脱敏验收记录
- 未包含：真实账户冒烟、正式受控任务验收、普通全套基线修复（归 #41 对照）、既有 `src/` 或既有测试修改
- 未新增依赖或 fork；开源选型记录见上节

## 脱敏检查

- 已检查候选分支全部验收记录与日志：不含本机用户目录路径、用户名、绝对工作树路径或尖括号占位符；临时路径与工作树路径统一为 `[TEMP]`、`[WORKTREE]`、`[NO_BRIDGE_WORKTREE]`、`[EVIDENCE]` 等占位符，失败摘要（`EPERM`、文件模式断言、退出码等）与验证结果保持完整
- 候选分支从基线到顶端只有可发布的新增文件与脱敏证据，原分支 `feat/issue-117-windows-env` 原样保留供追溯

## 阻塞与仍待处理

- 普通全套 `npm test` 在本机仍被既有 Windows 清理 `EPERM`、文件模式断言与 Hub 进程退出挂起阻塞；本卡按范围只保留证据与复跑步骤，未修改既有测试。全套回归主线对照沿用 #41，相关 Hub 收尾问题需要 Lead 安排补验或修复后，才能把普通全套记为通过。
- 真实 Claude Code 桥接冒烟需要操作者明确启用真实账户与模型，本次**未运行**；已用替身验证写入/登录失败场景分离、桥接入口注入、从仓库外目录调用仍对应同一工作树、登录失败场景不继承假凭据变量与写入场景保留凭据、以及前置失败不触发模型。受控启动边界、Hub 受控任务入口与对话整理分别属于 #118、#119、#120、#121，端到端验收属于 #122，均**未运行**。
- 本地交付停在 PR 候选分支 `feat/issue-117-windows-env-pr`（`42f8d3a` 与本记录提交）；原分支 `feat/issue-117-windows-env` 保留。未推送、未建 PR、未关闭 #117，上传、建 PR 和关闭待 Lead 复核后另行授权。
