# StarHelm 会话工作台原型

> 设计确认原型 · 分支 `feat/session-workbench-prototype`（基于 Draft PR #129 / `7f3688a`） · 脱敏固定数据 · 不修改生产实现

## 1. 定位与范围

本原型用于设计评审与后续实现交接，验证“三栏编辑器式会话工作台”的信息架构、阅读排版、文件改动优先级，以及浅/深色、强调色、Liquid Glass 和 390px 窄屏方案。

- **独立原型**：复用 `web` 的 React 19 + `react-markdown` + `remark-gfm` 前端栈，拥有独立入口 `web/src/prototype/index.html` 与独立 Vite 配置，不被生产页面引用。
- **明确不改生产**：不修改生产会话实现、中枢（Hub）API、执行权限与 #128 工作流；不接入真实会话、文件系统、命令执行或执行代理进程。
- **脱敏固定数据**：项目、会话、消息、分支、路径、差异预览和提醒均来自 `data.ts` 夹具，提供 `demo` / `worst` 两套数据；不发起真实账号、供应商或模型请求。
- **边界依据**：遵循 `docs/principles.md` 的证据与授权边界；术语对齐 `GLOSSARY.md`（会话、执行代理、工作区、工作树、中枢）。UI 固定文案里的“Agent / 本机 Hub”按原文引用。

## 2. 信息架构与三栏

桌面（>1180px）为 `248px | minmax(0, 1fr) | 320px` 三栏，整体高度 `100dvh`，中栏承担阅读与输入，左右栏独立滚动。

| 区域 | 关键内容 |
| --- | --- |
| 左栏「项目与会话」248px | 品牌“星枢 / StarHelm”；`新建会话`；导航（会话、待办中心、额度与用量）；按项目分组的会话列表（项目名与数量、会话状态点、标题省略与 `title` 提示、时间；当前会话使用强调色浅底与 2px 指示条）；底部静态“原型 · 模拟会话”（明确演示数据与真实连接的区别）、外观、演示提醒、原型数据 `示例 / 极限` 切换。 |
| 中栏「对话与输入」自适应，阅读列最大 720px | 顶部 60px 玻璃工具栏：会话标题、状态胶囊、项目 · 活动摘要、`停止`、`更多…`；移动端额外显示项目/工作区抽屉入口。对话流：右对齐用户气泡、执行代理信息（执行代理 / Claude Code / 时间）、默认折叠的执行过程、Markdown 文档与代码块复制；运行中显示“Agent 正在处理…”。底部玻璃输入栏最大 760px。新建会话时切换为任务表单，无会话时显示空态。 |
| 右栏「工作区」320px | 头部显示“工作区”、项目名与分支；`文件改动` 优先：文件数与 `+增 / −删` 汇总、M/A/D/R 改动列表（路径换行、增删行数）、选中行的脱敏差异预览与复制；`详情` 默认收起，展开完整工作区路径（可复制）、仓库路径、工作区模式与基础分支。 |

紧凑桌面（961–1180px）收窄为 `224px | minmax(0, 1fr) | 284px`；≤960px 改为单栏和左右抽屉，详见第 6 节。

## 3. 设计令牌

令牌定义在 `web/src/prototype/styles.css` 的 `:root` 与 `:root[data-theme='dark']`；强调色令牌由 `accent.ts` 计算后写入根节点 CSS 变量。浅色与深色使用同一套语义层级。

### 3.1 颜色

| 类别 | 令牌（按值顺序） | 浅色 | 深色 |
| --- | --- | --- | --- |
| 面板底色 | `--surface-left` / `--surface-center` / `--surface-right` | `#ededee` / `#fbfbfc` / `#f2f2f3` | `#111213` / `#18191b` / `#131415` |
| 容器与交互底色 | `--surface-raised` / `--surface-sunken` / `--surface-hover` / `--code-bg` | `#ffffff` / `#e9e9ea` / `#e4e4e5` / `#f1f1f2` | `#1f2124` / `#111214` / `#232528` / `#0f1012` |
| 文本 | `--ink` / `--ink-2` / `--muted` / `--faint` | `#18191b` / `#3f4247` / `#5f6369` / `#85898f` | `#efefee` / `#c9cbcf` / `#9a9da4` / `#74787f` |
| 分隔线 | `--line` / `--line-soft` / `--line-strong` | `#e1e1e3` / `#ececee` / `#cbcbce` | `#2a2c30` / `#202226` / `#3d4046` |
| 状态色（已完成 / 运行中 / 等待确认 / 失败 / 已停止） | `--status-done` / `--status-running` / `--status-waiting` / `--status-failed` / `--status-stopped` | `#126b32` / `#1a5fd0` / `#8a5a00` / `#b42318` / `#5f6369` | `#6fcf97` / `#79a8ff` / `#e0a84b` / `#ff8f84` / `#9a9da4` |

