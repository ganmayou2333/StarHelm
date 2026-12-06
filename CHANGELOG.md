# 变更记录

本文件按版本记录交付内容、验证结果与仍然开放的边界。它记录事实，不记录计划。

## 未发布（v1.0 M0 地基）

v1.0 的 34 张任务卡于 2026-12-05 定稿，M0 是第一个开工的里程碑。本段记录本轮落地的两张卡。

### 交付内容

| Issue | 交付 |
| --- | --- |
| #48 | 宿主配置与本地鉴权：`~/.starhelm/hub.json` 加载与逐字段校验（非法值按 `CONFIG_INVALID` 拒绝，不做静默纠正）；`hub.token` 首次生成、以 0600 仅当前用户可读、跨重启保留（轮换为显式开关）；HTTP 与 WS 共用 Bearer；无令牌或错误令牌 → `HUB_UNAUTHORIZED`，Host/Origin 非 `127.0.0.1`/`localhost` → `HUB_FORBIDDEN` |
| #49 | SQLite schema 与迁移框架：独立 `schema_version` 表 + 顺序迁移器（幂等、整轮事务、失败不留半成品 schema）；新表 `sessions`、`session_events`（含 `expires_at` 保留期预留位）、`profiles`、`provider_snapshots`；与 v0.1 现有表并存，读路径不变 |

### 本版新增的收口工作

- v1 配置与 v0.1 任务配置分成两套类型与两个文件：`HubConfig` 与 `StarHelmConfig` 不混用，`src/config.ts` 未改动。
- 迁移器的 `schema_version` 用独立表，不复用 v0.1 `meta` 表里的同名 key，避免污染 v0.1 读路径；回归用例显式断言 `meta.schema_version` 仍为 `2`。
- 迁移失败时连 `schema_version` 表一并回滚，不留半成品 schema。
- 令牌轮换是显式开关且默认关闭：重启不会让已连客户端意外失效。
- Host 与 Origin 白名单只放行 `127.0.0.1` 与 `localhost`；无 Origin 的请求不按浏览器来源拒绝。
- 令牌比较走 `timingSafeEqual`，不按字符串直接比对。

### 验证

- Linux 沙箱、Node `v22.19.0`、npm `10.9.3`。`package.json` 声明 `engines.node >= 24`，`npm ci` 仅告警未失败。
- 全量：**160 tests / 113 pass / 2 fail / 45 skip**（约 42s）。相对本轮开工前的同环境基线（140 / 93 / 2 / 45）**新增 20 个用例全部通过，失败数不变**。
- 新增用例：M0-1 10 个、M0-2 10 个，各自独立全绿。
- 2 个 fail 是既有基线项，非本轮引入：`test/recovery.test.ts` 与 `test/rungraph.test.ts` 的「崩溃后确认进程树退出」用例在本环境超时。归因已实测：容器 PID 1 是 Node health server、不 reap 孤儿进程，被 SIGKILL 的 detached sleeper 停在 zombie 态，而 `defaultIsAlive` 用 `process.kill(pid, 0)` 判活、对 zombie 仍返回成功，于是退出确认永不成立。
- 45 个 skip 是 Windows 原生专项（`windows-job`、`windows-launcher` 等），本环境为 Linux，无法运行。

### 已知边界（不是"已通过"）

1. 本轮全部验证在 Linux + Node 22 上完成，**Windows 侧与 Node 24 下均未验证**；`node:sqlite` 在 Node 22 属实验特性，本轮只用了 `DatabaseSync` / `StatementSync` 基础 API。
2. M0 尚未验收：M0-3（HTTP + WS 事件总线）、M0-5（`starhelm hub` 命令与生命周期）、M0-4（空会话墙与静态托管）未开工，宿主还不能真正启动。
3. 令牌轮换开关只实现了行为，尚未接入 `starhelm hub` 的启动路径（该命令属 #52，未开工）。
4. 事件表只提供 `expires_at` 列位，保留期与归档策略尚未实现（路线图要求 M0 留位，实现留到后续）。
5. 迁移器目前只有 1 个版本；后续迁移必须保持版本号连续，否则迁移器会拒绝执行。
6. 两个既有失败仍然开放，属 Linux 容器的进程回收差异；Windows 原生行为需在真实 Windows 主机上确认。
7. `src/hub/` 尚未被 `src/index.ts` 导出：它是独立的 v1 模块入口，待 M0-3 的宿主接线时统一处理。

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
