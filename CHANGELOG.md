# 变更记录

本文件按版本记录交付内容、验证结果与仍然开放的边界。它记录事实，不记录计划。

## 未发布

本段记录 v0.2.0 之后的 34 个提交（`v0.2.0..origin/main`）。`package.json` 的版本号仍是 `0.2.0`，本段没有发布新版本。

### 交付内容

| Issue | 交付 |
| --- | --- |
| #53 | ACP 客户端：JSON-RPC over stdio 的握手、会话、提示与取消（`src/hub/adapters/acp/client.ts`）。 |
| #54 | 统一事件模型与事件落库：七种 kind 的归一与 ACP 源名映射，未知事件进 `raw` 桶不丢弃；按会话连续发号；落库失败重试后降级、事件留在内存流并由后台补写；HTTP 与 WebSocket 共用一条总线，回放不重不漏（`src/hub/event-model.ts`、`src/hub/events.ts`）。 |
| #55 | Claude Code 适配器与能力探测：经 `claude-agent-acp` 桥启动，能力声明分「桥接宣布的」与「中枢应答的」两半；登录状态探测区分未登录与探测不到；日志与事件统一脱敏；工作目录按真实路径判定边界；终端默认关闭、开启后逐条批准（`src/hub/adapters/claude-code/`）。 |
| #56 | 会话 worktree 与目录切换：每个会话默认一个独立 worktree，也可指定普通目录；删除会话时工作树的去向由请求说明，含未提交改动的 worktree 拒绝删除（`src/hub/workspace.ts`）。 |
| #57 | 会话详情 UI：事件流实时渲染、停止与删除、打开工作区；提示先落进事件流再发出；停止只发生一次（`src/hub/session-runtime.ts`、`web/src/views/session-detail.tsx`）。 |
| #58 | 停止与退出证据：两段停止（优雅取消 → 超时升级终止）、进程树退出确认、退出证据落库；退出未确认时挡住新建会话，直到人标记为已处理（`src/hub/session-runtime.ts`、`src/hub/store.ts`）。 |
| #92 | 修掉 #57 的四个缺陷：启动期停止不再留下停不掉、也删不掉的僵尸会话；迟到的 harness 退出不再写出第二条 `session.exited`；工作区面板初值跟随实际工作区；`/start` 启动失败返回可读错误而非 HTTP 500。 |
| #93 | 修掉 #58 与 #55 的六个缺陷：删除会话不再带走未确认的退出证据（否则中枢被永久锁死）；退出「已确认」不再被夸大；权限自动放行不再落到持久授权；数组式凭据补遮；过期 PID 不再发 taskkill；桥接自行崩溃也写证据并设闸门。 |
| #94 | 闸门与事件流分开：删除会话不解除未确认退出的闸门，解除只有「退出被确认」与「人明确标记已处理」两条路；桥接已起而鉴权失败时同样写证据设闸门；一轮失败不再杀死中枢进程；多会话事件流不再串台。 |
| #95 | 权限请求中心：集中展示所有会话的权限请求，可按会话筛选。**只展示，不拦截**——请求仍由中枢按一次性放行自动处理，没有人工批准或拒绝入口；中心与会话详情页读同一条记录、同一份已脱敏的事件体（`src/hub/permissions.ts`、`/api/permissions`、`/permissions`）。 |
| #96 | 额度与用量看板：只读，分「中枢会话用量」与「本机记录」两行且不相加；额度与重置时间取自执行代理自己的登录态（ACP `quota/status`）；读不到的计数是 `null`，界面显示「无法获取」而不是 0（`src/hub/usage-quota.ts`、`src/hub/local-records.ts`、`/api/usage-quota`、`/usage`）。 |
| #101 | 许可证：采用 Apache-2.0，新增根目录 `LICENSE`（版权行 `Copyright 2026 ganmayou2333`），根 `package.json` 增加 `"license": "Apache-2.0"`。 |
| — | 文档：`docs/roadmap-v1.md` 改名为 `docs/roadmap.md`，`docs/future.md` 删除并把仍然有效的四个方向并入新路线图；README、CHANGELOG、术语表、贡献指南与行动准则同步更新。 |

### 验证

