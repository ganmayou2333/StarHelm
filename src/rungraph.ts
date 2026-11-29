import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Store, TaskRow, CheckRunRow, EventRow } from './db.js';
import { ErrorCode, fail } from './errors.js';
import type { TaskStatus } from './state.js';

const MAX_DETAIL_CHARS = 4_000;

export type RunGraphNodeKind =
  | 'draft'          // 拟单
  | 'approval'       // 人工审批
  | 'rejection'      // 拒绝
  | 'execution'      // 执行
  | 'check'          // 正式检查
  | 'acceptance'     // Helm 验收
  | 'interruption'   // 中断/恢复
  | 'cleanup'        // 清理
  | 'terminal';      // 终态

export interface RunGraphEvidence {
  kind: string;
  label: string;
  path: string | null;
  sha256: string | null;
  available: boolean;
  /** Null when no persisted hash exists to compare against. */
  shaMatch?: boolean | null;
}

export interface RunGraphNode {
  seq: number;
  kind: RunGraphNodeKind;
  label: string;
  at: string;
  detail: Record<string, unknown>;
  evidence: RunGraphEvidence[];
}

export interface RunGraph {
  schemaVersion: 1;
  taskId: string;
  generatedAt: string;
  status: TaskStatus;
  outcome: string;
  failure: { code: string; reason: string } | null;
  unverifiedReason?: string;
  nodes: RunGraphNode[];
  /** 计划中存在、但没有任何对应事件的步骤；永不画成已执行。 */
  plannedButAbsent: Array<{ kind: RunGraphNodeKind; label: string; reason: string }>;
}

const NODE_LABELS: Record<RunGraphNodeKind, string> = {
  draft: '拟单（任务单）',
  approval: '人工审批',
  rejection: '任务单被拒绝',
  execution: '执行',
  check: '正式检查',
  acceptance: 'Helm 验收',
  interruption: '中断/恢复',
  cleanup: '清理',
  terminal: '终态',
};

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function truncateDetail(payload: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    safe[key] = typeof text === 'string' && text.length > 200 ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : value;
  }
  return safe;
}

function fileEvidence(kind: string, label: string, filePath: string | null, sha256: string | null): RunGraphEvidence {
  const available = filePath !== null && existsSync(filePath);
  let matches: boolean | null = null;
  if (available && sha256 !== null) matches = sha256File(filePath) === sha256;
  return {
    kind,
    label,
    path: filePath,
    sha256,
    available,
    ...(matches === null ? {} : { shaMatch: matches }),
  } as RunGraphEvidence;
}

function terminalStatusOf(type: string): TaskStatus | null {
  const match = /^task\.([a-z_]+)$/u.exec(type);
  if (!match) return null;
  const status = match[1] as TaskStatus;
  const terminalish = new Set(['ready_for_review', 'failed', 'unverified', 'cancelled', 'interrupted', 'rejected']);
  return terminalish.has(status) ? status : null;
}

/**
 * Builds the run graph (Issue #10) strictly from persisted events and stored
 * rows. Steps that never happened do not become nodes; missing evidence is
 * marked unavailable instead of invented.
 */
