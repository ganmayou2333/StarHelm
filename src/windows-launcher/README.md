# 可信 Windows 隔离启动路径（Issue #2）

这是 StarHelm 的**启动路径实现**，不是生产执行器。它只证明一个真实启动器能在 Windows 上施加 AppContainer + Job Object 限制，并且在不满足信任条件时于子进程创建前拒绝。正式检查、Codex 只读和 Codex 写入仍由各自的闸门拒绝，直到对应 Issue 单独验收。

## 受信任主体与边界

| 对象 | 信任规则 |
| --- | --- |
| 安装者 | 运行安装脚本的本地交互用户；只有该用户、SYSTEM、Administrators 能写安装目录。更新必须发布到新版本目录并更新配置哈希。 |
| 启动器 | 自包含 `win-x64` 发布的 `StarHelmLauncher.exe`。配置固定其 SHA-256；替换或篡改后 `verify` 失败，且 `spawn` 不会创建。 |
| 配置 | 必须位于仓库外，目录 ACL 不允许其他 SID 写入。配置固定用途、可执行文件、允许根目录、审计目录与证据路径。 |
| 可执行文件 | 按绝对路径 + SHA-256 白名单；不在名单内即拒绝。启动器在恢复子进程前验证其令牌属于指定 AppContainer、零 capability，并且已在 Job 中。 |
| 工作目录 | 必须在 `allowedRoots` 内且 ACL 可信；AppContainer 只获得该目录的 Modify 权限和 Low IL，退出时撤销该次授权。 |
| 审计目录 | 必须位于仓库外且 ACL 可信；每次启动写独立 JSON 记录退出码、耗时、Job 活跃进程数与配置哈希。 |
| 证明文件 | `evidencePath` 只是测量记录，不能替代启动器、配置或 ACL 校验。只有证明文件而无可信启动器时一律拒绝。 |
| 用途 | `checks`、`codex-readonly`、`codex-write`、`claude-code-readonly`、`claude-code-write` 是五个独立用途；配置用途与调用用途不一致时拒绝。 |

没有普通子进程回退、全权限开关，也不接受任意命令。固定测试载荷只用于验收，不注册为生产执行器。

写权限判定只看原子写位（`WriteData`/`AppendData`/`WriteExtendedAttributes`/`WriteAttributes`/`Delete`/`DeleteSubdirectoriesAndFiles`/`ChangePermissions`/`TakeOwnership`）。`Modify`、`FullControl` 这类组合值同时包含读位，放进相交掩码会把只读 ACE 误判成写权限，因此不参与判定。

## 安装

在 Windows x64、.NET 10 SDK 环境，从仓库根目录运行：

```powershell
pwsh .\scripts\install-windows-launcher.ps1 `
  -ConfigPath C:\starhelm-instance\launcher.json `
  -AuditDir C:\starhelm-instance\audit `
  -EvidencePath C:\starhelm-instance\launcher-evidence.txt `
  -AllowedRoot G:\tmp\starhelm-worktrees `
  -Executable (Get-Command node.exe).Source
