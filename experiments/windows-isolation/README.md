# Windows 隔离启动原型（仅测试）

这个原型用 **AppContainer 限制资源访问，用 Job Object 管理进程树**。它只启动自己的固定测试探针，不接受仓库任务、检查命令、Codex 或第三方可执行文件，不实现 Node 的 `IsolationEnforcement`，也不生成可用于生产放行的证明文件。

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

- `CreateProcessW` 创建挂起的探针，通过 `SECURITY_CAPABILITIES` 指定新建的 AppContainer（零能力），通过 `JOB_LIST` 在创建时加入 Job。恢复主线程之前，读回验证 Job 成员关系和进程令牌的 AppContainer SID、能力数量。无普通子进程回退路径，不继承 Win32 句柄。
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

这些是单机、固定探针的结果，不等同于通用沙箱验证。尚未覆盖任意工具链、Git worktree 及其元数据、重解析点与其他文件路径、IPv6/DNS/UDP/外部网络、系统代理接口、生产日志与取消恢复，也未验证 Codex 客户端连模型而代理命令禁网的分层方案。正式检查与真实 Codex 继续硬拒绝；不能用该实验的结果同时为二者放行。

Win32 参考（Microsoft）：[AppContainer 启动](https://learn.microsoft.com/windows/win32/secauthz/implementing-an-appcontainer)、[Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects)、[进程属性](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)。
