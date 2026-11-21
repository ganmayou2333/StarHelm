# 星枢 · StarHelm

StarHelm 是 Windows 本地、单用户的开发任务编排工具。本仓库当前实现的是**后端核心**：任务状态机、SQLite 持久化、Git/worktree 管理、执行代理与检查执行器接口、审阅报告、并发互斥与崩溃恢复。

CLI 当前只支持模拟运行；正式 Codex 和检查命令尚未从 CLI 开放。不包含 HTTP 服务或图形界面。

技术栈：TypeScript + Node.js 24 + npm + 本地 SQLite（Node 内置 `node:sqlite`）。除 TypeScript 类型外无运行时依赖。

## 快速开始（测试）

```powershell
npm install
npm test          # 编译 + 运行全部测试（真实临时 Git 仓库 + 真实 SQLite）
```

测试使用临时仓库与临时 StarHelm 数据目录，不会触碰任何主仓库。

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
    "evidencePath": "C:\\StarHelm\\evidence\\isolation-2026-11-21.txt"
  }
}
```

规则：

- `repoPath` 必须是 Git 工作树根目录，入口工作区必须干净。
- `dataDir`、`worktreesDir`、配置文件本身都不能位于目标仓库内（会报 `PATH_INSIDE_REPO`）。
- 正式检查只来自这份配置。Helm 返回的任务单里若带 `checks` 字段整份任务单判为非法，模型无法增删或放宽正式检查。
- 检查在任务创建、Helm 拟单通过时被**快照**进 SQLite；人工确认后即使配置文件再改，也不会改变本次任务实际执行的检查。
- `isolation` 缺省时，真实 Codex 适配器与正式检查执行器一律拒绝启动（`PERMISSION_UNVERIFIED`）。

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
| `ready_for_review` | 可供人工审阅（成功终态） |
| `failed` | 失败终态（检查失败、执行失败、越界、漂移、Helm 拒绝等） |
| `unverified` | 未验证终态（无必需检查、证据缺失、权限边界未验证等） |
| `cancelled` / `interrupted` / `rejected` | 取消、崩溃中断、人工拒绝 |

关键约束：

- 只有 `approved` 才能 `runTask`；`awaiting_approval` 直接运行会得到 `APPROVAL_REQUIRED`。
- 确认必须同时提交 `approvedBy` 与 `planHash`；哈希不匹配得到 `APPROVAL_MISMATCH`。确认页展示的检查列表来自本地配置快照。
- 成功条件全部满足才标记 `ready_for_review`：至少一项必需检查、全部必需检查通过、检查前后 diff 一致、Helm 审阅的正是最终 diff 且认可全部验收条件。

## 证据链（为什么不会“假成功”）

1. **基线锁定**：入口工作区干净，记录 `baseSha`；任务 worktree 从该提交新建。
2. **实际改动**：用私有临时索引（`GIT_INDEX_FILE`）对基线做 `git add -A` + `git diff --cached`，新增文件也会进入 `diff.patch`；不触碰 worktree 真实索引，也不产生任何 commit。
3. **正式检查**：由 StarHelm 自己启动进程，记录退出码、耗时，把输出写入 `checks/<id>-a<attempt>.log` 并计算 SHA-256。执行代理自述的测试结果只作为“未采信声明”记入报告。
4. **漂移检测**：检查结束后重新采集 diff；与执行结束时不一致 → `EVIDENCE_DRIFT`，不再进入验收。
5. **验收绑定**：Helm 必须回传 `reviewedDiffSha256`，且必须等于检查后的最终 diff；缺字段、越界 id、漏评验收条件、非 JSON 等都判为 `HELM_INVALID_ACCEPTANCE`，不是成功。
6. **未验证 ≠ 检查失败**：必需检查失败是 `failed`（`CHECK_FAILED`）；没有必需检查或缺少日志证据是 `unverified`。

`diff.patch`、检查日志、`executor.log`、`report.json`、`report.md` 全部位于 `dataDir` 下，不在目标仓库内。SQLite 的 `artifacts` 表保存报告索引，`tasks`/`check_runs`/`evidence` 保存任务状态与证据指纹。

## 交付与清理

- 成功、失败、取消、中断都保留 worktree、分支、日志与报告；StarHelm 不会自动 commit、push、merge，也不会自动清理。
- `cleanupTask(id, { confirm: true })` 只允许终态任务；worktree 存在任何未提交改动（包括新增未跟踪文件）时拒绝删除（`WORKTREE_DIRTY`）并列出文件。
- 清理只删 worktree；报告永远保留。分支默认保留，只有显式 `deleteBranch: true` 且确认该分支没有超出基线的提交时才删除。

## 并发、取消与恢复

- 同一 `dataDir` 通过锁文件（`starhelm.lock`，含 pid/instanceId/taskId）跨进程互斥，且 SQLite 中记录唯一活动任务。第二个任务直接报 `TASK_BUSY`，**不排队**；历史读取不加锁，仍可用。
- 锁文件为空/损坏时不是猜测“已退出”，而是报 `LOCK_UNCERTAIN` 并阻止新任务。只有确认持有者进程已退出才会清理陈旧锁。
- `cancelTask` 会中止当前阶段、尝试杀掉已登记的子进程（Windows 用 `taskkill /T /F`），保留现场；取消后实例可立即接受新任务。运行中的任务需由持有它的进程取消（跨进程取消会得到 `TASK_BUSY`）。
- 崩溃后重新打开实例会自动把停在 `preparing/approved/running/checking/verifying` 的任务标为 `interrupted`，写中断报告，**不自动续跑或重派**。若仍有子进程存活，实例级屏障阻止任何新任务，直到 `resolveInterruption(id, { confirmProcessesStopped: true })` 且确认进程已全部退出。
- `awaiting_approval` 的任务在重启后保持可确认，不会自动执行；它仍占用实例，直到被批准执行、拒绝或取消。

## 权限边界（重要）

worktree 不是沙箱。真实 Codex 与正式检查在 Windows 权限边界被实测并登记之前，必须拒绝运行：

- `LocalCheckExecutor` 与 `CodexCliExecutor` / `CodexCliHelm` 在启动任何进程前调用 `PermissionGate.assert()`。
- 没有 `isolation` 配置 → `PERMISSION_UNVERIFIED`；证据文件缺失、内容过短或不含所声明的机制 → 同样拒绝。
- 当前权限闸门只检查证明文件，**并不会给子进程应用 Windows 隔离**。不要通过添加 `isolation` 配置来启用真实适配器。CLI 仅使用明确标注的 fake，不代表隔离。
- Codex 参数集中构造：只读调用 `--sandbox read-only`；写入调用 `--sandbox workspace-write` 且附加 `sandbox_workspace_write.network_access=false`，明确区分“Codex 可以连模型服务”与“代理运行的命令可以联网”。危险参数（如 `--dangerously-bypass-approvals-and-sandbox`）会被直接拒绝。

## 尚未接通 / 需要 Windows 实测

1. **真实 Codex CLI**：`CodexCliHelm` / `CodexCliExecutor` 的调用与 JSON 解析按当前假设实现，尚未对已安装的 Codex 版本实测命令行参数与 `--json` 输出格式；启用前需用真实 Codex 校准。
2. **Windows 隔离机制**：Job Object + restricted token（或 AppContainer）尚未在本机验证；`isolation` 证明文件必须来自真实越权/联网/临时目录访问测试。
3. **进程树退出边界**：`taskkill /T /F` 后子进程是否必然退出、PID 复用、以及“已杀但 short-lived 孙进程仍存活”的判定需要真实 Windows 压测；当前实现以 pid 存活探测为准，探测不到就保持实例阻塞。
4. **跨进程取消运行中的任务**：目前运行中的任务只能由持有该实例锁的进程取消。
5. **CLI 真实运行**：`run / list / show / clean` 已有模拟流程；在实际隔离接入且经过实测前，`run` 不提供真实模式。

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
  permissions.ts 隔离证明闸门
  checks.ts      独立正式检查执行器（默认，受闸门保护）
  codex.ts       真实 Codex 适配器（受闸门保护，尚未实测）
  report.ts      报告模型与 Markdown 渲染
  testing/fakes.ts 确定性测试替身
test/            真实临时仓库上的端到端测试
```

## 测试覆盖

`npm test` 覆盖：

- 正常交付：批准 → 执行 → 检查 → 验收 → `ready_for_review`，报告、diff、SQLite 索引、无提交
- 未批准不执行、计划哈希不匹配、拒绝后不执行
- 入口工作区脏改动拒绝、非 Git / 无提交拒绝、dataDir 或配置在仓库内拒绝
- 新增文件进入 diff 与报告
- 必需检查失败（区分于未验证）、非必需失败不阻塞、无必需检查 → `unverified`
- 检查日志证据缺失 → `unverified`
- 检查后改动漂移 → `EVIDENCE_DRIFT`
- Helm 验收审阅了不同 diff、输出非法、漏评条件、明确拒绝
- 并发拒绝（同进程与跨进程锁）、历史仍可读、取消后释放
- 真实子进程崩溃：`interrupted`、不重派、存活子进程阻塞、确认退出后解除
- 清理拒绝未保存改动、保留报告、显式删分支
- 权限闸门拒绝、Codex 参数边界、真实子进程存活与树杀