状态文案：已完成 / 运行中 / 等待确认 / 失败 / 已停止。文件改动字母复用状态语义（M 等待确认、A 已完成、D 失败、R 运行中），增删行数保持中性文本色，不使用额外语义色。

### 3.2 字体与字号

- 无衬线：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif`
- 等宽：`"Cascadia Mono", "Cascadia Code", "SFMono-Regular", Consolas, "Liberation Mono", monospace`
- 根字号 16px、基础行高 1.5，开启抗锯齿与 `font-optical-sizing: auto`。信息密集区 11–13px，正文 15px，页面与卡片标题 17–18px。

| 场景 | 字号 / 行高 |
| --- | --- |
| 用户气泡 / Markdown 正文 | 15px / 1.62；15px / 1.72（≤960px 时 1.68） |
| Markdown `h3` / `h4` | 17px / 1.35；15px / 1.4 |
| 代码块 / 行内代码 | 12px / 1.66；0.84em |
| 工具栏标题 / 列表、菜单与表单 | 15px（≤960px 时 14px）/ 13px；移动端表单输入 16px |
| 项目、分支、路径、标签、步骤详情 | 11–12px；分支、路径、代码与步骤详情使用等宽字体 |

### 3.3 间距与圆角

- 未单独声明间距/圆角 CSS 变量，按 4px 基准的紧凑刻度取值：`2 / 4 / 6 / 8 / 10 / 12 / 14 / 16 / 18 / 20 / 22 / 24 / 28px`。
- 主要布局度量：工具栏高 60px（移动端 56px）；消息间距 28px；对话区上/下留白 86 / 172px（移动端 72 / 152px）；右栏内边距 16px、区块间距 18px、底部 22px；输入栏最大宽 760px。
- 圆角：行与小控件 7–9px；按钮与输入 9–10px；代码块、差异预览与折叠件 10–12px；卡片与浮层 14–16px；输入栏 20px（移动端 18px）；用户气泡 16px（右下角 5px）；状态胶囊与计数徽标 999px。

### 3.4 强调色与对比度算法

| 预设 | 浅色 | 深色 |
| --- | --- | --- |
| 石墨（默认） | `#1f2226` | `#e8e8e5` |
| 松石 | `#0e766e` | `#5dc9b8` |
| 海蓝 | `#1d5fa0` | `#7cb4f5` |
| 玫瑰 | `#a23a5a` | `#f08fae` |

- **自定义输入**：支持 `#RGB` 或 `#RRGGBB`，规范化为小写 6 位；非法输入显示错误，失焦时恢复当前有效值。
- **计算方式（`accent.ts`）**：
  - 相对亮度：sRGB 通道线性化（`c <= 0.04045` 时 `c / 12.92`，否则 `((c + 0.055) / 1.055)^2.4`），按 `0.2126 / 0.7152 / 0.0722` 加权；对比度为 `(Lmax + 0.05) / (Lmin + 0.05)`。
  - `--accent-ink`：在 `#ffffff` 与 `#0d0f12` 中选择与强调色对比更高者，保证按钮文字可读。
  - `--accent-ring` / `--accent-edge`：相对当前主题中栏底（浅 `#fbfbfc` / 深 `#18191b`）分别至少 `3:1` / `3.2:1`；不足时按 5% 步长向黑或白混色（最多 20 步），覆盖极浅与极深强调色，避免焦点环与边框消失。
  - `--accent-tint`：浅色底混入强调色 12%，深色底混入 20%，用于选中会话底色。
- **应用范围**：发送按钮、主按钮、选中会话指示条与底色、焦点环、计数徽标、提醒主按钮及文本选区使用强调色；运行、等待、失败、完成、停止状态色独立，不随强调色变化。

## 4. Liquid Glass 材质与回退

| 类 | 使用位置 | 规格 |
| --- | --- | --- |
| `.glass` | 顶部工具栏、输入栏 | `--glass-bg` 底色；`backdrop-filter: blur(28px) saturate(170%)`；1px 半透明边框；1px 顶部内高光与轻阴影 |
| `.glass-strong` | 更多菜单、外观弹层、原型提示条 | `--glass-strong` 底色；`backdrop-filter: blur(30px) saturate(170%)`；1px 半透明边框；顶部内高光与浮层阴影 |

