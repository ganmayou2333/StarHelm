# 变更记录

本文件按版本记录交付内容、验证结果与仍然开放的边界。它记录事实，不记录计划。

## v0.1.0（候选，2026-11-29）

基线 v0.1 的 issue 批次（#1–#5、#9、#10、#12，以及 Refs #3 的 #16）在这一版汇到一条候选分支上。`main` 未改动；合入、推送、关闭 issue 与生产放行是各自独立的动作。

### 交付内容

| Issue | 交付 |
| --- | --- |
| #1 | 后端与模拟 CLI 统一基线（DeepSeek + Codex 提交归并，作者归属保留） |
| #2 | 可信 Windows 启动路径：独立安装清单、宿主预检、按 profile 的授权台账与租约、安装期拒绝旧记录、只读 ACE 放行 |
| #3 | 任务进程树的三态退出证据（从未启动 / 已确认退出 / 无法确认）；准入、`runTask` 与清理都直接读持久证据；迟到启动排除 |
| #4 | 正式检查经经验证的启动路径执行：配置快照、白名单、日志哈希、检查前后 diff 一致、超时与失败语义 |
| #5 | 真实 Codex 只读拟单与验收：按 codex-cli 0.172.0 校准 JSONL 输出；`codex-readonly` 可绑定启动路径；无效输出与截断补丁判 `unverified` |
| #9 | 只读审阅视图（基线/分支/worktree/逐行 diff/日志哈希/验收意见/漂移提示），`starhelm review` |
| #10 | 从持久事件生成运行图，未发生的步骤单独列出；失败、取消、中断、未验证各自终态；`starhelm graph` |
| #12 | 本地单用户的组织与角色分工视图，角色绑定不授予权限；`starhelm org` |

### 本版新增的收口工作

- #10：`interrupted` 与 `rejected` 也画终态节点（此前只有失败/取消/未验证/成功有）。
- #3/#4：受监督启动的停止请求带原因，收据区分 `disposition=timeout`（`exitCode=123`）与 `disposition=cancelled`（`exitCode=130`），检查超时不再被记成人工取消。停止原因用「先写内容再硬链接发布」的方式原子发布，启动器不会读到半截内容。
- #2：补「受保护目录 + 外来 AppContainer 写 ACE」入库回归（此前仅人工验证）。
- #4：把工具链范围从散文变成回归——ESM 入口实测通过；`node --test` 在本机边界内跑不完，结果是失败关闭而不是静默通过。
- #3 清理：`git worktree remove` 在 Windows 上对「目录句柄尚未释放」的瞬时拒绝有界重试（5 次、200–1000 ms），脏 worktree 等确定性失败不重试、直接报错。此前在连续跑原生专项时观察到 1 次 `WORKTREE_REMOVE_FAILED`（Permission denied）。
- 文档：补上 README 早已引用但仓库里不存在的 `AGENTS.md`、`CONTRIBUTING.md`、`docs/principles.md`，加入 `docs/future.md`；修正 README 里"三个用途均未接入"的过时说法，补正式检查的工具链范围与 codex-readonly 的配置前提。

### 验证

- Windows 11 x64、Node `v24.18.0`、npm `11.16.0`、dotnet `10.0.404`；启动器本机构建并独立安装（`LAUNCHER_SHA256=6433563b…`）。
- 全量：**140 tests / 139 pass / 0 fail / 1 skip**（唯一 skip 是真实 Codex 端到端，需要操作者提供 `CODEX_HOME` 与环境白名单配置）。
- 原生专项：`checks-launch` 7/7、`windows-launcher` 26/26、`launch-receipts` 19/19、`launch-crash` 3/3、`windows-job` 8/8、`job-only-binding` 4/4。
- 对照：新超时回归在修复前的启动器上失败（收据实得 `cancelled`），在修复后通过。

### 已知边界（不是"已通过"）

1. `codex-readonly` 的可用配置是 job-only + Codex 自身 `unelevated` 沙箱，写边界由 Codex 承担（报告标 `agent-sandbox`），需要操作者签收；AppContainer 路线被上游 `openai/codex#45871` 阻断。
2. `codex-write` 未接入，始终 `PERMISSION_UNVERIFIED`。
3. 正式检查的受支持工具链限自包含 CJS/ESM 入口与直接可执行文件；`npm` 包装器、`node --test` 不支持。
4. 进程树退出：宿主终止同时终止启动器时无法写收据，属失败关闭边界；PID 复用端到端未做。
5. 运行中的任务只能由持有实例锁的进程取消。
6. 旧版授权台账已删除又无记录的目录无法被本版发现，只能人工核对。
