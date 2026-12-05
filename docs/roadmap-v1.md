# StarHelm v1 路线图：本机编码代理管理中枢

> 状态：方案（2026-12-05 定稿，未开工）。每个里程碑开工前需确认范围；本文不是验收证据。
> 参考物：T3 Code 的「agent 客户端」、CC Switch 的「供应商切换」、Magpie 的「会话面板与成本」、Hermes Agent 的「profile 身份与传话」、Grok Bot 的「常驻与 routines」。

## 1. 一句话

`starhelm hub` 起来之后，你在浏览器里同时开多个编码代理会话（Claude Code、Codex、Gemini CLI、OpenCode、DSH……），每个会话绑定自己的工作区、身份与供应商配置；需要时把一个会话**升级为受控任务**，走任务单 → 人工审批 → 执行 → 独立检查 → 验收 → 证据。

## 2. 定位与边界

- 本机、单用户、常驻宿主 + 浏览器 UI；v1 不做远程、不做云端托管、不做多用户。
- 安全边界仍是核心卖点：新能力先过隔离与证据验收，不提供「关闭沙箱/全权限」开关。
- 永久不做：自动 commit/push/merge；让界面或 Helm 获得批准权；插件市场。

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
| 结构 | 单包：`src/hub/`（宿主/API/WS/适配器）+ `web/`（Vite + React）；零运行时依赖 |
| Harness | Claude Code / Codex / Gemini CLI / OpenCode / DSH 及更多 |
| 协议 | ACP 优先（claude-code-acp、codex-acp、gemini、opencode 适配器），原生 CLI 兜底；用户可 JSON + 表单自定义 harness |
| 工作区 | 默认每会话独立 git worktree，可切普通目录；并发默认 8、可配，空闲保活 + worktree 自动回收 |
| 权限 | 默认 worktree 内可写、**agent 执行的命令禁网**（模型 API 通道保持）；审批沿用 harness 自带模式，中枢只展示与记录 |
| 身份 | v1 只做身份（profile：人格/技能/记忆）+ 显式消息；身份视图与原 org 视图合并为同一份数据 |
| profile 存储 | `~/.starhelm/profiles/<id>/`（`SOUL.md` + `config.yaml` + `memory/` + `skills/`），SQLite 存索引与绑定 |
| 消息 | 显式寻址、默认关闭、按身份开启、全部落库可审阅 |
| 记忆 | v1：人格文件 + 手动记忆笔记；自动提炼留 v1.1 |
| 供应商 | 只读 `~/.cc-switch/cc-switch.db` 展示当前 provider/账号；可选调 `cc-switch` CLI 切换，失败降级为提示 |
| 成本 | 只读统计 token 与估算成本，不拦截流量；自建 gateway 留 v1.1 |
| 持久化 | SQLite 元数据 + 事件流落盘、可重放 |
| 界面 | Sessions 首页 + Workspaces / Providers / Tasks / Settings |
| 验收 | 一条真实闭环，在临时仓库 + 临时数据目录里跑，不碰真实仓库与额度 |

## 5. 架构

```
starhelm hub
├─ src/hub/
│  ├─ server.ts      HTTP + WS（localhost、令牌鉴权、静态资源）
│  ├─ store.ts       SQLite：sessions / events / profiles / providers 索引 / tasks
│  ├─ sessions.ts    会话生命周期、事件总线、重放
│  ├─ adapters/      acp/、cli/（原生兜底）、custom/（用户定义）
│  ├─ profiles.ts    身份文件与绑定
│  ├─ providers.ts   只读 cc-switch 集成 + 可选 CLI 切换
│  ├─ tasks.ts       升级为受控任务：任务单快照 → 现有状态机
│  └─ cost.ts        从事件读取 token 与估算成本
└─ web/              Vite + React：Sessions / Workspaces / Providers / Tasks / Settings
```