- 浅色：`--glass-bg: rgba(251,251,252,0.70)`、`--glass-strong: rgba(255,255,255,0.82)`、边框 `rgba(24,25,27,0.14)`、内高光 `rgba(255,255,255,0.94)`。
- 深色：`--glass-bg: rgba(24,25,27,0.64)`、`--glass-strong: rgba(31,33,36,0.80)`、边框 `rgba(255,255,255,0.14)`、内高光 `rgba(255,255,255,0.14)`。
- 左/中/右栏、消息文档、文件改动列表与提醒卡片保持实底；玻璃只用于固定控件与浮层，避免影响正文阅读。
- **回退机制**：
  1. 页内开关“外观 → 减少透明度”：`.workbench[data-reduced-transparency='true']` 将 `.glass` / `.glass-strong` 切为 `--glass-solid` / `--glass-solid-strong` 实底，移除 `backdrop-filter` 与阴影，边框改用 `--line-strong`；状态写入 `localStorage`（`starhelm.prototype.reduce-transparency`）。
  2. `@media (prefers-reduced-transparency: reduce)`：自动使用同样的实底、无模糊、无阴影回退。
  3. `@media (prefers-contrast: more)`：提高分隔线与弱化文字对比度，玻璃改实底并移除模糊/高光/阴影，焦点描边增至 3px、偏移 3px。
  4. `@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))`：不支持背景滤镜的浏览器同样切为实底；`@media (forced-colors: active)` 使用 `Canvas` / `CanvasText` 系统色。
  5. `@media (prefers-reduced-motion: reduce)`：动画与过渡缩短至 0.01ms，并移除浮层与提醒卡片的入场动画。

## 5. 交互清单

### 5.1 主路径

1. **选项目 / 会话**：左栏按项目分组展示会话；点击会话行即进入对应项目与会话（当前项目由活动会话推导）。移动端选择会话后自动关闭左抽屉。
2. **新建会话**：点击左栏 `新建会话` 进入表单，选择项目、填写可选会话名称、选择工作区模式（独立工作树 / 普通目录）并填写必填任务（为空时禁用提交）。创建后立即成为活动会话并进入运行态；约 1.4 秒后模拟首轮回复、执行步骤与 `README.md` 改动（`+6 / −1`）。
3. **发任务**：在输入栏输入内容，点击 `发送` 或按 `Ctrl/Cmd + Enter`；消息以用户气泡追加，状态切换为运行中，发送按钮禁用且回车不发送（可继续编辑草稿）。约 1.3 秒后追加模拟回复与执行步骤，状态恢复已完成，并更新文件改动：已有 `web/src/prototype/styles.css` 时累计 `+12 / −3` 并替换预览，否则追加该改动。
4. **看回复与改动**：回复以 Markdown（GFM 插件）排版；代码块显示语言标签并支持复制；执行过程使用原生 `<details>`，默认折叠，展开可见每步状态与详情。右栏 `文件改动` 优先展示；点击改动行选中，含 `preview` 的行显示脱敏差异预览与复制（无预览的行只保留选中态，不伪造差异）。点击 `详情` 展开完整工作区路径（可复制）、仓库路径、工作区模式与基础分支。切换会话回到对话顶部，追加消息后滚动到底部。
5. **续聊**：回复完成后可继续发送，重复“用户气泡 → 运行中 → 模拟回复/改动”流程；模拟回复会引用本次输入，并继续更新同一文件改动。

### 5.2 工具栏、更多菜单与删除

- `停止`：仅在运行中可用，点击后状态变为已停止并更新活动文案。
- `更多…`：包含 `仅启动 Agent`（运行中禁用）、`打开工作区`（仅提示）、`删除会话`。`仅启动 Agent` 只切到运行态并提示，不自动生成回复，需点 `停止` 后才可继续发送；`打开工作区` 仅显示原型提示。
- `删除会话`：在菜单内展开二次确认（`取消` / `确认删除`）；删除只从内存列表移除并收起菜单，若删除当前会话则切到剩余首个会话，否则保持当前会话；全部删除后显示空态。
- `外观`：主题支持 `跟随系统 / 浅色 / 深色`，默认跟随系统并监听 `prefers-color-scheme` 变化；强调色支持 4 个预设与自定义 HEX；含“减少透明度”开关。主题、强调色、减少透明度写入 `localStorage`（`starhelm.prototype.theme` / `starhelm.prototype.accent` / `starhelm.prototype.reduce-transparency`）。
- 原型提示（toast）位于中栏底部，2.6 秒后自动消失；`aria-live` 通报。

### 5.3 提醒