```

脚本会自包含发布、把启动器安装到 `%LOCALAPPDATA%\StarHelm\launcher\v1`，收紧 ACL，写入独立的 `install-manifest.json`（固定 `.exe + .dll` 哈希与安装路径），写入带同一哈希的配置，并执行 `verify`。输出包含安装路径、清单路径和 `LAUNCHER_SHA256`。

宿主在调用 `verify` 前，以及每次 `run` 前，独立读取该清单并重新核对启动器身份与 ACL；这一步不调用也不信任待验证启动器的自证。受保护安装目录、配置和审计目录只允许当前用户、SYSTEM、Administrators 写入；任务工作目录额外只接受本次 `verify` 返回的 profile SID 写入。任意 AppContainer SID 的写权限不算可信，其他 SID 的写权限会在启动前拒绝。

其他用途需要各自独立的配置与证据；不要用 `checks` 配置启动 Codex 或 Claude Code。

## AppContainer profile 生命周期

启动器先调用 `CreateAppContainerProfile`；只有明确返回 `0x800700B7`（已存在）时才调用 `DeriveAppContainerSidFromAppContainerName`。其他创建错误直接拒绝。创建和重用两条路径都必须用 `GetAppContainerFolderPath` 解析 profile 目录；只拿到 SID 不算初始化成功。`verify` 的 JSON 和 stderr 会记录 `created/reused`、`createHResult`、`deriveHResult` 与 `folderResolved`。

固定载荷在本机 AppContainer 中需要用 `--preserve-symlinks-main` 运行，否则 Node 对 `C:\` 的 `lstat` 会得到 `EPERM`。这是被测工具链的限制，不是生产放行规则。

工具链的实测口径（v0.1，`checks` 用途）：

- 自包含 CJS 与 ESM（`import` / `import.meta.url`）入口都通过；检查自己派生的子进程会被 Job 一并收束，收据 `activeProcesses=0`，不留下孤儿。
- `node --test` 这类自带监督子进程的测试运行器在本机边界内跑不完：60 s 与 10 s 两轮都在检查超时处被收止。结果是**失败关闭**——任务 `failed` / `CHECK_FAILED`、检查 `timed_out`、收据 `disposition=timeout`，不会悄悄算作通过。
- `npm` / `npx` / `.cmd` 包装器不在支持范围：白名单比对的是可执行文件本身，`shell: false` 不允许包装。要支持它们需要专门的启动策略，另开验收。

## 验证

```powershell
& "$env:LOCALAPPDATA\StarHelm\launcher\v1\StarHelmLauncher.exe" verify --config C:\starhelm-instance\launcher.json
```

成功时返回 `trusted: true`、绑定后的 `profileSid` 与启动器哈希。Node 侧通过 `loadWindowsLauncherEnforcement()` 再次核对二进制哈希、配置用途和验证结果，然后才铸出带私有 brand 的 `IsolationEnforcement`。配置或普通对象不能构造该对象。

## 启动收据（Issue #3）

每次 `run` 由宿主生成 `launchId`，并在审计目录写宿主记录 `host-<launchId>.json`。启动器分三次原子覆盖写 `<launchId>.receipt.json`：

- `claim`：进入执行阶段的第一步，早于 profile 校验、工作目录授权和可执行文件暂存；
- `armed`：验证 AppContainer token 且进程在 Job 中之后、恢复线程之前；
- `closed`：Job 已终止并确认 `activeProcesses = 0` 之后。

只有 `stage=closed`、`confirmed=true`、`activeProcesses=0`，且 `launcherSha256` / `configSha256` 与宿主记录一致的收据才算确认退出。重启恢复时，未闭合收据会阻止新任务和清理；PID 消失或人工确认不算证明。

判定分三种结果，新任务准入、`runTask` 与 worktree 清理都直接读这套证据，不依赖内存屏障或任务终态：

| 结果 | 依据 | 效果 |
| --- | --- | --- |
| 从未启动 | 正向证据二选一：宿主记录带 `closedAt`（宿主观察到本次启动的启动器进程已退出）且没有任何收据；或 `closed` / `disposition=host-gone` / `pid=null` / `exitCode=0` 的绑定收据 | 放行 |
| 已确认退出 | `closed` + `confirmed` + `activeProcesses=0` + `disposition ∈ {exited, cancelled, timeout}` 且退出码为整数 + 与宿主记录的 `launchId`、`launcherSha256`、`configSha256` 全部一致；`disposition=refused` 的收据还需宿主观察到的启动器退出 | 放行 |
| 无法确认 | 只有宿主记录而无收据且无 `closedAt`（启动器可能已被拉起但尚未写 `claim`，迟到启动因此被排除）、`claim`/`armed` 未闭合、活动进程数非 0、绑定不匹配、收据或宿主记录存在但不可解析、收据缺有效退出处置、宿主记录 `launchId` 与文件名不符、或只有收据没有宿主记录 | 阻止新任务、`runTask`；该任务及无任务归属证据下的 worktree 清理也被阻止 |

宿主记录在拉起启动器**之前**写入，因此"没有收据"本身不构成未启动证明：启动器可能已spawn但还没走到 `claim`。`closedAt` 由宿主在启动器进程 `close` 时写入（spawn 失败时也立即写入并记 `spawnError`）；`claim` 先于 `CreateProcessW`，所以"启动器已退出 + 无任何收据"可以安全判定为从未启动，也不会与迟到启动竞争。

宿主在拉起启动器时传 `--host-pid`，并持有该进程句柄；PID 复用时 `HasExited` 仍指向原进程。启动器在 `claim` 前以及 `CreateProcessW` 前各用这个句柄复检一次宿主；发现宿主已不在时不会创建载荷，而是写一条 `closed` / `disposition=host-gone` / `activeProcesses=0` 的收据，让后续恢复能证明"什么都没跑"。

取消由宿主写 `<auditDir>/<launchId>.cancel` 哨兵，启动器在等待循环里轮询到后终止 Job，写 `closed` / `disposition=cancelled` / `exitCode=130` / `activeProcesses=0` 收据；宿主在宽限期后才回退到杀进程树。检查执行器把停止通道注册进进程登记（`ProcessRegistry.killOpen` 优先走哨兵而不是杀树），因此 `cancelTask` 的取消总是让启动器自己写绑定收据，而不是把收据窗口留在未闭合状态。

哨兵文件内容就是宿主写下的停止原因：`cancel` 表示人工取消，`timeout` 表示该次正式检查已超时。启动器按原因写 `disposition=cancelled` / `exitCode=130` 或 `disposition=timeout` / `exitCode=123`，两者都是"已确认退出"。宿主只写一次（`wx`，先到者生效），所以同一次启动不会既有超时又有取消的记录；收据不再把"检查超时"记成"人工取消"。宿主侧 `LocalCheckExecutor` 的超时计时器带 `timeout` 原因，`cancelTask`／中止带 `cancel`，报告里的 `status=timed_out` 与收据 `disposition=timeout` 因此一致。

**边界（宿主死亡）**：如果宿主终止时把启动器一起终止（同一 Job/进程树，例如测试夹具直接杀宿主），启动器没有机会写 `closed` 收据，证据停在 `claim`（无法确认），实例保持阻止。这与“启动器自身被杀”是同一条边界，属于失败关闭；只有启动器幸存到复检时才会写 `host-gone`。没有人工放行开关。

生产接线：`loadWindowsLauncherEnforcement()` 会把配置里的 `auditDir` 带在 `IsolationEnforcement` 上，`StarHelm.open()` 自动把它并入 `launchReceiptDirs`；显式传入的 `launchReceiptDirs` 仍会合并。这样适配器不必再记一份审计目录，否则证据检查会静默空转。

## 用途扩展：能力与环境白名单（Issue #5）

Codex 用途需要模型客户端在 AppContainer 内访问模型服务，因此启动器配置新增两个可选字段（`checks` 用途保持零能力、不传环境变量）：

- `capabilities: ["internetClient"]`——请求的 AppContainer 能力。只允许 `internetClient` 一个，且 `checks` 用途声明能力会被直接拒绝（`config:capabilities-for-checks-purpose`）。能力 SID 由 Windows 的 `DeriveCapabilitySidsFromName` 派生，启动器在恢复线程前校验载荷 token 确实带着**恰好**这组能力；多一个或少一个都拒绝启动。
- `envAllowlist: ["CODEX_HOME", ...]`——允许传给载荷的环境变量名。启动器只按名字取宿主进程的环境值，其余变量一律不进 AppContainer；`PATH`、`SystemRoot`、`LOCALAPPDATA` 由启动器自己设定，不允许在白名单里重复声明。

宿主侧按白名单转发：`src/windows-launcher.ts` 只把调用方请求的、白名单内的变量值转给启动器进程，启动器再按同一名单挑选进入载荷环境——白名单始终是"已验证的启动器配置"的属性，而不是调用方说了算。

安装脚本对应新增 `-Purpose`、`-Capability`、`-EnvAllowlist` 参数（`Purpose` 默认 `checks`）。

## Claude Code 受控用途（Issue #118）

`claude-code-readonly`（Helm 拟单/验收，无工具）与 `claude-code-write`（受控写入执行）是两个独立用途，只接受 job-only 配置（`tokenMode: "job-only"`、机制 `windows-job-object-delegated-sandbox`）；安装脚本的 `-Purpose` 已接受这两个值，`checks` 仍只接受 AppContainer。

- 本机实测：Claude Code 文件工具在 AppContainer 内会因对卷根 `lstat` 得到 `EPERM` 而把合法路径误判为可疑并拒绝写入。因此 Claude Code 的文件写边界交给其自身 `--restricted` 与权限规则，StarHelm 只以 Job 收敛进程树并保存绑定退出收据（报告标为 `agent-sandbox`）。
- job-only 载荷保持调用者令牌；启动器为它保留普通 Windows 环境，并只额外转发 `envAllowlist` 里的变量名（Claude Code 用途用模型通道变量名，如 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL` 等；值由宿主从操作者设置读取，不进入参数或日志）。
- 安装脚本为 `claude-code-readonly` / `claude-code-write` 各自生成独立安装、配置、证据与审计目录；StarHelm 配置用 `claudeCodeReadonlyLaunchPath` / `claudeCodeWriteLaunchPath` 绑定，并用 `isolationByPurpose` 分别提供证明记录。
- 启动器 `run` 的摘要 JSON 写到 stderr，stdout 留给载荷本身（Claude Code `--output-format json`）；`verify` 仍把验证 JSON 写在 stdout。

