/**
 * The reminders of the hub (#97).
 *
 * A reminder is the hub saying "this is waiting for you". Three things wait
 * for a person in front of the screen:
 *
 * - a run of a session finished: the session did its work and waits for the
 *   next instruction;
 * - a session failed: the run broke and the person has to look at it;
 * - a gate is up: the exit of a harness was never confirmed, so the hub
 *   blocks the new sessions until the person says it is handled.
 *
 * The hub derives the reminders out of the facts it already keeps - the
 * event stream of the sessions and the evidence of the exits - so a
 * reminder never says anything the detail page of a session does not say.
 *
 * Four rules hold here:
 *
 * - one session waits once. The fact that happened last is the one that
 *   waits: a session that failed after it finished a run waits with the
 *   failure. A gate outranks the rest, because a gate is the barrier of the
 *   hub and it is one thing to answer.
 * - the same fact raises one reminder. The key of a reminder is built out
 *   of the fact it comes from, and the hub keeps the keys it already
 *   dealt with, so a poll that runs again never raises the same fact
 *   twice.
 * - a reminder carries no secret and no text of the event. The title of a
 *   session is masked the way the hub masks every other text, the reason
 *   of a failure is one of the codes of the hub, and the body of an event
 *   is never read into a notification.
 * - a reminder never changes the behaviour of a session. It reads, it does
 *   not write to the harness, and it does not touch the permission flow.
 */

import { redact } from './adapters/claude-code/redact.js';
import type { HubReminderEventRow, HubStore } from './store.js';

/** The kinds of reminder the hub raises. */
export type HubReminderKind = 'finished' | 'failed' | 'gate';

/** The facts a reminder is built from. */
export interface HubReminderFacts {
  /** The key of the reminder: the fact it comes from, and nothing else. */
  readonly key: string;
  /** The kind of the reminder. */
  readonly kind: HubReminderKind;
  /** The session the reminder is about. */
  readonly sessionId: string;
  /** The title of that session. */
  readonly sessionTitle: string;
  /** The harness of that session. */
  readonly harness: string | null;
  /** The reason code of the reminder, when it has one. */
  readonly reason: string;
  /** When the fact happened. */
  readonly occurredAt: string;
}

/** One reminder, as the api hands it out. */
export interface HubReminderView extends HubReminderFacts {
  /** The headline of the notification. */
  readonly title: string;
  /** The body of the notification. */
  readonly body: string;
  /** The page the notification leads to. */
  readonly target: string;
  /** Which page that is: the session itself, or the wall of the hub. */
  readonly targetKind: 'session' | 'wall';
  /** When the reminder was dealt with, when it was dealt with already. */
  readonly notifiedAt: string | null;
}

/** How many reminders are offered at most in one answer. */
export const REMINDER_LIMIT = 20;

/** The setting that says whether the reminders are raised at all. */
export const REMINDERS_ENABLED_SETTING = 'reminders.enabled';

/**
 * The reason codes the hub names in a reminder.
 *
 * Only the codes of the hub itself are named. A code that comes from
 * somewhere else is not shown as it is: it is the unknown reason, because a
 * reminder must never carry a text that the hub did not write itself.
 */
const REASON_TEXT: Readonly<Record<string, string>> = {
  STOPPED: '会话被手动停止。',
  EXITED: '执行代理结束了会话。',
  CRASHED: '执行代理崩溃了。',
  LAUNCH_FAILED: '执行代理没有启动起来。',
  AUTH_REQUIRED: '执行代理没有可用身份。',
  TRANSPORT_FAILED: '与执行代理的连接中断。',
  TURN_FAILED: '这一轮执行失败。',
  TERMINATED: '执行代理没有及时结束，被中枢收束。',
  UNKNOWN: '中枢不知道确切原因。',
  // The codes of the transport of the hub: they are codes, not texts, and
  // they name a failure without carrying anything the hub did not write.
  ACP_TIMEOUT: '与执行代理的连接超时。',
  ACP_PROTOCOL: '与执行代理的通信不合协议。',
  ACP_REMOTE_ERROR: '执行代理报告了错误。',
  ACP_TRANSPORT: '与执行代理的连接中断。',
  ADAPTER_LAUNCH_FAILED: '执行代理没有启动起来。',
  ADAPTER_AUTH_REQUIRED: '执行代理没有可用身份。',
  INTERNAL: '中枢内部出错。',
};