- 入口：左栏底部 `演示提醒`（加载当前夹具的 2 条提醒）或 URL 参数 `?reminders=1`。
- 卡片固定右下：桌面宽 340px，最大高 `min(44vh, calc(100dvh - var(--composer-clearance) - 76px), 360px)`；≤960px 时左右各 12px、最大高 `min(190px, calc(100dvh - var(--composer-clearance) - 72px))`，纵向可滚动。`--composer-clearance` 由 `ResizeObserver` 观察 `.composer-dock` 高度写入（输入栏高度 + 12px），因此在任何宽度与字号缩放下提醒栈都位于输入栏上方，不遮挡发送按钮。
- `去看看`：关闭移动抽屉与新建草稿、切换到对应会话并移除该卡片；对应会话不存在时提示“这条提醒对应的会话已不在列表中”。`知道了` 仅移除卡片。提醒来自固定夹具，不接真实事件推送。
- 新建会话表单打开时（`.workbench[data-draft='true']`）提醒栈暂时隐藏，避免在窄屏或 200% 缩放下遮挡「创建会话 / 取消」；离开草稿后未处理的提醒恢复显示。

### 5.4 键盘与可访问性

| 操作 | 行为 |
| --- | --- |
| 输入框 `Ctrl + Enter` / `Cmd + Enter` | 非运行且内容非空时发送；单独 `Enter` 换行 |
| `更多…` | 打开后焦点落在首个可用菜单项；`Esc` 关闭并把焦点归还触发按钮；`Tab` 离开末项或 `Shift + Tab` 离开首项时收起；外部点击关闭；删除确认默认聚焦 `取消` |
| 执行过程 | 原生 `<details>` / `<summary>`，`Enter` / `Space` 展开或收起，默认折叠 |
| 外观弹层 | `Esc` 关闭并把焦点归还 `外观` 按钮；外部点击关闭；分段按钮与色板使用 `aria-pressed` |
| 移动端抽屉 | `Esc`、遮罩按钮或关闭按钮收起，并把焦点归还触发按钮（参考 LibreChat Artifacts 的 opener + `requestAnimationFrame` 焦点归还模式，MIT）；选中会话后左抽屉关闭并把焦点移到会话标题 `h1`；新建会话后聚焦“会话名称”输入框 |
| 焦点样式 | 统一 `:focus-visible`：2px 强调色描边、偏移 2px；`prefers-contrast: more` 下为 3px / 偏移 3px |

补充：图标按钮、表单、改动行与状态具备 `aria-label`、`aria-expanded`、`aria-controls`、`aria-current`、`role=status` / `role=alert` 与读屏隐藏文本；复制按钮短暂播报“已复制”。

## 6. 响应式与 390px

| 断点 | 布局 |
| --- | --- |
| >1180px | `248px / 自适应 / 320px` 三栏；阅读列最大 720px，输入栏最大 760px |
| 961–1180px | `224px / 自适应 / 284px`；阅读列仍最大 720px，左右栏内边距收紧 |
| ≤960px | 单栏；左栏变为左侧抽屉（`min(86vw, 320px)`），右栏变为右侧抽屉（`min(88vw, 360px)`），共用遮罩；工具栏高 56px，主要触控目标 44px |

390px 关键行为：

- 工具栏左侧“查看项目会话”打开左抽屉，可切换项目分组下的会话；右侧“查看工作区”打开右抽屉，可查看文件改动与详情。遮罩、关闭按钮或 `Esc` 关闭；选择会话后左抽屉自动关闭。
- 单栏阅读列宽 `calc(100% - 28px)`，正文 15px / 1.68，用户气泡最大宽 90%；代码块在自身容器内横向滚动，不撑宽页面。
- 输入栏贴底并适配 `env(safe-area-inset-bottom)`；输入框字号 16px、发送按钮高 44px；运行中不可发送，完成后可继续输入发送。
- 公开预览托管方会在页面右下角注入 “Created by MiniMax Code” 浮层角标（本地预览没有）；原型检测到 `#minimax-floating-ball` 时给移动端输入栏预留底部避让（`data-host-badge='true'`，padding-bottom 68px），避免 390px 下发送按钮被角标遮挡；提醒栈与 toast 通过 `--composer-clearance` 自动跟随上移。
- 提醒栈左右各 12px，位于输入栏上方（`bottom: calc(var(--composer-clearance, 132px) + env(safe-area-inset-bottom, 0px))`），最大高 `min(190px, calc(100dvh - var(--composer-clearance, 132px) - 72px))` 且纵向滚动；卡片按钮最小高 44px，可滚动到第二张卡片并点按 `去看看`。
- 移动端抽屉关闭、会话行、菜单项与表单控件等命中区域放大到 40–44px；输入框字号 16px 以避免移动浏览器自动缩放。

## 7. 数据与极限数据切换

