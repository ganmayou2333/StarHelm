/**
 * The view model of the controlled task page (#119).
 *
 * The hub wraps the task core; the page shows the plan, baseline, worktree,
 * allowed scope, acceptance criteria, formal checks, approval/rejection,
 * status, review, diff and check logs the core persisted.
 */

export interface HubCheckConfig {
  readonly id: string;
  readonly title: string;
  readonly commandLine: string;
  readonly required: boolean;
}

export interface HubTaskCheck extends HubCheckConfig {
  readonly latestRun: {
    readonly status: string;
    readonly exitCode: number | null;
    readonly error: string | null;
  } | null;
}

export interface HubPlan {
  readonly objective: string;
  readonly scope: { readonly allowedPaths: readonly string[]; readonly deniedPaths: readonly string[] };
  readonly acceptanceCriteria: ReadonlyArray<{ readonly id: string; readonly description: string }>;
  readonly checks: readonly HubCheckConfig[];
}

export interface HubTask {
  readonly id: string;
  readonly goal: string;
  readonly status: string;
  readonly outcome: string | null;
  readonly failure: { readonly code: string; readonly reason: string } | null;
  readonly repoPath: string;
  readonly baseSha: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly artifactsDir: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly planHash: string | null;
  readonly plan: HubPlan | null;
  readonly approval: { readonly approvedBy: string; readonly at: string; readonly planHash: string } | null;
  readonly rejection: { readonly rejectedBy: string; readonly reason: string; readonly at: string } | null;
  readonly checks: readonly HubTaskCheck[];
  readonly executor: { readonly kind: string; readonly exitCode?: number | null; readonly summary?: string } | null;
  readonly acceptance: { readonly approved: boolean; readonly reasons: readonly string[]; readonly reviewedDiffSha256: string } | null;
  readonly reports: { readonly json: string | null; readonly markdown: string | null };
  readonly worktreeExists: boolean;
}

export interface HubTaskReview {
  readonly taskId: string;
  readonly status: string;
  readonly outcome: string;
  readonly reviewState: { readonly kind: string; readonly reasons: readonly string[] };
  readonly repo: {
    readonly path: string;
    readonly baseSha: string;
    readonly branch: string;
    readonly worktreePath: string;
    readonly artifactsDir: string;
    readonly worktreeExists: boolean;
  } | null;
  readonly plan: HubPlan | null;
  readonly approval: HubTask['approval'];
  readonly rejection: HubTask['rejection'];
  readonly checks: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly commandLine: string;
    readonly required: boolean;
    readonly status: string;
    readonly exitCode: number | null;
    readonly logAvailable: boolean;
    readonly logShaMatch: boolean | null;
    readonly logExcerpt: string | null;
    readonly logTruncated: boolean;
  }>;
  readonly changes: {
    readonly diffSha256: string | null;
    readonly postCheckDiffSha256: string | null;
    readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>;
    readonly shortStat: string;
    readonly patch: string | null;
    readonly patchTruncated: boolean;
  } | null;
  readonly acceptance: { readonly approved: boolean; readonly reasons: readonly string[] } | null;
  readonly drift: { readonly liveDiffSha256: string | null; readonly matchesCaptured: boolean | null; readonly note: string } | null;
  readonly unverifiedReason?: string;
}

const STATUS_TEXT: Readonly<Record<string, string>> = {
  preparing: '准备中',
  awaiting_approval: '等待人工确认',
  approved: '已批准，待运行',
  running: '执行中',
  checking: '正式检查中',
  verifying: '验收中',
  ready_for_review: '可供人工审阅',
  rejected: '已拒绝',
  failed: '失败',
  unverified: '未验证',
  cancelled: '已取消',
  interrupted: '已中断',
};

export function taskStatusText(status: unknown): string {
  return typeof status === 'string' ? (STATUS_TEXT[status] ?? status) : '未知';
}

export function taskStatusIsTerminal(status: string): boolean {
  return ['ready_for_review', 'rejected', 'failed', 'unverified', 'cancelled', 'interrupted'].includes(status);
}

export function taskStatusIsRunning(status: string): boolean {
  return ['running', 'checking', 'verifying'].includes(status);
}

