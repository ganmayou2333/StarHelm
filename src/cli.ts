#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import {
  FakeCheckExecutor, FakeExecutor, FakeHelm, StarHelm, isStarHelmError,
  type PlanSnapshot, type StarHelmEvent, type TaskSnapshot,
} from './index.js';
import { runHubCommand } from './hub/cli.js';

const help = `StarHelm — Windows 本地任务编排（当前仅支持模拟运行）

用法：
  starhelm run --config <文件> --demo --goal <任务描述>
  starhelm list --config <文件>
  starhelm show <任务 ID> --config <文件>
  starhelm review <任务 ID> --config <文件>
  starhelm graph <任务 ID> --config <文件>
  starhelm org [--file <组织 JSON>]
  starhelm clean <任务 ID> --config <文件>
  starhelm hub [--port <端口>] [--no-open] [--data-dir <目录>] [--repo <仓库>]

--demo 使用模拟 Helm、执行代理和检查器；不会运行 Codex 或配置中的检查命令。
模拟仍会创建真正的任务 worktree 和示例文件，请使用测试仓库。
review 是只读审阅视图：不改变工作区或 Git 状态，也没有提交、推送、合入入口。
hub 是 v1 的本地宿主：只监听回环地址，配置来自 ~/.starhelm/hub.json，--port、--data-dir 与 --repo 可临时覆盖，按 Ctrl+C 优雅退出。`;

const output = (line: string) => process.stdout.write(`${line}\n`);
const DEMO_NOTICE = '模拟模式：不会运行 Codex 或配置中的检查命令。检查结果与验收意见仅用于演示。';

// Treat task/config/report text as data, never as terminal control sequences.
function safeText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '�').replace(/\r\n?/gu, '\n');
}

function quoted(value: string | string[]): string {
  return safeText(JSON.stringify(value)).replace(/[\u2028\u2029]/gu, ' ');
}

function displayPath(value: string): string {
  return safeText(value).replace(/[\n\t\u2028\u2029]/gu, '�');
}

function demoFile(taskId: string): string {
  return `starhelm-demo-${taskId}.txt`;
}

function demoOptions() {
  return {
    helm: new FakeHelm({
      draft: ({ taskId, goal }) => ({
        objective: goal,
        scope: { allowedPaths: [demoFile(taskId)], deniedPaths: [] },
        acceptanceCriteria: [{ id: 'demo-file', description: '仅写入一份模拟产物；不实际实现原任务' }],
        risk: 'low',
      }),
      accept: ({ changes }) => ({
        approved: true,
        reasons: ['模拟验收，不代表实际任务已实现，也不代表真实检查通过'],
        reviewedDiffSha256: changes.diffSha256,
        criteria: [{ id: 'demo-file', satisfied: true }],
      }),
    }),
    executor: new FakeExecutor({
      write: ({ request, worktreePath }) => {
        writeFileSync(path.join(worktreePath, demoFile(request.taskId)), 'StarHelm simulation only. No real work was performed.\n', { flag: 'wx' });
      },
      summary: '模拟执行：仅生成示例文件。',
    }),
    checkExecutor: new FakeCheckExecutor(),
  };
}

const progress: Readonly<Record<string, string>> = {
  'task.created': '锁定 Git 基线',
  'task.worktree_created': '创建任务 worktree，拟定模拟任务单',
  'task.approved': '已确认任务单',
  'task.running': '启动模拟执行代理',
  'task.checking': '记录模拟检查结果',
  'helm.acceptance_started': '生成模拟验收意见',
  'task.report_written': '已保存审阅报告',
};

function renderProgress(event: StarHelmEvent): void {
  const label = progress[event.type];
  if (label && event.taskId) output(`[${event.taskId}] ${label}`);
}