## codex 用途在 AppContainer 内的已知阻塞（Issue #5 实测）

codex-cli 0.172.0 在 AppContainer（lowbox 令牌）内**无法启动**，原因在上游 codex，不在本启动器：

- `find_codex_home()` 对 `CODEX_HOME` 调用 `PathBuf::canonicalize()`；Windows 上它走 `GetFinalPathNameByHandleW(VOLUME_NAME_DOS)`，需要访问 `\GLOBAL??\C:` 这个 DOS 设备符号链接，lowbox 令牌一律被拒（`ERROR_ACCESS_DENIED`）。
- 不设 `CODEX_HOME` 也不行：`dirs::home_dir()` → `SHGetKnownFolderPath(FOLDERID_Profile)` 在 AppContainer 内同样 `E_ACCESSDENIED`，两个分支都失败。
- **这不是 ACL 问题**：给包 SID / capability SID / `ALL APPLICATION PACKAGES` 授权都无效（上游 issue openai/codex#45871 附独立复现；Microsoft 侧同类问题 microsoft/mxc#1464、#694）。上游建议的修法（`canonicalize().or_else(|_| std::path::absolute(&p))`）尚未进入 main。

实测（本机，AppContainer 内）：DNS 解析、TCP 连接、HTTPS 握手（到中转站）、`BCryptGenRandom` 全部正常——唯一被拒的就是 codex 的 home 路径规范化。因此这不是能力或网络配置问题。

