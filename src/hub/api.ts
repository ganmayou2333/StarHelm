import { randomUUID } from 'node:crypto';
import { ErrorCode, fail, isStarHelmError } from '../errors.js';
import { checkLocalRequest } from './auth.js';
import type { HubAuth } from './auth.js';
import type { EventBus } from './events.js';
import type { HubExitEvidenceRow, HubSessionRow, HubStore } from './store.js';
import type { SessionRuntime } from './session-runtime.js';
import {
  permissionRequestsOf,
  permissionSessionsOf,
  type PermissionRequestEntry,
  type PermissionRequestList,
} from './permission-queue.js';
import { buildUsageReport } from './usage-quota.js';
import type { UsageQuotaReport } from './usage-quota.js';
import {
  pendingReminders,
  raiseReminders,
  raisedReminders,
  remindersEnabled,
  setRemindersEnabled,
  type HubReminderView,
} from './reminders.js';
import { hubTodos, TODO_LIMIT, type HubTodoView } from './todos.js';
import type { HubTasks } from './tasks.js';
import {
  createSessionWorkspace,
  describeSessionWorkspace,
  openWorkspaceDirectory,
  recycleSessionWorkspace,
  workspaceChanges,
  type SessionWorkspace,
  type SessionWorkspaceMode,
  type WorkspaceRecyclePolicy,
  type WorkspaceView,
} from './workspace.js';

/** One inbound API request, already parsed out of the HTTP layer. */
export interface ApiRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

/**
 * Where the sessions of the hub get their workspaces.
 *
 * The root is the directory under which the session work trees are created.
 * The repository is the one a new work tree is cut from when the request
 * does not name one itself.
 */
export interface HubWorkspaces {
  /** The root under which the session work trees are created. */
  root: string;
  /** The repository new session work trees are cut from. */
  repoPath?: string | undefined;
}

export interface ApiDeps {
  store: HubStore;
  auth: HubAuth;
  bus?: EventBus;
  now?: () => Date;
  /** The workspace settings of the hub; without them no work tree can be made. */
  workspaces?: HubWorkspaces;
  /**
   * The runtime that starts, prompts and stops the sessions.
   *
   * The host builds one; a hub that only serves the api does not need one,
   * and the endpoints that need it say so when it is missing.
   */
  runtime?: SessionRuntime;
  /**
   * The controlled task service of the hub. The hub keeps it unset until a
   * real controlled executor is configured (#118); task routes refuse
   * instead of substituting a fake executor.
   */
  tasks?: HubTasks | undefined;
  /**
   * The directory Claude Code keeps its records in.
   *
   * The board reads the records of the machine from there. A host that
   * keeps them somewhere else says so; the default is the directory of the
   * machine itself.
   */
  claudeConfigDir?: string | undefined;
  /**
   * Opens a directory in the file manager of the machine.
   *
   * The default opens the file manager of the platform. A host that does
   * not want a window on the screen hands in its own.
   */
  openDirectory?: (directoryPath: string) => Promise<boolean>;
}