function renderPlan(task: TaskSnapshot, plan: PlanSnapshot): void {
  output(`任务 ID：${task.id}`);
  output(`基线：${task.baseSha}  分支：${task.branch}`);
  output(`Worktree：${displayPath(task.worktreePath)}`);
  output(`任务目标：${quoted(plan.objective)}`);
  output(`允许修改：${plan.scope.allowedPaths.map(quoted).join('、')}`);
  if (plan.scope.deniedPaths.length) output(`禁止修改：${plan.scope.deniedPaths.map(quoted).join('、')}`);
  for (const item of plan.acceptanceCriteria) output(`验收条件：${quoted(item.id)} ${quoted(item.description)}`);
  if (plan.risk) output(`风险：${quoted(plan.risk)}`);
  if (plan.notes) output(`说明：${quoted(plan.notes)}`);
  output('已配置检查（本次均只模拟）：');
  if (!plan.checks.length) output('  无');
  for (const check of plan.checks) {
    output(`  ${check.required ? '[必需]' : '[可选]'} ${quoted(check.title)}：${quoted(check.command)} ${quoted(check.args)}，目录 ${quoted(check.cwd)}，超时 ${check.timeoutMs} ms`);
  }
}

function promptYes(question: string, interrupt: AbortController): Promise<boolean> {
  if (interrupt.signal.aborted) return Promise.resolve(false);
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) });
  return new Promise((resolve) => {
    const close = () => reader.close();
    reader.once('SIGINT', () => interrupt.abort());
    reader.once('close', () => {
      interrupt.signal.removeEventListener('abort', close);
      resolve(false); // EOF is never approval.
    });
    reader.once('line', (line) => {
      resolve(line.trim().toLowerCase() === 'yes');
      close();
    });
    interrupt.signal.addEventListener('abort', close, { once: true });
    output(`${question} [yes/no]`);
  });
}

function renderSummary(task: TaskSnapshot): void {
  output(`状态：${task.status}`);
  if (task.failure) output(`原因：[${task.failure.code}] ${quoted(task.failure.reason)}`);
  output(`Worktree（${task.worktreeExists ? '保留' : '不存在'}）：${displayPath(task.worktreePath)}`);
  if (task.reports.markdown) output(`报告：${displayPath(task.reports.markdown)}`);
  else output('尚无审阅报告。');
}

/** 只读审阅视图（Issue #9）：一个视图覆盖基线、分支、worktree、文件列表、
 * 逐行 diff、检查日志与 Helm 验收意见；不做任何 Git 写操作。 */
