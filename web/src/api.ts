import { parseEventRow, type SessionEvent } from './session-events';
import type { ReminderList, ReminderView } from './reminders';
import type { TodoRequest, TodoView } from './todos';
import { toHubTask, toHubTaskList, toHubTaskReview, type HubTask, type HubTaskReview } from './tasks';
import type { PermissionRequest, PermissionRequestEntry } from './permission-requests';
import type {
  LocalUsageEntry,
  LocalUsageReport,
  QuotaMeter,
  QuotaPool,
  QuotaSnapshot,
  SessionUsageEntry,
  UsageCounts,
  UsagePoint,
  UsageQuotaReport,
} from './usage-quota';

/**
 * The client of the hub api.
 *
 * Every call of the hub needs the bearer token of the local host, and every
 * refusal of the hub is answered with a code, a message and details. The
 * client turns that body into an error the ui can show, so a refusal never
 * becomes a blank screen.
 */

/** One session as the api hands it out. */
export interface SessionRow {
  readonly id: string;
  readonly title: string;
  readonly harness: string | null;
  readonly status: string;
  readonly workspace_path: string | null;
  readonly workspace_repo_path?: string | null;
  readonly workspace_mode: string | null;
  readonly workspace_branch: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** The evidence of the exit of a session, as the api hands it out. */
export interface ExitEvidence {
  readonly sessionId: string;
  readonly initiator: string;
  readonly reason: string;
  readonly mode: string;
  readonly durationMs: number;
  readonly processTreeConfirmed: boolean;
  readonly confirmedScope: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly recordedAt: string;
  readonly acknowledged: boolean;
}

/** The workspace of a session as the api hands it out. */
export interface WorkspaceView {
  readonly mode: string | null;
  readonly path: string | null;
  readonly repoPath: string | null;
  readonly branch: string | null;
  readonly baseSha: string | null;
  readonly changes: ReadonlyArray<{ status: string; path: string }>;
}

/** The body every refused request answers with. */
export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

/** A refusal of the hub. */
export class ApiError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly status: number;

  constructor(body: ApiErrorBody, status: number) {
    super(body.message);
    this.name = 'ApiError';
    this.code = body.code;
    this.details = body.details ?? {};
    this.status = status;
  }
}

/** What the delete of a session does with its work tree. */
export type RecyclePolicy = 'keep' | 'remove';

/** The modes a session workspace can have. */
export type WorkspaceMode = 'worktree' | 'directory';

export type CreateSessionRequest = {
  title: string;
} & (
  | { workspaceMode: 'worktree'; repoPath?: string }
  | { workspaceMode: 'directory'; directoryPath: string }
);

export function createSession(token: string, request: CreateSessionRequest): Promise<{ session: SessionRow }> {
  return apiRequest(token, '/api/sessions', { method: 'POST', body: request });
}

/** The request that points a session at another workspace. */
export interface SwitchWorkspaceRequest {
  readonly workspaceMode: WorkspaceMode;
  readonly repoPath?: string;
  readonly directoryPath?: string;
  readonly worktree: RecyclePolicy;
}

/**
 * Sends one request to the hub.
 *
 * The token goes into the header; it is never written into the url, so it
 * cannot end up in a history of the browser.
 */
export async function apiRequest<T>(
  token: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const headers: Record<string, string> = { authorization: 'Bearer ' + token, ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const body = (parsed ?? {}) as Partial<ApiErrorBody>;
    throw new ApiError(
      {
        code: body.code ?? 'HUB_ERROR',
        message: body.message ?? ('HTTP ' + response.status),
        details: body.details ?? {},
      },
      response.status,
    );
  }
  return parsed as T;
}

/** The sessions of the hub and the repository it cuts its work trees from. */
export async function listSessions(
  token: string,
): Promise<{
  sessions: SessionRow[];
  defaults: { repoPath: string | null };
  blockers: ExitEvidence[];
}> {
  const body = await apiRequest<{
    sessions?: SessionRow[];
    defaults?: { repoPath?: string | null };
    blockers?: ExitEvidence[];
  }>(token, '/api/sessions');
  return {
    sessions: Array.isArray(body.sessions) ? body.sessions : [],
    defaults: { repoPath: body.defaults?.repoPath ?? null },
    blockers: Array.isArray(body.blockers) ? body.blockers : [],
  };
}