/** The evidence of the exit of a session, as the api hands it out. */
export interface ExitEvidenceView {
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

/**
 * The permission requests and the todo list keep the same shape here and in
 * the modules they are read in: the api hands out what the hub knows.
 */
export type { PermissionRequestEntry, PermissionRequestList };

/**
 * The todo list of the hub, as the api hands it out.
 *
 * The list holds the things that wait, the permission requests of the
 * sessions and the record of the reminders that were raised. The todo
 * centre is the one place that shows them, so a client does not have to
 * ask three endpoints to find the one thing that blocks the person.
 */
export interface TodoList {
  /** True when the reminders are raised at all. */
  readonly enabled: boolean;
  /** The things that wait: input, approval, failure or an unconfirmed exit. */
  readonly todos: readonly HubTodoView[];
  /** The sessions of the hub, so a list can be filtered by one of them. */
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  /** The reminders that were raised before. */
  readonly raised: readonly HubReminderView[];
}

/**
 * The reminders of the hub, as the api hands them out.
 *
 * The list holds the reminders that wait and the reminders that were
 * raised. The reminders that wait carry the page they lead to, so a client
 * does not have to know the rules of the hub to open the right one.
 */
export interface ReminderList {
  /** True when the reminders are raised at all. */
  readonly enabled: boolean;
  /** The reminders that wait for the person. */
  readonly pending: readonly HubReminderView[];
  /** The reminders that were raised before. */
  readonly raised: readonly HubReminderView[];
}

/** The answer of the request that raises the reminders. */
export interface ReminderRaiseResult {
  /** How many reminders were raised. */
  readonly raised: number;
}

/** The answer of the request that turns the reminders off or on. */
export interface ReminderSwitchResult {
  /** True when the reminders are raised now. */
  readonly enabled: boolean;
}

/** The error shape every refused request answers with. */
export interface ApiErrorBody {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

/** Maps an error onto the status code and the body the client sees. */
export function errorResponse(error: unknown): ApiResponse {
  if (!isStarHelmError(error)) {
    return {
      status: 500,
      body: {
        code: ErrorCode.Internal,
        message: 'the hub hit an internal error',
        details: {},
      } satisfies ApiErrorBody,
    };
  }
  const status = statusFor(error.code);
  return {
    status,
    body: { code: error.code, message: error.message, details: error.details } satisfies ApiErrorBody,
  };
}

function statusFor(code: string): number {
  switch (code) {
    case ErrorCode.HubUnauthorized:
      return 401;
    case ErrorCode.HubForbidden:
      return 403;
    case ErrorCode.HelmCallFailed:
    case ErrorCode.ExecutorFailed:
      return 502;
    case ErrorCode.HubNotFound:
    case ErrorCode.TaskNotFound:
      return 404;
    case ErrorCode.HubMethodNotAllowed:
      return 405;
    case ErrorCode.HubStaticUnavailable:
      return 503;
    case ErrorCode.InvalidInput:
    case ErrorCode.ConfigInvalid:
    case ErrorCode.HelmInvalidDraft:
    case ErrorCode.HelmInvalidAcceptance:
    case ErrorCode.RepoNotGit:
    case ErrorCode.RepoNotFound:
    case ErrorCode.RepoNoCommit:
    case ErrorCode.RepoBare:
    // The harness could not be started: the request was understood, but
    // the bridge of the harness is not there. That is a refusal of the
    // request, not a crash of the hub.
    case ErrorCode.AdapterLaunchFailed:
      return 400;
    // The harness has no identity to act with: the person in front of the
    // screen has to log the harness in first.
    case ErrorCode.AdapterAuthRequired:
    case ErrorCode.PermissionUnverified:
      return 403;
    // The request was understood but the state of the session says no: the
    // work tree holds work that was not committed, or the session is busy.
    case ErrorCode.WorktreeDirty:
    case ErrorCode.WorktreeMissing:
    case ErrorCode.RepoDirty:
    case ErrorCode.TaskWrongState:
    case ErrorCode.HelmRejected:
    case ErrorCode.CheckFailed:
    case ErrorCode.CheckEvidenceMissing:
    case ErrorCode.EvidenceDrift:
    case ErrorCode.ScopeViolation:
    case ErrorCode.HistoryMutated:
    case ErrorCode.BaselineDirty:
    case ErrorCode.NoRequiredChecks:
    case ErrorCode.TaskBusy:
    case ErrorCode.ActiveTaskExists:
    case ErrorCode.ApprovalRequired:
    case ErrorCode.ApprovalMismatch:
    case ErrorCode.LockUncertain:
    // A session whose exit was never confirmed blocks the new sessions:
    // the request was understood, but the state of the hub says no.
    case ErrorCode.ProcessUnconfirmed:
      return 409;
    default:
      return 500;
  }
}

/** Routes one API request. It never throws: every refusal becomes a body. */
export async function handleApi(request: ApiRequest, deps: ApiDeps): Promise<ApiResponse> {
  try {
    return await route(request, deps);
  } catch (error) {
    return errorResponse(error);
  }
}

async function route(request: ApiRequest, deps: ApiDeps): Promise<ApiResponse> {
  const method = request.method.toUpperCase();
  const path = request.path;

  // The health probe answers whether the host is alive and nothing else, so it
  // stays reachable without a token; every other endpoint needs one.
  if (method === 'GET' && path === '/api/health') {
    return { status: 200, body: { status: 'ok', time: nowOf(deps).toISOString() } };
  }

  authorize(request, deps);

  if (path === '/api/sessions') {
    if (method === 'GET') {
      return {
        status: 200,
        body: {
          sessions: deps.store.listSessions(),
          // The default repository is handed out with the list, so a client
          // does not have to know it to create the next session.
          defaults: { repoPath: deps.workspaces?.repoPath ?? null },
          // The exits that were never confirmed: they block the new
          // sessions until the person says they are handled.
          blockers: blockersOf(deps),
        },
      };
    }
    if (method === 'POST') return { status: 201, body: { session: await createSession(request, deps) } };
    throw methodNotAllowed(method);
  }

  if (path === '/api/permissions') {
    if (method !== 'GET') throw methodNotAllowed(method);
    const sessionId = optionalText(request.query.get('session'));
    const limit = parseLimit(request.query.get('limit'));
    return {
      status: 200,
      body: permissionRequestsOf(deps, sessionId, limit),
    };
  }

  if (path === '/api/todos') {
    if (method !== 'GET') throw methodNotAllowed(method);
    // The todo list is a read: the hub looks at the events of the sessions,
    // at the exits that were never confirmed and at the permission
    // requests, and it says what is waiting. Nothing here touches a
    // harness and nothing here answers a request.
    return {
      status: 200,
      body: {
        enabled: remindersEnabled(deps.store),
        todos: hubTodos(deps.store, deps.bus),
        sessions: permissionSessionsOf(deps),
        raised: raisedReminders(deps.store),
      } satisfies TodoList,
    };
  }

  if (path === '/api/reminders') {
    if (method !== 'GET') throw methodNotAllowed(method);
    // The reminders are a read: the hub looks at the events of the sessions
    // and at the exits that were never confirmed, and it says what is
    // waiting. Nothing here touches a harness.
    const enabled = remindersEnabled(deps.store);
    return {
      status: 200,
      body: {
        enabled,
        // While the reminders are off, nothing waits: the facts that waited
        // were written down as silenced when the switch was turned off.
        pending: enabled ? pendingReminders(deps.store) : [],
        raised: raisedReminders(deps.store),
      } satisfies ReminderList,
    };
  }

  if (path === '/api/reminders/raised') {
    if (method !== 'POST') throw methodNotAllowed(method);
    const payload = parseJsonObject(request.body);
    const keys = parseReminderKeys(payload.keys);
    // The hub raises the reminders it offered. A key that was not offered
    // is refused, so a client cannot write into the record of the hub.
    const raised = raiseReminders(deps.store, keys, { now: () => nowOf(deps) });
    return { status: 200, body: { raised } satisfies ReminderRaiseResult };
  }

  if (path === '/api/reminders/switch') {
    if (method !== 'POST') throw methodNotAllowed(method);
    const payload = parseJsonObject(request.body);
    const enabled = payload.enabled;
    if (typeof enabled !== 'boolean') {
      fail(ErrorCode.InvalidInput, 'the switch of the reminders must be a boolean', {
        enabled: enabled === undefined ? null : enabled,
      });
    }
    // The switch writes the facts that wait down as silenced while it is
    // off, and writes the moment it came back on: turning it on again does
    // not release a backlog of old facts all at once.
    setRemindersEnabled(deps.store, enabled, { now: () => nowOf(deps) });
    return { status: 200, body: { enabled } satisfies ReminderSwitchResult };
  }

  if (path === '/api/usage-quota') {
    if (method !== 'GET') throw methodNotAllowed(method);
    // The board only reads: it asks the events of the sessions and the
    // records of the machine, and it sends nothing to the agent.
    const report: UsageQuotaReport = buildUsageReport({
      store: deps.store,
      now: deps.now,
      claudeConfigDir: deps.claudeConfigDir,
    });
    return { status: 200, body: report };
  }

  if (path === '/api/tasks') {
    if (method === 'GET') {
      return { status: 200, body: { tasks: requireTasks(deps).list() } };
    }
    if (method === 'POST') {
      const payload = parseJsonObject(request.body);
      const idempotencyKey = headerOf(request, 'idempotency-key');
      const created = await requireTasks(deps).create({
        goal: payload.goal,
        idempotencyKey,
      });
      return {
        status: created.replayed ? 200 : 201,
        body: { task: created.task, replayed: created.replayed },
      };
    }
    throw methodNotAllowed(method);
  }

  if (path === '/api/tasks/recover') {
    if (method !== 'POST') throw methodNotAllowed(method);
    return { status: 200, body: { recovery: await requireTasks(deps).recover() } };
  }

  const taskMatch = /^\/api\/tasks\/([^/]+)(\/approve|\/reject|\/run|\/cancel|\/interruption\/resolve|\/cleanup|\/review|\/report)?$/.exec(
    path,
  );
  if (taskMatch) {
    const tasks = requireTasks(deps);
    let taskId: string;
    try {
      taskId = decodeURIComponent(taskMatch[1] ?? '');
    } catch {
      fail(ErrorCode.InvalidInput, 'the task path contains invalid percent-encoding', {});
    }
    const action = taskMatch[2] ?? '';
    if (action === '/approve') {
      if (method !== 'POST') throw methodNotAllowed(method);
      const payload = parseJsonObject(request.body);
      const result = await tasks.approve(taskId, {
        approvedBy: payload.approvedBy,
        planHash: payload.planHash,
      });
      return { status: 200, body: result };
    }
    if (action === '/reject') {
      if (method !== 'POST') throw methodNotAllowed(method);
      const payload = parseJsonObject(request.body);
      const result = await tasks.reject(taskId, {
        rejectedBy: payload.rejectedBy,
        reason: payload.reason,
      });
      return { status: 200, body: result };
    }
    if (action === '/run') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return { status: 202, body: { task: await tasks.startRun(taskId) } };
    }
    if (action === '/cancel') {
      if (method !== 'POST') throw methodNotAllowed(method);
      const payload = parseJsonObject(request.body);
      const result = await tasks.cancel(taskId, { reason: payload.reason });
      return { status: 200, body: result };
    }
    if (action === '/interruption/resolve') {
      if (method !== 'POST') throw methodNotAllowed(method);
      const payload = parseJsonObject(request.body);
      if (payload.confirmProcessesStopped !== true) {
        fail(ErrorCode.InvalidInput, 'confirmProcessesStopped: true is required', {});
      }
      return { status: 200, body: { task: await tasks.resolveInterruption(taskId) } };
    }
    if (action === '/cleanup') {
      if (method !== 'POST') throw methodNotAllowed(method);
      const payload = parseJsonObject(request.body);
      const cleanup = await tasks.cleanup(taskId, {
        confirm: payload.confirm,
        deleteBranch: payload.deleteBranch,
      });
      return { status: 200, body: { cleanup } };
    }
    if (action === '/review') {
      if (method !== 'GET') throw methodNotAllowed(method);
      return { status: 200, body: { review: await tasks.review(taskId) } };
    }
    if (action === '/report') {
      if (method !== 'GET') throw methodNotAllowed(method);
      return { status: 200, body: { report: await tasks.report(taskId) } };
    }
    if (method === 'GET') return { status: 200, body: { task: tasks.get(taskId) } };
    throw methodNotAllowed(method);
  }