统一事件模型（各适配器归一到此）：`session.created`、`session.update`（消息/工具调用/计划）、`permission.requested`、`turn.finished`、`session.exited`、`error`。事件追加写入，UI 断线后从游标重放。

## 6. 里程碑

每个里程碑单独验收；未验收不进下一个。`npm test` 全绿是所有里程碑的底线。

### M0 地基
- **交付**：`src/hub/` 骨架（配置、SQLite schema 迁移、HTTP + WS、静态托管、事件总线）、会话 CRUD API、`starhelm hub` 启动、localhost 令牌鉴权、旧任务数据兼容迁移。
- **验收**：`starhelm hub` 起服务；浏览器打开空会话墙；旧库可读；`npm test` 全绿。
- **边界**：不接任何 harness。

### M1 单 harness（Claude Code over ACP）
- **交付**：ACP 客户端（JSON-RPC over stdio）+ Claude Code 适配器；会话生命周期；事件落库与回放；worktree 创建与切换目录；会话墙 + 会话详情（事件流、停止、删除）。
- **验收**：临时仓库里开一个真实 Claude Code 会话，完成一次改文件；事件完整落库、可回放、可停止。
- **边界**：不做多 harness、profile、任务升级。

### M2 多 harness 与自定义
- **交付**：Codex / Gemini CLI / OpenCode 适配器（ACP 或原生）、DSH 原生适配器、原生 CLI 兜底通道、JSON + 表单自定义 harness、能力探测（版本/登录状态）。
- **DSH 优先**：DSH 原生适配器（#62）优先验证；DSH 同时是 v1.1 插件反嵌入的候选，只走插件 API，不 fork。
- **验收**：五个 harness 各开一个会话（可用只读任务或 fake 模型），事件模型一致。
- **边界**：不做 provider 管理。

### M3 身份与消息
- **交付**：`~/.starhelm/profiles/<id>/` 结构、profile CRUD、会话绑定 profile、org 视图改为 profile 视图、显式消息（默认关闭、按身份开启、全落库、UI 可审阅）。
- **验收**：两个 profile 的会话之间传一条消息并落库可见；默认状态下消息被拒绝。
- **边界**：不做 Kanban、MoA、自动记忆。

### M4 provider 与成本
- **交付**：只读 cc-switch db（schema 探测 + 降级）、Providers 页、可选调用 `cc-switch` CLI 切换、会话绑定 provider（新建生效）、成本面板（token/估算成本）。
- **验收**：切换后新会话使用新 provider；读不到 db 不阻塞会话；成本数字与事件一致。
- **边界**：不做 gateway、不做运行中热切换。

### M5 受控任务升级、审阅与 v1 验收
- **交付**：会话升级为受控任务（复用当前 worktree/分支、任务单快照、审批、检查、验收、证据）、Tasks 页审阅（diff / 日志 / 证据）、v1 真实闭环脚本、npm 包与 README。
- **验收**：一条真实闭环——ACP 会话 → worktree → 审阅 diff → 切换 profile → 升级为受控任务跑完审批/检查/验收。
- **边界**：不做远程、常驻、routines。

## 7. v1.1 及之后的 backlog

- 自建 gateway：统一入口、路由到官方/中转站、计费口径。
- 远程访问（鉴权/配对/推送）与外部消息通道（Telegram/Discord 等）。
- 常驻后台会话 + routines（cron/interval）；无人值守必须受超时/配额/审批闸门。
- MCP 连接器（用户配置，不做连接器商店与 OAuth）。
- 共享房间/群聊协作、Kanban 编排、MoA 合议、后台记忆提炼。
- DSH 插件反嵌入：用 `plugin_manager` + client plugin 把中枢能力嵌进 DSH，不 fork 上游。
- Linux 支持、稳定接口、许可证与公开仓库（#33、#37）。

## 8. 风险