| 模式 | 入口 | 夹具内容与用途 |
| --- | --- | --- |
| 示例 `demo` | 默认；左栏 `原型数据` 切到 `示例`；URL 不带 `data` | 3 个项目、7 个会话、2 条提醒；默认 `StarHelm` / “完善会话工作台样式”。含一个长项目名，会话初始状态覆盖已完成、等待确认、失败；用于常规评审与主路径演示。 |
| 极限 `worst` | 左栏切到 `极限`；URL `?data=worst` | 2 个项目、3 个会话、2 条提醒；默认长项目下的失败会话。用于验证超长中文项目/会话标题、emoji、长分支名、长无断点路径与 Token、长 Markdown 与代码行、超长文件路径、较大增删行数（如 `+1284 / −386`）、第 4 步失败的执行过程，以及长文案提醒卡片。 |

- 切换 `示例 / 极限` 会重置项目、会话、活动会话、草稿、输入和移动抽屉，并用 `history.replaceState` 同步 `?data=worst`（切回示例时移除）。
- URL 参数：`?data=worst` 初始加载极限夹具；`?reminders=1` 加载 2 条提醒（可组合为 `?data=worst&reminders=1`）。切换模式时，仅当页面初始带有 `reminders=1` 才随新夹具重载提醒，否则清空提醒。
- `演示提醒` 按钮可随时重新载入当前夹具的 2 条提醒。
- **状态持久化**：项目、会话、消息、文件改动、提醒与草稿仅存于 React 内存态，刷新后回到夹具默认并重新应用 URL 参数；只有主题、强调色、减少透明度写入 `localStorage`。

## 8. 启动、构建与预览

在仓库根目录执行（需已安装 `web` 依赖）：

| 用途 | 命令 | 说明 |
| --- | --- | --- |
| 本地开发 | `npm --prefix web run dev:prototype` | Vite 固定 `127.0.0.1:5174`（`strictPort`） |
| 生产式构建 | `npm --prefix web run build:prototype` | 输出 `web/dist-prototype/`；`base: './'` 使用相对资源路径 |
| 本地预览构建 | `npm --prefix web run preview:prototype` | 固定 `127.0.0.1:4173`，默认 http://127.0.0.1:4173/ |
| 类型检查 | `npm --prefix web run typecheck` | `tsc --noEmit -p tsconfig.json`，`include: ["src"]` 覆盖原型源码 |

- 预览时可直接带参数：`http://127.0.0.1:4173/?data=worst`、`http://127.0.0.1:4173/?reminders=1`、`http://127.0.0.1:4173/?data=worst&reminders=1`；开发端口同理（`http://127.0.0.1:5174/`）。
- 远端静态预览：将 `web/dist-prototype/` 整体作为静态站点根目录发布即可；构建入口 index.html、资源使用相对路径，原型没有前端 path 路由，查询参数在静态托管下可直接工作。
- 本次公开预览（脱敏静态构建，任何拿到链接的人可访问）：https://275zswhz3krsf.space.mcode.cn/ （由分支 `feat/session-workbench-prototype` 的 `web/dist-prototype` 构建产物发布；当前页面代码包含“原型 · 模拟会话”底部状态与 390px 宿主角标避让）。
- `web/dist-prototype/` 已在 `.gitignore` 中忽略。命令来自 `web/package.json` 与 `web/vite.prototype.config.ts`；本文档不记录构建或运行实测结果，验证见 PR #130 正文 / 回执。

## 9. 目录与文件清单

| 路径 | 说明 |
| --- | --- |
| `web/src/prototype/index.html` | 原型独立入口；`lang=zh-CN`、`viewport-fit=cover`、标题“星枢 · 会话工作台原型”与内联 favicon |
| `web/src/prototype/main.tsx` | 工作台 UI、状态与交互模拟：三栏、消息、输入栏、更多菜单、外观、提醒、新建/删除会话、移动抽屉 |
| `web/src/prototype/styles.css` | 设计令牌、三栏布局、Markdown 排版、Liquid Glass 及回退、断点与动效偏好 |
| `web/src/prototype/data.ts` | 数据类型、`demoFixture` / `worstFixture` 固定夹具、提醒与增删统计 |
| `web/src/prototype/accent.ts` | 强调色预设、HEX 规范化、相对亮度/对比度、文字反色与可读性回退 |
| `web/src/prototype/icons.tsx` | 内联 SVG 图标（`StarMark`、`MoreIcon`、`BranchIcon` 等） |
| `web/vite.prototype.config.ts` | 原型独立 Vite 配置：根 `src/prototype`、`base: './'`、输出 `web/dist-prototype/`、开发 5174 / 预览 4173 |
| `web/package.json` | `dev:prototype` / `build:prototype` / `preview:prototype` 脚本与 React 前端依赖 |
| `docs/prototype/README.md` | 本文档 |
| `docs/prototype/screenshots/` | 验收截图目录（见第 11 节） |
| `web/dist-prototype/` | 构建生成物（不入库，执行 `build:prototype` 后出现） |
| `docs/principles.md`、`GLOSSARY.md` | 行动准则与术语对齐依据 |

