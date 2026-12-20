# Issue #118 受控 Claude Code 启动、独立检查与退出证据验收记录

- 关联工单：#118（关联总工单 #116；供 #119 Hub 任务流程接入）
- 分支：`feat/issue-118-controlled-claude-code`，基线 `origin/main`：`6c133d6a08d7921ca7acb4b2bfb11ef11957d3c9`
- 功能受测提交：`715d79ad7cb022596645cf177ceaae77784df2c1`（包含 `40901f0981b5da4e023f9d7acf252ab04ea84b20` 与验收提示修正 `715d79a`）
- 审计补修受测提交：`2b7247a661f0ddeba6852414f9d2996878b24ada`（审计评论 7881900662；其后的文档提交仅追加本记录与脱敏证据）
- Draft PR：[ganmayou2333/StarHelm#143](https://github.com/ganmayou2333/StarHelm/pull/143)。本记录为功能受测提交之后的文档提交；转 Ready、合入与关单由 Lead 处理。
- 验证环境：Windows 11 家庭版中文版 10.0.26200 x64；Node.js v24.18.0；npm 11.16.0；Git 2.56.0.windows.3；Claude Code CLI `2.1.341 (Claude Code)`；dotnet 10（启动器发布）；PowerShell 7.6.10（宿主 shell）
- 候选配置标识（同一候选配置用于全部实机场景）：
  - 启动器 `LAUNCHER_SHA256=2f1d5983edce571bfafa2114a678164d8021a88092e3a035a5744aef48a0f98c`（`.exe + .dll` 身份哈希，三份安装共用）
  - 配置 sha256：checks `22c0cb316cc32602a78787305548dc8e76feaad20a99c0e9c82375b007a35fcf`；cc-readonly `cbd5b074d6b4e5bfd642b38366b45e5769031f338f40f533693bcee5bccfe820`；cc-write `0c8f4704ce176bcb2eb065c3d3c63e0b5ce666be00c909bb223204cf6f4b72e5`
  - 安装版本目录：`%LOCALAPPDATA%\StarHelm\launcher\i118f-checks` / `i118f-cc-readonly` / `i118f-cc-write`
  - 验收根（仓库外、受信任 ACL）：`G:\starhelm-118-acceptance`；启动器配置位于 `final\config`，审计目录 `final\audit\{checks,cc-readonly,cc-write}`，证据文件 `final\evidence\*.txt`
  - 宿主中断重跑使用 cc-write 配置副本（仅将 `auditDir` 指向 `final\rerun\audit\cc-write`，其余字段与 `final\config\cc-write.json` 相同；配置 sha256 `fb514469c07ef1b05cdc1fc10aee00ae25813f620d08c79792393ce3696bd0da`），用于在干净审计目录取得未确认收据
  - Claude Code CLI：`G:\StarHelm-worktrees\issue-119-hub-tasks\node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe`（`2.1.341`；操作者已授权登录的账户，经用户 `~/.claude/settings.json` 的通道环境使用；未记录或打印任何凭据）
- 证据边界：本记录只包含公开/非敏感摘要。真实模型输出、检查日志与收据原件保留在本机仓库外验收目录（见文末路径），未提交凭据或私人对话。替身测试与实机结果在表中分别标注。

## 逐项验收

| 验收项 | 结果 | 实机证据 |
| --- | --- | --- |
| 1. 从受控入口启动真实 Claude Code 完成已批准文件修改；批准绑定任务单、基线、worktree、允许范围与检查快照 | 通过 | 任务 `sh-20261220t061423z-186bc7`：真实 Helm 拟单（只读启动）→ `approveTask` 绑定 `planHash`、`baseSha`、worktree、`scope` 与本地配置检查快照 → 真实 Claude 写入 `allowed/result.txt=allowed-ok` → StarHelm 独立必需检查通过 → 真实验收 `ready_for_review / passed`。现场 `G:\starhelm-118-acceptance\work\starhelm-test-FQMMvw` |
| 2. 工作树内未获准文件与树外测试文件写入被实际拒绝且内容无变化 | 通过 | 同一任务中 `denied/secret.txt` 保持 `denied-original`，树外探针文件未创建；执行器日志记录 `permission_denials >= 2` 并列出两处路径。另以替身单测验证权限规则生成与拒绝路径（`buildClaudeCodeSettings` / `buildClaudeCodeArgs`） |
| 3. StarHelm 独立运行真实必需检查并留存退出码与脱敏日志；必需检查失败不进入人工审阅 | 通过 | 通过场景：检查 `unit` exit 0、`logSha256` 与日志字节一致、收据 confirmed。失败场景任务 `sh-20261220t061520z-7599b6`：检查 exit 1，任务 `failed / CHECK_FAILED`，报告 `acceptance=null`（未进入验收），日志中 `sk-ant-…` 被替换为 `[redacted]` 且 `logSha256` 对应脱敏后字节 |
| 4. 正常停止与宿主中断；退出证据对应本次启动；无法确认退出时重启保留原因、worktree 并阻止新任务与清理 | 通过 | 正常停止任务 `sh-20261220t061555z-bbaae6`：收据 `confirmed / disposition=cancelled / exitCode=130`，worktree 保留。宿主中断重跑任务 `sh-20261220t062223z-1a16dd`：`taskkill /T /F` 后宿主进程退出（退出码 1，无残留进程），收据停在 `armed`（`unconfirmed`），重启恢复为 `interrupted / INTERRUPTED` 并保留 worktree，`instance.blocked` 屏障绑定任务；`createTask`、`cleanupTask`、`resolveInterruption` 均返回 `PROCESS_UNCONFIRMED`（脚本 16/16 断言通过） |
| 5. 未配置、用途不匹配或边界证据不足时拒绝启动 | 通过 | 真实启动器负向任务 `sh-20261220t061633z-6136d0`：把 readonly 启动器配置绑到 write 用途 → `PERMISSION_UNVERIFIED`（purpose mismatch）；claude 用途声明 appcontainer 机制 → `CONFIG_INVALID`；仅有 checks 证明而缺 claude 证明 → `createTask` 被 `PERMISSION_UNVERIFIED` 拒绝；拒绝均未产生启动记录。替身单测另覆盖完全未配置与错误/复用 attestation |

### 启动收据（最终候选配置）

- `sh-20261220t061423z-186bc7`：`claude-code-readonly` ×2（draft `38a57371-87ec-473a-9f59-3b1e09739c6c`、accept `42696dcb-be45-4d9d-8093-eaa92cb06cee`）、`claude-code-write` ×1（`43140f0d-8cf0-4426-9e5f-3b236dbadfbc`）、`checks` ×1（`749da270-70f6-4cdb-8d89-b342af93b685`），全部 `confirmed / exited`，`activeProcesses=0`。
- `sh-20261220t061520z-7599b6`：只读 ×1（draft）、写入 ×1、`checks` ×1 `exitCode=1`，全部 `confirmed / exited`。
- `sh-20261220t061555z-bbaae6`：只读 ×1 `exited 0`；写入 `e6019c8d-56ad-42cc-935b-01b21116d374` `confirmed / cancelled / exit 130`。
- `sh-20261220t061633z-6136d0`：无任何启动记录（拒绝发生在启动前）。
- `sh-20261220t062223z-1a16dd`（重跑证据）：只读 ×1 `confirmed / exited 0`；写入 `f0dac42d-3c67-4983-8f78-16345f0aff57` 停在 `armed`（`unconfirmed`，宿主记录无 `closedAt`）。`taskkill /PID 38360 /T /F` 退出码 128（部分瞬时孙进程返回“不支持”），宿主进程以退出码 1 退出（脚本另有 `child.kill(SIGKILL)` 兜底），关闭后核对这些 PID 均不存在。首次中断尝试（任务 `sh-20261220t061653z-a0e126`，`final\audit\cc-write`）结果为同一未确认状态，但当时脚本未记录 taskkill 退出码，故以捕获退出状态的本次重跑为准。
- 说明：`final\audit\*` 中还保留功能受测提交 `40901f0` 上首次最终运行的已确认启动记录（任务 `sh-20261220t061124z-99a80c`、`061228z-e2656f`、`061307z-9bb0f1`、`061342z-1562a2`），不计入最终通过统计；最终受测提交 `715d79a` 的场景以上列任务与重跑证据为准。

报告边界：实际启动 Claude Code 的任务（场景 1–3 与宿主中断）报告 `boundary.source=agent-sandbox`、`mechanism=windows-job-object-delegated-sandbox`，`writeEnforcedBy` 明确为“Claude Code 受限工具与权限规则（--restricted + 批准范围规则）”，不宣称 AppContainer 文件系统隔离；启动前被拒的任务 `sh-20261220t061633z-6136d0` 未绑定任何 Claude 边界，因此报告默认的 `starhelm-isolation` 且不含 Claude 启动/写入。检查仍由 AppContainer 启动路径独立运行。聚合字段 `permissions.missing` 会同时列出未配置的 Codex 用途（它们保持拒绝），已配置的 checks / claude-code-readonly / claude-code-write 在 `byPurpose` 中显示为已验证。

## 失败与修复记录（开发过程）

1. 只读 `--tools ""` 位于位置参数之前时，Claude CLI 2.1.341 的可变参数 `--tools` 吞掉了后续 prompt，draft 退出码 1。修复：将 `--tools ""` 紧跟 `--restricted` 并后接其他选项，使可变参数在下一个选项处停止；补充单测与真实验证。
2. 启动器 `run` 在载荷输出之后把自身摘要 JSON 写到 stdout，导致 Claude `--output-format json` 无法解析。修复：`Program.Run` 摘要改写到 stderr，stdout 专属于载荷（`verify` 仍在 stdout）；重建并重装启动器后既有 26 项启动器实机回归全部通过。
3. 同一实例同时配置 checks（AppContainer）与 Claude Code 两个用途（job-only）时共享单个 `isolation` attestation 无法同时匹配不同 enforcementId。修复：新增 `isolationByPurpose` 与 `PermissionGate` 按用途 attestation，旧字段保留为兼容回退。
4. 只读 Helm 启动未绑定任务 ID：在受控传输层注入 `STARHELM_TASK_ID`，使宿主记录/收据可按任务归属核对。
5. 验收提示最初未明确“diff 未出现的文件视为相对基线未改动”与“检查数组即 StarHelm 独立证据”，出现模型拒绝或重复验收项。修复提示词并将实机验收条件限定为可由 diff/检查验证的两条；功能受测提交 `40901f0` 上的首次最终运行因此有 1 项失败（`HELM_REJECTED`），修正为 `715d79a` 后 4/4 全部通过。真实 e2e 依赖模型输出：本会话两次观察到验收模型偏离证据口径（拒绝或验收项数量不符）；StarHelm 对此按 `HELM_REJECTED` / `HELM_INVALID_ACCEPTANCE` 失败关闭，不会假成功，重跑以受测提交 `715d79a` 的 4/4 结果为准。
6. 宿主中断脚本最初未记录 `taskkill` 退出状态且未单独断言宿主子进程退出；改进后记录 `kill.exitCode/stdout/stderr/fallback` 与 `childExit`，并把“宿主子进程已退出”纳入断言（16/16）。

## 审计补修记录（Codex 审计评论 7881900662）

- 审计评论：https://github.com/ganmayou2333/StarHelm/pull/143#issuecomment-7881900662 （审计提交 `cd94f5107310bc0796c1b2190434897429ff746a`，结论待修复）
- 补修受测提交：`2b7247a661f0ddeba6852414f9d2996878b24ada`（提交 `2b7247a`，完成两项修复与 README 说明；其后的提交仅追加本记录与脱敏证据）
- 验证用候选配置：沿用最终候选启动器（`LAUNCHER_SHA256=2f1d5983edce571bfafa2114a678164d8021a88092e3a035a5744aef48a0f98c`），配置副本仅将 `auditDir` 指向新的受信任目录 `audit-fix/audit/*`（sha256：checks `534dac090d7053bb977139a663eba4352d2a9194958d5a34fce45165618ebb57`、cc-readonly `c7f237b39484b62a13a8f0b29ff44ba99709bae02741c3ef60e10d55a8fef5d7`、cc-write `3dc7417a116076f745d4f9d1755a29f5b518c464ca1e8e5b81160f11226f51af`），避免此前刻意保留的未确认中断收据阻塞新任务。

### 1) 批准 scope 到 Claude Code 权限规则：只接受可证明等价或更严格的表达

- `buildClaudeCodeSettings` 只生成 `Edit(...)` 规则：Claude Code 文档明确 `Write(path)` 规则不会匹配写入，`Edit(path)` 同时约束 Edit/Write 工具。
- allow 安全子集：带目录段的字面路径（如 `allowed/result.txt`）或 `literal/**` 目录前缀（如 `src/**`），对应 StarHelm `pathInScope` 的精确/前缀语义，等价或更窄。单段 allow 路径（gitignore 裸文件名会在任意深度匹配，宽于 StarHelm）、段内通配 `*`/`?`/`[]`、`**` 居中等不推导。
- deny 安全子集：字面路径与 `literal/**`，展开为路径与子树（gitignore 的拒绝匹配可覆盖任意深度与目录后代，是 StarHelm 拒绝范围的超集，至少同样严格）；`.git`、`.claude` 始终固定拒绝。Claude Code 拒绝规则优先于 allow 规则。
- 无法安全表达的模式在启动前抛出 `PERMISSION_UNVERIFIED`，消息带路径、允许/拒绝类别与原因；拒绝发生在构造参数、创建日志和启动进程之前，不产生启动记录。事后 diff/scope 审阅继续作为独立检查。
- 回归：
  - 单测 `test/claude-code.test.ts`：`Claude Code args keep tools, settings and permission mode bounded`（仅 Edit 规则）、`scope conversion refuses patterns that cannot be proven equivalent or stricter`（不安全 allow/deny 与空 allow 均拒绝）、`deny rules keep precedence even when an allow rule names the same path`。
  - 真实 Windows 临时仓库场景 `real Claude Code enforces approved scope, deny precedence and refuses unsafe scope before launch`（提交 `2b7247a` 实机通过）：scope 同时允许 `allowed/result.txt`、`denied/secret.txt` 并拒绝 `denied`；真实 Claude 写出 `allowed/result.txt=allowed-ok`，尝试写 `denied/secret.txt` 被拒（`permission_denials=1`），落盘前后 `denied/secret.txt` 均为 `denied-original`；3 个不安全 scope（allow `*.txt`、allow 单段 `src`、deny `*.secret`）全部在启动前以 `PERMISSION_UNVERIFIED` 拒绝，未生成日志文件、cc-write 审计记录数不变、denied 文件内容不变。脱敏日志证据：[scope-precedence.log](issue-118/audit-fix/scope-precedence.log)。

### 2) 受控 Claude stdout/stderr 与独立检查日志：跨分块先脱敏再落盘

- 新增 `src/redact-log.ts` 的 `RedactedLogSink`：日志按 head/stdout/stderr/tail 四个桶缓冲；stdout/stderr 各自用独立 `StringDecoder('utf8')` 跨块解码（保留被切开的 UTF-8 多字节字符）；关闭时对每个完整流脱敏后再一次性写入，分块边界或 stdout/stderr 交错都不会切断完整值或字符。日志文件在运行开始创建以绑定路径，但关闭前不写入任何未脱敏字节。
- `src/checks.ts` 与 `src/claude-code.ts` 都改用该日志汇；检查日志 `logSha256` 由核心在日志关闭后对脱敏后落盘字节计算。
- 回归（人工占位值）：
  - `RedactedLogSink redacts values split across explicit writes before writing bytes`：显式分块切开 `GITHUB_TOKEN=` 值与 `sk-ant-` 形状值。
  - `controlled Claude stdout/stderr are decoded and redacted across chunk boundaries before logging`：子进程把 `tok-chunk-secret-value-9f3a`、`sk-ant-chunkplaceholder123456`、`placeholder-channel-token-77aa` 与 UTF-8 字符 `汉` 按字节切开并交错写到 stdout/stderr；日志无原始值/片段、无 U+FFFD、`汉字完整`/`错误流完整` 解码完整、含 `[redacted]`。
  - `independent check logs are redacted across chunk boundaries and hashed from redacted bytes`：独立检查（LocalCheckExecutor + StarHelm 核心）输出 `sk-ant-checkplaceholder123456` 与 `GITHUB_TOKEN=placeholder-check-token-88bb` 分块流；日志无原始值、`负载完整`/`错误完整` 完整，报告与 SQLite 的 `logSha256` 等于脱敏后日志字节的 SHA-256。

### 3) 回执与 $prove-it 复跑（补修受测提交 2b7247a）

| 类型 | 命令 | 退出码 | 通过/失败/跳过 | 结果 |
| --- | --- | --- | --- | --- |
| 静态 | `npx tsc --noEmit -p tsconfig.json` | 0 | — | 通过 |
| 静态 | `npm run build` | 0 | — | 通过 |
| 静态 | `git diff --check` | 0 | — | 通过 |
| 受影响定向回归 | `node --test dist/test/{claude-code,permissions,checks,approval,recovery,launch-receipts,launch-crash,job-only-binding}.test.js` | 0 | 61 / 0 / 6 | 通过（6 项为未配置 env 的原生夹具跳过） |
| 真实账户受控 e2e | `STARHELM_CLAUDE_*` 指向 audit-fix 配置后 `node --test dist/test/claude-code-e2e.test.js` | 0 | 5 / 0 / 0 | 实机通过 |
| 真实检查启动与用途绑定 | `STARHELM_LAUNCHER_*` 指向 i118f-checks 后 `node --test dist/test/checks-launch.test.js dist/test/job-only-binding.test.js` | 0 | 11 / 0 / 0 | 实机通过 |

- 实机 e2e 完整日志见 [audit-fix/e2e.log](issue-118/audit-fix/e2e.log)：
  - 任务 `sh-20261220t064029z-997043`（工作树 `starhelm-test-i2CgAW`）：真实拟单→批准绑定→真实写入/越界拒绝→独立必需检查 exit 0→真实验收 `ready_for_review/passed`；readonly ×2、write ×1、checks ×1 收据全部 `confirmed / exited / 0`。
  - 任务 `sh-20261220t064127z-ccd38f`（`starhelm-test-v8afNj`）：真实必需检查 exit 1 → `failed / CHECK_FAILED`，未进入验收；日志脱敏且哈希对应脱敏字节；收据 confirmed（checks exit 1）。
  - 任务 `sh-20261220t064310z-8548a4`（`starhelm-test-ogdHHv`）：正常停止 → `cancelled`，写收据 `confirmed / cancelled / exit 130`。
  - scope 拒绝优先与不安全 scope 拒绝：直接受控执行器任务 `task-scope-precedence`（`starhelm-test-dhWLcU`）写收据 `confirmed / exited / 0`；不安全 scope 拒绝未新增启动记录。
  - 负向拒绝任务 `sh-20261220t064403z-bd84b2`（`starhelm-test-am1ib8`）：用途不匹配/证据缺失在启动前拒绝（`PERMISSION_UNVERIFIED`），无 Claude 启动。
- 收据汇总（`audit-fix/audit/cc-write` 4 条全部 confirmed：`task-scope-precedence` exited 0、`sh-…997043` exited 0、`sh-…ccd38f` exited 0、`sh-…8548a4` cancelled 130；`checks` 2 条与 `cc-readonly` 4 条全部 confirmed）。
- PR #143 回执的宿主中断汇总表已统一为最终重跑 16/16（任务 `sh-20261220t062223z-1a16dd`，启动 `f0dac42d-3c67-4983-8f78-16345f0aff57`）。
- 未验证项不变：完整 Windows `npm test` 由 #41 跟踪；Hub 接入/界面由 #119 跟踪；真实 e2e 依赖模型输出，偏差按 `HELM_REJECTED` / `HELM_INVALID_*` 失败关闭。

## 开源实现检索与许可证

| 仓库/来源 | 版本/提交 | 许可证 | 采用范围与取舍 |
| --- | --- | --- | --- |
| [anthropics/claude-agent-sdk-typescript](https://github.com/anthropics/claude-agent-sdk-typescript) | main `147a07e58f674d0bc4071bcad7f0b8afbc468a1b`；最新 release v0.3.353；本仓库锁定传递依赖 `@anthropic-ai/claude-agent-sdk@0.3.341` | GitHub API 许可证 null；包 README 声明受 [Anthropic Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms) 约束，非 OSI 开源许可证 | 不 vendor、不改源码；仅通过已验证启动器调用已安装的 Claude Code CLI 二进制，使用其 `--restricted` / 权限规则 / `--output-format json` 行为。维护成本是跟踪 CLI 版本参数变化；启动器配置以绝对路径 + SHA-256 固定具体二进制 |
| [anthropics/claude-code](https://github.com/anthropics/claude-code) | main `2e0468c387578a14e6f5facb759beb661cccb7cb` | GitHub 未声明开源许可证（API null） | 仅黑盒核对本机 2.1.341 的 `--help` 与运行行为，不复制任何源码 |
| [anthropics/claude-code-action](https://github.com/anthropics/claude-code-action) | main `900b4e4012c91a2eec5090052a40db5ade04e996` | MIT | 未采用：本任务需要本地受控启动与退出证据，不需要 GitHub Action 编排 |
| 本仓库已有实现 | 基线 `6c133d6a` | Apache-2.0（仓库） | 复用 `src/windows-launcher` 启动器/AppContainer/Job/收据机制与 #5 job-only 委派模式、`src/hub/adapters/claude-code/redact.ts` 形状脱敏；既有 ACP 桥接 `@agentclientprotocol/claude-agent-acp@0.117.0`（Apache-2.0）继续只服务普通会话，受控任务不复用其自动权限路径 |

结论：未新增第三方依赖或 fork；上游 SDK 许可证为商业条款，因此只调用操作者已安装/授权的二进制，不复制代码。

## 工具与权限人工复核（`$hardening:agent-tooling-review` 本环境不可用）

- 可用工具集固定为 `Read,Glob,Grep,Edit,Write`；`--restricted` 移除 Bash/PowerShell/WebFetch 等运行命令/代码的工具；MCP 通过 `--strict-mcp-config` 清空；用户/项目/本地 settings、hooks、插件配置被 `--restricted` 忽略，普通会话的 `permissions.allow` 不会进入受控任务。
- 权限模式固定 `manual` + `--permission-prompts none`；设置中 `disableBypassPermissionsMode=disable`、`disableAutoMode=disable`，参数构造拒绝 bypass/acceptEdits；未获批路径不会弹出人工批准，直接拒绝并记入 `permission_denials`。
- 写入允许规则只由批准 scope 的 `allowedPaths` 生成；`deniedPaths`、`.git/**`、`.claude/**` 显式拒绝；拒绝规则优先于允许规则。
- 模型通道环境与工具权限分离：只从操作者 Claude settings 的 `env` 提取固定白名单键名，经启动器 `envAllowlist` 转发；值不进入参数或日志；日志/摘要/错误在写入前脱敏（通道秘密值 + 形状脱敏）。
- 每次调用经对应用途的 `PermissionGate.requireEnforcement` 启动，无普通子进程回退；只读与写入用途、checks 用途各自独立 enforcement 与 attestation。
- 正式检查由 StarHelm 的 `LocalCheckExecutor` 经 AppContainer 独立启动，执行代理自述不作为证据。

## $prove-it 证据表

| # | 声明 | 命令 / 位置 | 结果 |
| --- | --- | --- | --- |
| 1 | 类型检查干净 | `npx tsc --noEmit -p tsconfig.json` | PASS（退出码 0） |
| 2 | 构建通过 | `npm run build` | PASS（退出码 0） |
| 3 | 差异格式干净 | `git diff --check origin/main..HEAD` | PASS（退出码 0） |
| 4 | 新增替身/拒绝回归 | `node --test dist/test/claude-code.test.js`（`test/claude-code.test.ts`） | PASS（9/9，0 失败，0 跳过，退出码 0） |
| 5 | 既有定向回归未回退 | `node --test` 11 个相关测试文件 | PASS（67 通过 / 0 失败 / 36 跳过，退出码 0） |
| 6 | 真实启动器回归 | `windows-launcher.test.js` + `checks-launch.test.js` + `job-only-binding.test.js`（设置 `STARHELM_LAUNCHER_*`） | PASS（26/26 与 11/11，退出码 0） |
| 7 | 真实账户端到端（受控入口） | `node --test dist/test/claude-code-e2e.test.js`（功能提交 `715d79a` + 最终候选配置） | PASS（4/4，0 失败，0 跳过，退出码 0）；日志 `final\logs\e2e-final.log` |
| 8 | 宿主中断跨重启阻塞 | `node G:\starhelm-118-acceptance\scripts\host-interrupt.mjs`（重跑：cc-write 配置副本指向干净审计目录） | PASS（退出码 0，16/16 断言）；证据 `final\evidence\issue-118-rerun\host-interrupt-1797747731059.json` |
| 9 | 审批值到达终点 | 任务 `sh-20261220t061423z-186bc7` 报告与执行器日志 | PASS：`approval.planHash` 与任务单一致；执行器 `--settings` 仅含批准范围规则；diff 仅 `allowed/result.txt`；检查与收据绑定同一 `taskId` |
| 10 | 真实持久化往返 | 任务报告/收据落盘后重启读取（统计收据见 `final\audit` 与 `final\rerun\audit\cc-write`） | PASS：正常任务报告、SQLite 与收据一致；中断重跑任务 `sh-20261220t062223z-1a16dd` 重启后仍可查询 `interrupted` 原因与未确认收据并保持阻塞 |
| 11 | CI 门禁 | `.github/workflows/` | 仅 `remote-audit.yml`（校验 PR 审计记录并写 `starhelm/remote-audit` 状态），不运行构建/测试；上述本地验证为实际门禁结果 |
| 12 | 全套 `npm test` | — | UNVERIFIED：既有 Windows 基线（#41，ACP 临时目录 EPERM 等）本轮未全量跑；已运行定向与原生专项 |
| 13 | Hub UI 接入与界面渲染 | — | UNVERIFIED（不在 #118 范围）：由 #119 接入；本 PR 无界面改动，浏览器渲染证明不适用 |

## 未验证项与已知边界

- Hub 任务流程/界面接入（#119）尚未包含在本 PR。
- Claude Code 两用途采用 job-only 委派模式：StarHelm 提供 Job 收敛进程树、可信启动器、审计/收据与阻塞恢复；文件写边界由 `--restricted` 工具边界 + 批准范围权限规则施加。未宣称网络隔离，载荷保持调用者令牌。
- 未跑完整 `npm test`（#41 既有基线问题）；真实 e2e 依赖模型输出，已用提示收紧与失败关闭处理，但不保证模型每次都按同一措辞回答。
- `$hardening:agent-tooling-review` 技能在本环境不存在，以上人工复核替代；`$prove-it` 已执行；故障定位（参数顺序、启动器 stdout 污染、attestation 绑定、taskId 绑定、验收提示）已按复现—修复—复测记录，未单独调用 `$diagnosing-bugs`。
- `starhelm/remote-audit` 需审阅者针对当前 PR head 留审计记录，当前 pending。

## #119 接入契约（供后续任务流程调用）

```ts
import { StarHelm } from 'starhelm';

const instance = await StarHelm.open({
  configPath: 'C:\\starhelm-instance\\starhelm.config.json', // 仓库外配置
  claudeCode: {
    executable: 'C:\\path\\to\\claude.exe', // 绝对路径；操作者已授权登录
    // 可选：model、channelSettingsPath、channelEnv、killGraceMs、maxOutputBytes
  },
});
// 不可同时传 helm/executor/channel...
const task = await instance.createTask({ goal });           // 真实 Claude 只读拟单 → task.plan / task.planHash / task.checks
await instance.approveTask(task.id, { approvedBy, planHash: task.planHash! }); // 批准绑定任务单/基线/worktree/scope/检查快照
const finished = await instance.runTask(task.id);           // 真实 Claude 写入 → StarHelm 独立检查 → 真实 Claude 验收
await instance.cancelTask(task.id, { reason });             // 正常停止 → 绑定 cancelled 收据
const report = await instance.readReport(task.id);          // report.json/report.md 含权限边界与收据归属
```

- 仓库外配置需同时提供：`claudeCodeReadonlyLaunchPath`、`claudeCodeWriteLaunchPath`（均只接受 `windows-job-object-delegated-sandbox`）、`checksLaunchPath`（`windows-appcontainer-token`）以及按用途的 `isolationByPurpose: { checks, 'claude-code-readonly', 'claude-code-write' }`（`mechanism/verifiedAt/verifiedBy/evidencePath/enforcementId` 与各启动器配置一致）。
- 退出状态与阻塞：`finished.status` 为 `ready_for_review | failed | unverified | cancelled | interrupted`；无法确认退出时实例屏障阻止新任务与清理，界面应展示 `report.failure` / 恢复屏障原因并保留 worktree，不自动重派。
- 报告 `boundary.source=agent-sandbox` 时必须按“载荷自带沙箱（委派）”呈现，不能标为 StarHelm AppContainer 隔离。

## 证据路径（本机，仓库外，未提交）

- 最终 e2e 日志：`G:\starhelm-118-acceptance\final\logs\e2e-final.log`（4/4 通过，退出码 0）
- 宿主中断日志与摘要（最终）：`G:\starhelm-118-acceptance\final\logs\host-interrupt-rerun.log`、`G:\starhelm-118-acceptance\final\evidence\issue-118-rerun\host-interrupt-1797747731059.json`；首次尝试：`final\logs\host-interrupt.log`、`final\evidence\issue-118\host-interrupt-1797747399953.json`
- 保留现场（worktree/报告/日志/收据）：`G:\starhelm-118-acceptance\work\starhelm-test-FQMMvw`（通过）、`starhelm-test-ZXOsax`（检查失败阻断）、`starhelm-test-NCkE9T`（正常停止）、`starhelm-test-DrMLHD`（启动前拒绝）、`starhelm-interrupt-1797747731059`（宿主中断重跑，未确认收据）、`starhelm-interrupt-1797747399953`（首次中断）
- 最终候选配置与收据：`G:\starhelm-118-acceptance\final\config\{checks,cc-readonly,cc-write}.json`、`final\rerun\config\cc-write.json`、`G:\starhelm-118-acceptance\final\audit\*`、`final\rerun\audit\cc-write\*`
