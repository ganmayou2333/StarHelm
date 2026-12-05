# 中枢在 harness 外部，不 fork 任何 harness

StarHelm v1 是跨 harness 的控制台：通过 ACP 或原生 CLI 管理 Claude Code、Codex、Gemini CLI、OpenCode、DSH，不修改 harness 源码、不 fork DSH 的 Electron 打包。需要更深集成时只走 DSH 的 `plugin_manager` + client plugin（v1.1）。理由：fork 会赔掉多 harness 与开源分发两个定位，并把升级节奏绑到上游。

## Considered Options

- 魔改 DSH 当基座：省 M0–M3 工程量，但只服务 DSH 自己，且要解包 `app.asar` 重构建、长期 rebase。
- 只做 DSH 插件：能力受插件 API 限制，无法接管会话与模型循环。

## Consequences

- 事件模型必须吸收各 harness 差异，未知事件落 `raw` 而不是丢弃。
- 适配器是长期维护面：ACP 适配器由第三方生态维护，版本漂移需要兜底通道。
