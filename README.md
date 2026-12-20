# 星枢 · StarHelm(开发中)

StarHelm 是 Windows 本地、单用户的开发任务编排工具。本仓库当前实现的是**后端核心**：任务状态机、SQLite 持久化、Git/worktree 管理、执行代理与检查执行器接口、审阅报告、并发互斥与崩溃恢复。

v1.0 的**宿主**（`starhelm hub`）与**会话墙**已经就位：宿主在本机回环地址上提供 HTTP 与 WebSocket 服务，并托管 `web/` 的前端构建产物。**不接任何 harness**，会话还不能真的开起来。

## 当前实现范围

| 路径 | 已支持 | 未开放 |
| --- | --- | --- |
| 模拟 CLI（`run --demo`） | 人工确认后创建真实任务分支和 worktree，生成示例改动与审阅报告 | 不调用 Codex，不运行配置中的检查。 |
| [Windows 固定检查夹具](experiments/windows-isolation/README.md#starhelm-完整任务集成测试) | 在临时 Git worktree 中，通过测试适配器运行固定 Node 脚本；覆盖真实审批、检查日志哈希、超时、取消与崩溃恢复 | Helm 和写入代理仍是 fake；不支持用户仓库、任意检查命令或 Codex。 |
| 生产执行 | 按用途独立校验的权限闸门；`checks` 与 `codex-readonly` 可绑定到经安装并验证的 Windows 启动器 | 未给出启动器配置时一律拒绝（`PERMISSION_UNVERIFIED`）；`codex-write` 仍未接入，始终拒绝。 |

固定夹具的实测不等于生产隔离验证。任务的状态和术语见 [StarHelm 术语表](GLOSSARY.md)。

技术栈：TypeScript + Node.js 24 + npm + 本地 SQLite（Node 内置 `node:sqlite`）。除 TypeScript 类型外无运行时依赖。

前端是独立的 `web/` 子包（Vite + React，直接依赖锁到精确版本）。**根包不引入任何前端依赖**：`npm ci` 与 `npm test` 的路径不需要前端工具链，只跑后端回归的人不用装前端那一套。

## 快速开始（测试）

```powershell
npm install
npm test          # 编译 + 运行全部测试（真实临时 Git 仓库 + 真实 SQLite）
```

测试使用临时仓库与临时 StarHelm 数据目录，不会触碰任何主仓库。

## 项目文档

- [行动准则](docs/principles.md)：执行授权、隔离、证据与恢复的底线。
- [贡献与验收](CONTRIBUTING.md)：工作区集成、测试和 Issue / PR 更新流程。
- [仓库指引](AGENTS.md)：在本仓库工作的代理入口。
- [未来路线图](docs/future.md)：v0 之后的方向，不是验收项，也不承诺顺序或时间。

## CLI（仅模拟）

```powershell
npm ci
npm run build
npm run starhelm -- --help
```

准备一个有首次提交、没有未提交改动的**测试仓库**。在仓库之外另存配置文件 `C:\starhelm-demo\starhelm.json`（按需替换路径）：

```json
{
  "repoPath": "C:\\work\\demo-repo",
  "dataDir": "C:\\starhelm-demo\\instance",
  "checks": [{
    "id": "demo-check",
    "title": "演示检查",
    "command": "demo-not-executed",
    "args": [],
    "cwd": ".",
    "required": true,
    "timeoutMs": 15000
  }]
}
```

```powershell
npm run starhelm -- run --config C:\starhelm-demo\starhelm.json --demo --goal "体验任务审批"
npm run starhelm -- list --config C:\starhelm-demo\starhelm.json
npm run starhelm -- show <任务ID> --config C:\starhelm-demo\starhelm.json
npm run starhelm -- clean <任务ID> --config C:\starhelm-demo\starhelm.json
```

将 `<任务ID>` 替换为 `run` 或 `list` 显示的 ID。`run` 展示拟定的任务单、修改范围和检查配置，输入 `yes` 才会执行；其他回答或输入结束不视为同意。模拟不会调用 Codex，不会执行配置里的检查命令，但会创建真实的 Git 任务分支与 worktree 并写入示例文件。`ready_for_review` 只表示模拟流程跑通，不代表真实任务或测试通过。

`show` 会显示持久化报告（含 diff、检查日志的路径）。`clean` 需要再次确认；它拒绝清理仍有未保存改动的 worktree，只在你自行处理改动后移除 worktree，保留任务分支、报告及日志。不会自动提交、推送或合并。

## 宿主（`starhelm hub`）

v1.0 的中枢在本机跑起来就是一个宿主进程：只监听回环地址，用本地令牌保护 API，托管前端的会话墙。

```powershell
npm run build                  # 编译后端
npm run starhelm -- hub --no-open
```

- 启动后终端打印可点击地址，令牌已脱敏；完整令牌在 `~/.starhelm/hub.token`。
- 浏览器打开看到的是**空会话墙**：Sessions 首页的空态、左侧导航占位（Workspaces / Providers / Tasks / Settings），「新建会话」按钮在 M1 前是禁用的并写明原因。
- 端口被占用时自动回退到随机端口并打印最终地址；同一个数据目录只允许一个实例，第二个实例会被拒绝并说明是「已有实例在跑」。
- `Ctrl+C` 优雅退出：关闭 WebSocket 与 SQLite、记录关闭时间、释放锁，之后端口可以立刻再绑。
- 令牌缺失或错误时，页面提示把 `~/.starhelm/hub.token` 的内容粘贴进去。
- 静态托管带 SPA fallback：深链（如 `/sessions/abc`）刷新后仍是同一个应用；`/api/` 下的未知路径仍然是 API 的 404 JSON。

M0 阶段宿主只提供骨架：还没有接入任何 harness，会话还不能真的开起来。

## 前端（`web/`）

```powershell
npm run build:web       # 安装前端依赖并构建到 web/dist
npm run typecheck:web   # 只做类型检查
```

`web/` 是自包含的子包，构建产物 `web/dist` 已在仓库里，宿主直接托管它——克隆下来就能用，不必先构建。**改了前端要重新 `npm run build:web` 并把新的产物一起提交**，否则宿主服务的还是旧页面。

## 只读视图（审阅、运行图、组织）

三个视图都只读：它们从已保存的任务记录生成，不改变工作区或 Git 状态，也没有提交、推送、合入入口。

```powershell
npm run starhelm -- review <任务ID> --config C:\starhelm-demo\starhelm.json
npm run starhelm -- graph <任务ID> --config C:\starhelm-demo\starhelm.json
npm run starhelm -- org [--file C:\starhelm-org.json]
```

- `review`：基线提交、任务分支、worktree、文件列表、逐行 diff、检查日志与 SHA-256、Helm 验收意见在同一视图里；区分「受检快照」「当前 worktree」「证据不可用」，并在两者已经漂移时明确提示。待审批、失败与未验证的原因都在视图里，不用回头翻日志。
- `graph`：只按持久化的真实事件画流程（拟单、人工审批、拒绝、执行、正式检查、验收、中断、清理、终态）。计划里存在但没有对应事件的步骤列在「计划中未发生的步骤」，不会画成已执行；每个终态都画成独立的终态节点，失败、取消、中断、未验证互不混淆。
- `org`：本地单用户的虚拟组织（谁负责、谁执行、谁验收）。角色绑定只是展示信息，调整绑定不会授予任何执行权限——实际执行仍由任务审批和隔离闸门控制。

## 编程入口

```ts
import {
  StarHelm, FakeHelm, FakeExecutor, FakeCheckExecutor,
} from 'starhelm';

const helm = new FakeHelm();
const executor = new FakeExecutor({ write: ({ worktreePath }) => { /* ... */ } });
const checks = new FakeCheckExecutor();

const instance = await StarHelm.open({
  configPath: 'C:\\StarHelm\\instance\\starhelm.config.json', // 仓库外的本地配置
  helm,
  executor,
  checkExecutor: checks,
});

const task = await instance.createTask({ goal: '实现某个改动' });
// task.planHash + task.checks 就是确认页要展示的内容
await instance.approveTask(task.id, { approvedBy: 'human:alice', planHash: task.planHash! });
const finished = await instance.runTask(task.id);   // ready_for_review / failed / unverified
await instance.readReport(task.id);                 // report.md + report.json
```

`instance.on(type, listener)` 订阅事件（`task.created`、`task.awaiting_approval`、`task.approved`、`check.finished`、`helm.acceptance_finished`、`task.report_written`、`task.ready_for_review` 等）。`on('*')` 可接收全部事件。

## 本地配置（必须在目标仓库之外）

```json
{
  "repoPath": "C:\\work\\my-repo",
  "dataDir": "C:\\StarHelm\\instance",
  "checks": [
    {
      "id": "unit",
      "title": "单元测试",
      "command": "npm",
      "args": ["test"],
      "cwd": ".",
      "required": true,
      "timeoutMs": 300000
    }
  ],
  "limits": { "executorTimeoutMs": 3600000, "helmTimeoutMs": 600000 },
  "isolation": {
    "mechanism": "windows-job-object-restricted-token",
    "verifiedAt": "2026-11-21T09:00:00.000Z",
    "verifiedBy": "operator:alice",
    "evidencePath": "C:\\StarHelm\\evidence\\isolation-2026-11-21.txt",
    "enforcementId": "windows-job-object-restricted-token-v1"
  }
}
```

规则：

- `repoPath` 必须是 Git 工作树根目录，入口工作区必须干净。
- `dataDir`、`worktreesDir`、配置文件本身都不能位于目标仓库内（会报 `PATH_INSIDE_REPO`）。
- 正式检查只来自这份配置。Helm 返回的任务单里若带 `checks` 字段整份任务单判为非法，模型无法增删或放宽正式检查。
- 检查在任务创建、Helm 拟单通过时被**快照**进 SQLite；人工确认后即使配置文件再改，也不会改变本次任务实际执行的检查。
- `isolation` **只是验证记录**，不是授权：真实 Codex 与正式检查还必须绑定到实际实施权限限制的启动路径。没有 `checksLaunchPath` / `codexReadonlyLaunchPath` 时，三个用途都保持未接入（`describeLaunchPath(purpose)` 返回 `implemented: false`），即使证明文件完整有效也以 `PERMISSION_UNVERIFIED` 硬拒绝；给出配置时，宿主仍需通过清单绑定、ACL 与启动器自检才会装运该用途，两条用途互不代授。`codex-write` 目前没有配置入口，始终拒绝。

### 正式检查的工具链范围（v0.1 实测口径）

`checksLaunchPath` 给出后，正式检查经该启动路径执行，支持范围是**实测过**的部分，不是"任意 `npm test`"：

- **命令形态**：必须是白名单里的绝对路径可执行文件，`shell: false`，没有 shell 包装；`npm`、`npx`、`.cmd` 包装器不在支持范围（白名单比对的是可执行文件本身）。
- **Node 用法**：需要 `--preserve-symlinks-main`（否则 AppContainer 内对卷根的 `lstat` 得到 `EPERM`）。自包含 CJS 与 ESM（`import`）入口都实测通过；检查派生的子进程会被 Job 一并收束，收据 `activeProcesses=0`。
- **不支持**：`node --test` 这类自带监督子进程的测试运行器在本机边界内跑不完（实测 60 s 与 10 s 两轮均在检查超时处被收止）。结果是**失败关闭**：任务 `failed` / `CHECK_FAILED`，检查记 `timed_out`，收据 `disposition=timeout`，绝不会悄悄算作通过。
- **未验证**：真实项目的构建链（TS 编译、打包、外部工具链）需按项目各自实测后再纳入；未实测的工具链不要写进正式检查。

## 受控 Claude Code（Issue #118）

受控任务不经过普通会话的 ACP 适配器，也不复用普通会话的自动工具允许。`StarHelm.open({ configPath, claudeCode })` 让 Helm 拟单/验收（只读）与写入执行都通过各自经过验证的 Windows 启动路径，每次调用一个全新的一次性 CLI 进程：

- `claudeCode.executable`：Claude Code CLI 的绝对路径（操作者已登录并授权的同一二进制）；提供 `claudeCode` 时不能再传 `helm`/`executor`。
- 配置在仓库外同时提供 `claudeCodeReadonlyLaunchPath` 与 `claudeCodeWriteLaunchPath`，两段只接受 `windows-job-object-delegated-sandbox`，各自对应 `claude-code-readonly` / `claude-code-write` 用途；`checks` 仍用 `checksLaunchPath` 的 AppContainer。
- 每个用途有独立 enforcementId、证据与测量时间，因此用 `isolationByPurpose` 按用途分别给出证明记录；旧 `isolation` 只作为未提供按用途记录时的兼容回退，仍必须与对应 enforcement 逐字段一致。未配置、用途不匹配、证明缺失或不匹配都在启动前拒绝（`PERMISSION_UNVERIFIED` / `CONFIG_INVALID`）。

命令行固定为 `-p --restricted --strict-mcp-config --no-session-persistence --permission-mode manual --permission-prompts none --output-format json`，禁止 bypass/auto；只读调用 `--tools ""`（无工具）；写入调用 `--tools Read,Glob,Grep,Edit,Write --settings <按批准范围生成的权限规则>`。Claude Code 以 `Edit(path)` 规则同时约束 Edit/Write（`Write(path)` 规则不会匹配写入），因此只生成 `Edit(...)`：allow 只接受可证明等价或更窄的安全子集（带目录段的字面路径、或 `literal/**` 目录前缀）；deny 接受字面路径与 `literal/**` 并展开为路径及子树（gitignore 的拒绝匹配更宽，至少覆盖 StarHelm 拒绝范围）；`scope.deniedPaths` 与 `.git`、`.claude` 始终显式拒绝且优先于 allow。无法证明等价或更严格（单段 allow 路径、通配 `*`/`?`/`[]`、`**` 居中等）在启动前以 `PERMISSION_UNVERIFIED` 拒绝并给出路径与原因，不启动进程。`--restricted` 会忽略用户、项目和本地 settings（含普通会话的 `permissions.allow`、hooks、MCP 配置）。

模型通道与工具权限分开：宿主只从操作者 `~/.claude/settings.json` 的 `env` 读取固定白名单里的通道变量名（`CLAUDE_CODE_CHANNEL_ENV_ALLOWLIST`），通过启动器配置的 `envAllowlist` 转发；绝不写入参数或日志。受控 Claude 的 stdout/stderr 与独立检查日志按流用 `StringDecoder` 完整解码并缓冲，关闭时对完整流（head/stdout/stderr/tail 分桶，避免跨流交错或分块切断完整值）脱敏后再一次性写盘；检查日志 SHA-256 对应脱敏后的落盘字节，摘要与错误信息同样脱敏。

**边界如实标注**：Claude Code 两个用途采用 job-only（`windows-job-object-delegated-sandbox`）。StarHelm 以 Job 收敛进程树、保存与本次 `launchId` 绑定的退出收据；工作树写边界由 Claude Code 的 `--restricted` 文件工具边界与批准范围权限规则施加，报告边界标为 `agent-sandbox`，不宣称 AppContainer 文件系统隔离。正式必需检查仍由 StarHelm 独立启动（AppContainer），退出码与脱敏日志由核心采集；必需检查失败时任务失败，不进入人工审阅。正常停止会写绑定 `cancelled` 收据；宿主中断导致收据未闭合时，重启后任务标为 `interrupted` 并保留工作树，未确认退出阻断新任务、清理和人工解除，直到证据可确认。

真实账户回归由 `test/claude-code-e2e.test.ts` 覆盖，仅在操作者设置 `STARHELM_CLAUDE_*` 环境变量后运行；未设置时跳过。替身与拒绝路径回归见 `test/claude-code.test.ts`。验收入口见 [Windows 开发与验收](docs/windows-development.md)。

## 流程与状态机

```
preparing ──> awaiting_approval ──> approved ──> running ──> checking ──> verifying ──> ready_for_review
    │                │                  │           │            │             │
    └────────────── failed / cancelled / unverified / interrupted / rejected ──┘
```

| 状态 | 含义 |
| --- | --- |
| `preparing` | 已锁定 HEAD、创建 worktree 与 `starhelm/task-<id>` 分支，正在调用 Helm 拟单 |
| `awaiting_approval` | 任务单已校验，等待**显式人工确认** |
| `approved` | 人工已确认，尚未启动写入型执行代理 |
| `running` | 执行代理正在任务 worktree 内修改代码 |
| `checking` | StarHelm 独立运行正式检查 |
| `verifying` | 把最终 diff 与检查证据交给 Helm 验收 |
| `ready_for_review` | 编排流程的成功终态：可供人工审阅，不表示人工已批准交付、提交或合并 |
| `failed` | 失败终态（必需检查失败、执行失败、修改越界、Helm 明确判定未达标、HEAD 被改动等） |
| `unverified` | 未验证终态（无必需检查、检查/验收证据缺失、检查后改动漂移、Helm 验收输出无效或审阅的 diff 不匹配、权限边界未验证等） |
| `cancelled` / `interrupted` / `rejected` | 取消、崩溃中断、人工拒绝 |

关键约束：

- 只有 `approved` 才能 `runTask`；`awaiting_approval` 直接运行会得到 `APPROVAL_REQUIRED`。
- 确认必须同时提交 `approvedBy` 与 `planHash`；哈希不匹配得到 `APPROVAL_MISMATCH`。确认页展示的检查列表来自本地配置快照。
- 成功条件全部满足才标记 `ready_for_review`：至少一项必需检查、全部必需检查通过、检查前后 diff 一致、Helm 审阅的正是最终 diff 且认可全部验收条件。

## 证据链（为什么不会“假成功”）

1. **基线锁定**：入口工作区干净，记录 `baseSha`；任务 worktree 从该提交新建。
2. **实际改动**：用私有临时索引（`GIT_INDEX_FILE`）对基线做 `git add -A` + `git diff --cached`，新增文件也会进入 `diff.patch`；不触碰 worktree 真实索引，也不产生任何 commit。
3. **正式检查**：由 StarHelm 自己启动进程，记录退出码和耗时，将输出写入 `checks/<id>-a<attempt>.log`；只有执行器返回同一路径且日志已关闭，才采集 SHA-256。启动器报错或结果与退出码矛盾不视为测试失败。执行代理自述的测试结果只作为“未采信声明”记入报告。
4. **漂移检测**：检查结束后重新采集 diff；与执行结束时不一致 → `EVIDENCE_DRIFT`，任务转 `unverified`，不再进入验收。
5. **验收绑定**：Helm 必须回传 `reviewedDiffSha256`，且必须等于检查后的最终 diff；缺字段、越界 id、漏评验收条件、非 JSON 等判为 `HELM_INVALID_ACCEPTANCE`。验收输出无效或审阅了不同 diff 都转 `unverified`（保留 worktree、报告与具体原因），不会报成功，也不再算作“检查失败”。
6. **未验证 ≠ 检查失败**：实际必需检查未通过是 `failed`（`CHECK_FAILED`），Helm 明确判定未达标也是 `failed`（`HELM_REJECTED`）；没有必需检查、缺少日志证据、证据漂移、验收输出无效是 `unverified`。

`diff.patch`、检查日志、`executor.log`、`report.json`、`report.md` 全部位于 `dataDir` 下，不在目标仓库内。SQLite 的 `artifacts` 表保存报告索引，`tasks`/`check_runs`/`evidence` 保存任务状态与证据指纹。

## 交付与清理

- 成功、失败、取消、中断都保留 worktree、分支、日志与报告；StarHelm 不会自动 commit、push、merge，也不会自动清理。
- `cleanupTask(id, { confirm: true })` 只允许终态任务；worktree 存在任何未提交改动（包括新增未跟踪文件）时拒绝删除（`WORKTREE_DIRTY`）并列出文件。
- 清理只删 worktree；报告永远保留。分支默认保留，只有显式 `deleteBranch: true` 且确认该分支没有超出基线的提交时才删除。

## 并发、取消与恢复

- 同一 `dataDir` 通过锁文件（`starhelm.lock`，含 pid/instanceId/taskId）跨进程互斥，且 SQLite 中记录唯一活动任务。第二个任务直接报 `TASK_BUSY`，**不排队**；历史读取不加锁，仍可用。
- 锁文件为空/损坏时不是猜测“已退出”，而是报 `LOCK_UNCERTAIN` 并阻止新任务。只有确认持有者进程已退出才会清理陈旧锁。
- `cancelTask` 会中止当前阶段、尝试停止已登记的子进程，保留现场。普通 Windows 进程沿用 `taskkill /T /F`；受监督的测试 Job 只向启动器发停止请求，不按 PID 树杀。退出未确认时，实例级屏障跨重启保留；用 `resolveInterruption` 复查退出证据，不改变任务原有结论。运行中的任务需由持有它的进程取消（跨进程取消会得到 `TASK_BUSY`）。
- 受监督启动的停止请求带原因：正式检查超时写 `timeout`，人工取消写 `cancel`。两种都会让启动器自己写绑定收据，但收据处置不同（`disposition=timeout` / `exitCode=123` 与 `disposition=cancelled` / `exitCode=130`），因此报告里的 `status=timed_out` 不会被记成一次人工取消。停止原因只写一次，先到者生效。
- 崩溃后重新打开实例会自动把停在 `preparing/approved/running/checking/verifying` 的任务标为 `interrupted`，写中断报告，**不自动续跑或重派**。若宿主存活但启动器先崩溃，宿主会将该次任务记为 `unverified`，重启不改写此结论。退出未确认时，实例级屏障阻止任何新任务，直到 `resolveInterruption(id, { confirmProcessesStopped: true })` 复查通过。人工确认不能替代受监督 Job 的退出凭据。
- `awaiting_approval` 的任务在重启后保持可确认，不会自动执行；它仍占用实例，直到被批准执行、拒绝或取消。

## 权限边界（重要）

worktree 不是沙箱。真实执行必须**默认拒绝**，而且证明文件不能代替隔离：

- 隔离被建模为**启动路径属性**，不是配置属性。`PermissionGate.requireEnforcement()` 返回一个带私有 brand 的 `IsolationEnforcement`，真实适配器只能通过同用途的 `spawn` 启动进程。检查、Codex 只读、Codex 受限写入、Claude Code 只读与 Claude Code 受限写入分别校验和报告；其中一条启用不会自动授权其他用途。`isolationByPurpose` 按用途分别绑定证明记录，每个用途的 enforcementId、机制、证据与测量时间都要逐字段匹配。配置文件和普通对象不能注册启动器。
- `isolation` 证明文件只记录“有人在某台机器上测量过某个机制”，最多只能支持一个**已绑定且已实现**的 enforcement。没有为某个用途给出启动器配置时，该用途不装运，即使证明文件、`enforcementId`、证据内容全部完整，真实 Codex 与正式检查仍以 `PERMISSION_UNVERIFIED` 拒绝启动（回归测试会让检查命令写一个 marker 文件，并断言文件不存在）。`codex-write` 没有配置入口，因此始终拒绝。
- `LocalCheckExecutor`、`CodexCliExecutor`、`CodexCliHelm`、`ClaudeCodeExecutor`、`ClaudeCodeHelm` 在创建日志、构造参数之前就调用闸门；代码中不再保留普通 `child_process.spawn` 路径。
- 没有“全权限/关闭沙箱/退回普通子进程/强制放行”的降级开关。普通测试中的 fake（`src/testing/fakes.ts`）不提供隔离；Windows 固定夹具在测试适配器中施加隔离，但不经过这三条生产启动路径。
- Codex 参数集中构造：只读调用 `--sandbox read-only`；写入调用 `--sandbox workspace-write` 且附加 `sandbox_workspace_write.network_access=false`，明确区分“Codex 可以连模型服务”与“代理运行的命令可以联网”。危险参数（如 `--dangerously-bypass-approvals-and-sandbox`）会被直接拒绝。
- Claude Code 参数同样集中构造（见「受控 Claude Code」）：固定 `--restricted`、严格 MCP 配置、无会话持久化、manual 权限模式与 `--permission-prompts none`，不允许 bypass/auto 或借用普通会话设置里的权限允许；写入规则只从已批准 scope 生成。

## 尚未接通 / 需要 Windows 实测

1. **生产隔离启动路径**：仓库已提供[可单独安装和验证的 Windows 启动器](src/windows-launcher/README.md)。`checks`、`codex-readonly`、`claude-code-readonly` 与 `claude-code-write` 已有配置入口并在本机实测通过（Claude Code 受控入口尚未接入 Hub，#119 跟进），但都需要操作者自行安装、验证并填写配置；启动器、固定夹具或证明文件都不能让任一生产用途自动放行。`codex-write` 仍未接入。
2. **真实 Codex CLI**：`CodexCliHelm` / `CodexCliExecutor` 已按 codex-cli `0.172.0` 的实测输出校准（`--json` 是 JSONL 事件流，答案在最后一个 `agent_message`）。AppContainer 路线被上游 `openai/codex#45871` 阻断，当前可用的只有 job-only + Codex 自身 `unelevated` 沙箱的候选配置，其只读边界由 Codex 承担、报告标注为 `agent-sandbox`，仍需操作者签收。
3. **通用 Windows 检查**：已有 [AppContainer + Job Object 实验记录](experiments/windows-isolation/README.md)；真实工具链的支持范围见上文「正式检查的工具链范围（v0.1 实测口径）」，`node --test` 与 `npm` 包装器仍需专门的启动策略才能纳入。
4. **进程树退出边界**：Windows 测试适配器绑定启动器写入的 Job 完成凭据；启动器崩溃且凭据缺失时，即使 PID 已消失，仍阻止新任务和工作树清理。默认路径仍不能用 `taskkill /T /F` 或 PID 探测证明整棵进程树退出。生产需要独立监督器或等效机制提供可恢复的退出证明。
5. **跨进程取消运行中的任务**：目前运行中的任务只能由持有该实例锁的进程取消。
6. **CLI 真实运行**：`run / list / show / clean` 已有模拟流程；在实际隔离接入且经过实测前，`run` 不提供真实模式。

## 代码结构

```
src/
  cli.ts         终端模拟流程、任务审批、审阅和显式清理
  core.ts        编排：状态机、审批绑定、证据链、并发/恢复/清理
  state.ts       状态与合法迁移表
  agents.ts      Helm / 执行代理 / 检查执行器接口 + 严格结构化输出校验
  config.ts      仓库外本地配置加载与校验（检查快照来源）
  git.ts         worktree、状态、临时索引 diff、分支/清理
  db.ts          SQLite schema 与查询（node:sqlite）
  lock.ts        跨进程锁文件
  processes.ts   子进程登记、存活探测、树杀
  isolation.ts   强制启动路径模型（私有 brand + 硬拒绝状态）
  windows-launcher.ts  Windows 可信启动器的验证与 binding（仅代码调用，不由配置注册）
src/windows-launcher/  AppContainer + Job Object 启动器与安装/验证说明
scripts/install-windows-launcher.ps1  发布、安装并校验启动器
  permissions.ts 权限闸门：验证记录 + enforcement 绑定
  checks.ts      独立正式检查执行器（默认，受闸门保护）
  check-completion.ts  校验 Windows 实验启动器的 Job 完成凭据
  codex.ts       真实 Codex 适配器（受闸门保护，尚未实测）
  claude-code.ts 受控 Claude Code Helm / 执行器（Issue #118，受闸门保护）
  report.ts      报告模型与 Markdown 渲染
  testing/fakes.ts 确定性测试替身
src/hub/         v1 宿主：配置与鉴权、SQLite 迁移与 store、HTTP API、事件总线、
                手写 WebSocket、静态托管与 SPA fallback、宿主生命周期与 hub 命令
web/             前端子包：Vite + React，构建产物 web/dist 由宿主托管
test/            真实临时仓库上的端到端测试
```

## 测试覆盖

`npm test` 覆盖：

- 正常交付：批准 → 执行 → 检查 → 验收 → `ready_for_review`，报告、diff、SQLite 索引、无提交
- 未批准不执行、计划哈希不匹配、拒绝后不执行
- 入口工作区脏改动拒绝、非 Git / 无提交拒绝、dataDir 或配置在仓库内拒绝
- 新增文件进入 diff 与报告
- 必需检查失败（`failed`）、非必需失败不阻塞、无必需检查 → `unverified`
- 检查日志证据缺失 → `unverified`
- 检查后改动漂移 → `EVIDENCE_DRIFT` / `unverified`，保留 worktree 与报告
- Helm 验收审阅了不同 diff、输出非法、漏评条件 → `unverified`；Helm 明确拒绝 → `failed`
- 完整证明文件不能放行普通子进程（检查命令 marker 未创建、无日志）、普通对象不能伪造 enforcement
- 并发拒绝（同进程与跨进程锁）、历史仍可读、取消后释放
- 真实子进程崩溃：`interrupted`、不重派、存活子进程阻塞、确认退出后解除
- 清理拒绝未保存改动、保留报告、显式删分支
- Codex 参数边界、真实子进程存活与树杀
- 受控 Claude Code：参数/权限规则边界、无闸门与用途边界不足拒绝、按用途 attestation、日志与通道秘密脱敏、监督通道停止、未确认收据跨重启阻断；真实账户 env-gated 回归覆盖批准写入、越界拒绝、独立检查与失败阻断、正常停止

## 贡献与致谢

- **StarHelm 自动审计 Bot**（GitHub Actions）核对 PR 当前提交的远端审计记录，并回写 `starhelm/remote-audit` 状态。[审计记录格式](CONTRIBUTING.md#远端审计检查) · [工作流](.github/workflows/remote-audit.yml)