/** The reason codes that may be named in a reminder. */
const KNOWN_REASONS = new Set(Object.keys(REASON_TEXT));

/**
 * The names a harness uses for the reasons the hub knows.
 *
 * A harness names the end of a session in its own words. The names are
 * mapped onto the codes of the hub, and a name the hub does not know stays
 * the unknown reason.
 */
const REASON_ALIASES: Readonly<Record<string, string>> = {
  crashed: 'CRASHED',
  stopped: 'STOPPED',
  exited: 'EXITED',
  failed: 'TURN_FAILED',
};

/**
 * The headline of a reminder.
 *
 * The three kinds of waiting are told apart here: a run that finished, a
 * session that failed, and a gate that is up.
 */
export function reminderHeadline(kind: HubReminderKind): string {
  switch (kind) {
    case 'finished':
      return '会话跑完了';
    case 'failed':
      return '会话失败';
    case 'gate':
      return '退出没有确认';
    default:
      return '中枢有一条提醒';
  }
}

/**
 * The body of a reminder.
 *
 * The body names the session, the reason of the failure and nothing else.
 * The title of the session is masked first: a title is a text a person
 * wrote, and a text a person wrote may carry a key that was pasted into it.
 */
export function reminderBody(facts: HubReminderFacts): string {
  const name = maskedTitle(facts);
  switch (facts.kind) {
    case 'finished':
      return '「' + name + '」这一轮跑完了，等你下一步。';
    case 'failed':
      return '「' + name + '」' + reasonText(facts.reason) + '去看看发生了什么。';
    case 'gate':
      return (
        '「' + name + '」的退出没有确认，闸门还挡着，需要你确认。' +
        (facts.reason === '' ? '' : reasonText(facts.reason))
      );
    default:
      return '「' + name + '」有一条等你的事。';
  }
}

/**
 * The name of a session as a reminder shows it.
 *
 * A session without a title is named by its id, and the name is masked: the
 * mask is the same one the hub puts on every other text, so a key that was
 * pasted into a title does not leave the hub in a notification.
 */
export function maskedTitle(facts: HubReminderFacts): string {
  const title = redact(facts.sessionTitle).trim();
  if (title !== '') return title;
  return redact(facts.sessionId);
}

/**
 * The reason of a reminder, in the words of the hub.
 *
 * A code the hub does not know is the unknown reason: the code itself is
 * never shown, because a code that came from somewhere else may carry a
 * text that was not written here.
 */
export function reasonText(reason: string): string {
  if (reason === '' || !KNOWN_REASONS.has(reason)) return REASON_TEXT.UNKNOWN!;
  return REASON_TEXT[reason]!;
}

/**
 * The key of a reminder that comes from the end of a run.
 *
 * The number of the event belongs to its session, so the key is the session
 * and the number: the same run always has the same key, and two runs of two
 * sessions never share one.
 */
export function finishedReminderKey(sessionId: string, seq: number): string {
  return 'finished:' + sessionId + '#' + String(seq);
}

/**
 * The key of a reminder that comes from a failure.
 *
 * The number of the event belongs to its session, so the key is the session
 * and the number: one failure of a session is one fact, and a second
 * failure of the same session is a second fact.
 */
export function failedReminderKey(sessionId: string, seq: number): string {
  return 'failed:' + sessionId + '#' + String(seq);
}

/**
 * The key of a reminder that comes from the evidence of an exit.
 *
 * The evidence of an exit is replaced when the session is stopped again, so
 * the point in time it was recorded belongs to the key: a new exit is a new
 * fact, and the same exit is the same one.
 */