  const match = /^\/api\/sessions\/([^/]+)(\/events|\/exit\/acknowledge|\/workspace\/open|\/workspace|\/start|\/prompt|\/stop)?$/.exec(
    path,
  );
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (match[2] === '/events') {
      if (method !== 'GET') throw methodNotAllowed(method);
      const cursor = parseCursor(request.query.get('cursor'));
      // The whole stream is answered, not only the first page: a client that
      // replays a session must not miss the events behind it. The bus is
      // asked first, because it also knows the events the database refused.
      const events = deps.bus
        ? deps.bus.replay(id, cursor)
        : deps.store
            .replayEvents(id, 500)
            .filter((row) => cursor === undefined || row.seq > cursor);
      // The body of an event is handed out as a value, not as the text the
      // database keeps it in: the websocket protocol already sends it that
      // way, and one event must look the same wherever it comes from.
      return { status: 200, body: { events: events.map(parseEventRow) } };
    }
    if (match[2] === '/workspace') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return await switchWorkspace(id, request, deps);
    }
    if (match[2] === '/exit/acknowledge') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return await acknowledgeExit(id, deps);
    }
    if (match[2] === '/workspace/open') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return await openWorkspace(id, deps);
    }
    if (match[2] === '/start') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return await startSession(id, deps);
    }
    if (match[2] === '/prompt') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return await promptSession(id, request, deps);
    }
    if (match[2] === '/stop') {
      if (method !== 'POST') throw methodNotAllowed(method);
      return await stopSession(id, deps);
    }
    if (method === 'GET') {
      const session = deps.store.getSession(id);
      if (!session) throw notFound('session', id);
      const evidence = deps.store.getExitEvidence(id);
      return {
        status: 200,
        body: {
          session,
          workspace: await workspaceViewOf(session),
          exit: evidence ? exitViewOf(evidence) : null,
        },
      };
    }
    if (method === 'DELETE') {
      return await deleteSession(id, request, deps);
    }
    throw methodNotAllowed(method);
  }

  throw notFound('endpoint', path);
}

