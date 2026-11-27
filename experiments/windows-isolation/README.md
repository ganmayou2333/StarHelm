# Windows 隔离启动原型（仅测试）

这个原型用 **AppContainer 限制资源访问，用 Job Object 管理进程树**。它启动固定的 C# 边界探针，或在一次性 Git worktree 中用可信的 `node.exe` 运行内置 Node 检查。不接受用户仓库、任意检查命令或 Codex，不实现 Node 的 `IsolationEnforcement`，也不生成可用于生产放行的证明文件。

## 复跑

Windows x64、普通用户、.NET 10 SDK，以及一个可绑定的非回环 IPv4 接口。在仓库根目录运行：

```powershell
dotnet publish .\experiments\windows-isolation\IsolationProbe.csproj -c Release -r win-x64 --self-contained
if ($LASTEXITCODE -ne 0) { throw "publish failed: $LASTEXITCODE" }
& .\experiments\windows-isolation\bin\Release\net10.0-windows\win-x64\publish\IsolationProbe.exe
if ($LASTEXITCODE -ne 0) { throw "smoke test failed: $LASTEXITCODE" }
```

自包含发布让探针无需从宿主 .NET 安装目录加载运行时。探针只访问本次的临时测试文件；不提权，不改系统或项目 ACL，不设置防火墙规则或回环豁免。测试器会开启两个短期 TCP 监听，一个在回环地址，一个在本机选中的 IPv4 地址；不发送应用数据、不访问互联网。外层测试器负责清理临时目录和 AppContainer 配置；直接终止外层测试器不保证现场清理。

## 启动与断言

- `CreateProcessW` 创建挂起的探针，通过 `SECURITY_CAPABILITIES` 指定新建的 AppContainer（零能力），通过 `JOB_LIST` 在创建时加入 Job。恢复主线程之前，读回验证 Job 成员关系和进程令牌的 AppContainer SID、能力数量。无普通子进程回退路径；C# 边界探针不继承 Win32 句柄，Node 检查只继承显式配置的标准 I/O。
- Job 启用 `KILL_ON_JOB_CLOSE`，不允许 breakaway。测试分别让探针根进程正常返回、以及仅终止持有 Job 的启动器；外层测试器对三个已取得句柄的进程等待退出，不靠 PID 消失来判断。
- 仅对新建测试目录设置 ACL：运行时副本只读/可执行，工作区允许修改并设为 Low Integrity，区外对照文件不授 AppContainer 权限。验证工作区读写、区外文件读写拒绝、运行时副本拒写、宿主环境 canary 未继承。
- 启动环境使用白名单。在实测主机上，不传 `LOCALAPPDATA` 时 `CreateProcessW` 返回 203；传入后 Windows 将探针的 `TEMP`/`TMP` 设置在该 AppContainer 配置下。测试验证有效目录，并尝试创建和删除临时文件。
- 无效的 Job 注入必须在启动阶段被拒绝，不能产生探针标记；正常的边界探针返回非零测试码 `23`，用来确认启动器如实传递子进程退出码。整个测试器成功时返回 `0`。

## 本机验证记录

2026-11-21：Windows x64 `26200.9974`、普通用户，.NET SDK `10.0.404`。上述自包含发布命令使用 .NET `10.0.15`，探针退出码为 `0`；此前也用 `-p:RuntimeFrameworkVersion=10.0.14` 成功复跑。项目没有固定运行时补丁版本。

| 项目 | 观察结果 |
| --- | --- |
| 工作区、区外对照、只读运行时、TEMP、环境 | 断言通过，临时目录及 AppContainer 配置清理成功 |
| 回环 TCP、本机非回环 IPv4 TCP | 宿主前后都连通；探针两次均在 3 秒内未连接，监听器未收到探针连接；**未观察到显式拒绝码** |
| 无效 Job、探针退出码 | 无效 Job 在创建进程时被拒；探针退出码 `23` 原样返回 |
| 正常退出和只终止启动器 | 两种情况下探针根进程、子进程、孙进程均退出 |

## 临时 Git worktree 中的真实 Node 检查

完成上面的发布后，在 Windows x64 普通用户会话中装好可信的 Node.js 24 与 Git for Windows，运行：

```powershell
& .\experiments\windows-isolation\bin\Release\net10.0-windows\win-x64\publish\IsolationProbe.exe `
    check-fixture (Get-Command node.exe).Source (Get-Command git.exe).Source