function renderReview(view: import('./review.js').TaskReviewView): void {
  output(`任务审阅（只读）· ${view.taskId}`);
  output(`状态：${view.status}（outcome: ${view.outcome}）`);
  output(`审阅状态：${view.reviewState.kind}`);
  for (const reason of view.reviewState.reasons) output(`  · ${quoted(reason)}`);
  output('');
  output(`基线提交：${view.repo.baseSha}`);
  output(`任务分支：${view.repo.branch}`);
  output(`Worktree（${view.repo.worktreeExists ? '存在' : '不存在'}）：${displayPath(view.repo.worktreePath)}`);
  output(`证据目录：${displayPath(view.repo.artifactsDir)}`);
  if (view.plan) {
    output('');
    output(`任务单目标：${quoted(view.plan.objective)}`);
    output(`允许修改：${view.plan.scope.allowedPaths.map(quoted).join('、') || '无'}`);
    for (const item of view.plan.acceptanceCriteria) output(`验收条件：${quoted(item.id)} ${quoted(item.description)}`);
  }
  if (view.approval) output(`人工确认：${quoted(view.approval.approvedBy)} @ ${view.approval.at}`);
  if (view.rejection) output(`已拒绝：${quoted(view.rejection.reason)}`);

  output('');
  output('正式检查：');
  if (!view.checks.length) output('  无');
  for (const check of view.checks) {
    output(`  ${check.required ? '[必需]' : '[可选]'} ${quoted(check.title)}：${check.status}（exit ${check.exitCode ?? '无'}）`);
    output(`    日志：${check.logAvailable ? displayPath(check.logPath ?? '') : '不可用'}` +
      (check.logShaMatch === null ? '' : `（SHA-256 ${check.logShaMatch ? '一致' : '不一致'}）`));
    if (check.logExcerpt) {
      for (const line of safeText(check.logExcerpt).split('\n').slice(0, 20)) output(`    | ${line}`);
      if (check.logTruncated) output('    | …（日志已截断）');
    }
  }

  output('');
  if (view.changes && view.changes.snapshotAvailable) {
    output(`受检快照 diff（${view.changes.files.length} 个文件，captured ${view.changes.capturedAt ?? '未知'}）：`);
    output(`  ${view.changes.shortStat || '(空)'}`);
    for (const file of view.changes.files) output(`  ${file.status} ${file.path}`);
    output('  逐行 diff：');
    for (const line of safeText(view.changes.patch ?? '').split('\n').slice(0, 200)) output(`  ${line}`);
    if (view.changes.patchTruncated) output('  …（diff 已截断，完整内容见 diff.patch）');
  } else {
    output('受检快照 diff：不可用（缺少 diff.patch 或哈希不一致）');
  }

  output('');
  output(`漂移检测：${view.drift.note}`);
  if (view.drift.liveDiffSha256) output(`  当前 worktree 指纹：${view.drift.liveDiffSha256}`);
  if (view.changes?.diffSha256) output(`  受检快照指纹：${view.changes.diffSha256}`);

  if (view.acceptance) {
    output('');
    output(`Helm 验收意见：${view.acceptance.approved ? '通过' : '未通过'}`);
    for (const reason of view.acceptance.reasons) output(`  · ${quoted(reason)}`);
    for (const item of view.acceptance.criteria) output(`  · ${quoted(item.id)}：${item.satisfied ? '满足' : '不满足'}`);
    output(`  审阅的 diff 指纹：${view.acceptance.reviewedDiffSha256}`);
  }
  const chain = view.evidenceChain;
  if (chain) {
    output('');
    output(`证据链：基线干净 ${chain.baselineClean ? '是' : '否'}；HEAD 未变 ${chain.headUnchanged ? '是' : '否'}；diff 稳定 ${chain.diffStable ? '是' : '否'}；验收对应最终 diff ${chain.acceptanceMatchesDiff ? '是' : '否'}；必需检查在案 ${chain.requiredChecksPresent ? '是' : '否'}`);
  }
  if (view.unverifiedReason) output(`未验证原因：${quoted(view.unverifiedReason)}`);
}

/** 运行轨迹（Issue #10）：只根据持久化事件入图，未发生的计划步骤单独列出。 */
function renderRunGraph(graph: import('./rungraph.js').RunGraph): void {
  output(`任务运行轨迹 · ${graph.taskId}`);
  output(`状态：${graph.status}（outcome: ${graph.outcome}）`);
  if (graph.failure) output(`失败：[${graph.failure.code}] ${quoted(graph.failure.reason)}`);
  if (graph.unverifiedReason) output(`未验证原因：${quoted(graph.unverifiedReason)}`);
  output('');
  output('轨迹（按事件顺序）：');
  if (!graph.nodes.length) output('  （尚无事件）');
  for (const node of graph.nodes) {
    output(`  #${node.seq} ${node.label} @ ${node.at}`);
    for (const [key, value] of Object.entries(node.detail)) output(`      ${key}=${quoted(String(value))}`);
    for (const item of node.evidence) {
      const where = item.path ? displayPath(item.path) : '(数据库记录)';
      output(`      证据 ${item.label}：${item.available ? where : '不可用'}` +
        (item.sha256 ? `（指纹 ${item.sha256.slice(0, 12)}…）` : '') +
        (item.shaMatch === undefined || item.shaMatch === null ? '' : item.shaMatch ? ' [哈希一致]' : ' [哈希不一致]'));
    }
  }
  if (graph.plannedButAbsent.length) {
    output('');
    output('计划中未发生的步骤（不画为已执行）：');
    for (const item of graph.plannedButAbsent) output(`  · ${item.label}：${item.reason}`);
  }
}