/** One session with its workspace. */
export async function getSession(
  token: string,
  sessionId: string,
): Promise<{ session: SessionRow; workspace: WorkspaceView | null; exit: ExitEvidence | null }> {
  const body = await apiRequest<{
    session: SessionRow;
    workspace: WorkspaceView | null;
    exit?: ExitEvidence | null;
  }>(token, '/api/sessions/' + encodeURIComponent(sessionId));
  return { session: body.session, workspace: body.workspace, exit: body.exit ?? null };
}

/** Marks the exit of a session as handled by the person. */
export async function acknowledgeExit(
  token: string,
  sessionId: string,
): Promise<{ exit: ExitEvidence | null }> {
  return apiRequest<{ exit: ExitEvidence | null }>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '/exit/acknowledge',
    { method: 'POST' },
  );
}

/**
 * The whole event stream of a session.
 *
 * The rows are the shape of the database; they are read into the shape the
 * ui works with, so the http replay and the websocket carry the same event.
 */
export async function getSessionEvents(
  token: string,
  sessionId: string,
  cursor?: number,
): Promise<SessionEvent[]> {
  const path =
    '/api/sessions/' +
    encodeURIComponent(sessionId) +
    '/events' +
    (cursor === undefined ? '' : '?cursor=' + String(cursor));
  const body = await apiRequest<{ events?: unknown[] }>(token, path);
  const events = Array.isArray(body.events) ? body.events : [];
  return events
    .filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object')
    .map((row) => parseEventRow(row));
}

/**
 * The permission requests of every session.
 *
 * The list comes from the hub as it was written down: the body of the event
 * was read there once, so the centre of the permissions and the event
 * stream of the detail page show the same facts.
 */
export async function listPermissionRequests(
  token: string,
  filter: { readonly sessionId?: string; readonly limit?: number } = {},
): Promise<{
  requests: PermissionRequestEntry[];
  sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}> {
  const query = new URLSearchParams();
  if (filter.sessionId !== undefined && filter.sessionId !== '') {
    query.set('session', filter.sessionId);
  }
  if (filter.limit !== undefined) query.set('limit', String(filter.limit));
  const suffix = query.toString() === '' ? '' : '?' + query.toString();
  const body = await apiRequest<{
    requests?: unknown[];
    sessions?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  }>(token, '/api/permissions' + suffix);
  return {
    requests: (Array.isArray(body.requests) ? body.requests : [])
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => toPermissionEntry(entry)),
    sessions: Array.isArray(body.sessions) ? body.sessions : [],
  };
}

/** Reads one request of the list out of the body the hub hands out. */
function toPermissionEntry(row: Record<string, unknown>): PermissionRequestEntry {
  const request = (row.request ?? {}) as Record<string, unknown>;
  const decision = (request.decision ?? {}) as Record<string, unknown>;
  const options = Array.isArray(request.options) ? request.options : [];
  return {
    seq: typeof row.seq === 'number' ? row.seq : 0,
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    sessionTitle: typeof row.sessionTitle === 'string' ? row.sessionTitle : '',
    harness: typeof row.harness === 'string' ? row.harness : null,
    kind: typeof row.kind === 'string' ? row.kind : 'permission.requested',
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
    request: {
      toolCallId: typeof request.toolCallId === 'string' ? request.toolCallId : '',
      toolTitle: typeof request.toolTitle === 'string' ? request.toolTitle : '',
      toolKind: typeof request.toolKind === 'string' ? request.toolKind : '',
      toolStatus: typeof request.toolStatus === 'string' ? request.toolStatus : '',
      detail: typeof request.detail === 'string' ? request.detail : '',
      options: options
        .filter((option): option is Record<string, unknown> => option !== null && typeof option === 'object')
        .map((option) => ({
          optionId: typeof option.optionId === 'string' ? option.optionId : '',
          name: typeof option.name === 'string' ? option.name : '',
          kind: typeof option.kind === 'string' ? option.kind : '',
        })),
      decision: {
        outcome: typeof decision.outcome === 'string' ? decision.outcome : '',
        optionId: typeof decision.optionId === 'string' ? decision.optionId : '',
        kind: typeof decision.kind === 'string' ? decision.kind : '',
        reason: typeof decision.reason === 'string' ? decision.reason : '',
      },
    } satisfies PermissionRequest,
  };
}

