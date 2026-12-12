import { parseEventRow, type SessionEvent } from './session-events';
import type { PermissionRequest, PermissionRequestEntry } from './permission-requests';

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
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = { authorization: 'Bearer ' + token };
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