## 10. 已实现 vs 未实现与边界

### 已实现（原型范围内）

- 独立原型入口与静态构建；不引入中枢依赖、不修改生产页面。
- 三栏工作台、紧凑桌面与 ≤960px 抽屉式响应式；用户气泡、执行代理 Markdown 文档、默认折叠的执行过程、代码复制。
- 右栏项目/分支、文件改动优先、选中查看脱敏差异预览、完整路径详情与复制。
- 浅/深/跟随系统主题、4 个强调色预设 + 自定义 HEX、对比度回退令牌、`prefers-reduced-transparency` / `prefers-contrast` 回退与“减少透明度”开关；外观偏好持久化。
- 新建会话、发送 → 模拟回复与文件改动 → 续聊、停止/仅启动模拟、删除二次确认、空态与 toast。
- 提醒卡片（去看看/知道了）、390px 可滚动提醒栈与抽屉、`?data=worst` / `?reminders=1`、更多菜单键盘与焦点管理。

### 未实现与边界

- **仅设计确认原型**：不接入中枢 API、身份/供应商/账号、模型调用或执行代理进程，不发起真实账号或模型请求。
- **无中枢持久化**：项目、会话、消息、改动、提醒与草稿都在 React 内存态；刷新后回到夹具默认（URL 参数重新生效）。仅主题、强调色、减少透明度写入 `localStorage`。
- **模拟行为**：发送后约 1.3 秒、新建后约 1.4 秒用定时器生成固定结构的回复与改动；不真实读写文件、不生成真实 diff、不创建真实工作树或分支。新建会话时选择“普通目录”会复用项目路径，但模拟步骤与分支名仍为演示值。
- **占位入口**：左下“原型 · 模拟会话”为静态文案，不建立真实 Hub 连接；`待办中心`、`额度与用量`、`打开工作区` 仅显示 toast；`仅启动 Agent` 只切换运行态（不自动回复，需点 `停止` 恢复可发送）；提醒无真实事件推送、未读或后台计时；删除只移除内存记录，不触碰磁盘文件。
- **差异范围**：差异预览是夹具中的文本块，仅含 `preview` 的改动可显示；不是实时文件差异。
- **手势与通知**：移动抽屉仅通过按钮、遮罩与 `Esc` 开合，未实现边缘滑动或手势关闭；提醒仅由按钮或 URL 参数触发。
- **验证与证据**：原型表现不构成正式检查或验收证据；遵循 `docs/principles.md`，夹具效果不代表生产能力。

## 11. 验收对照表与截图

> 截图目录为 `docs/prototype/screenshots/`。远端预览：https://275zswhz3krsf.space.mcode.cn/ （脱敏静态构建，任何人可访问）。所有条目的验证环境、通过/失败项与结论统一见 **PR #130 正文与回执**。

