# Issue #128 Agent 工作流画布验收记录

- 分支：`feat/issue-128-workflow-canvas`（从远端 `origin/main` `6c133d6a08d7921ca7acb4b2bfb11ef11957d3c9` 新建，避免带入早期基线无关提交）
- 原候选（保留在原工作树 `G:/StarHelm-worktrees/agent-workflow-canvas`）：`feat/agent-workflow-canvas` @ `56ff63ae31395371d709ce31bb967f300b2176a1`
- 纳入范围：候选中的 #128 画布/模型/路由/依赖变更 + 原工作树未提交的 #128 相关改动（Coder 完整提示词预览按“自己的提示词 → Lead 交接文本”固定顺序、Lead 交接任务单模板与复制、390px 紧凑视图切换、样式与可访问性细化）。未把原候选基于旧基线重写的 `main.tsx` 结构与旧 `web/dist` 产物带入；`main.tsx` 在最新 main（含 #129 会话工作台）上只做最小接入：懒加载 `WorkflowStudio` 的 `/workflows` 顶层路由 + `App` 保持不变，导航项与依赖按 #128 添加，`web/dist` 从当前源码重新构建。
- 依赖：`@xyflow/react@13.1.0`（MIT，https://github.com/xyflow/xyflow ），未新增其他依赖。
- 原工作树保持不动，原分支未被改写。

## 验证环境

- Windows 11 10.0.26200 x64；Node.js v24.18.0；Microsoft Edge `159.0.4402.72`（headless + CDP）
- 真实 Hub：`node dist/src/cli.js hub --no-open --port 0`，临时 `HOME`/`USERPROFILE` 为 `G:\starhelm-128-acceptance\run-1797750013519\home`，临时 dataDir `run-...\hub-data`，通过 API 创建会话 `7dfd6f23-7c6c-4976-818a-1d4720d44294`（工作区为临时目录）；Hub 直接托管本次构建的 `web/dist`。

## 命令与结果（$prove-it）

| # | 声明 | 命令 | 结果 |
| --- | --- | --- | --- |
| 1 | 根构建通过 | `npm run build` | PASS（退出码 0） |
| 2 | Web 类型检查通过 | `npm --prefix web run typecheck` | PASS（退出码 0） |
| 3 | Web 构建通过 | `npm --prefix web run build` | PASS（退出码 0；Vite 311 modules；有依赖模块 `react-compiler-runtime` 的 `use no memo` 打包提醒，不阻断） |
| 4 | Hub Web 回归 | `$env:CHROMIUM_PATH='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'; node --test dist/test/hub-web.test.js` | PASS（4/4 通过，0 失败，0 跳过，退出码 0） |
| 5 | 差异格式 | `git diff --check` | PASS（退出码 0） |
| 6 | 真实 Hub + Edge 交互验收 | `node G:\starhelm-128-acceptance\acceptance.mjs` | PASS（退出码 0，96/96 断言，控制台错误 0；8 张实际截图） |

## 逐项验收

- 入口：从 Hub 导航“Agent 工作流”进入 `/workflows`，直接链接可打开；示例图为 Lead（Codex）→ Coder（Claude Code）；返回星枢可回到会话墙。
- 编辑：添加/删除 Reviewer 节点（菜单提供 Lead/Coder/Reviewer 三种角色）；设置节点名称（复核 Reviewer）、执行器（Claude Code）和独立提示词；Lead 交接任务单与 Coder 完整提示词预览（自己的提示词在前、Lead 交接文本在后）；拖动节点改变位置；点击缩放按钮改变缩放；画布拖拽手柄成功建立 Coder→Reviewer 交接线，检查器表单建立 Lead→Reviewer 交接线。
- 拒绝：拖拽成环（Coder→Lead）、重复（Lead→Coder）、自连（Lead→Lead）均不增加连线；检查器下游候选列表不提供自连、重复与成环目标。
- 刷新恢复：编辑后的名称、执行器、提示词、交接文本、节点位置和 3 条依赖在刷新后保持一致；演练中的状态（status/run/stopped）不写入 `starhelm.workflow-draft.v1` 草稿，刷新后不残留运行状态。
- 演练：按依赖顺序 Lead → Coder → 复核 Reviewer 执行并完成 3/3；Coder 记录收到 Lead 的模拟输出，Reviewer 记录收到 Coder 与 Lead 的模拟输出；支持中途停止（不报 3/3）与再次重跑完成；空图提示“请先添加一个 Agent 节点”，缺少提示词提示“请填写 … 的任务提示词”。演练保持原工单定义：纯本地模拟输出，不调用真实模型/Provider。
- 真实 Hub：会话墙显示真实创建的会话，深链接 `/sessions/<id>` 打开会话详情（事件流仍在）。
- 390px：三视图切换（流程图/提示词/演练记录）可见可达；画布视图可选节点并进入编辑；提示词预览与演练记录可查看和操作；无横向溢出；返回 Hub 后会话墙与会话详情在 390px 仍可用，导航仍含工作流入口。
- 控制台：整个交互过程无页面异常或 console.error。

## 截图（本目录）

- [desktop-workflows-editor.png](issue-128/desktop-workflows-editor.png) — 桌面 1440×900：三节点三连线 + Coder 完整提示词预览
- [desktop-workflows-rehearsal.png](issue-128/desktop-workflows-rehearsal.png) — 桌面：演练完成 3/3
- [desktop-hub-session-wall.png](issue-128/desktop-hub-session-wall.png) — 桌面：真实 Hub 会话墙
- [mobile-390-workflows-canvas.png](issue-128/mobile-390-workflows-canvas.png) — 390px 画布视图
- [mobile-390-workflows-editor.png](issue-128/mobile-390-workflows-editor.png) — 390px 提示词编辑视图
- [mobile-390-workflows-rehearsal.png](issue-128/mobile-390-workflows-rehearsal.png) — 390px 演练记录视图
- [mobile-390-hub-session-wall.png](issue-128/mobile-390-hub-session-wall.png) — 390px 会话墙
- [mobile-390-hub-session-detail.png](issue-128/mobile-390-hub-session-detail.png) — 390px 会话详情

## 未验证项

- 真实 Provider/模型调度不在 #128 范围，由 #118/#119 受控任务链路复用；历史对话交接由 #120/#121 负责；本工作流演练只生成本地模拟输出。
- 完整 Windows `npm test` 由 #41 继续跟踪；本次运行根构建、Web typecheck/构建、Hub Web 4/4 与真实浏览器验收。
- 未对真实移动设备触摸手势做测试；390px 以 Edge 设备模拟 + CDP 鼠标交互验证。
- PR 回合的 Actions 仅包含仓库现有 Remote audit 工作流（除非后续 #137 PR CI 合入）；CI 与远端审计单独记录。
