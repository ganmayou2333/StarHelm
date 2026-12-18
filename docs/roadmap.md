# StarHelm 路线图：v1 里程碑与 v1 之后的方向

> 状态：方案于 2026-12-05 定稿。M0 与 M1 已交付，M2 起未开工。每个里程碑开工前需确认范围；本文不是验收证据。
> 分工：本文写意图、主题与退出条件；GitHub Milestone 记进度。
> 参考物：T3 Code 的「agent 客户端」、CC Switch 的「供应商切换」、Magpie 的「会话面板与成本」、Hermes Agent 的「profile 身份与传话」、Grok Bot 的「常驻与 routines」。

## 1. 一句话

`starhelm hub` 起来之后，你在浏览器里同时开多个编码代理会话（Claude Code、Codex、Gemini CLI、OpenCode、DSH……），每个会话绑定自己的工作区、身份与供应商配置；需要时把一个会话**升级为受控任务**，走任务单 → 人工审批 → 执行 → 独立检查 → 验收 → 证据。

## 2. 定位与边界

- 本机、单用户、常驻宿主 + 浏览器 UI；v1 不做远程、不做云端托管、不做多用户。
- 安全边界仍是核心卖点：新能力先过隔离与证据验收，不提供「关闭沙箱/全权限」开关。

### 永久不做

以下不是 backlog，是决定；改动需要重新评估并由你本人拍板。

- 自动 commit / push / merge。
- 多用户账号、云端托管、插件市场。
- 关闭沙箱或全权限的开关；让界面或 Helm 获得批准权。
- **不支持 macOS**：当前决定。Windows 之外的隔离方案没有实测依据，改动需重新评估隔离方案。

### 与 DSH 的关系（2026-12-05 定）

- **定位**：DSH 是 harness 本体（模型→工具循环 + 会话/任务板/子代理/调度/插件），StarHelm v1 是 harness 外面的中枢。二者不同层。
- **v1 取法**：中枢优先；DSH 作为 M2 的一个原生适配器被管理（#62），并优先验证。
- **v1.1 取法**：用 DSH 的 `plugin_manager` + client plugin 把中枢能力反向嵌进 DSH，**不 fork 上游**，不维护 Electron 分叉。
- **不取法**：解包 `app.asar` 重构建 DSH 当基座——省 M0–M3 的工程量，但赔掉多 harness 与开源分发两个定位。

## 3. 与 v0.1 的关系

保留并复用已验收的 core：任务状态机、SQLite 持久化、worktree 管理、权限闸门与证据链、只读审阅视图。v1 新增：宿主层（`src/hub/`）、Web UI（`web/`）、会话模型、harness 适配器、身份层。`starhelm` CLI 保留为宿主 API 的客户端，兼容 v0.1 的任务数据。

## 4. 已定决策

| 维度 | 结论 |
| --- | --- |
| 主轴 | 会话为中心；任务单/审批/检查/验收/证据 = 会话可升级的「受控模式」 |
| 形态 | 本地常驻宿主（HTTP + WS）+ 浏览器 Web UI；v1 只本机 |
| 发布 | `npm i -g starhelm` → `starhelm hub` 启宿主并开浏览器 |
| 品牌 | 沿用 StarHelm，v1.0.0 |
| 结构 | 单包：`src/hub/`（宿主/API/WS/适配器）+ `web/`（Vite + React）；根包没有必需的运行时依赖 |
| 许可证 | Apache-2.0，版权人 ganmayou2333（#101 已落地） |
| Harness | Claude Code / Codex / Gemini CLI / OpenCode / DSH 及更多 |
| 协议 | ACP 优先（claude-code-acp、codex-acp、gemini、opencode 适配器），原生 CLI 兜底；用户可 JSON + 表单自定义 harness |
| 工作区 | 默认每会话独立 git worktree，可切普通目录；并发默认 8、可配，空闲保活 + worktree 自动回收 |
| 权限 | 默认 worktree 内可写、**agent 执行的命令禁网**（模型 API 通道保持）；权限请求由中枢按一次性放行自动处理，中心只展示 |
| 身份 | v1 只做身份（profile：人格/技能/记忆）+ 显式消息；身份视图与原 org 视图合并为同一份数据 |
| profile 存储 | `~/.starhelm/profiles/<id>/`（`SOUL.md` + `config.yaml` + `memory/` + `skills/`），SQLite 存索引与绑定 |
| 消息 | 显式寻址、默认关闭、按身份开启、全部落库可审阅 |
| 记忆 | v1：人格文件 + 手动记忆笔记；自动提炼留 v1.1 |
| 供应商 | 只读 `~/.cc-switch/cc-switch.db` 展示当前 provider/账号；可选调 `cc-switch` CLI 切换，失败降级为提示 |
| 成本 | 只读统计 token 与估算成本，不拦截流量；自建 gateway 留 v1.1 |
| 持久化 | SQLite 元数据 + 事件流落盘、可重放 |
| 界面 | Sessions 首页 + 权限请求 + 额度与用量；Workspaces / Providers / Tasks / Settings 仍是占位 |
| 验收 | 一条真实闭环，在临时仓库 + 临时数据目录里跑，不碰真实仓库与额度 |