/**
 * The reminders of the hub.
 *
 * The hub answers with the reminders that wait and the ones that were
 * raised. The body is read into the shape the centre works with, so a
 * reminder that the hub did not write is shown as an empty one instead of
 * breaking the page.
 */
export async function listReminders(token: string): Promise<ReminderList> {
  const body = await apiRequest<Record<string, unknown>>(token, '/api/reminders');
  return toReminderList(body);
}

/**
 * Tells the hub that the reminders were raised.
 *
 * The hub writes the keys down, so the same reminder is never raised again
 * - not by the next poll and not by another tab.
 */
export async function raiseReminders(
  token: string,
  keys: readonly string[],
): Promise<{ raised: number }> {
  return apiRequest<{ raised: number }>(token, '/api/reminders/raised', {
    method: 'POST',
    body: { keys: [...keys] },
  });
}

/** Turns the reminders off, or on again. */
export async function setReminderSwitch(
  token: string,
  enabled: boolean,
): Promise<{ enabled: boolean }> {
  return apiRequest<{ enabled: boolean }>(token, '/api/reminders/switch', {
    method: 'POST',
    body: { enabled },
  });
}

/** Reads the answer of the hub into the shape the centre works with. */
function toReminderList(body: Record<string, unknown>): ReminderList {
  const pending = Array.isArray(body.pending) ? body.pending : [];
  const raised = Array.isArray(body.raised) ? body.raised : [];
  return {
    enabled: body.enabled !== false,
    pending: pending.map((entry) => toReminderView(entry)),
    raised: raised.map((entry) => toReminderView(entry)),
  };
}

/** Reads one reminder out of the body the hub hands out. */
function toReminderView(entry: unknown): ReminderView {
  const row = (entry ?? {}) as Record<string, unknown>;
  const kind = row.kind === 'failed' || row.kind === 'gate' ? row.kind : 'finished';
  return {
    key: typeof row.key === 'string' ? row.key : '',
    kind,
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    sessionTitle: typeof row.sessionTitle === 'string' ? row.sessionTitle : '',
    harness: typeof row.harness === 'string' ? row.harness : null,
    reason: typeof row.reason === 'string' ? row.reason : '',
    occurredAt: typeof row.occurredAt === 'string' ? row.occurredAt : '',
    title: typeof row.title === 'string' ? row.title : '',
    body: typeof row.body === 'string' ? row.body : '',
    target: typeof row.target === 'string' ? row.target : '/',
    targetKind: row.targetKind === 'session' ? 'session' : 'wall',
    notifiedAt: typeof row.notifiedAt === 'string' ? row.notifiedAt : null,
  };
}

/**
 * The todo list of the hub.
 *
 * The hub answers with the things that wait: a session that waits for the
 * next instruction, a permission request, and a session that failed or an
 * exit that was never confirmed. The answer carries the sessions as well,
 * so a list can be filtered without a second request.
 */
export async function listTodos(token: string): Promise<TodoAnswer> {
  const body = await apiRequest<Record<string, unknown>>(token, '/api/todos');
  return toTodoAnswer(body);
}

/** The answer of the hub to the todo list. */
export interface TodoAnswer {
  /** True when the reminders are raised at all. */
  readonly enabled: boolean;
  /** The things that wait. */
  readonly todos: readonly TodoView[];
  /** The sessions of the hub, so a list can be filtered by one of them. */
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  /** The reminders that were raised before. */
  readonly raised: readonly ReminderView[];
}

/** Reads the answer of the hub into the shape the centre works with. */
function toTodoAnswer(body: Record<string, unknown>): TodoAnswer {
  const todos = Array.isArray(body.todos) ? body.todos : [];
  const raised = Array.isArray(body.raised) ? body.raised : [];
  const sessions = Array.isArray(body.sessions) ? body.sessions : [];
  return {
    enabled: body.enabled !== false,
    todos: todos.map((entry) => toTodoView(entry)),
    sessions: sessions
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => ({
        id: typeof entry.id === 'string' ? entry.id : '',
        title: typeof entry.title === 'string' ? entry.title : '',
      })),
    raised: raised.map((entry) => toReminderView(entry)),
  };
}