| # | 场景与入口 | 设计验收要点 | 截图（`docs/prototype/screenshots/`） | 验证结果 |
| --- | --- | --- | --- | --- |
| 01 | 浅色三栏；1440 宽；默认 `demo`（无查询参数） | 三栏为 248 / 自适应 / 320，中栏阅读列不超过 720；用户气泡、文档排版、默认折叠的执行过程；右栏项目+分支、文件改动优先、选中项显示脱敏差异预览、详情折叠；工具栏与输入栏呈浅色玻璃材质。 | `01-light-1440.png` | 见 PR #130 正文 / 回执 |
| 02 | 深色主题；1440 宽；`demo`，外观切换深色 | 深色令牌完整生效，三栏比例与浅色同级、无布局跳动；文本、分隔线与状态色可辨；玻璃为深色半透明。 | `02-dark-1440.png` | 见 PR #130 正文 / 回执 |
| 03 | 自定义强调色；1440 宽；外观输入自定义 HEX（建议覆盖极浅与极深） | 发送按钮、选中会话、焦点环与主按钮使用自定义强调色；文字自动黑/白反色；极浅与极深强调色下焦点环/边框回退到可见对比度；状态色保持独立。 | `03-custom-accent-1440.png` | 见 PR #130 正文 / 回执 |
| 04 | 移动主界面与抽屉；390 宽；`demo` | 单栏布局；工具栏左按钮打开项目会话抽屉、右按钮打开工作区抽屉，可切换会话/项目并查看改动，遮罩/关闭/`Esc` 可收起；输入栏贴底，可输入并发送。 | `04-mobile-390.png`；深色补充 `04b-mobile-dark-390.png`；项目会话抽屉 `11-mobile-sessions-drawer-390.png`；工作区抽屉与完整路径 `10-mobile-workspace-390.png` | 见 PR #130 正文 / 回执 |
| 05 | 移动提醒；390 宽；`?reminders=1` 或 `演示提醒` | 两条提醒卡片在输入栏上方栈式排列；卡片栈可纵向滚动到第二张并实际点按 `去看看`，跳转到对应会话并移除卡片；提醒不遮住输入发送。 | `05-mobile-reminders-390.png`（滚到第二张）；初始顶部 `05b-mobile-reminders-top-390.png` | 见 PR #130 正文 / 回执 |
| 06 | 减少透明度；1440 宽；外观开启“减少透明度”或系统 `prefers-reduced-transparency: reduce`（`prefers-contrast: more` 同为回退） | 工具栏、输入栏、更多菜单与外观弹层改为实底，移除模糊/高光/阴影，边框使用强分隔线；布局与信息层级不变。 | `06-reduced-transparency-1440.png`；普通玻璃滚动对比 `06b-glass-scrolled-1440.png`；系统高对比 `06c-high-contrast-1440.png` | 见 PR #130 正文 / 回执 |
| 07 | 极限数据桌面；1440 宽；`?data=worst` 或切到 `极限` | 长项目名/会话标题省略或换行且不撑开布局；长分支与无断点路径在栏内换行；长 Markdown 与代码块在自身容器内滚动；改动预览可纵向/横向滚动；第 4 步失败的执行过程展开可见；提醒长文案换行。 | `07-worst-1440.png` | 见 PR #130 正文 / 回执 |
| 08 | 极限数据移动；390 宽；`?data=worst` | 单栏/抽屉下无页面横向滚动；长路径、改动列表与提醒栈可读可滚动，卡片按钮可点按；输入发送仍可用。 | `08-worst-390.png` | 见 PR #130 正文 / 回执 |
| 09 | 更多菜单；1440 宽；键盘 Enter 打开 | 玻璃浮层可见；焦点落在首个菜单项，焦点环使用强调色且清楚；删除二次确认与 Esc 归还焦点见交互清单。 | `09-more-menu-1440.png` | 见 PR #130 正文 / 回执 |

无专属截图但需同步走查的交互：

- 新建会话 → 发送 → 模拟回复 → 文件改动 → 续聊；
- `更多…` 键盘操作（打开聚焦、`Esc` 关闭归还焦点、删除二次确认）；
- 刷新页面后会话/改动回到夹具，主题、强调色与减少透明度保持。

以上验证结果同样见 **PR #130 正文 / 回执**。

## 12. 开源候选考察与复用

按补充要求，于 2026-12-19 通过 GitHub API / 原始源码逐一核对候选仓库的许可证、最近维护状态与组件实现（只读查看，不运行外部代码）。本轮原型主体已按既定方向先行搭建，之后补做本考察；结论是**没有可直接整包接入且不破坏 Hub 会话交互与既定视觉方向的候选**，因此以“参考交互模式 + 自行实现 StarHelm 特有部分”为主，仅复用可验证的交互模式，不复制受限许可代码。