可行的替代机制是**受限令牌**（`ALLOWED_ISOLATION_MECHANISMS` 里的 `windows-job-object-restricted-token`）：受限令牌不是 lowbox，`GetFinalPathNameByHandleW` 与 `SHGetKnownFolderPath` 都可用，codex 能正常读 `~/.codex`；写权限由限制 SID 与目录授权共同限定。已在本机验证 `CreateRestrictedToken` 可用（限制 SID 用 `BUILTIN\Users` `S-1-5-32-545`，且 `SID_AND_ATTRIBUTES.Attributes` 必须为 0，否则 `ERROR_INVALID_PARAMETER`；普通用户令牌没有启用的 `S-1-5-12`，无法用 `AdjustTokenGroups` 补上）。

### v0.1 结论：只读接线的可用配置与前提

- **现状**：`codex-readonly` 的启动路径已接线并实测通过（读取探针成功、写探针被拒且工作区干净、拟单与验收两次独立真实调用各一条 `confirmed` 收据），但只在一块**候选配置**下成立：job-only（`tokenMode=job-only`、机制 `windows-job-object-delegated-sandbox`）+ `CODEX_HOME` 环境白名单 + Codex 自身 `[windows] sandbox = "unelevated"`。
- **边界**：job-only 只收束进程树与工作副本，**文件写边界由 Codex 自己的沙箱承担**。因此报告必须标为 `agent-sandbox`，不能记成 StarHelm 施加的隔离，也不能拿它替代 `checks` 用途的 AppContainer 语义。
- **前提（需操作者签收）**：采用该候选配置等于把只读边界从"StarHelm 强制"改为"Codex 自证"；或者补齐本机缺失的 `codex-windows-sandbox-setup.exe`，让默认 `elevated` 沙箱可用并回到 AppContainer 路线（上游 #45871 修复后可直接切回 `windows-appcontainer-token`，调用方代码不需要改）。未签收前，`codex-readonly` 保持"可配置、默认不配"。

