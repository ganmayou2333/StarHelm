/**
 * The mapping of the reminders of the hub onto the entries of the reminder
 * centre (#97).
 *
 * The module is free of react and of the browser on purpose: the mapping is
 * the part of the ui that can be checked without a browser, and the tests
 * of the hub run it in node.
 *
 * The hub names the reminder and the page it leads to; the front end only
 * reads that answer and shows it. The text of a notification is the text
 * the hub wrote: the front end never reads the body of an event, so a
 * message of a harness cannot reach a notification through this module.
 */

/** The kinds of reminder the hub raises. */
export type ReminderKind = 'finished' | 'failed' | 'gate';

/** One reminder, as the hub hands it out. */
export interface ReminderView {
  readonly key: string;
  readonly kind: ReminderKind;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly harness: string | null;
  readonly reason: string;
  readonly occurredAt: string;
  readonly title: string;
  readonly body: string;
  readonly target: string;
  readonly targetKind: 'session' | 'wall';
  readonly notifiedAt: string | null;
}

/** The whole answer of the hub: what waits and what was raised. */
export interface ReminderList {
  /** True when the reminders are raised at all. */
  readonly enabled: boolean;
  /** The reminders that wait for the person. */
  readonly pending: readonly ReminderView[];
  /** The reminders that were raised before. */
  readonly raised: readonly ReminderView[];
}

/** One entry of the centre, as it is rendered. */
export interface ReminderEntry {
  /** The key of the entry: the fact it comes from. */
  readonly key: string;
  /** The kind of the reminder. */
  readonly kind: ReminderKind;
  /** The session the reminder is about. */
  readonly sessionId: string;
  /** The title of that session, or its id when it has none. */
  readonly sessionTitle: string;
  /** The harness of that session. */
  readonly harness: string | null;
  /** When the fact happened. */
  readonly occurredAt: string;
  /** When the reminder was raised, when it was raised already. */
  readonly notifiedAt: string | null;
  /** The headline of the reminder. */
  readonly title: string;
  /** The body of the reminder. */
  readonly body: string;
  /** The page the reminder leads to. */
  readonly target: string;
  /** Which page that is. */
  readonly targetKind: 'session' | 'wall';
  /** True when the reminder was raised already. */
  readonly raised: boolean;
}

/**
 * The name of the kind of a reminder, in the words of the person.
 *
 * The names are the ones of the hub, so a reminder reads the same in the
 * centre and in the notification.
 */
export function reminderKindText(kind: ReminderKind): string {
  switch (kind) {
    case 'finished':
      return '跑完';
    case 'failed':
      return '失败';
    case 'gate':
      return '闸门';
    default:
      return '提醒';
  }
}

/**
 * The name of a session as the centre shows it.
 *
 * A session without a title is named by its id: the centre shows what the
 * hub knows, and an empty name would say nothing.
 */
export function reminderSessionTitle(reminder: ReminderView): string {
  const title = reminder.sessionTitle.trim();
  return title !== '' ? title : reminder.sessionId;
}

/**
 * Maps one reminder onto the entry of the centre.
 *
 * The entry keeps the page the reminder leads to: a session that ran leads
 * to its own page, a gate leads to the wall of the hub.
 */
export function toReminderEntry(reminder: ReminderView, raised: boolean): ReminderEntry {
  return {
    key: reminder.key,
    kind: reminder.kind,
    sessionId: reminder.sessionId,
    sessionTitle: reminderSessionTitle(reminder),
    harness: reminder.harness,
    occurredAt: reminder.occurredAt,
    notifiedAt: reminder.notifiedAt,
    title: reminder.title,
    body: reminder.body,
    target: reminder.target,
    targetKind: reminder.targetKind,
    raised,
  };
}

/**
 * Maps the answer of the hub onto the entries of the centre.
 *
 * The reminders that wait come first, newest first, and the reminders that
 * were raised follow. The order of the waiting ones is the order of the
 * hub: the newest fact that waits is the one the person has to see.
 */
export function toReminderEntries(list: ReminderList): {
  pending: ReminderEntry[];
  raised: ReminderEntry[];
} {
  const pending = list.pending.map((reminder) => toReminderEntry(reminder, false));
  const raised = list.raised.map((reminder) => toReminderEntry(reminder, true));
  return { pending, raised };
}

/**
 * The reminders that are waiting to be raised.
 *
 * The front end keeps the keys it has already raised, so a poll that runs
 * again does not raise the same reminder twice. The keys are kept in the
 * browser only: the hub records what was raised, and this set is the
 * guard of the moment between the answer of the hub and the record.
 */
export function remindersToRaise(
  list: ReminderList,
  alreadyRaised: ReadonlySet<string>,
): ReminderView[] {
  if (!list.enabled) return [];
  return list.pending.filter((reminder) => !alreadyRaised.has(reminder.key));
}

/**
 * The text of a desktop notification.
 *
 * The title is the headline of the reminder and the body is what the hub
 * wrote about it. Nothing else is added: a notification does not carry the
 * body of an event, and it does not carry the title of the session before
 * the hub masked it.
 */
export function notificationText(reminder: ReminderView): {
  readonly title: string;
  readonly body: string;
} {
  return { title: reminder.title, body: reminder.body };
}