/**
 * The local-only boundary of the host. The Host check comes first: a request
 * that names another host must not reach the token check at all.
 */
function authorize(request: ApiRequest, deps: ApiDeps): void {
  checkLocalRequest(deps.auth, {
    host: request.headers.host,
    origin: request.headers.origin,
  });
  deps.auth.verifyBearer(request.headers.authorization);
}

/**
 * Creates a session and the workspace it works in.
 *
 * The workspace comes first: a session that has no workspace cannot run an
 * agent, so the work tree is cut before the session is written down. If the
 * write fails afterwards, the work tree that was made for it is taken away
 * again - a failed session must not leave a directory behind.
 */
async function createSession(request: ApiRequest, deps: ApiDeps): Promise<HubSessionRow> {
  // A harness whose exit was never confirmed may still be working in the
  // workspace of a session that is over. No new session is started until
  // the person says the exit is handled.
  const blockers = deps.store.listUnconfirmedExits();
  if (blockers.length > 0) {
    fail(
      ErrorCode.ProcessUnconfirmed,
      'a session ended without a confirmed exit; handle it before creating a new session',
      { blockers: blockers.map((row) => exitViewOf(row)) },
    );
  }
  const payload = parseJsonObject(request.body);
  const mode = parseWorkspaceMode(payload.workspaceMode);
  const workspaces = requireWorkspaces(deps);
  const id = randomUUID();
  const workspace = await createSessionWorkspace({
    mode,
    sessionId: id,
    workspacesRoot: workspaces.root,
    repoPath: optionalText(payload.repoPath) ?? workspaces.repoPath,
    baseRef: optionalText(payload.baseRef),
    directoryPath: optionalText(payload.directoryPath),
  });
  const now = nowOf(deps).toISOString();
  const row: HubSessionRow = {
    id,
    title: typeof payload.title === 'string' ? payload.title : '',
    harness: typeof payload.harness === 'string' ? payload.harness : null,
    workspace_path: workspace.path,
    workspace_mode: workspace.mode,
    workspace_repo_path: workspace.repoPath,
    workspace_branch: workspace.branch,
    workspace_base_sha: workspace.baseSha,
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: now,
    updated_at: now,
  };
  try {
    deps.store.createSession(row);
  } catch (error) {
    await recycleQuietly(workspace);
    throw error;
  }
  deps.bus?.append(
    id,
    'session.created',
    { title: row.title, workspace: describeSessionWorkspace(workspace) },
    now,
  );
  return row;
}