- 每个 PR 的验证结果记在对应 PR 正文里；本段只汇总范围。
- M1 的四条验收有实跑证据：真实 Claude Code 会话改出文件、事件落库可回放、停止后进程树确认退出、失败与退出显示原因。浏览器第二轮实跑的 8 项重点全部通过。
- 本次文档 PR 未跑 `npm test`：改动只涉及 Markdown，没有代码路径变化。

### 已知边界（不是「已通过」）

1. 宿主只接 Claude Code 一个 harness；M2 的多 harness、M3 的身份与传话、M4 的供应商与成本、M5 的受控任务升级都还没开工。
2. 权限请求中心只展示、不裁决：权限请求仍自动放行，没有人工批准或拒绝入口。
3. 额度与用量看板只读：成本估算与成本面板仍在 #79，不在本段范围内。
4. 看板读不到额度时显示「无法获取」，不是 0；本机记录与中枢会话不是同一个 id，两行不相加。
5. 退出证据未确认时挡住新建会话，需要人手动标记为已处理才能抬起闸门。
6. 根包没有必需的运行时依赖；唯一一条运行期依赖 `@agentclientprotocol/claude-agent-acp`（Apache-2.0）是可选依赖，`--omit=optional` 时回落到 `npx` 拉固定版本。

## v0.2.0（2026-12-10）

v1.0 的 34 张任务卡于 2026-12-05 定稿，M0 是第一个开工的里程碑。本版记录已落地的五张卡：#48、#49、#50、#51、#52——M0 的任务卡到此全部交付，并以标签 `v0.2.0` 发布。

版本说明：v0.1.0 始终未打标签，因此没有 v0.1.0 的发布记录；本周交付的是新功能（M0 地基），按语义化版本升到 0.2.0。

### 交付内容

| Issue | 交付 |
| --- | --- |
| #48 | 宿主配置与本地鉴权：`~/.starhelm/hub.json` 加载与逐字段校验（非法值按 `CONFIG_INVALID` 拒绝，不做静默纠正）；`hub.token` 首次生成、以 0600 仅当前用户可读、跨重启保留（轮换为显式开关）；HTTP 与 WS 共用 Bearer；无令牌或错误令牌 → `HUB_UNAUTHORIZED`，Host/Origin 非 `127.0.0.1`/`localhost` → `HUB_FORBIDDEN` |
| #49 | SQLite schema 与迁移框架：独立 `schema_version` 表 + 顺序迁移器（幂等、整轮事务、失败不留半成品 schema）；新表 `sessions`、`session_events`（含 `expires_at` 保留位预留）、`profiles`、`provider_snapshots`；与 v0.1 现有表并存，读路径不变 |
| #50 | HTTP API 与 WS 事件总线：`src/hub/api.ts` 提供会话 CRUD 与 `/api/health`（健康检查不需要令牌，其余端点都要 Bearer），错误体统一为 `{code,message,details}`；`src/hub/server.ts` 基于 `node:http`，只监听 `127.0.0.1`；`src/hub/events.ts` 的事件总线以数据库分配的序号为准，订阅者带游标重连可无丢失无重复续传；`src/hub/ws.ts` 手写 WebSocket（SHA-1 握手、帧编解码、掩码、游标续传），浏览器走 `?token=` 查询参数、非浏览器走 `Authorization: Bearer`，并校验 Origin 白名单 |
| #51 | 空会话墙与静态托管：宿主侧新增 `src/hub/static.ts`（静态根目录解析、路径穿越防护、Content-Type 映射、SPA fallback、`index.html` 不缓存而带 hash 的产物长缓存、产物缺失时 503 + 明确提示），`src/hub/server.ts` 改为「`/api/*` 归 API、其余归静态托管」；前端是自包含的 `web/` 子包（Vite + React，直接依赖锁精确版本），提供 Sessions 首页空态、「新建会话」按钮（M1 前禁用并说明）、左侧导航占位（Workspaces / Providers / Tasks / Settings）与 401 令牌引导，构建产物 `web/dist` 入库 |
| #52 | `starhelm hub` 命令与宿主生命周期：`src/hub/lifecycle.ts` 负责单实例锁（复用 v0.1 的 `InstanceLock` 机制，锁文件名单列为 `hub.lock`）、端口探测与随机端口回退、SIGINT/SIGTERM 优雅退出（销毁升级后的 WS socket → 关闭 SQLite → 记录关闭时间 → 释放锁）、打印可点击 URL（令牌脱敏，只露首 4 位与末 4 位）；`src/hub/cli.ts` 提供 `starhelm hub [--port] [--no-open] [--data-dir]`，配置取自 `~/.starhelm/hub.json` 且命令行可覆盖；`src/cli.ts` 接入 hub 子命令；`package.json` 增加 `bin` 入口 |

