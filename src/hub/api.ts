import { randomUUID } from 'node:crypto';
import { ErrorCode, fail, isStarHelmError } from '../errors.js';
import { checkLocalRequest } from './auth.js';
import type { HubAuth } from './auth.js';
import type { EventBus } from './events.js';
import type { HubSessionRow, HubStore } from './store.js';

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

export interface ApiDeps {
  store: HubStore;
  auth: HubAuth;
  bus?: EventBus;
  now?: () => Date;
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
    case ErrorCode.HubNotFound:
      return 404;
    case ErrorCode.HubMethodNotAllowed:
      return 405;
    case ErrorCode.HubStaticUnavailable:
      return 503;
    case ErrorCode.InvalidInput:
    case ErrorCode.ConfigInvalid:
      return 400;
    default:
      return 500;
  }
}

/** Routes one API request. It never throws: every refusal becomes a body. */
export function handleApi(request: ApiRequest, deps: ApiDeps): ApiResponse {
  try {
    return route(request, deps);
  } catch (error) {
    return errorResponse(error);
  }
}

function route(request: ApiRequest, deps: ApiDeps): ApiResponse {
  const method = request.method.toUpperCase();
  const path = request.path;

  // The health probe answers whether the host is alive and nothing else, so it
  // stays reachable without a token; every other endpoint needs one.
  if (method === 'GET' && path === '/api/health') {
    return { status: 200, body: { status: 'ok', time: nowOf(deps).toISOString() } };
  }

  authorize(request, deps);

  if (path === '/api/sessions') {
    if (method === 'GET') return { status: 200, body: { sessions: deps.store.listSessions() } };
    if (method === 'POST') return { status: 201, body: { session: createSession(request, deps) } };
    throw methodNotAllowed(method);
  }

  const match = /^\/api\/sessions\/([^/]+)(\/events)?$/.exec(path);
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (match[2]) {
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
      return { status: 200, body: { events } };
    }
    if (method === 'GET') {
      const session = deps.store.getSession(id);
      if (!session) throw notFound('session', id);
      return { status: 200, body: { session } };
    }
    if (method === 'DELETE') {
      if (!deps.store.deleteSession(id)) throw notFound('session', id);
      return { status: 204, body: null };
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

function createSession(request: ApiRequest, deps: ApiDeps): HubSessionRow {
  const payload = parseJsonObject(request.body);
  const now = nowOf(deps).toISOString();
  const row: HubSessionRow = {
    id: randomUUID(),
    title: typeof payload.title === 'string' ? payload.title : '',
    harness: typeof payload.harness === 'string' ? payload.harness : null,
    workspace_path: typeof payload.workspacePath === 'string' ? payload.workspacePath : null,
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: now,
    updated_at: now,
  };
  deps.store.createSession(row);
  deps.bus?.append(row.id, 'session.created', { title: row.title }, now);
  return row;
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

function parseCursor(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    fail(ErrorCode.InvalidInput, 'the cursor must be a non-negative integer', { cursor: raw });
  }
  return value;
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