/**
 * Points the session at another workspace.
 *
 * The old workspace is not thrown away by the switch: the request says what
 * happens to it. A work tree with uncommitted work is refused, so the switch
 * does not leave a half moved session behind.
 */
async function switchWorkspace(
  id: string,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const session = deps.store.getSession(id);
  if (!session) throw notFound('session', id);
  if (session.status === 'running' || session.status === 'waiting_approval') {
    fail(
      ErrorCode.TaskWrongState,
      'the session is busy; stop it before switching its workspace',
      { sessionId: id, status: session.status },
    );
  }
  const workspaces = requireWorkspaces(deps);
  const payload = parseJsonObject(request.body);
  const mode = parseWorkspaceMode(payload.workspaceMode, true);
  const policy = parseRecyclePolicy(payload.worktree);
  const previous = workspaceOf(session);
  const next = await createSessionWorkspace({
    mode,
    sessionId: id,
    workspacesRoot: workspaces.root,
    repoPath: optionalText(payload.repoPath) ?? workspaces.repoPath,
    baseRef: optionalText(payload.baseRef),
    directoryPath: optionalText(payload.directoryPath),
  });
  let previousOutcome: string | null = null;
  if (previous) {
    try {
      previousOutcome = (await recycleSessionWorkspace(previous, { policy })).outcome;
    } catch (error) {
      // The new workspace was made but the old one could not be recycled: the
      // session keeps its old workspace and the new one is taken away again.
      await recycleQuietly(next);
      throw error;
    }
  }
  const now = nowOf(deps).toISOString();
  deps.store.updateSession(id, {
    workspace_path: next.path,
    workspace_mode: next.mode,
    workspace_repo_path: next.repoPath,
    workspace_branch: next.branch,
    workspace_base_sha: next.baseSha,
    updated_at: now,
  });
  deps.bus?.append(id, 'session.update', { workspace: describeSessionWorkspace(next) }, now);
  const updated = deps.store.getSession(id);
  return {
    status: 200,
    body: {
      session: updated,
      workspace: updated ? await workspaceViewOf(updated) : null,
      previous: {
        mode: previous?.mode ?? null,
        path: previous?.path ?? null,
        branch: previous?.branch ?? null,
        outcome: previousOutcome,
      },
    },
  };
}

