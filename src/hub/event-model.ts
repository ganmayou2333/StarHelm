/**
 * The unified event model of the hub (M1-2).
 *
 * Every harness speaks its own vocabulary: the ACP bridge names a message
 * `session/update`, a native CLI names it something else again, and a
 * harness the hub does not know yet names it whatever it likes. The hub
 * normalises everything it hears into one set of kinds, so a session can be
 * replayed the same way no matter which agent produced it.
 *
 * An event the hub does not know is not thrown away. It is filed under the
 * `raw` kind with its original name and body kept in the payload, so the
 * stream stays complete: an unknown event is a gap in the vocabulary, not a
 * gap in the record.
 */

/** The kinds every session event is normalised into. */
export const HUB_EVENT_KINDS = [
  'session.created',
  'session.update',
  'permission.requested',
  'turn.finished',
  'quota.update',
  'session.exited',
  'error',
] as const;

/** One of the unified kinds. */
export type HubEventKind = (typeof HUB_EVENT_KINDS)[number];

/** The kind of an event the hub does not know. */
export const RAW_EVENT_KIND = 'raw';

/** A unified kind, or the raw bucket for everything else. */
export type HubEventKindOrRaw = HubEventKind | typeof RAW_EVENT_KIND;

/**
 * The source names that already mean a unified kind.
 *
 * The ACP bridge is the first harness on the wire, so its notification names
 * are mapped here. A harness that speaks its own vocabulary gets its names
 * mapped the same way once it is adapted.
 */
const KIND_ALIASES: Readonly<Record<string, HubEventKind>> = {
  'session/new': 'session.created',
  'session/update': 'session.update',
  'session/request_permission': 'permission.requested',
  'session/exited': 'session.exited',
  'session/error': 'error',
  'turn/finished': 'turn.finished',
  // The quota of the account: the answer of the bridge to a question about
  // it, and the push the bridge sends when the limits of the account move.
  'quota/status': 'quota.update',
  'quota/status_update': 'quota.update',
};

/** One event as a source named it. */
export interface SourceEvent {
  /** The name the source gave the event. */
  kind: string;
  /** The body of the event. */
  payload?: unknown;
}

/** One event after the hub normalised it. */
export interface NormalizedEvent {
  kind: HubEventKindOrRaw;
  payload: unknown;
}

/** True when the name is already one of the unified kinds. */
export function isHubEventKind(value: string): value is HubEventKind {
  return (HUB_EVENT_KINDS as readonly string[]).includes(value);
}

/**
 * Normalises one source event into the unified model.
 *
 * A known kind is kept as it is. A source name that maps onto a unified kind
 * is mapped. Everything else goes into the `raw` bucket with the original
 * name and body preserved, so nothing is lost on the way to the database.
 *
 * The name `raw` is not a kind of its own: a source that calls its event
 * `raw` is an unknown source like any other, and its name is kept in the
 * payload together with its body.
 */
export function normalizeEvent(source: SourceEvent): NormalizedEvent {
  const payload = source.payload === undefined ? null : source.payload;
  const kind = source.kind;
  if (isHubEventKind(kind)) return { kind, payload };
  const alias = KIND_ALIASES[kind];
  if (alias) return { kind: alias, payload };
  return {
    kind: RAW_EVENT_KIND,
    payload: { rawKind: kind, data: payload },
  };
}