export function taskTimeText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function checksOf(value: unknown): HubTaskCheck[] {
  const rows = Array.isArray(value) ? value : [];
  return rows
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
    .map((row) => {
      const run = asRecord(row.latestRun);
      const hasRun = Object.keys(run).length > 0;
      return {
        id: textOf(row.id),
        title: textOf(row.title),
        commandLine: textOf(row.commandLine) || [textOf(row.command), ...stringsOf(row.args)].join(' ').trim(),
        required: row.required !== false,
        latestRun: hasRun
          ? {
              status: textOf(run.status),
              exitCode: numberOf(run.exit_code ?? run.exitCode),
              error: textOrNull(run.error),
            }
          : null,
      };
    });
}

function planOf(value: unknown): HubPlan | null {
  const row = asRecord(value);
  if (Object.keys(row).length === 0) return null;
  const scope = asRecord(row.scope);
  const criteria = Array.isArray(row.acceptanceCriteria) ? row.acceptanceCriteria : [];
  return {
    objective: textOf(row.objective),
    scope: { allowedPaths: stringsOf(scope.allowedPaths), deniedPaths: stringsOf(scope.deniedPaths) },
    acceptanceCriteria: criteria
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => ({ id: textOf(entry.id), description: textOf(entry.description) })),
    checks: checksOf(row.checks).map((check) => ({
      id: check.id,
      title: check.title,
      commandLine: check.commandLine,
      required: check.required,
    })),
  };
}

function approvalOf(value: unknown): HubTask['approval'] {
  const row = asRecord(value);
  if (Object.keys(row).length === 0 || typeof row.approvedBy !== 'string') return null;
  return { approvedBy: row.approvedBy, at: textOf(row.at), planHash: textOf(row.planHash) };
}

function rejectionOf(value: unknown): HubTask['rejection'] {
  const row = asRecord(value);
  if (Object.keys(row).length === 0 || typeof row.rejectedBy !== 'string') return null;
  return { rejectedBy: row.rejectedBy, reason: textOf(row.reason), at: textOf(row.at) };
}

function failureOf(value: unknown): HubTask['failure'] {
  const row = asRecord(value);
  if (Object.keys(row).length === 0 || typeof row.code !== 'string') return null;
  return { code: row.code, reason: textOf(row.reason) };
}

function acceptanceOf(value: unknown): HubTask['acceptance'] {
  const row = asRecord(value);
  if (Object.keys(row).length === 0) return null;
  return {
    approved: row.approved === true,
    reasons: stringsOf(row.reasons),
    reviewedDiffSha256: textOf(row.reviewedDiffSha256),
  };
}

export function toHubTask(value: unknown): HubTask {
  const row = asRecord(value);
  const reports = asRecord(row.reports);
  const executor = asRecord(row.executor);
  return {
    id: textOf(row.id),
    goal: textOf(row.goal),
    status: textOf(row.status),
    outcome: textOrNull(row.outcome),
    failure: failureOf(row.failure),
    repoPath: textOf(row.repoPath),
    baseSha: textOf(row.baseSha),
    branch: textOf(row.branch),
    worktreePath: textOf(row.worktreePath),
    artifactsDir: textOf(row.artifactsDir),
    createdAt: textOf(row.createdAt),
    updatedAt: textOf(row.updatedAt),
    planHash: textOrNull(row.planHash),
    plan: planOf(row.plan),
    approval: approvalOf(row.approval),
    rejection: rejectionOf(row.rejection),
    checks: checksOf(row.checks),
    executor: Object.keys(executor).length === 0 ? null : {
      kind: textOf(executor.kind),
      exitCode: numberOf(executor.exitCode),
      summary: textOrNull(executor.summary) ?? undefined,
    },
    acceptance: acceptanceOf(row.acceptance),
    reports: { json: textOrNull(reports.json), markdown: textOrNull(reports.markdown) },
    worktreeExists: row.worktreeExists === true,
  };
}

export function toHubTaskList(value: unknown): HubTask[] {
  const body = asRecord(value);
  const rows = Array.isArray(body.tasks) ? body.tasks : [];
  return rows.map((row) => toHubTask(row));
}