export function gateReminderKey(sessionId: string, recordedAt: string): string {
  return 'gate:' + sessionId + '#' + recordedAt;
}

/**
 * The page a reminder leads to.
 *
 * A session that ran or failed leads to its own page, so the person sees
 * the event stream of that session. A gate leads to the wall of the hub:
 * the gate is a barrier of the hub, and the wall is where a gate is
 * handled. A session that is gone leads to the wall as well - there is no
 * page of it left to show.
 */
export function reminderTarget(facts: HubReminderFacts, sessionExists: boolean): string {
  if (facts.kind === 'gate') return '/';
  if (!sessionExists) return '/';
  return '/sessions/' + encodeURIComponent(facts.sessionId);
}

/** Builds the view of a reminder out of its facts. */
export function buildReminderView(
  facts: HubReminderFacts,
  options: { sessionExists: boolean; notifiedAt: string | null },
): HubReminderView {
  const target = reminderTarget(facts, options.sessionExists);
  return {
    ...facts,
    title: reminderHeadline(facts.kind),
    body: reminderBody(facts),
    target,
    targetKind: target === '/' ? 'wall' : 'session',
    notifiedAt: options.notifiedAt,
  };
}

/**
 * The facts of one session: the failure, the run and the gate that wait.
 *
 * Only the fact that happened last is the one that waits. A failure is
 * bound to the run it broke: a run that finished after the failure is a
 * new beginning, and the failure of the run before it waits no longer.
 */
export interface HubSessionFacts {
  readonly failure: HubReminderFacts | null;
  readonly finished: HubReminderFacts | null;
  readonly gate: HubReminderFacts | null;
  /** The fact that waits: the gate above all, the failure above the run. */
  readonly chosen: HubReminderFacts;
  /** Every key of this session, so a raise silences the rest of them. */
  readonly keys: readonly string[];
}

/**
 * The facts of every session that has something to say.
 *
 * The events of the sessions are read once, and the fact of a session is
 * built out of them: the run that finished last, the failure that came
 * after it, and the exit that was never confirmed.
 */
export function sessionFacts(store: HubStore): Map<string, HubSessionFacts> {
  const facts = new Map<string, HubSessionFacts>();
  const rows = store.listReminderEvents();
  // The rows come newest first; they are read the other way round, so the
  // first failure of a run is found before the ones that follow it.
  const bySession = new Map<string, HubReminderEventRow[]>();
  for (const row of rows) {
    const list = bySession.get(row.session_id) ?? [];
    list.push(row);
    bySession.set(row.session_id, list);
  }

  for (const [sessionId, events] of bySession) {
    events.reverse();
    const session = store.getSession(sessionId);
    const base = {
      sessionId,
      sessionTitle: session?.title ?? '',
      harness: session?.harness ?? null,
    };
    let finished: HubReminderFacts | null = null;
    let failure: HubReminderFacts | null = null;
    for (const row of events) {
      if (row.kind === 'turn.finished') {
        finished = {
          ...base,
          key: finishedReminderKey(sessionId, row.seq),
          kind: 'finished',
          reason: '',
          occurredAt: row.created_at,
        };
        // A run that finished is a new beginning: the failure of the run
        // before it waits no longer.
        failure = null;
        continue;
      }
      if (failure !== null) continue;
      if (row.kind === 'error') {
        failure = {
          ...base,
          key: failedReminderKey(sessionId, row.seq),
          kind: 'failed',
          reason: failureReason(row),
          occurredAt: row.created_at,
        };
        continue;
      }
      if (row.kind === 'session.exited') {
        const payload = asRecord(parsePayload(row.payload));
        const reason = payload.reason;
        if (reason !== 'failed' && reason !== 'crashed') continue;
        failure = {
          ...base,
          key: failedReminderKey(sessionId, row.seq),
          kind: 'failed',
          reason: knownReason(payload.code ?? reason),
          occurredAt: row.created_at,
        };
      }
    }
    if (finished === null && failure === null) continue;
    const chosen = failure ?? finished!;
    facts.set(sessionId, {
      failure,
      finished,
      gate: null,
      chosen,
      keys: [failure?.key, finished?.key].filter((key): key is string => key !== undefined),
    });
  }

  // The gates come last: an exit that was never confirmed is the barrier
  // of the hub, and it outranks the run and the failure of that session.
  for (const evidence of store.listUnconfirmedExits()) {
    const session = store.getSession(evidence.session_id);
    const gate: HubReminderFacts = {
      key: gateReminderKey(evidence.session_id, evidence.recorded_at),
      kind: 'gate',
      sessionId: evidence.session_id,
      sessionTitle: session?.title ?? '',
      harness: session?.harness ?? null,
      reason: knownReason(evidence.reason),
      occurredAt: evidence.recorded_at,
    };
    const entry = facts.get(evidence.session_id);
    facts.set(evidence.session_id, {
      failure: entry?.failure ?? null,
      finished: entry?.finished ?? null,
      gate,
      chosen: gate,
      keys: [...(entry?.keys ?? []), gate.key],
    });
  }
  return facts;
}