export function buildRunGraph(options: {
  row: TaskRow;
  events: EventRow[];
  checkRuns: CheckRunRow[];
  configuredChecks: Array<{ id: string }>;
  artifactsDir: string;
  now: () => Date;
}): RunGraph {
  const { row, events, checkRuns } = options;
  const nodes: RunGraphNode[] = [];
  const seenChecks = new Set<string>();
  let sawApproval = false;
  let sawAcceptance = false;
  let sawExecution = false;

  // Every terminal status gets the same terminal node, including the two that
  // also have a dedicated node of their own (rejected plan, interruption). The
  // terminal node is what says "the task ended in this state"; without it a
  // `rejected` or `interrupted` task looked unfinished beside `failed` or
  // `cancelled`, which is the same persisted event read two different ways.
  const pushTerminal = (event: EventRow, status: TaskStatus, payload: Record<string, unknown>): void => {
    nodes.push({
      seq: event.seq,
      kind: 'terminal',
      label: `终态：${status}`,
      at: event.at,
      detail: truncateDetail(payload),
      evidence: [fileEvidence('report', '任务报告（report.md）', path.join(row.artifacts_dir, 'report.md'), null)],
    });
  };

  for (const event of events) {
    const payload = safePayload(event.payload_json);
    if (event.type === 'task.created') {
      nodes.push({
        seq: event.seq,
        kind: 'draft',
        label: NODE_LABELS.draft,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [
          fileEvidence('plan', '任务单（plan）', path.join(row.artifacts_dir, 'plan.json'), null),
          { kind: 'plan-hash', label: '任务单指纹（plan_hash）', path: null, sha256: row.plan_hash, available: row.plan_hash !== null },
        ],
      });
      continue;
    }
    if (event.type === 'task.approved') {
      sawApproval = true;
      nodes.push({
        seq: event.seq,
        kind: 'approval',
        label: NODE_LABELS.approval,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [fileEvidence('approval', '审批记录（approval_json）', null, row.plan_hash)],
      });
      continue;
    }
    if (event.type === 'task.rejected') {
      nodes.push({
        seq: event.seq,
        kind: 'rejection',
        label: NODE_LABELS.rejection,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [],
      });
      pushTerminal(event, 'rejected', payload);
      continue;
    }
    if (event.type === 'executor.started') {
      sawExecution = true;
      nodes.push({
        seq: event.seq,
        kind: 'execution',
        label: NODE_LABELS.execution,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [],
      });
      continue;
    }
    if (event.type === 'executor.finished') {
      nodes.push({
        seq: event.seq,
        kind: 'execution',
        label: `${NODE_LABELS.execution}（结束）`,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [],
      });
      continue;
    }
    if (event.type === 'check.started' || event.type === 'check.finished') {
      const checkId = typeof payload.checkId === 'string' ? payload.checkId : '';
      if (!checkId) continue;
      if (event.type === 'check.started') seenChecks.add(checkId);
      const run = checkRuns.find((item) => item.check_id === checkId && item.status !== 'running');
      const checkEvidence: RunGraphEvidence[] = run
        ? [fileEvidence('check-log', `检查日志（${checkId}）`, run.log_path, run.log_sha256)]
        : [{ kind: 'check-log', label: `检查日志（${checkId}）`, path: null, sha256: null, available: false }];
      nodes.push({
        seq: event.seq,
        kind: 'check',
        label: `${NODE_LABELS.check}（${checkId}${event.type === 'check.started' ? ' 开始' : ' 结束'}）`,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: checkEvidence,
      });
      continue;
    }
    if (event.type === 'helm.acceptance_started' || event.type === 'helm.acceptance_finished') {
      if (event.type === 'helm.acceptance_started') sawAcceptance = true;
      nodes.push({
        seq: event.seq,
        kind: 'acceptance',
        label: `${NODE_LABELS.acceptance}（${event.type === 'helm.acceptance_started' ? '开始' : '结束'}）`,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [
          fileEvidence('report', '任务报告（report.json）', path.join(row.artifacts_dir, 'report.json'), null),
          fileEvidence('diff', '受检 diff（diff.patch）', path.join(row.artifacts_dir, 'diff.patch'), null),
        ],
      });
      continue;
    }
    if (event.type === 'task.interrupted' || event.type === 'task.interruption_resolved' || event.type === 'instance.blocked') {
      nodes.push({
        seq: event.seq,
        kind: 'interruption',
        label: NODE_LABELS.interruption,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [],
      });
      // An interruption is a terminal outcome, not a pause: the task is never
      // resumed automatically, so it ends in `interrupted` like `failed` does.
      if (event.type === 'task.interrupted') pushTerminal(event, 'interrupted', payload);
      continue;
    }
    if (event.type === 'task.cleanup') {
      nodes.push({
        seq: event.seq,
        kind: 'cleanup',
        label: NODE_LABELS.cleanup,
        at: event.at,
        detail: truncateDetail(payload),
        evidence: [],
      });
      continue;
    }
    const terminal = terminalStatusOf(event.type);
    if (terminal) pushTerminal(event, terminal, payload);
  }

  // 计划中配置了、但从未发生的步骤：显式列出，不画成已执行节点。
  const plannedButAbsent: RunGraph['plannedButAbsent'] = [];
  for (const check of options.configuredChecks) {
    if (!seenChecks.has(check.id)) {
      plannedButAbsent.push({
        kind: 'check',
        label: check.id,
        reason: `计划中的检查「${check.id}」未发生（没有 check.started 事件），不画为已执行`,
      });
    }
  }
  if (!sawApproval) {
    plannedButAbsent.push({ kind: 'approval', label: '人工审批', reason: '任务单尚未获得人工确认' });
  }
  if (sawApproval && !sawExecution) {
    plannedButAbsent.push({ kind: 'execution', label: '执行', reason: '任务已确认但执行从未开始' });
  }
  if (sawExecution && !sawAcceptance) {
    plannedButAbsent.push({ kind: 'acceptance', label: 'Helm 验收', reason: '执行已开始但验收从未发生' });
  }

  return {
    schemaVersion: 1,
    taskId: row.id,
    generatedAt: options.now().toISOString(),
    status: row.status as TaskStatus,
    outcome: row.outcome ?? '',
    failure: row.failure_code ? { code: row.failure_code, reason: row.failure_reason ?? '' } : null,
    ...(row.failure_code === 'CHECK_EVIDENCE_MISSING' || row.outcome === 'unverified'
      ? { unverifiedReason: row.failure_reason ?? undefined }
      : {}),
    nodes,
    plannedButAbsent,
  };
}

function safePayload(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Reads the persisted event graph for one task. */
export function readRunGraph(store: Store, row: TaskRow, now: () => Date): RunGraph {
  if (!store.getTask(row.id)) fail(ErrorCode.TaskNotFound, `task not found: ${row.id}`, { taskId: row.id });
  const events = store.listEvents(row.id, 2000);
  const checkRuns = store.listCheckRuns(row.id, row.attempt);
  const configuredChecks = store.listChecks(row.id).map((check) => ({ id: check.id }));
  return buildRunGraph({ row, events, checkRuns, configuredChecks, artifactsDir: row.artifacts_dir, now });
}