| 候选与链接 | 许可证 / 维护状态（核对日 2026-12-19） | 源码与兼容性核对 | 结论 / 复用了什么 |
| --- | --- | --- | --- |
| [assistant-ui/assistant-ui](https://github.com/assistant-ui/assistant-ui) | MIT；最新提交 `4d93430`（2026-12-19），活跃 | `@assistant-ui/react@0.15.43`，peer React 18/19；但依赖 Tailwind、Radix、zustand 并自带线程 runtime / 消息与输入状态模型；组件注册表为 shadcn 风格 | 不整包集成（会接管会话状态与样式体系，难以保留 Hub 会话/提醒/术语）。参考：中栏线程约 `44rem`（我们 45rem/720px）、用户右侧短气泡 + Agent 无气泡文档、推理/工具步骤折叠为单行摘要；自写消息与折叠实现 |
| [LibreChat-AI/LibreChat](https://github.com/LibreChat-AI/LibreChat)（原 `danny-avila/LibreChat`） | MIT；推送于 2026-12-19，活跃 | 全栈应用（client 依赖 Radix、Tailwind、Recoil 等大量栈）；`Artifacts.tsx` 保存 `openerRef` 并在关闭时 `requestAnimationFrame(() => opener.focus())`；`breakpoints.ts` 用 `DRAWER_MAX_WIDTH=768`、`ARTIFACTS_SHEET_MAX_WIDTH=868` 统一断点 | 不全栈接入。**复用了焦点归还交互模式**（MIT 参考，未复制文件）：左右抽屉记录触发元素、关闭时归还焦点；并借鉴窄屏用覆盖式面板/统一断点的思路（本原型按三栏可读宽度定为 960px） |
| [radix-ui/primitives](https://github.com/radix-ui/primitives) | MIT；推送于 2026-12-17，活跃 | 读取 `packages/react/menu/src/menu.tsx`：`modal` 默认 `true`，菜单内会拦截 Tab；可访问性实现成熟但依赖 Portal/上下文；与内嵌删除确认的轻量披露面板不同构 | 未安装/未集成。参考 W3C APG 菜单与 disclosure 规范后，保留自定义 `aria-expanded`/`aria-controls` 披露面板：打开聚焦首项、Esc 归还焦点、Tab 离开末项收起、删除确认内嵌并转移焦点；避免 Radix 菜单对 Tab 的拦截 |
| [shadcn-ui/ui](https://github.com/shadcn-ui/ui) | MIT；推送于 2026-12-19，活跃 | 复制式组件源码依赖 Tailwind + Radix 变量；本仓库使用原生 CSS 令牌与 Vite，没有 Tailwind | 未集成；作为组件拆分与语义命名参考 |
| [open-webui/open-webui](https://github.com/open-webui/open-webui) | 自定义 **Open WebUI License**（含品牌保留/规模限制条款）；维护活跃 | `package.json` 为 Svelte 5 应用，不是 React 组件库 | 不兼容 React 栈且许可证有额外限制；未复用 |
| [lobehub/lobehub](https://github.com/lobehub/lobehub)（LobeChat） | **LobeHub Community License**（Apache 2.0 + 附加条件）；维护活跃 | Next.js 全栈应用，非可独立抽取组件 | 许可证与集成成本不适合；未复用 |
| [rdev/liquid-glass-react](https://github.com/rdev/liquid-glass-react) | MIT；最新提交 `ac48eab`（2025-06-13，维护停滞约 18 个月） | React 组件，peer React ≥18；依赖 SVG 位移滤镜与弹性/折射；README 明确 Safari/Firefox 仅部分支持、位移不可见 | 不集成。Chromium 偏置且维护停滞，无法满足跨浏览器与减少透明度/高对比回退；自行实现 CSS `backdrop-filter` 克制玻璃 + 细高光 + 回退 |
| [shuding/liquid-glass](https://github.com/shuding/liquid-glass) | MIT；最新提交 `a2d2e84`（2026-03-26） | 单文件 SVG shader，通过在浏览器控制台粘贴脚本试用，不是可维护的 React 组件，且为折射特效向 | 不集成；仅确认 Liquid Glass 在 Web 上折射方案兼容性有限，基线仍用 CSS 玻璃 |
| [Sailwayfun/liquid-glass](https://github.com/Sailwayfun/liquid-glass) | 仓库未声明许可证；维护冷清 | 仅为小型演示，无法作为可商用/可复制组件来源 | 因无许可证不复制；只作现象观察 |
| [omgovich/react-colorful](https://github.com/omgovich/react-colorful) | MIT；推送于 2026-12-15，活跃 | 3.1 KB 无依赖 React 颜色选择器，兼容 React/Preact，可键盘/触摸操作 | 直接兼容，但未集成：本原型的自定义强调色只需要 HEX 校验 + 原生颜色输入，新增 HSV 面板会挤占 286px 外观弹层并增加窄屏遮挡风险；保留原生 `<input type="color">` + HEX 输入，并自写对比度令牌算法 |
| [pacocoursey/next-themes](https://github.com/pacocoursey/next-themes) | MIT；维护中（2026-02） | 面向 Next.js 的主题注入/切换工具；本原型独立 Vite 入口无需 SSR 防闪烁 | 未集成；主题偏好、系统监听与 `localStorage` 由原型内约 30 行状态逻辑实现 |
| [w3c/aria-practices](https://github.com/w3c/aria-practices)（规范参考，非组件） | W3C 文档 | 核对 Menu Button/Disclosure 键盘契约：Esc 归还焦点、Tab 离开菜单、Enter/Space 展开折叠 | 按规范校准「更多…」、执行过程与抽屉焦点行为 |

**仍由 StarHelm 自行实现的部分**：独立原型入口与 Vite 配置；三栏编辑器式布局与 248/auto/320 比例、720px 阅读列；Hub 术语与会话主路径（选项目→新建会话→发送→模拟回复/文件改动→续聊）；脱敏 `demo` / `worst` 夹具与 `?data=worst` / `?reminders=1`；强调色预设/HEX/对比度与焦点回退算法；玻璃材质令牌与 `prefers-reduced-transparency` / `prefers-contrast` / `forced-colors` / `@supports` 回退及页内“减少透明度”开关；390px 抽屉、两条提醒可滚动栈、`--composer-clearance` 防遮挡与新建表单隐藏提醒；执行过程折叠、改动预览与删除二次确认。现有依赖 `react-markdown` / `remark-gfm` 沿用 PR #129 基线。