/**
 * The reason of a failure, as the hub knows it.
 *
 * The body of the event is not read here. A failure names its reason code,
 * and a code that is not one of the codes of the hub becomes the unknown
 * reason: the message of the failure stays in the event stream, where the
 * detail page of the session shows it, and never leaves the hub in a
 * notification.
 */
function failureReason(row: HubReminderEventRow): string {
  const payload = asRecord(parsePayload(row.payload));
  return knownReason(payload.code);
}

/**
 * The reason code of a failure, when the hub knows it.
 *
 * A code that came from somewhere else is not carried into a reminder: the
 * unknown reason is used instead, because a code of a harness may carry a
 * text that the hub did not write.
 */
function knownReason(value: unknown): string {
  if (typeof value !== 'string') return 'UNKNOWN';
  const code = REASON_ALIASES[value] ?? value;
  return KNOWN_REASONS.has(code) ? code : 'UNKNOWN';
}

/**
 * The reminders that were not raised yet.
 *
 * One session waits once: the fact that happened last is the one that
 * waits, and a gate outranks it. The keys that were dealt with are left
 * out: a reminder that was raised is never raised again, and a reminder
 * that was not raised stays pending until it is.
 */
export function pendingReminders(store: HubStore, limit = REMINDER_LIMIT): HubReminderView[] {
  const dealt = new Set(store.listNotificationKeys());
  const views: HubReminderView[] = [];
  for (const facts of sessionFacts(store).values()) {
    if (dealt.has(facts.chosen.key)) continue;
    views.push(
      buildReminderView(facts.chosen, {
        sessionExists: store.getSession(facts.chosen.sessionId) !== null,
        notifiedAt: null,
      }),
    );
  }
  views.sort((left, right) => {
    if (left.occurredAt !== right.occurredAt) return left.occurredAt < right.occurredAt ? 1 : -1;
    return left.key < right.key ? 1 : -1;
  });
  return views.slice(0, limit);
}

/**
 * Marks the reminders as raised.
 *
 * Only the keys the hub offered are accepted: a client cannot write into
 * the record of the hub. The record of a reminder that was raised keeps the
 * facts it named, so the list of what was raised survives a restart.
 *
 * The other facts of the same session are written down as well, as
 * silenced ones: a session that waits once does not wait a second time for
 * the same incident.
 */
export function raiseReminders(
  store: HubStore,
  keys: readonly string[],
  options: { now?: () => Date } = {},
): number {
  return dealReminders(store, keys, 'notified', options.now);
}