## 正式检查的生产接线（Issue #4）

`checks` 用途的生产接线由仓库外配置快照驱动。在 StarHelm 配置（同样必须在仓库外）里同时提供两段：

```jsonc
{
  "checksLaunchPath": {
    "mechanism": "windows-appcontainer-token",
    "launcherPath": "C:\\...\\StarHelmLauncher.exe",
    "configPath": "C:\\starhelm-instance\\launcher.json",
    "manifestPath": "C:\\...\\install-manifest.json",
    "timeoutMs": 300000
  },
  "isolation": {
    "mechanism": "windows-appcontainer-token",
    "verifiedAt": "<launcher 配置里的 measuredAt>",
    "verifiedBy": "<安装/测量者>",
    "evidencePath": "<launcher 配置里的 evidencePath>",
    "enforcementId": "windows-appcontainer-checks-<sha256(launcherPath + NUL + configPath) 前 12 位>"
  }
}
```

- `checksLaunchPath` 三个路径必须是绝对路径且都在目标仓库之外；`mechanism` 只接受 `windows-appcontainer-token`。
- `isolation` 声明必须与启动器配置快照逐字段一致（mechanism、measuredAt、evidencePath、enforcementId）；它只是测量记录，真正授权仍来自每次 verify 与每次 run 前的宿主预检和启动器自检。
- 打开实例时 `StarHelm.open()` 加载该启动路径：宿主预检 + 启动器 `verify` 全部通过才铸造 `checks` 用途的 enforcement；任何一个用途的启动路径只有在真实启动器验证通过后才算"已集成"（`shipLaunchPath`），`codex-readonly` 与 `codex-write` 仍保持拒绝。
- 配置检查定义（`checks`）与快照一样来自仓库外；受支持的工具链由启动器配置的 `executables` 白名单限定（绝对路径 + SHA-256，无 shell）。命令不在白名单内时，宿主在任何进程创建之前拒绝，任务记为 `unverified`。
- 检查证据链沿用核心实现：退出码、耗时、可读日志与日志 SHA-256 持久化；检查前后 diff 与受检版本不一致即 `unverified`（证据漂移）；必需检查真实失败记 `failed` / `CHECK_FAILED`，两类都保留报告与现场。

## 工作目录授权生命周期（Issue #2）

同一用途的多个任务共用一个 AppContainer profile，也就是共用同一个 SID。因此工作目录的 Modify 授权必须与单次启动同生共死，否则后续任务能读写前一任务保留的 worktree。