export function toHubTaskReview(value: unknown): HubTaskReview {
  const row = asRecord(value);
  const repo = asRecord(row.repo);
  const changes = asRecord(row.changes);
  const hasChanges = Object.keys(changes).length > 0;
  const drift = asRecord(row.drift);
  const state = asRecord(row.reviewState);
  const checks = Array.isArray(row.checks) ? row.checks : [];
  return {
    taskId: textOf(row.taskId),
    status: textOf(row.status),
    outcome: textOf(row.outcome),
    reviewState: { kind: textOf(state.kind), reasons: stringsOf(state.reasons) },
    repo: Object.keys(repo).length === 0 ? null : {
      path: textOf(repo.path),
      baseSha: textOf(repo.baseSha),
      branch: textOf(repo.branch),
      worktreePath: textOf(repo.worktreePath),
      artifactsDir: textOf(repo.artifactsDir),
      worktreeExists: repo.worktreeExists === true,
    },
    plan: planOf(row.plan),
    approval: approvalOf(row.approval),
    rejection: rejectionOf(row.rejection),
    checks: checks
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => ({
        id: textOf(entry.id),
        title: textOf(entry.title),
        commandLine: textOf(entry.commandLine),
        required: entry.required !== false,
        status: textOf(entry.status),
        exitCode: numberOf(entry.exitCode),
        logAvailable: entry.logAvailable === true,
        logShaMatch: typeof entry.logShaMatch === 'boolean' ? entry.logShaMatch : null,
        logExcerpt: textOrNull(entry.logExcerpt),
        logTruncated: entry.logTruncated === true,
      })),
    changes: hasChanges
      ? {
          diffSha256: textOrNull(changes.diffSha256),
          postCheckDiffSha256: textOrNull(changes.postCheckDiffSha256),
          files: (Array.isArray(changes.files) ? changes.files : [])
            .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
            .map((entry) => ({ path: textOf(entry.path), status: textOf(entry.status) })),
          shortStat: textOf(changes.shortStat),
          patch: textOrNull(changes.patch),
          patchTruncated: changes.patchTruncated === true,
        }
      : null,
    acceptance: acceptanceOf(row.acceptance),
    drift: Object.keys(drift).length === 0 ? null : {
      liveDiffSha256: textOrNull(drift.liveDiffSha256),
      matchesCaptured: typeof drift.matchesCaptured === 'boolean' ? drift.matchesCaptured : null,
      note: textOf(drift.note),
    },
    ...(typeof row.unverifiedReason === 'string' && row.unverifiedReason !== ''
      ? { unverifiedReason: row.unverifiedReason }
      : {}),
  };
}

/** One refresh request, tied to the token and selection it was started for. */
export interface RefreshRequest {
  readonly seq: number;
  readonly epoch: number;
  readonly token: string;
  readonly scope: string;
}

/**
 * Applies refresh responses in order for the current token and selection.
 *
 * A slow response may still advance the view as long as it belongs to the
 * current context and is newer than every result already applied. A late
 * response from an older request, or from a token, selection or manual action
 * that has since changed, is refused and cannot overwrite the current view.
 */
export class RefreshOrder {
  private nextSeq = 0;
  private appliedSeq = 0;
  private epoch = 0;
  private token: string;
  private scope: string;

  constructor(token = '', scope = '') {
    this.token = token;
    this.scope = scope;
  }

  /** Moves to the current token and scope; a change invalidates pending requests. */
  sync(token: string, scope: string): void {
    if (token === this.token && scope === this.scope) return;
    this.token = token;
    this.scope = scope;
    this.epoch += 1;
  }

  /** Invalidates requests started before this point, e.g. before a manual action. */
  invalidate(): void {
    this.epoch += 1;
  }

  /** Registers a new request for the current token and scope. */
  begin(): RefreshRequest {
    this.nextSeq += 1;
    return { seq: this.nextSeq, epoch: this.epoch, token: this.token, scope: this.scope };
  }

  /** True when the request is current and newer than every applied response. */
  canApply(request: RefreshRequest): boolean {
    return (
      request.epoch === this.epoch &&
      request.token === this.token &&
      request.scope === this.scope &&
      request.seq > this.appliedSeq
    );
  }

  /** Accepts the request as the latest applied response when it is current. */
  accept(request: RefreshRequest): boolean {
    if (!this.canApply(request)) return false;
    this.appliedSeq = request.seq;
    return true;
  }
}