## 5. 架构

```
starhelm hub
├─ src/hub/
│  ├─ server.ts      HTTP + WS（localhost、令牌鉴权、静态资源）
│  ├─ api.ts         会话 CRUD、事件回放、工作区、启动/提示/停止、退出证据、
│  │                 权限请求中心、额度与用量看板
│  ├─ store.ts       SQLite：sessions / session_events / session_exit_evidence
│  ├─ migrations.ts  schema 版本与顺序迁移
│  ├─ session-runtime.ts 会话运行时：拉起 harness、发提示、停止，写退出证据
│  ├─ event-model.ts 统一事件模型：各 harness 的事件名归一到七种 kind
│  ├─ events.ts      事件总线：按会话连续发号、落库失败降级、回放
│  ├─ permissions.ts 权限请求的读取与展示结构（只展示，不裁决）
│  ├─ usage-quota.ts 额度与用量的汇总口径
│  ├─ local-records.ts 读本机 Claude Code 的会话记录
│  ├─ workspace.ts   会话工作区：worktree 或普通目录
│  ├─ auth.ts        本机令牌与 Host/Origin 白名单
│  ├─ config.ts      hub 配置加载与校验
│  ├─ lifecycle.ts   单实例锁、端口探测与回退、优雅退出
│  ├─ static.ts      静态托管与 SPA fallback
│  ├─ ws.ts          手写 WebSocket
│  └─ adapters/
│     ├─ types.ts    适配器契约：start / prompt / cancel / stop + 能力声明
│     ├─ acp/        ACP 客户端（JSON-RPC over stdio）
│     └─ claude-code/  Claude Code 适配器：能力与登录探测、脱敏、终端、工作区
│  ├─ （计划）profiles/  身份文件与绑定        ← M3
│  ├─ （计划）providers/ 只读 cc-switch 集成  ← M4
│  └─ （计划）tasks/     升级为受控任务        ← M5
└─ web/              Vite + React：Sessions / 权限请求 / 额度与用量 / 会话详情
```

统一事件模型（各适配器归一到此）：`session.created`、`session.update`（消息/工具调用/计划）、`permission.requested`、`turn.finished`、`quota.update`、`session.exited`、`error`。事件追加写入，UI 断线后从游标重放；中枢不认识的事件进 `raw` 桶而不是丢掉。

## 6. 里程碑

每个里程碑单独验收；未验收不进下一个。`npm test` 全绿是所有里程碑的底线。

### M0 地基 —— 已交付（v0.2.0）