/** Reads one thing that waits out of the body the hub hands out. */
function toTodoView(entry: unknown): TodoView {
  const row = (entry ?? {}) as Record<string, unknown>;
  const category =
    row.category === 'approval' || row.category === 'failure' ? row.category : 'input';
  return {
    key: typeof row.key === 'string' ? row.key : '',
    category,
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    sessionTitle: typeof row.sessionTitle === 'string' ? row.sessionTitle : '',
    harness: typeof row.harness === 'string' ? row.harness : null,
    reason: typeof row.reason === 'string' ? row.reason : '',
    occurredAt: typeof row.occurredAt === 'string' ? row.occurredAt : '',
    title: typeof row.title === 'string' ? row.title : '',
    body: typeof row.body === 'string' ? row.body : '',
    target: typeof row.target === 'string' ? row.target : '/',
    targetKind: row.targetKind === 'session' ? 'session' : 'wall',
    waiting: row.waiting !== false,
    request: toTodoRequest(row.request),
  };
}

/** Reads the request of a permission out of the body the hub hands out. */
function toTodoRequest(raw: unknown): TodoRequest | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const decision = (row.decision ?? {}) as Record<string, unknown>;
  const options = Array.isArray(row.options) ? row.options : [];
  return {
    toolCallId: typeof row.toolCallId === 'string' ? row.toolCallId : '',
    toolTitle: typeof row.toolTitle === 'string' ? row.toolTitle : '',
    toolKind: typeof row.toolKind === 'string' ? row.toolKind : '',
    toolStatus: typeof row.toolStatus === 'string' ? row.toolStatus : '',
    detail: typeof row.detail === 'string' ? row.detail : '',
    options: options
      .filter((option): option is Record<string, unknown> => option !== null && typeof option === 'object')
      .map((option) => ({
        optionId: typeof option.optionId === 'string' ? option.optionId : '',
        name: typeof option.name === 'string' ? option.name : '',
        kind: typeof option.kind === 'string' ? option.kind : '',
      })),
    decision: {
      outcome: typeof decision.outcome === 'string' ? decision.outcome : '',
      optionId: typeof decision.optionId === 'string' ? decision.optionId : '',
      kind: typeof decision.kind === 'string' ? decision.kind : '',
      reason: typeof decision.reason === 'string' ? decision.reason : '',
    },
  };
}

/**
 * The usage and the quota of the hub.
 *
 * The board is a read: the hub looks at the events of the sessions and at
 * the records of the machine, and it sends nothing to the agent. The body
 * is read into the shape the board works with, so a number the hub did not
 * send stays unknown instead of becoming a zero.
 */
export async function listUsageQuota(token: string): Promise<UsageQuotaReport> {
  const body = await apiRequest<Record<string, unknown>>(token, '/api/usage-quota');
  return toUsageQuotaReport(body);
}

/** Reads the report of the board out of the body the hub hands out. */
function toUsageQuotaReport(body: Record<string, unknown>): UsageQuotaReport {
  const sessions = Array.isArray(body.sessions) ? body.sessions : [];
  const local = asRecord(body.local);
  return {
    generatedAt: typeof body.generatedAt === 'string' ? body.generatedAt : '',
    sessions: sessions
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => toSessionUsageEntry(entry)),
    quota: body.quota === null || body.quota === undefined ? null : toQuotaSnapshot(body.quota),
    quotaReason: typeof body.quotaReason === 'string' ? body.quotaReason : '',
    local: toLocalUsageReport(local),
  };
}

/** Reads the usage of one session out of the body the hub hands out. */
function toSessionUsageEntry(row: Record<string, unknown>): SessionUsageEntry {
  const context = asRecord(row.context);
  const hasContext = Object.keys(context).length > 0;
  return {
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    title: typeof row.title === 'string' ? row.title : '',
    harness: typeof row.harness === 'string' ? row.harness : null,
    workspacePath: typeof row.workspacePath === 'string' ? row.workspacePath : null,
    totals: toUsageCounts(row.totals),
    series: toUsagePoints(row.series),
    context: hasContext
      ? { used: numberOf(context.used), size: numberOf(context.size) }
      : null,
  };
}

/** Reads the usage of one Claude Code session out of the body the hub hands out. */
function toLocalUsageEntry(row: Record<string, unknown>): LocalUsageEntry {
  const basis = row.totalsBasis;
  return {
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    lastActivityAt: typeof row.lastActivityAt === 'string' ? row.lastActivityAt : null,
    totals: toUsageCounts(row.totals),
    totalsBasis:
      basis === 'claude-code-cost-state' || basis === 'request-records' ? basis : 'unknown',
    consistent: typeof row.consistent === 'boolean' ? row.consistent : null,
    series: toUsagePoints(row.series),
  };
}