/**
 * Starts the harness of a session.
 *
 * The session must exist and must not run already: two harnesses in one
 * workspace would fight over the same files.
 */
async function startSession(id: string, deps: ApiDeps): Promise<ApiResponse> {
  const session = deps.store.getSession(id);
  if (!session) throw notFound('session', id);
  const runtime = requireRuntime(deps);
  await runtime.start(id);
  const updated = deps.store.getSession(id);
  return {
    status: 200,
    body: {
      session: updated,
      runtime: { state: runtime.state(id) },
    },
  };
}

/**
 * Hands a prompt to a running session.
 *
 * The turn runs on: a turn of a real harness takes minutes and the request
 * that asks for it must not wait for the answer. The turn is written into
 * the event stream, and so is its failure.
 */
async function promptSession(
  id: string,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const session = deps.store.getSession(id);
  if (!session) throw notFound('session', id);
  const runtime = requireRuntime(deps);
  const payload = parseJsonObject(request.body);
  const text = typeof payload.text === 'string' ? payload.text : '';
  if (text.trim() === '') {
    fail(ErrorCode.InvalidInput, 'the prompt is empty', { sessionId: id });
  }
  // The turn is started before the answer is written: a session that is not
  // running refuses the prompt right here.
  runtime.submitPrompt(id, text);
  return {
    status: 202,
    body: {
      session,
      turn: { accepted: true },
    },
  };
}

/**
 * Stops a running session.
 *
 * A session that is not running refuses the stop: the button in the ui is
 * for a session that is alive, and a second stop must not reach the
 * harness again.
 */
async function stopSession(id: string, deps: ApiDeps): Promise<ApiResponse> {
  const session = deps.store.getSession(id);
  if (!session) throw notFound('session', id);
  const runtime = requireRuntime(deps);
  const evidence = await runtime.stop(id);
  const updated = deps.store.getSession(id);
  return {
    status: 200,
    body: {
      session: updated,
      reason: 'stopped',
      code: evidence.reason,
      exit: evidence,
    },
  };
}

/**
 * Marks the exit of a session as handled by the person.
 *
 * The evidence keeps saying that the exit was never confirmed; only the
 * barrier that blocks the new sessions is lifted.
 */
async function acknowledgeExit(id: string, deps: ApiDeps): Promise<ApiResponse> {
  // The evidence is what is acknowledged, not the session: an exit that
  // was never confirmed has to be takeable away even when the session it
  // belongs to is gone.
  const evidence = deps.store.getExitEvidence(id);
  if (!evidence) {
    fail(ErrorCode.HubNotFound, 'the session has no exit evidence', { sessionId: id });
  }
  deps.store.acknowledgeExit(id);
  const updated = deps.store.getExitEvidence(id);
  deps.bus?.append(id, 'session.update', { exitAcknowledged: true });
  return {
    status: 200,
    body: {
      sessionId: id,
      exit: updated ? exitViewOf(updated) : null,
    },
  };
}

/**
 * Opens the workspace of a session in the file manager of the machine.
 *
 * The path belongs to the session, so the hub may show it to the person in
 * front of the screen. A workspace that is gone is reported as such.
 */