跟踪 Issue：[#41](https://github.com/ganmayou2333/StarHelm/issues/41)

- **交付**：`src/hub/` 骨架（配置、SQLite schema 迁移、HTTP + WS、静态托管、事件总线）、会话 CRUD API、`starhelm hub` 启动、localhost 令牌鉴权、旧任务数据兼容迁移。
- **验收**：`starhelm hub` 起服务；浏览器打开空会话墙；旧库可读；`npm test` 全绿。
- **退出条件**：宿主起得来、鉴权拦得住、旧库读得动，且常规测试不比开工前更差。
- **你本人必须参与的环节**：确认旧库兼容结论；确认「空会话墙」的空态就是交付前的目标形态。

### M1 单 harness（Claude Code over ACP）—— 已交付

跟踪 Issue：[#42](https://github.com/ganmayou2333/StarHelm/issues/42)

- **交付**：ACP 客户端（JSON-RPC over stdio）+ Claude Code 适配器；会话生命周期；事件落库与回放；worktree 创建与切换目录；会话墙 + 会话详情（事件流、停止、删除）。
- **验收**：临时仓库里开一个真实 Claude Code 会话，完成一次改文件；事件完整落库、可回放、可停止。
- **退出条件**：真实会话改出文件、事件可回放、停止后进程树退出可确认、失败与退出显示原因——四条都要有实跑证据。
- **你本人必须参与的环节**：在真实机器上用真实 Claude Code 账号跑一遍闭环，确认凭据脱敏与工作区边界符合预期；确认退出未确认时的闸门行为可接受。

### M2 多 harness 与自定义 —— 未开工

跟踪 Issue：[#43](https://github.com/ganmayou2333/StarHelm/issues/43)

- **交付**：Codex / Gemini CLI / OpenCode 适配器（ACP 或原生）、DSH 原生适配器、原生 CLI 兜底通道、JSON + 表单自定义 harness、能力探测（版本/登录状态）。
- **DSH 优先**：DSH 原生适配器（#62）优先验证；DSH 同时是 v1.1 插件反嵌入的候选，只走插件 API，不 fork。
- **验收**：五个 harness 各开一个会话（可用只读任务或 fake 模型），事件模型一致。
- **退出条件**：每加一个 harness，事件模型就多一条实测过的归一路径；不一致的差异要落在适配器里，不许漏到中枢。
- **你本人必须参与的环节**：逐个 harness 提供可用账号与登录态，确认各自的事件命名与能力声明。

### M3 身份与消息 —— 未开工

跟踪 Issue：[#44](https://github.com/ganmayou2333/StarHelm/issues/44)

- **交付**：`~/.starhelm/profiles/<id>/` 结构、profile CRUD、会话绑定 profile、org 视图改为 profile 视图、显式消息（默认关闭、按身份开启、全落库、UI 可审阅）。
- **验收**：两个 profile 的会话之间传一条消息并落库可见；默认状态下消息被拒绝。
- **退出条件**：身份文件可校验、会话可绑定、消息可审阅；默认关闭必须是关的。
- **你本人必须参与的环节**：定人格文件的字段与写法；确认跨身份传话的默认边界。

### M4 provider 与成本 —— 未开工

跟踪 Issue：[#45](https://github.com/ganmayou2333/StarHelm/issues/45)

- **交付**：只读 cc-switch db（schema 探测 + 降级）、Providers 页、可选调用 `cc-switch` CLI 切换、会话绑定 provider（新建生效）、成本面板（token/估算成本）。
- **验收**：切换后新会话使用新 provider；读不到 db 不阻塞会话；成本数字与事件一致。
- **退出条件**：读不到供应商信息时降级成「显示未知」，不得影响会话启动；成本数字要能追回到事件。
- **你本人必须参与的环节**：确认 cc-switch 的账号口径与供应商切换的授权边界。

### M5 受控任务升级、审阅与 v1 验收 —— 未开工

跟踪 Issue：[#46](https://github.com/ganmayou2333/StarHelm/issues/46)

- **交付**：会话升级为受控任务（复用当前 worktree/分支、任务单快照、审批、检查、验收、证据）、Tasks 页审阅（diff / 日志 / 证据）、v1 真实闭环脚本、npm 包与 README。
- **验收**：一条真实闭环——ACP 会话 → worktree → 审阅 diff → 切换 profile → 升级为受控任务跑完审批/检查/验收。
- **退出条件**：闭环在临时仓库与临时数据目录里跑通，不碰真实仓库与真实额度。
- **你本人必须参与的环节**：确认 npm 包的发布方式与版本；确认公开前的历史审查结论。

### 宿主增强卡（已建卡，未开工）

| 卡 | 标题 | Issue |
| --- | --- | --- |
| 提醒 | 等待处理时的提醒 | [#97](https://github.com/ganmayou2333/StarHelm/issues/97) |
| 发现 | 本机已有会话发现与跳回 | [#98](https://github.com/ganmayou2333/StarHelm/issues/98) |
| 工作台 | 桌面悬浮工作台（常驻置顶小窗） | [#100](https://github.com/ganmayou2333/StarHelm/issues/100) |

## 7. v1.1 及之后的 backlog

- 自建 gateway：统一入口、路由到官方/中转站、计费口径。
- 远程访问（鉴权/配对/推送）与外部消息通道（Telegram/Discord 等）。
- 常驻后台会话 + routines（cron/interval）；无人值守必须受超时/配额/审批闸门。
- MCP 连接器（用户配置，不做连接器商店与 OAuth）。
- 共享房间/群聊协作、Kanban 编排、MoA 合议、后台记忆提炼。
- DSH 插件反嵌入：用 `plugin_manager` + client plugin 把中枢能力嵌进 DSH，不 fork 上游。
- **已落地**：许可证与 LICENSE 文件（#101，Apache-2.0）。**仍未完成**：Linux 支持与隔离启动方案（#33）、稳定接口与公开仓库（#37 剩余项）。

## 8. v1 之后的四个方向

以下是 v0 之后仍然有效的候选方向，不是 v1 验收项，也不承诺实现顺序或发布时间。v1 仍以本机单用户的会话闭环为目标；不为这些方向提前引入桌面框架、插件运行时或多用户系统。

### 8.1 插件与扩展

让 StarHelm 在不修改编排核心的情况下接入新的能力。优先验证的扩展点是**执行代理适配器**，例如在已接的 Claude Code 之外接入别的 harness；后续再考虑检查器、报告导出器和工作流模板。

- 后续定义版本化接口，以及插件如何声明自己需要的能力和权限。插件的安装、启用和权限变更由用户明确操作。
- 插件不能自行授予写权限、跳过审批，或自行推送和合入。涉及执行命令、访问文件或联网的能力，需要先验证隔离与权限边界。
- 首版扩展可由项目维护者提供，不把第三方插件市场或任意代码加载作为前提。

### 8.2 Git 与任务可视化

提供审阅界面，把任务记录和 Git 证据放在同一个视图，而不是做一个通用 Git 客户端。

- **Git 视图**：查看基线提交、任务分支、worktree 路径、文件变更与逐行 diff；关联对应的检查结果、日志和 Helm 验收意见。
- **任务视图**：查看当前阶段、待审批事项、失败或未验证的原因；标明展示的是哪一份改动，以及当前工作区是否已与该证据不一致。
- 先做只读审阅，不把自动提交、推送或合入当成可视化能力的一部分。

### 8.3 Agent 工作流程图

把一次任务实际走过的流程画出来，例如：`Helm 拟单 → 人工确认 → Codex 执行 → 独立检查 → Helm 验收 → 人工审阅`。节点可打开任务单、日志、检查及结果；失败、取消、中断和未验证都展示为明确状态。

先做基于真实任务事件的**运行图**，不根据模型的叙述补画没有发生的步骤。以后如果支持多任务依赖和多 Agent 并行，再增加**计划图**和模板编辑。计划分支和实际运行轨迹分开显示，避免把「计划执行」误认成「已经执行」。

### 8.4 公司式组织架构

为 Agent 增加组织视图，让你能看到「谁负责、谁执行、谁验收」，而不只是维护一份 Agent 列表。

- **组织图**回答「谁对这类任务负责」；**工作流程图**回答「这一单实际怎么跑」。角色可以关联可接任务类型、可选代理、审批要求和交付责任。
- 先做单用户本地的虚拟组织和角色分工，不等同于真实团队账号、企业权限或多租户。组织角色也不是安全权限：实际执行仍受 StarHelm 的审批和运行限制约束。

### 8.5 推进顺序

先把 v1 跑通。之后可以并行验证两条线：一条用已有任务记录做只读 Git 审阅和 Agent 运行图；另一条接入第二个执行代理，验证插件接口是否有用。等出现真实的跨角色派工需求，再设计公司式组织和可编辑工作流。

## 9. 风险

1. **ACP 是第三方桥**：Claude/Codex 的 ACP 适配器由 Zed 生态维护，版本漂移要跟；原生 CLI 兜底必要，但长期是两套事件模型的维护成本。
2. **cc-switch schema 耦合**：`cc-switch.db` 版本变化时必须降级为「读不到就显示未知」，不得影响会话启动。
3. **无人值守与审批闸门**：v1 不做常驻，但 routines 一旦引入，必须先固化「超时/配额/无人在场时卡在审批，不自动放行」。
4. **事件流磁盘增长**：需要保留期与归档策略（M0 就要预留字段）。
5. **多 harness 的校准面**：v1 用只读任务或 fake 模型验证事件模型一致，不承诺生产放行；生产放行仍按用途逐个验证。

## 10. 参考

- [T3 Code](https://github.com/pingdotgg/t3code)：agent 客户端、workspace、workflows、远程。
- [CC Switch](https://ccswitch.co/zh/docs/faq-config-files.html)：多供应商配置切换与 `cc-switch.db`。
- [Magpie](https://github.com/yetone/magpie)：provider 网关与会话/成本面板。
- [Hermes Agent](https://hermesagents.net)：profile 身份、传话、Kanban 编排。
- [Grok Bot](https://x.ai/bot/guides/grok-bot-for-engineering)：常驻个人 agent、routines、连接器、共享房间。

## 11. 任务卡索引

父 issue：M0–M5 各对应一个总跟踪 Issue（#41–#46，见第 6 节）。下表 34 张卡均已建在 GitHub，标签 `enhancement`。

| 卡 | 标题 | Issue | 状态 |
| --- | --- | --- | --- |
| M0-1 | 宿主配置与本地鉴权 | #48 | 已交付 |
| M0-2 | SQLite schema 与迁移框架 | #49 | 已交付 |
| M0-3 | HTTP API 与 WS 事件总线 | #50 | 已交付 |
| M0-4 | 空会话墙与静态托管 | #51 | 已交付 |
| M0-5 | `starhelm hub` 命令与生命周期 | #52 | 已交付 |
| M1-1 | ACP 客户端（握手/会话/提示/取消） | #53 | 已交付 |
| M1-2 | 事件归一与落库 | #54 | 已交付 |
| M1-3 | Claude Code 适配器与能力探测 | #55 | 已交付 |
| M1-4 | 会话 worktree 与目录切换 | #56 | 已交付 |
| M1-5 | 会话详情 UI（事件流/停止/删除） | #57 | 已交付 |
| M1-6 | 停止与退出证据 | #58 | 已交付 |
| M2-1 | Codex 适配器 | #59 | 未开工 |
| M2-2 | Gemini CLI 适配器 | #60 | 未开工 |
| M2-3 | OpenCode 适配器 | #61 | 未开工 |
| M2-4 | DSH 原生适配器（优先验证） | #62 | 未开工 |
| M2-5 | 原生 CLI 兜底与自定义 agent | #63 | 未开工 |
| M2-6 | 能力探测与失败隔离 | #64 | 未开工 |
| M3-1 | profile 目录与校验器 | #65 | 未开工 |
| M3-2 | profile CRUD API 与 UI | #66 | 未开工 |
| M3-3 | 会话绑定 profile 与人格注入 | #67 | 未开工 |
| M3-4 | org 视图合并为 profile | #68 | 未开工 |
| M3-5 | 传话通道（工具注入） | #74 | 未开工 |
| M3-6 | 传话权限与审阅 UI | #75 | 未开工 |
| M4-1 | ccswitch 只读适配与降级 | #76 | 未开工 |
| M4-2 | Providers 页与诊断 | #69 | 未开工 |
| M4-3 | 可选 CLI 切换 | #77 | 未开工 |
| M4-4 | 会话绑定 provider | #78 | 未开工 |
| M4-5 | 成本采集与面板 | #79 | 未开工 |
| M5-1 | 升级 API 与任务单快照 | #70 | 未开工 |
| M5-2 | 会话→任务状态机桥接 | #71 | 未开工 |
| M5-3 | 检查与验收接入 | #80 | 未开工 |
| M5-4 | Tasks 审阅页 | #72 | 未开工 |
| M5-5 | v1 闭环验收脚本 | #81 | 未开工 |
| M5-6 | npm 打包与 README | #73 | 未开工 |

已交付的追加卡与修复：

| 卡 | 内容 | Issue |
| --- | --- | --- |
| 权限请求中心 | 集中展示所有会话的权限请求，只展示不裁决 | [#95](https://github.com/ganmayou2333/StarHelm/issues/95) |
| 额度与用量看板 | 只读看板，两条口径不相加，读不到显示「无法获取」 | [#96](https://github.com/ganmayou2333/StarHelm/issues/96) |
| 许可证 | Apache-2.0 与根目录 LICENSE | [#101](https://github.com/ganmayou2333/StarHelm/issues/101) |
| 修复 | 启动期停止的生命周期、退出证据与闸门语义（PR #92–#94） | [#57](https://github.com/ganmayou2333/StarHelm/issues/57)、[#58](https://github.com/ganmayou2333/StarHelm/issues/58) |

开工顺序：M0-1 → M0-2 → M0-3 → M0-5 → M0-4（先打通宿主与 API，再接 UI），之后按里程碑推进；M1-4 与 M1-1 可并行。M2 起按第 6 节的顺序推进，每张卡单独验收。