/** Reads the records of the machine out of the body the hub hands out. */
function toLocalUsageReport(row: Record<string, unknown>): LocalUsageReport {
  const sessions = Array.isArray(row.sessions) ? row.sessions : [];
  return {
    state: row.state === 'ok' ? 'ok' : 'unavailable',
    reason: typeof row.reason === 'string' ? row.reason : '',
    configDir: typeof row.configDir === 'string' ? row.configDir : '',
    sessions: sessions
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => toLocalUsageEntry(entry)),
  };
}

/** Reads the counts of tokens out of the body the hub hands out. */
function toUsageCounts(value: unknown): UsageCounts {
  const row = asRecord(value);
  return {
    inputTokens: numberOf(row.inputTokens),
    outputTokens: numberOf(row.outputTokens),
    cachedReadTokens: numberOf(row.cachedReadTokens),
    cachedWriteTokens: numberOf(row.cachedWriteTokens),
    totalTokens: numberOf(row.totalTokens),
    reported: typeof row.reported === 'number' ? row.reported : 0,
    counted: typeof row.counted === 'number' ? row.counted : 0,
  };
}

/** Reads the points of the usage over time out of the body the hub hands out. */
function toUsagePoints(value: unknown): UsagePoint[] {
  const rows = Array.isArray(value) ? value : [];
  return rows
    .filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object')
    .map((row) => ({
      at: typeof row.at === 'string' ? row.at : '',
      inputTokens: numberOf(row.inputTokens),
      outputTokens: numberOf(row.outputTokens),
      cachedReadTokens: numberOf(row.cachedReadTokens),
      cachedWriteTokens: numberOf(row.cachedWriteTokens),
      totalTokens: numberOf(row.totalTokens),
    }));
}

/** Reads the quota out of the body the hub hands out. */
function toQuotaSnapshot(value: unknown): QuotaSnapshot {
  const row = asRecord(value);
  const pools = Array.isArray(row.pools) ? row.pools : [];
  return {
    at: typeof row.at === 'string' ? row.at : '',
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
    pools: pools
      .filter((pool): pool is Record<string, unknown> => pool !== null && typeof pool === 'object')
      .map((pool) => toQuotaPool(pool)),
  };
}

/** Reads one pool of the quota out of the body the hub hands out. */
function toQuotaPool(row: Record<string, unknown>): QuotaPool {
  const meters = Array.isArray(row.meters) ? row.meters : [];
  return {
    poolId: typeof row.poolId === 'string' ? row.poolId : '',
    label: typeof row.label === 'string' ? row.label : '',
    state: typeof row.state === 'string' ? row.state : '',
    meters: meters
      .filter((meter): meter is Record<string, unknown> => meter !== null && typeof meter === 'object')
      .map((meter) => toQuotaMeter(meter)),
  };
}

/** Reads one meter of a pool out of the body the hub hands out. */
function toQuotaMeter(row: Record<string, unknown>): QuotaMeter {
  return {
    meterId: typeof row.meterId === 'string' ? row.meterId : '',
    label: typeof row.label === 'string' ? row.label : '',
    usedPercent: numberOf(row.usedPercent),
    used: numberOf(row.used),
    limit: numberOf(row.limit),
    unit: typeof row.unit === 'string' ? row.unit : null,
    window: typeof row.window === 'string' ? row.window : null,
    resetsAt: typeof row.resetsAt === 'string' ? row.resetsAt : null,
    status: typeof row.status === 'string' ? row.status : null,
  };
}

