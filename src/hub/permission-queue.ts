/**
 * The permission requests of the sessions, read the way the bridge gave them
 * (#95, #97).
 *
 * A permission request is not a row of its own: it is the
 * `permission.requested` event of a session, and the body of that event is
 * what the bridge sent plus the decision the hub made. The body is read
 * here once, so the centre of the permissions, the todo centre and the
 * event stream of a session talk about the same facts.
 *
 * The list is read in this module and nowhere else: the two centres of the
 * hub ask it, so a request is never counted twice and never read in two
 * different ways.
 */

import type { EventBus } from './events.js';
import { permissionRequestView, type PermissionRequestView } from './permissions.js';
import type { HubStore } from './store.js';

/** One permission request, as the api hands it out. */
export interface PermissionRequestEntry {
  /** The number of the event inside its session. */
  readonly seq: number;
  /** The session the request belongs to. */
  readonly sessionId: string;
  /** The title of that session. */
  readonly sessionTitle: string;
  /** The harness of that session. */
  readonly harness: string | null;
  /** The kind of the event; always `permission.requested` here. */
  readonly kind: string;
  /** When the request was made. */
  readonly createdAt: string;
  /** The request itself, read out of the body of the event. */
  readonly request: PermissionRequestView;
}

/**
 * The permission requests of every session, with the sessions they belong to.
 *
 * The sessions are handed out with the list, so a filter by session needs no
 * second request.
 */
export interface PermissionRequestList {
  readonly requests: PermissionRequestEntry[];
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

/**
 * The permission requests of every session, newest first.
 *
 * The requests are read out of the event store, not out of a table of their
 * own: a request is the `permission.requested` event of its session, so the
 * centre of the permissions and the detail page of a session read the same
 * record. The body of the event is handed out as a value, the way the event
 * endpoint hands it out.
 *
 * The events the database refused are part of the answer as well: they are
 * in the stream of their session, so the detail page shows them and the
 * centre has to show the same ones.
 */
export function permissionRequestsOf(
  deps: { readonly store: HubStore; readonly bus?: EventBus },
  sessionId: string | undefined,
  limit: number | undefined,
): PermissionRequestList {
  const stored = deps.store.listPermissionEvents({
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  const pending = deps.bus
    ? deps.bus.pendingOfKind('permission.requested').filter((row) =>
        sessionId === undefined ? true : row.session_id === sessionId,
      )
    : [];

  const byKey = new Map<string, PermissionRequestEntry>();
  for (const row of stored) {
    byKey.set(row.session_id + '#' + String(row.seq), {
      seq: row.seq,
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      harness: row.harness,
      kind: row.kind,
      createdAt: row.created_at,
      request: permissionRequestView(parsePayload(row.payload)),
    });
  }
  for (const row of pending) {
    const key = row.session_id + '#' + String(row.seq);
    if (byKey.has(key)) continue;
    const session = deps.store.getSession(row.session_id);
    byKey.set(key, {
      seq: row.seq,
      sessionId: row.session_id,
      sessionTitle: session?.title ?? '',
      harness: session?.harness ?? null,
      kind: row.kind,
      createdAt: row.created_at,
      request: permissionRequestView(parsePayload(row.payload)),
    });
  }

  const requests = [...byKey.values()].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return right.createdAt < left.createdAt ? -1 : 1;
    if (left.sessionId !== right.sessionId) return left.sessionId < right.sessionId ? -1 : 1;
    return right.seq - left.seq;
  });

  return { requests, sessions: permissionSessionsOf(deps) };
}

/**
 * The sessions the centre of the permissions can be filtered by.
 *
 * They are the sessions of the hub, not only the ones that asked for
 * something: a filter that cannot name a session is a filter that hides
 * the absence of a request.
 */
export function permissionSessionsOf(
  deps: { readonly store: HubStore },
): ReadonlyArray<{ readonly id: string; readonly title: string }> {
  return deps.store.listSessions(200).map((session) => ({
    id: session.id,
    title: session.title,
  }));
}

/** The body of an event, as a value instead of as the text it is kept in. */
function parsePayload(payload: string | null): unknown {
  if (payload === null) return null;
  try {
    return JSON.parse(payload);
  } catch {
    // A body the hub cannot read is shown as it was written.
    return payload;
  }
}