**门禁作用域是 profile，不是工作目录。** 台账位于 `%LOCALAPPDATA%\StarHelm\grants\<profileSid>\`，与配置文件、审计目录无关，换目录、换配置或换审计目录都绕不过去：

- 互斥：启动前先独占打开该目录下的 `lease.lock`（`FileShare.None`）。拿不到就说明同 profile 已有启动在进行，直接拒绝；检查台账与登记新授权都在这个租约内完成，两个启动不可能同时通过。
- 来源：profile 必须带本版本写入的 `profile.marker`。`verify` 观察到 profile 由本版本创建时写这个标记；profile 已存在但没有标记时，返回 `profile:provenance-unconfirmed` 并拒绝。
- 拒绝：台账里只要存在任一 `*.json`（包括别的目录的、上一次遗留的），就拒绝本次启动，并在错误里列出记录路径、workDirectory、launchId 与 pid。记录无法读取或无法解析同样拒绝，不猜测状态。
- 旧记录：上一版把记录写在 `<auditDir>/grants/`。启动时扫描当前配置的这个目录，发现属于同一 SID 的旧记录即拒绝。**这个扫描只覆盖配置里的审计目录**，换审计目录就看不到旧记录；这种情况由上面的来源检查兜住：旧 profile 没有标记，直接拒绝。
- 授权：先写记录，再加 `Modify (OI)(CI)` 与 Low IL。只添加本次需要的 ACE，不动原有 ACL；工作目录本来就对该 SID 有写权限时直接拒绝。
- 释放：Job 归零后移除本次添加的那条 ACE（继承 ACE 会随目录写回传播到子项），复查该 SID 已无写权限，再删除记录并释放租约。任一步失败都保留记录、释放租约并以非零码退出。
- 证明边界：Job 已结束、载荷 PID 消失、退出收据已闭合都**不能**代替“ACL 已释放”。只有复查通过并删掉记录才算释放；否则该 profile 的后续启动一律拒绝。
- 覆盖范围：正常退出、超时（退出码 `123`）、载荷崩溃、CreateProcessW 失败都会走同一释放路径。宿主直接杀死启动器时释放无法执行，记录与 ACE 都会留下，之后该 profile 的任何启动都会被拒，需要人工处理。
- 人工处理：先确认对应进程已退出，用 `icacls <workDirectory> /remove:<profileSid>` 去掉该 ACE，再删除该 SID 台账目录下的对应 `*.json`。只删记录而不删 ACE 会让旧目录继续可写，属于错误操作。
- 仍在的残留：为到达工作目录、审计目录与运行时目录添加的 `Traverse` ACE，以及 Low IL 标签，退出后不回收。它们只允许穿过目录，不授予读取、写入或列目录；回收会与并发启动的其他任务冲突。

## 升级路径与 profile 来源（Issue #2）

台账放在 `%LOCALAPPDATA%\StarHelm\grants\<profileSid>\`，`profile.marker` 是“该 profile 由本版本创建”的唯一凭据。

- **支持**：用新的 `-Version` 重新安装。脚本的 profileName 是 `StarHelmLauncher-<Version>`，新版本即新 profile、新 SID；旧版本授予的 ACE 属于旧 SID，新任务既不会被放行到旧目录，也无法读写旧任务保留的 worktree。
- **不支持**：沿用旧 profileName。profile 已存在但没有 `profile.marker` 时一律拒绝。旧版可能在任意目录授予过该 SID，本版本无法枚举，扫描当前审计目录也不足以证明已清理，因此本轮不提供自动收养（adopt）。
- **安装阶段**：目标 `AuditDir` 下存在 `grants/*.json` 时，安装脚本在发布之前失败，列出记录并提示先核实、移除对应 ACE、再删除记录；脚本不会自动删除记录，也不会批量修改 ACL。
- **人工清理旧记录**：按记录里的 `workDirectory` 找到目录，用 `icacls <dir> /remove:<profileSid>` 去掉该 SID 的授权，确认后删除记录文件。只删记录会留下授权，属于错误操作。
- **仍未覆盖**：如果旧版授予过某个目录、记录又已被删除，本版本没有任何线索能发现那个目录；它既没有记录也没有标记。这类目录只能靠人工核对或整机重建，不能视为已隔离。

## 审计与未验证边界

每次 `run` 的审计 JSON 位于 `auditDir`。退出码 `2` 表示信任校验拒绝（载荷尚未启动），`123` 表示超时，其余为子进程退出码。

本启动路径尚不等于：正式检查执行器、Codex 只读/写入执行器、任意工具链兼容、跨重启进程树证明（Issue #3）、或全面网络隔离。工具有限环境中的 Node 路径解析限制仍需单独处理。