/** A value as an object. */
function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** A number, when the value is one. */
function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The controlled tasks of the hub (#119). */
export async function listHubTasks(token: string): Promise<HubTask[]> {
  const body = await apiRequest<Record<string, unknown>>(token, '/api/tasks');
  return toHubTaskList(body);
}

export async function getHubTask(token: string, taskId: string): Promise<HubTask> {
  const body = await apiRequest<Record<string, unknown>>(token, '/api/tasks/' + encodeURIComponent(taskId));
  return toHubTask(body.task);
}

export async function createHubTask(
  token: string,
  goal: string,
  idempotencyKey?: string,
): Promise<{ task: HubTask; replayed: boolean }> {
  const body = await apiRequest<Record<string, unknown>>(token, '/api/tasks', {
    method: 'POST',
    body: { goal },
    ...(idempotencyKey ? { headers: { 'idempotency-key': idempotencyKey } } : {}),
  });
  return { task: toHubTask(body.task), replayed: body.replayed === true };
}

export async function approveHubTask(
  token: string,
  taskId: string,
  decision: { approvedBy: string; planHash: string },
): Promise<{ task: HubTask; replayed: boolean }> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/approve',
    { method: 'POST', body: decision },
  );
  return { task: toHubTask(body.task), replayed: body.replayed === true };
}

export async function rejectHubTask(
  token: string,
  taskId: string,
  decision: { rejectedBy: string; reason: string },
): Promise<{ task: HubTask; replayed: boolean }> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/reject',
    { method: 'POST', body: decision },
  );
  return { task: toHubTask(body.task), replayed: body.replayed === true };
}

export async function runHubTask(token: string, taskId: string): Promise<{ task: HubTask }> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/run',
    { method: 'POST' },
  );
  return { task: toHubTask(body.task) };
}

export async function cancelHubTask(
  token: string,
  taskId: string,
  reason?: string,
): Promise<{ task: HubTask; replayed: boolean }> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/cancel',
    { method: 'POST', body: { reason: reason ?? '' } },
  );
  return { task: toHubTask(body.task), replayed: body.replayed === true };
}

export async function resolveHubTaskInterruption(token: string, taskId: string): Promise<{ task: HubTask }> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/interruption/resolve',
    { method: 'POST', body: { confirmProcessesStopped: true } },
  );
  return { task: toHubTask(body.task) };
}

export async function cleanupHubTask(
  token: string,
  taskId: string,
  options: { confirm: true; deleteBranch?: boolean },
): Promise<{ worktreeRemoved: boolean }> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/cleanup',
    { method: 'POST', body: options },
  );
  const cleanup = (body.cleanup ?? {}) as Record<string, unknown>;
  return { worktreeRemoved: cleanup.worktreeRemoved === true };
}

export async function getHubTaskReview(token: string, taskId: string): Promise<HubTaskReview> {
  const body = await apiRequest<Record<string, unknown>>(
    token,
    '/api/tasks/' + encodeURIComponent(taskId) + '/review',
  );
  return toHubTaskReview(body.review);
}

/** Starts the harness of a session. */
export async function startSession(
  token: string,
  sessionId: string,
): Promise<{ session: SessionRow }> {
  return apiRequest<{ session: SessionRow }>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '/start',
    { method: 'POST' },
  );
}

/** Hands a prompt to a running session. */
export async function promptSession(
  token: string,
  sessionId: string,
  text: string,
): Promise<void> {
  await apiRequest<unknown>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '/prompt',
    { method: 'POST', body: { text } },
  );
}

/** Stops a running session. */
export async function stopSession(
  token: string,
  sessionId: string,
): Promise<{ code: string }> {
  return apiRequest<{ code: string }>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '/stop',
    { method: 'POST' },
  );
}

/** Removes a session and says what happens to its work tree. */
export async function deleteSession(
  token: string,
  sessionId: string,
  policy: RecyclePolicy,
): Promise<{ workspace: { outcome: string } }> {
  return apiRequest<{ workspace: { outcome: string } }>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '?confirm=true&worktree=' + policy,
    { method: 'DELETE' },
  );
}

/** Points a session at another workspace. */
export async function switchWorkspace(
  token: string,
  sessionId: string,
  request: SwitchWorkspaceRequest,
): Promise<{ session: SessionRow; workspace: WorkspaceView | null }> {
  return apiRequest<{ session: SessionRow; workspace: WorkspaceView | null }>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '/workspace',
    { method: 'POST', body: request },
  );
}

/** Opens the workspace of a session in the file manager of the machine. */
export async function openWorkspace(
  token: string,
  sessionId: string,
): Promise<{ path: string; opened: boolean }> {
  return apiRequest<{ path: string; opened: boolean }>(
    token,
    '/api/sessions/' + encodeURIComponent(sessionId) + '/workspace/open',
    { method: 'POST' },
  );
}
