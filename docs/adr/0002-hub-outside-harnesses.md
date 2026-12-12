# 中枢在 harness 外部，不 fork 任何 harness

StarHelm v1 是跨 harness 的控制台：通过 ACP 或原生 CLI 管理 Claude Code、Codex、Gemini CLI、OpenCode、DSH，不修改 harness 源码、不 fork DSH 的 Electron 打包。需要更深集成时只走 DSH 的 `plugin_manager` + client plugin（v1.1）。理由：fork 会赔掉多 harness 与开源分发两个定位，并把升级节奏绑到上游。

上游事实（核对于 2026-12-12）：DSH 以 **MIT** 许可发布，桌面端是 **Electron** 打包（`apps/desktop/` 走 electron-builder，产物含 asar）。MIT 许可与本仓库的 Apache-2.0 兼容，不构成引入障碍；障碍在于打包形态与长期 rebase 成本。

## Considered Options

- 魔改 DSH 当基座：省 M0–M3 工程量，但只服务 DSH 自己，且要解包 `app.asar` 重构建、长期 rebase。
- 只做 DSH 插件：插件 API 已能覆盖中枢想要的大多数交互，但拿不到独立于 DSH 窗口的界面。

## 插件能力与边界

**能做的**（DSH 插件 API 提供）：

- **读会话列表与状态**：统一的会话查询服务（`ctx.sessionQuery`）提供列表查询、标题与事件读取、表层读取、过滤与关系追踪。
- **观察并拦截模型循环**：事件流（如 `session/event`、`agent/assistant-stream`）可订阅，工具执行的可插拔拦截点（如 `tools/pre-execute`、`tools/execute`、`tools/post-execute`、`tools/result`）可拦截与改写结果。
- **作为审批裁决方**：插件在拦截点上返回自己的裁决（例如允许或拒绝一次工具调用），因此能承担审批角色。

**做不到的**：

- **创建独立的原生置顶窗口**：插件贡献的是宿主内的界面元素，不是宿主之外的独立窗口。中枢若要做常驻置顶小窗，只能自己拥有窗口。

这条边界正是本 ADR 的结论来源：插件 API 够用，所以 v1.1 可以走「不 fork 的反嵌入」；但窗口归宿主，所以中枢的独立窗口不能靠 DSH 插件拿到。

## Consequences

- 事件模型必须吸收各 harness 差异，未知事件落 `raw` 而不是丢弃。
- 适配器是长期维护面：ACP 适配器由第三方生态维护，版本漂移需要兜底通道。
- v1.1 的反嵌入路线要接受「中枢能力进 DSH、窗口留在中枢」这一分工，验收时按这个分工写清楚。