### 本版新增的收口工作

- v1 配置与 v0.1 任务配置分成两套类型与两个文件：`HubConfig` 与 `StarHelmConfig` 不混用，`src/config.ts` 未改动。
- 迁移器的 `schema_version` 用独立表，不复用 v0.1 `meta` 表里的同名 key，避免污染 v0.1 读路径；回归用例显式断言 `meta.schema_version` 仍为 `2`。
- 迁移失败时连 `schema_version` 表一并回滚，不留半成品 schema。
- 令牌轮换是显式开关且默认关闭：重启不会让已连客户端意外失效。
- Host 与 Origin 白名单只放行 `127.0.0.1` 与 `localhost`；无 Origin 的请求不按浏览器来源拒绝。
- 令牌比较走 `timingSafeEqual`，不按字符串直接比对。
- #50 的真 bug：WebSocket 升级后的 socket 被移交给连接方后不再由 http server 跟踪，`server.close()` 会一直等、`closeAllConnections()` 也管不到它，宿主关闭后进程永远不退出。宿主改为自维护升级后 socket 清单，关闭时逐个 `destroy()`——这正是 #52「Ctrl+C 后无残留进程」的成败点。
- #52 的单实例锁复用 v0.1 的 `InstanceLock`，busy 与 stale 的判定与 v0.1 完全一致，不另造语义；只把锁文件名单列为 `hub.lock`，避免与 v0.1 任务锁 `starhelm.lock` 抢同一个文件。
- #52 的端口回退有两条路径：先探测（用户拿到明确提示），绑定时若仍遇到 `EADDRINUSE` 再退到随机端口——探测与绑定不是一步原子操作。
- #52 的停止路径必须走得完：数据目录被外部删掉时，写关闭记录失败只记提示，不阻断停服、释放锁与唤醒等待者。
- #52 把令牌轮换开关接到了启动路径：`startHubHost` 按 `config.rotateToken` 构造 `HubAuth`，轮换不再只是空实现。
- #52 的令牌永不明文进终端：只打印首 4 位与末 4 位，完整令牌留在 `~/.starhelm/hub.token`。
- #52 的浏览器打开逻辑是注入的，测试全程不打开真实浏览器；`--no-open` 可显式关闭。
- #51 的静态托管用**原始请求目标**而不是 `new URL()` 解析出的路径：URL 解析器会把 `%2e%2e` 直接规整掉，穿越请求会伪装成一条无害路径而进不了拒绝逻辑。
- #51 的 `/api/` 与静态托管严格分开：API 下的未知路径仍是 API 的 404 JSON，不会被 SPA fallback 吞成 HTML。
- #51 的外壳（导航、Sessions 标题、空会话墙）从首帧就渲染，令牌只管数据：401 时是把令牌引导叠在墙上面，而不是拿墙换掉——这样「打开即见空会话墙」是字面成立的。
- #51 的前端是自包含子包：根 `package.json` 未新增任何依赖，`npm ci` 与 `npm test` 不依赖前端工具链；`npm run build:web` 单独构建。
- #51 的构建产物入库，因此宿主克隆即可用、渲染验收不必联网；代价是源码与产物可能脱节，靠「改前端必须重新构建并提交产物」这条纪律兜。
- #51 的渲染验收用无头 Chromium（`--headless=new --dump-dom`）执行，浏览器不存在时该用例按仓库既有惯例跳过并报「未验证」；全程不打开 GUI 浏览器、不访问外网。

### 验证