1. **ACP 是第三方桥**：Claude/Codex 的 ACP 适配器由 Zed 生态维护，版本漂移要跟；原生 CLI 兜底必要，但长期是两套事件模型的维护成本。
2. **cc-switch schema 耦合**：`cc-switch.db` 版本变化时必须降级为「读不到就显示未知」，不得影响会话启动。
3. **无人值守与审批闸门**：v1 不做常驻，但 routines 一旦引入，必须先固化「超时/配额/无人在场时卡在审批，不自动放行」。
4. **事件流磁盘增长**：需要保留期与归档策略（M0 就要预留字段）。
5. **五家 harness 的校准面**：v1 用只读任务或 fake 模型验证事件模型一致，不承诺生产放行；生产放行仍按用途逐个验证。

## 9. 参考

- [T3 Code](https://github.com/pingdotgg/t3code)：agent 客户端、workspace、workflows、远程。
- [CC Switch](https://ccswitch.co/zh/docs/faq-config-files.html)：多供应商配置切换与 `cc-switch.db`。
- [Magpie](https://github.com/yetone/magpie)：provider 网关与会话/成本面板。
- [Hermes Agent](https://hermesagents.net)：profile 身份、传话、Kanban 编排。
- [Grok Bot](https://x.ai/bot/guides/grok-bot-for-engineering)：常驻个人 agent、routines、连接器、共享房间。

## 10. 任务卡索引

父 issue：#41–#46（每个里程碑）；下表 34 张卡均已建在 GitHub，标签 `enhancement`，未开工。卡内写明交付、验收与依赖。

| 卡 | 标题 | Issue |
| --- | --- | --- |
| M0-1 | 宿主配置与本地鉴权 | #48 |
| M0-2 | SQLite schema 与迁移框架 | #49 |
| M0-3 | HTTP API 与 WS 事件总线 | #50 |
| M0-4 | 空会话墙与静态托管 | #51 |
| M0-5 | `starhelm hub` 命令与生命周期 | #52 |
| M1-1 | ACP 客户端（握手/会话/提示/取消） | #53 |
| M1-2 | 事件归一与落库 | #54 |
| M1-3 | Claude Code 适配器与能力探测 | #55 |
| M1-4 | 会话 worktree 与目录切换 | #56 |
| M1-5 | 会话详情 UI（事件流/停止/删除） | #57 |
| M1-6 | 停止与退出证据 | #58 |
| M2-1 | Codex 适配器 | #59 |
| M2-2 | Gemini CLI 适配器 | #60 |
| M2-3 | OpenCode 适配器 | #61 |
| M2-4 | DSH 原生适配器（优先验证） | #62 |
| M2-5 | 原生 CLI 兜底与自定义 agent | #63 |
| M2-6 | 能力探测与失败隔离 | #64 |
| M3-1 | profile 目录与校验器 | #65 |
| M3-2 | profile CRUD API 与 UI | #66 |
| M3-3 | 会话绑定 profile 与人格注入 | #67 |
| M3-4 | org 视图合并为 profile | #68 |
| M3-5 | 传话通道（工具注入） | #74 |
| M3-6 | 传话权限与审阅 UI | #75 |
| M4-1 | ccswitch 只读适配与降级 | #76 |
| M4-2 | Providers 页与诊断 | #69 |
| M4-3 | 可选 CLI 切换 | #77 |
| M4-4 | 会话绑定 provider | #78 |
| M4-5 | 成本采集与面板 | #79 |
| M5-1 | 升级 API 与任务单快照 | #70 |
| M5-2 | 会话→任务状态机桥接 | #71 |
| M5-3 | 检查与验收接入 | #80 |
| M5-4 | Tasks 审阅页 | #72 |
| M5-5 | v1 闭环验收脚本 | #81 |
| M5-6 | npm 打包与 README | #73 |

开工顺序：M0-1 → M0-2 → M0-3 → M0-5 → M0-4（先打通宿主与 API，再接 UI），之后按里程碑推进；M1-4 与 M1-1 可并行。