/** 组织视图（Issue #12）：呈现层角色；绑定不授予底层执行权限。 */
function renderOrganization(org: import('./org.js').Organization, isExample: boolean): void {
  output(`组织（${isExample ? '内置示例' : '当前定义'}）：${org.name}`);
  output(`本地单用户：${org.singleUser}`);
  output('');
  for (const role of org.roles) {
    output(`角色 ${role.id}（${role.title}，${role.kind}）`);
    output(`  绑定代理：${role.agent ? quoted(role.agent) : '未绑定（绑定不授予底层执行权限）'}`);
    output(`  适用任务类型：${role.taskTypes.map(quoted).join('、')}`);
    output(`  审批要求：${quoted(role.approvalRequirement)}`);
    output(`  交付责任：${role.responsibilities.map(quoted).join('；')}`);
  }
  for (const group of org.groups) {
    output(`小组 ${group.id}（${group.name}）：${group.roles.join('、')}`);
  }
  output('');
  output('说明：组织关系与一次任务实际发生的流程分开呈现；实际执行仍由任务审批和隔离闸门控制。');
}

async function run(core: StarHelm, goal: string, interrupt: AbortController): Promise<number> {
  output(DEMO_NOTICE);
  if (interrupt.signal.aborted) return 130;
  let task = await core.createTask({ goal });
  if (!task.plan || !task.planHash) throw new Error('任务没有可确认的任务单。');
  renderPlan(task, task.plan);

  const confirmed = await promptYes('确认执行此模拟任务？', interrupt);
  if (interrupt.signal.aborted) {
    task = await core.cancelTask(task.id, { reason: 'Ctrl+C' });
    renderSummary(task);
    return 130;
  }
  if (!confirmed) {
    task = await core.rejectTask(task.id, { rejectedBy: 'human:terminal', reason: '终端未明确确认任务单' });
    renderSummary(task);
    return 1;
  }

  await core.approveTask(task.id, { approvedBy: 'human:terminal', planHash: task.planHash });
  if (interrupt.signal.aborted) {
    renderSummary(await core.cancelTask(task.id, { reason: 'Ctrl+C' }));
    return 130;
  }

  const execution = core.runTask(task.id);
  let cancellation: Promise<void> | undefined;
  const requestCancellation = () => {
    output('收到 Ctrl+C，正在请求停止任务。');
    cancellation = core.cancelTask(task.id, { reason: 'Ctrl+C' }).then(() => {}, (error: unknown) => {
      process.stderr.write(`${safeText(`取消未确认：${String(error)}`)}\n`);
    });
  };
  interrupt.signal.addEventListener('abort', requestCancellation, { once: true });
  try {
    task = await execution;
  } finally {
    interrupt.signal.removeEventListener('abort', requestCancellation);
    await cancellation;
  }
  renderSummary(task);
  return task.status === 'cancelled' ? 130 : task.status === 'ready_for_review' ? 0 : 1;
}