- Linux 沙箱、Node `v22.19.0`、npm `10.9.3`。`package.json` 声明 `engines.node >= 24`，`npm ci` 仅告警未失败。
- 全量（#51 收口时）：**180 tests / 133 pass / 2 fail / 45 skip**（测试本身约 49s）。相对本轮开工前的同环境基线（173 / 126 / 2 / 45）**新增 7 个用例全部通过，失败数不变**；相对 M0 开工时的基线（140 / 93 / 2 / 45），M0 至今新增 40 个用例且全部通过。
- 新增用例：M0-1 10 个、M0-2 10 个、M0-3 9 个、M0-4 7 个、M0-5 4 个，各自独立全绿。
- #51 新增 7 个用例（静态托管 5 + 渲染 2），独立全绿：静态文件与 Content-Type、未知路径回退应用文档、`/api/unknown` 仍是 404 JSON、路径穿越（`..` / `%2e%2e` / 反斜杠 / 盘符）被拒、产物缺失时 503 + 提示；渲染用例用无头 Chromium 断言空会话墙、导航占位、禁用按钮与令牌引导都在，深链 `/sessions/abc` 渲染同一个应用。
- #52 的 4 个用例独立全绿：第二个实例被拒（`HUB_ALREADY_RUNNING`，报错里带占用者的 PID）、端口被占回退且打印的 URL 与实际端口一致、停止后端口与锁都交还、**真实 Ctrl+C**（拉起 `dist/src/cli.js hub` 子进程并发出真 SIGINT）后子进程以 0 退出、端口可再绑定、锁文件消失、`hub.shutdown.json` 落盘。
- 手工冒烟：`starhelm hub --port 0 --no-open` 打印 `http://127.0.0.1:37805` 与脱敏令牌链接，Ctrl+C 后打印「已停止（SIGINT）：端口 37805 已释放。关闭时间：…」。
- 2 个 fail 是既有基线项，非本轮引入：`test/recovery.test.ts` 与 `test/rungraph.test.ts` 的「崩溃后确认进程树退出」用例在本环境超时。归因已实测：容器 PID 1 是 Node health server、不 reap 孤儿进程，被 SIGKILL 的 detached sleeper 停在 zombie 态，而 `defaultIsAlive` 用 `process.kill(pid, 0)` 判活、对 zombie 仍返回成功，于是退出确认永不成立。
- 45 个 skip 是 Windows 原生专项（`windows-job`、`windows-launcher` 等），本环境为 Linux，无法运行。

### 已知边界（不是"已通过"）

1. 本轮全部验证在 Linux + Node 22 上完成，**Windows 侧与 Node 24 下均未验证**；`node:sqlite` 在 Node 22 属实验特性，本轮只用了 `DatabaseSync` / `StatementSync` 基础 API。
2. **M0 的任务卡全部交付，但 M0 的验收尚未做**：路线图写的 M0 验收是「`starhelm hub` 起服务；浏览器打开空会话墙；旧库可读；`npm test` 全绿」。前两条本轮有证据（真实起服务 + 无头 Chromium 渲染断言）；「旧库可读」由 #49 的回归覆盖（v0.1 的表与 `meta.schema_version` 不受影响）；「`npm test` 全绿」在本容器做不到（2 个既有失败是容器 zombie 差异），这一条要留到人工验收时统一处理。
3. 令牌的位置固定在 hub home（`~/.starhelm/hub.token`），`--data-dir` 只改数据库与锁的位置，改不了令牌的位置。
4. 浏览器自动打开在本环境未验证（沙箱内无浏览器）：默认按平台调用 `open` / `cmd /c start` / `xdg-open`，打不开只记提示、不影响宿主运行。渲染验收用的是无头 Chromium，与「打开 GUI 浏览器」是两回事。
5. 前端产物入库带来陈旧风险：改了 `web/src` 而没有重新 `npm run build:web` 并提交产物，宿主服务的就是旧页面。
6. `web/package-lock.json` 未入库（上万行机器生成内容会冲垮单卡行数预算），改用精确版本锁定直接依赖；**传递依赖未锁定**，重建结果可能随上游漂移。
7. 渲染验收依赖本机有 Chromium：没有浏览器的机器上该用例会被跳过并报「未验证」，此时「打开即见空会话墙」只剩 HTTP 层面的证据。
8. 事件表只提供 `expires_at` 列位，保留期与归档策略尚未实现（路线图要求 M0 留位，实现留到后续）。
9. 迁移器目前只有 1 个版本；后续迁移必须保持版本号连续，否则迁移器会拒绝执行。
10. 两个既有失败仍然开放，属 Linux 容器的进程回收差异；Windows 原生行为需在真实 Windows 主机上确认。
11. `src/hub/` 由自己的 `src/hub/index.ts` 导出；`src/index.ts` 保持为 v0.1 入口，本轮未改动。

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