/** Writes the reminders down as dealt with. */
function dealReminders(
  store: HubStore,
  keys: readonly string[],
  state: 'notified' | 'suppressed',
  now: (() => Date) | undefined,
): number {
  const clock = now ?? (() => new Date());
  const facts = sessionFacts(store);
  const dealt = new Set(store.listNotificationKeys());
  const at = clock().toISOString();
  let count = 0;
  for (const key of keys) {
    const entry = [...facts.values()].find((item) => item.chosen.key === key);
    if (entry === undefined) continue;
    if (dealt.has(key)) continue;
    const chosen = entry.chosen;
    store.recordNotification({
      key,
      kind: chosen.kind,
      session_id: chosen.sessionId,
      session_title: chosen.sessionTitle,
      harness: chosen.harness,
      reason: chosen.reason,
      occurred_at: chosen.occurredAt,
      notified_at: at,
      state,
    });
    dealt.add(key);
    count += 1;
    // The other facts of the same session are silenced: the session waits
    // once, and this incident is the one the person was told about.
    for (const other of entry.keys) {
      if (dealt.has(other)) continue;
      const sibling = factOf(entry, other);
      if (sibling === null) continue;
      store.recordNotification({
        key: other,
        kind: sibling.kind,
        session_id: sibling.sessionId,
        session_title: sibling.sessionTitle,
        harness: sibling.harness,
        reason: sibling.reason,
        occurred_at: sibling.occurredAt,
        notified_at: at,
        state: 'suppressed',
      });
      dealt.add(other);
    }
  }
  return count;
}

/**
 * The reminders that were raised before, newest first.
 *
 * The list is a record of what was raised: the person can see the reminders
 * of the last time, and the page of a session can be reached from it.
 */
export function raisedReminders(store: HubStore, limit = 50): HubReminderView[] {
  return store.listNotifications(limit).map((row) => {
    const facts: HubReminderFacts = {
      key: row.key,
      kind: row.kind as HubReminderKind,
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      harness: row.harness,
      reason: row.reason,
      occurredAt: row.occurred_at,
    };
    return buildReminderView(facts, {
      sessionExists: store.getSession(facts.sessionId) !== null,
      notifiedAt: row.notified_at,
    });
  });
}

/** Whether the reminders are raised at all. */
export function remindersEnabled(store: HubStore): boolean {
  return store.getSetting(REMINDERS_ENABLED_SETTING) !== 'false';
}

/**
 * Turns the reminders off, or on again.
 *
 * While the reminders are off, the facts that wait are written down as
 * silenced: the person turned them off, and the facts of that time are not
 * waiting for them any more. The same happens when the switch comes back
 * on, so the facts of the time the reminders were off do not arrive all at
 * once. Only the facts that happen after that wait.
 */
export function setRemindersEnabled(
  store: HubStore,
  enabled: boolean,
  options: { now?: () => Date } = {},
): void {
  const clock = options.now ?? (() => new Date());
  store.setSetting(REMINDERS_ENABLED_SETTING, enabled ? 'true' : 'false');
  const at = clock().toISOString();
  const dealt = new Set(store.listNotificationKeys());
  for (const facts of sessionFacts(store).values()) {
    for (const key of facts.keys) {
      if (dealt.has(key)) continue;
      const sibling = factOf(facts, key);
      if (sibling === null) continue;
      store.recordNotification({
        key,
        kind: sibling.kind,
        session_id: sibling.sessionId,
        session_title: sibling.sessionTitle,
        harness: sibling.harness,
        reason: sibling.reason,
        occurred_at: sibling.occurredAt,
        notified_at: at,
        state: 'suppressed',
      });
      dealt.add(key);
    }
  }
}

/** The fact of a session that a key names. */
function factOf(facts: HubSessionFacts, key: string): HubReminderFacts | null {
  if (facts.failure?.key === key) return facts.failure;
  if (facts.finished?.key === key) return facts.finished;
  if (facts.gate?.key === key) return facts.gate;
  return null;
}

/** The body of an event, as a value instead of as the text it is kept in. */
function parsePayload(payload: string | null): unknown {
  if (payload === null) return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

/** A body as an object; a body that is not an object carries no fields. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