async function openWorkspace(id: string, deps: ApiDeps): Promise<ApiResponse> {
  const session = deps.store.getSession(id);
  if (!session) throw notFound('session', id);
  const workspace = workspaceOf(session);
  if (!workspace) {
    fail(ErrorCode.InvalidInput, 'the session has no workspace to open', { sessionId: id });
  }
  const opened = deps.openDirectory
    ? await deps.openDirectory(workspace.path)
    : await openWorkspaceDirectory(workspace.path);
  return {
    status: 200,
    body: {
      sessionId: id,
      path: workspace.path,
      opened,
    },
  };
}

/**
 * Removes a session and decides what happens to its work tree.
 *
 * The delete is confirmed by the caller, and the work tree policy is
 * explicit. The work tree is recycled first: a work tree that holds
 * uncommitted work refuses the whole delete, so the session and its work
 * stay together and the person in front of the screen decides.
 */
async function deleteSession(
  id: string,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const session = deps.store.getSession(id);
  if (!session) throw notFound('session', id);
  // A session that is alive is not deleted: the harness would keep running
  // in a workspace that no longer belongs to it. The runtime is asked as
  // well, because a session that is still starting has a harness on its
  // way and its state does not say so yet.
  const alive =
    session.status === 'running' ||
    session.status === 'waiting_approval' ||
    (deps.runtime?.isRunning(id) ?? false);
  if (alive) {
    fail(ErrorCode.TaskWrongState, 'the session is running; stop it before deleting it', {
      sessionId: id,
      status: session.status,
    });
  }
  if (request.query.get('confirm') !== 'true') {
    fail(ErrorCode.InvalidInput, 'deleting a session needs confirm=true', { sessionId: id });
  }
  const policy = parseRecyclePolicy(request.query.get('worktree'));
  const workspace = workspaceOf(session);
  const recycle = workspace
    ? await recycleSessionWorkspace(workspace, { policy })
    : { policy, outcome: 'not-owned' as const, removed: false };
  deps.store.deleteSession(id);
  return {
    status: 200,
    body: {
      sessionId: id,
      workspace: {
        mode: workspace?.mode ?? null,
        path: workspace?.path ?? null,
        branch: workspace?.branch ?? null,
        outcome: recycle.outcome,
        removed: recycle.removed,
      },
    },
  };
}

/** The workspace of a session row, or null when it has none. */
function workspaceOf(session: HubSessionRow): SessionWorkspace | null {
  if (!session.workspace_path || !session.workspace_mode) return null;
  return {
    mode: session.workspace_mode,
    path: session.workspace_path,
    repoPath: session.workspace_repo_path,
    branch: session.workspace_branch,
    baseSha: session.workspace_base_sha,
  };
}

/** The workspace of a session as the client sees it. */
async function workspaceViewOf(session: HubSessionRow): Promise<WorkspaceView | null> {
  const workspace = workspaceOf(session);
  if (!workspace) return null;
  let changes: Array<{ status: string; path: string }> = [];
  try {
    changes = (await workspaceChanges(workspace)).map((entry) => ({
      status: entry.status,
      path: entry.path,
    }));
  } catch {
    // A work tree that is gone is reported by its path; the changes of a
    // directory that does not exist are simply none.
  }
  return { ...describeSessionWorkspace(workspace), changes };
}

/** Takes a work tree away without letting the failure mask the real error. */
async function recycleQuietly(workspace: SessionWorkspace): Promise<void> {
  try {
    await recycleSessionWorkspace(workspace, { policy: 'remove' });
  } catch {
    // The caller is already failing; the work tree that stayed behind is
    // visible in the workspace root.
  }
}

/**
 * The evidence of an exit, as the api hands it out.
 *
 * The shape is the same as the shape of the event stream, so a client
 * reads one exit the same way wherever it comes from.
 */
function exitViewOf(row: HubExitEvidenceRow): ExitEvidenceView {
  return {
    sessionId: row.session_id,
    initiator: row.initiator,
    reason: row.reason,
    mode: row.mode,
    durationMs: row.duration_ms,
    processTreeConfirmed: row.process_tree_confirmed === 1,
    confirmedScope: row.confirmed_scope,
    exitCode: row.exit_code,
    signal: row.signal,
    recordedAt: row.recorded_at,
    acknowledged: row.acknowledged === 1,
  };
}

/** The exits that were never confirmed and are not handled yet. */
function blockersOf(deps: ApiDeps): ExitEvidenceView[] {
  return deps.store.listUnconfirmedExits().map((row) => exitViewOf(row));
}