async function main(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      demo: { type: 'boolean' },
      goal: { type: 'string' },
      file: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      port: { type: 'string' },
      'data-dir': { type: 'string' },
      repo: { type: 'string' },
      'no-open': { type: 'boolean' },
    },
  });
  if (!args.length || values.help) {
    output(help);
    return 0;
  }

  const [command, id, ...rest] = positionals;
  if (command === 'hub') {
    // The hub reads its own config from the hub home, so it never needs --config.
    if (id !== undefined || rest.length) throw new Error('hub 的参数不正确。请查看 --help。');
    if (values.demo !== undefined || values.goal !== undefined) throw new Error('--demo 和 --goal 不能用于 hub。');
    if (values.file !== undefined) throw new Error('--file 只能用于 org。');
    return await runHubCommand({
      port: values.port,
      dataDir: values['data-dir'],
      repo: values.repo,
      noOpen: values['no-open'],
    });
  }
  const configPath = values.config;
  if (!configPath?.trim()) throw new Error('请用 --config 指定仓库外的本地配置。');
  if (command !== 'run' && command !== 'list' && command !== 'show' && command !== 'review' && command !== 'graph' && command !== 'org' && command !== 'clean') {
    throw new Error('未知命令。请查看 --help。');
  }
  if (command === 'org') {
    if (id !== undefined || rest.length > 1) throw new Error('org 的参数不正确。请查看 --help。');
  } else if ((command === 'show' || command === 'clean' || command === 'review' || command === 'graph') ? !id?.trim() || rest.length : id !== undefined) {
    throw new Error(`${command} 的参数不正确。请查看 --help。`);
  }
  if (command === 'run') {
    if (!values.demo) throw new Error('真实执行尚未启用。只能用 run --demo 验证流程。');
    if (!values.goal?.trim()) throw new Error('run 需要非空的 --goal。');
  } else if ((command !== 'org') && (values.demo !== undefined || values.goal !== undefined)) {
    throw new Error('--demo 和 --goal 只能用于 run。');
  }
  if (command !== 'org' && values.file !== undefined) throw new Error('--file 只能用于 org。');

  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort();
  if (command === 'run' || command === 'clean') process.on('SIGINT', onSignal);
  let core: StarHelm | undefined;
  try {
    core = await StarHelm.open({ configPath, ...demoOptions(), ...(command === 'run' ? { onEvent: renderProgress } : {}) });
    if (command === 'run') return await run(core, values.goal ?? '', interrupt);
    if (command === 'list') {
      const tasks = core.listTasks();
      if (!tasks.length) output('暂无任务。');
      for (const task of tasks) output(`${task.id}\t${task.status}\t${quoted(task.goal)}`);
      return 0;
    }

    if (command === 'org') {
      const file = values.file;
      if (file !== undefined) {
        const raw = JSON.parse(readFileSync(file, 'utf8') as string);
        const saved = core.defineOrganization(raw);
        output('已保存组织定义（dataDir/org.json）。');
        renderOrganization(saved, false);
        return 0;
      }
      const current = core.getOrganization();
      if (current) renderOrganization(current, false);
      else {
        output('（尚未定义组织，以下为内置示例）');
        renderOrganization(core.describeOrganizationExample(), true);
      }
      return 0;
    }

    const task = core.getTask(id);
    if (!task) throw new Error('找不到指定任务。');
    if (command === 'review') {
      renderReview(await core.getTaskReview(id));
      return 0;
    }
    if (command === 'graph') {
      renderRunGraph(core.getTaskRunGraph(id));
      return 0;
    }
    if (command === 'show') {
      output(`任务 ID：${task.id}`);
      if (task.plan?.acceptanceCriteria.some(({ id }) => id === 'demo-file')) output(DEMO_NOTICE);
      renderSummary(task);
      if (task.reports.markdown) {
        const report = await core.readReport(task.id);
        if (report.markdown) output(`\n${safeText(report.markdown)}`);
      } else if (task.plan) {
        renderPlan(task, task.plan);
      }
      return 0;
    }

    output(`准备清理 ${task.id} 的 worktree：${displayPath(task.worktreePath)}`);
    output('不会删除任务分支、审阅报告或日志。');
    if (!await promptYes('确认清理？', interrupt) || interrupt.signal.aborted) {
      output('未清理。');
      return interrupt.signal.aborted ? 130 : 1;
    }
    const recovery = await core.recover();
    if (interrupt.signal.aborted) return 130;
    if (recovery.status === 'busy' || recovery.barrier) throw new Error('实例忙或仍有未确认退出的子进程，不能清理。');
    const result = await core.cleanupTask(task.id, { confirm: true });
    output(result.worktreeRemoved ? '已清理 worktree；分支与报告已保留。' : 'Worktree 已不存在；分支与报告已保留。');
    return 0;
  } finally {
    process.removeListener('SIGINT', onSignal);
    core?.close();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const label = isStarHelmError(error) ? `[${error.code}] ` : '';
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`StarHelm：${label}${safeText(message)}\n`);
  process.exitCode = 1;
}