if ($LASTEXITCODE -ne 0) { throw "worktree check fixture failed: $LASTEXITCODE" }
```

外层测试器用 Git 建临时仓库和独立的 detached worktree，禁用项目外 Git 配置和钩子；Git 只在宿主侧运行。隔离侧运行的是复制到只读运行时目录的 Node 和硬编码的检查脚本，工作树只读，只有 `.probe-state` 可写。检查输入可读、修改输入被拒、worktree 的 `.git` 指针可读但指向的区外 `HEAD` 元数据不可读。宿主运行前后确认 HEAD 一致且工作树干净。

启动器利用 `HANDLE_LIST` 只传 EOF stdin 及两个输出管道；Job 句柄不继承。宿主并发接收 stdout/stderr，写入任务工作树之外的临时文件，读回并输出 SHA-256。退出和日志全部确认后，测试器删除测试日志、worktree 和 profile；日志哈希不是 StarHelm 生产报告证据。

在同一台 Windows 主机上用 Node `v24.18.0`、Git `2.56.0.windows.3`、.NET `10.0.15` 复跑：

| 场景 | 观察结果 |
| --- | --- |
| 成功 / 失败 | 检查退出码 `0` / `42` 原样返回，stdout 和 stderr 均落盘并计算 SHA-256 |
| 超时 | 启动器用 Job 终止进程树，报告专用实验退出码 `123`；主进程和子进程的句柄确认退出，输出管道关闭 |
| 外部取消 | 宿主只终止持有 Job 的启动器；主进程和子进程的句柄确认退出，已写出的两路日志可读 |

**工具链限制实测：** 默认的 Node 主脚本路径解析会对 `C:\` 调用 `lstat`，在该 AppContainer 中得到 `EPERM`。固定测试使用 `--preserve-symlinks-main` 运行自己生成的普通文件，不扩大目录 ACL。这不是对任意项目、链接或依赖树的兼容方案。

## StarHelm 完整任务集成测试

仍使用上面发布的 `IsolationProbe.exe`。在仓库根目录显式指定可信的本地发布目录后运行：

```powershell
$env:STARHELM_WINDOWS_TEST_PUBLISH = (Resolve-Path .\experiments\windows-isolation\bin\Release\net10.0-windows\win-x64\publish).Path
npm test
```

不设置该环境变量时，普通测试不会启动原生帮助程序。这个设置只被测试读取，不是 StarHelm 配置项或生产放行开关。测试将帮助程序和 Node 复制到自建临时仓库旁；通过已有 `CheckExecutor` 接口注入测试适配器，工作树、人工审批、SQLite、状态机与报告均使用实际核心代码。Helm 和写入型代理仍为 fake。

- 启动器在收到宿主通过控制管道发出的启动字节前，不授予工作树权限、不启动检查。宿主先在 SQLite 登记启动器 PID 和本次随机的完成 ID；登记失败时不发启动字节；启动前收到 EOF 只生成未启动的取消凭据，未登记的凭据不会被采信。
- 检查只能执行随测试发布的固定脚本。工作树和运行时只读；脚本断言不能写宿主凭据目录，只在 AppContainer 的临时目录创建文件。检查进程继承的 stdin 是 EOF，不是宿主的控制管道。
- 宿主取消时关闭控制管道，不对这个 Job 调用 `taskkill`。启动器独立于 StarHelm 宿主存活，超时或收到控制管道 EOF 时，通过 Job 结束进程并查询活跃进程数。确认归零后，启动器将凭据写入宿主目录，刷新后重命名发布。StarHelm 校验任务 ID、完成 ID、启动器 PID 和归零状态，`.partial` 文件、脚本输出、PID 消失都不能代替凭据。凭据只确认进程退出；只有本次运行完整收集并关闭的日志才计算 SHA-256。
- 真实 Windows 验证包含成功、检查退出 `42`、超时、取消、非白名单参数拒绝和登记失败不启动。只终止 StarHelm 宿主时，启动器仍能发布凭据；恢复拒绝错绑的凭据，接受原凭据后才解除阻塞，仍不重跑任务、不采信未完成日志。只终止启动器时，测试观察到子进程退出，但 StarHelm 无可信凭据，任务保留为 `unverified / PROCESS_UNCONFIRMED`；重启、人工确认、清理和建新任务都不能绕过。

这条集成路径仅支持测试夹具，不是面向操作者的通用 Windows 检查入口。生产接入仍需可信帮助程序的安装/身份策略、真实工具链的只读输入与临时输出策略，以及由独立监督器在启动器异常死亡后出具可恢复的 Job 退出证明。本实验在这种情况下只保证阻塞，不提供生产解锁流程。凭据目录由测试适配器在宿主拥有的一次性布局下新建；凭据校验假定宿主账户与其目录可信，并非对任意 ACL 或同账号写入者的认证。当前生产闸门和两条 Codex 路径均未开启。

这些是单机、固定检查的结果，不等同于通用沙箱验证。未覆盖 `npm test` 工具链、任意 `.git` 元数据读取、重解析点与真实仓库、全面网络边界、主机掉电与生产帮助程序故障恢复；也未验证 Codex 客户端连模型而代理命令禁网的分层方案。正式检查与真实 Codex 继续硬拒绝。接入生产前应单独设计工具链策略、日志证据与 Job 生命周期，不能用固定探针结果为二者放行。

Win32 参考（Microsoft）：[AppContainer 启动](https://learn.microsoft.com/windows/win32/secauthz/implementing-an-appcontainer)、[Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects)、[进程属性](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)。