/** The runtime of the sessions; a hub without one cannot run a session. */
function requireRuntime(deps: ApiDeps): SessionRuntime {
  const runtime = deps.runtime;
  if (!runtime) {
    fail(
      ErrorCode.InvalidInput,
      'this hub has no session runtime; it cannot start, prompt or stop a session',
      {},
    );
  }
  return runtime;
}

/** One event of a session, with its body as a value instead of as text. */
function parseEventRow(row: {
  seq: number;
  session_id: string;
  kind: string;
  payload: string | null;
  created_at: string;
  expires_at: string | null;
}): Record<string, unknown> {
  let payload: unknown = null;
  if (row.payload !== null) {
    try {
      payload = JSON.parse(row.payload);
    } catch {
      // A body the hub cannot read is shown as it was written.
      payload = row.payload;
    }
  }
  return {
    seq: row.seq,
    session_id: row.session_id,
    kind: row.kind,
    payload,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

function requireTasks(deps: ApiDeps): HubTasks {
  const tasks = deps.tasks;
  if (!tasks) {
    fail(
      ErrorCode.InvalidInput,
      'this hub has no task service; controlled task execution is not configured',
      {},
    );
  }
  return tasks;
}

function headerOf(request: ApiRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === wanted && typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return undefined;
}

function requireWorkspaces(deps: ApiDeps): HubWorkspaces {
  const workspaces = deps.workspaces;
  if (!workspaces) {
    fail(
      ErrorCode.InvalidInput,
      'the hub has no workspace root; it cannot create a session workspace',
      {},
    );
  }
  return workspaces;
}

function parseJsonObject(body: string): Record<string, unknown> {
  if (body.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    fail(ErrorCode.InvalidInput, 'the request body is not valid JSON', { cause: String(error) });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(ErrorCode.InvalidInput, 'the request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** How many permission requests are answered at most. */
function parseLimit(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    fail(ErrorCode.InvalidInput, 'the limit must be a positive integer', { limit: raw });
  }
  return Math.min(value, 2000);
}

function parseCursor(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    fail(ErrorCode.InvalidInput, 'the cursor must be a non-negative integer', { cursor: raw });
  }
  return value;
}

/** The mode of a workspace; a new session gets a work tree when it is not named. */
function parseWorkspaceMode(raw: unknown, required = false): SessionWorkspaceMode {
  if (raw === undefined || raw === null) {
    if (required) fail(ErrorCode.InvalidInput, 'the workspace mode is required', {});
    return 'worktree';
  }
  if (raw === 'worktree' || raw === 'directory') return raw;
  fail(ErrorCode.InvalidInput, 'the workspace mode must be worktree or directory', { mode: raw });
}

/** What happens to the work tree of a session; it is kept when it is not named. */
function parseRecyclePolicy(raw: unknown): WorkspaceRecyclePolicy {
  if (raw === undefined || raw === null || raw === '') return 'keep';
  if (raw === 'keep' || raw === 'remove') return raw;
  fail(ErrorCode.InvalidInput, 'the worktree policy must be keep or remove', { worktree: raw });
}

/**
 * The keys of the reminders a client wants to raise.
 *
 * A key is a string, and it has to be one: a key that is not a string is a
 * request that was not understood.
 */
function parseReminderKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    fail(ErrorCode.InvalidInput, 'the keys of the reminders must be an array', {
      keys: raw === undefined ? null : raw,
    });
  }
  const keys: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      fail(ErrorCode.InvalidInput, 'a key of a reminder must be a non-empty string', {
        key: entry === undefined ? null : entry,
      });
    }
    keys.push(entry);
  }
  if (keys.length > 200) {
    fail(ErrorCode.InvalidInput, 'at most 200 reminders can be raised at once', {
      count: keys.length,
    });
  }
  return keys;
}

function optionalText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return raw.trim() === '' ? undefined : raw;
}

function notFound(kind: string, id: string): never {
  fail(ErrorCode.HubNotFound, 'the ' + kind + ' does not exist', { kind, id });
}

function methodNotAllowed(method: string): never {
  fail(ErrorCode.HubMethodNotAllowed, 'the method is not allowed on this endpoint', { method });
}

function nowOf(deps: ApiDeps): Date {
  return deps.now ? deps.now() : new Date();
}
