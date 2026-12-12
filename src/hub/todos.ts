/**
 * The unified todo list of the hub (#97).
 *
 * Three things wait for the person in front of the screen, and they are
 * listed in one place:
 *
 * - a session that finished a run and waits for the next instruction;
 * - a permission request, and whether it still waits for an answer;
 * - a session that failed, or an exit that was never confirmed.
 *
 * The list is built out of the facts the hub already keeps: the event
 * stream of the sessions, the evidence of the exits and the permission
 * requests. It is a read - nothing here changes a session, and nothing here
 * answers a permission request.
 *
 * Three rules hold here:
 *
 * - one list, three kinds of waiting. A thing that waits is in the list
 *   once, and it says which kind of waiting it is, so the person does not
 *   have to look at three pages to find the one thing that blocks them.
 * - every entry leads somewhere. A session leads to its own page, a gate
 *   leads to the wall of the hub, where a gate is handled.
 * - no secret and no text of an event. The title of a session is masked the
 *   way the hub masks every other text, and the reason of a failure is one
 *   of the codes of the hub.
 */

import { redact } from './adapters/claude-code/redact.js';
import type { EventBus } from './events.js';
import type { PermissionRequestView } from './permissions.js';
import { permissionRequestsOf, type PermissionRequestEntry } from './permission-queue.js';
import {
  reminderBody,
  reminderHeadline,
  reminderTarget,
  sessionFacts,
  type HubReminderFacts,
} from './reminders.js';
import type { HubStore } from './store.js';

/** The kinds of waiting the todo centre knows. */
export type HubTodoCategory = 'input' | 'approval' | 'failure';

/**
 * The reason codes of the hub that name a waiting.
 *
 * They are codes of the hub, not of a harness: a code that came from
 * somewhere else never reaches the list.
 */
export const TODO_REASON_INPUT = 'WAITING_INPUT';
export const TODO_REASON_APPROVAL = 'WAITING_APPROVAL';

/** How many entries the list holds at most. */
export const TODO_LIMIT = 50;

/**
 * One thing that waits, as the api hands it out.
 *
 * The entry says which kind of waiting it is, which session it belongs to
 * and the page it leads to. A request of a permission carries the request
 * itself, so the centre shows what the agent asked for.
 */
export interface HubTodoView {
  /** The key of the entry: the fact it comes from, and nothing else. */
  readonly key: string;
  /** The kind of waiting. */
  readonly category: HubTodoCategory;
  /** The session the entry is about. */
  readonly sessionId: string;
  /** The title of that session. */
  readonly sessionTitle: string;
  /** The harness of that session. */
  readonly harness: string | null;
  /** The reason code of the hub, when the entry has one. */
  readonly reason: string;
  /** When the fact happened. */
  readonly occurredAt: string;
  /** The headline of the entry. */
  readonly title: string;
  /** The body of the entry. */
  readonly body: string;
  /** The page the entry leads to. */
  readonly target: string;
  /** Which page that is: the session itself, or the wall of the hub. */
  readonly targetKind: 'session' | 'wall';
  /** True when a person still has to answer the entry. */
  readonly waiting: boolean;
  /** The request, when the entry is a permission request. */
  readonly request: PermissionRequestView | null;
}

/**
 * The things that wait, newest first.
 *
 * The sessions come first: what the session stream says about a session is
 * the fact the hub trusts most. The permission requests come after them -
 * the hub answers them by itself unless a host hands the decision to the
 * person.
 */
export function hubTodos(store: HubStore, bus?: EventBus): HubTodoView[] {
  const todos: HubTodoView[] = [];
  for (const facts of sessionFacts(store).values()) {
    todos.push(sessionTodo(facts.chosen, store));
  }
  for (const entry of approvalRequests(store, bus)) {
    todos.push(approvalTodo(entry));
  }
  todos.sort((left, right) => {
    if (left.occurredAt !== right.occurredAt) return left.occurredAt < right.occurredAt ? 1 : -1;
    return left.key < right.key ? 1 : -1;
  });
  return todos;
}

/**
 * The todo of a session.
 *
 * Only the fact that happened last waits: a session that failed after it
 * finished a run waits with the failure, and a gate outranks the rest,
 * because a gate is the barrier of the hub.
 */
function sessionTodo(facts: HubReminderFacts, store: HubStore): HubTodoView {
  const exists = store.getSession(facts.sessionId) !== null;
  const target = reminderTarget(facts, exists);
  return {
    key: facts.key,
    category: facts.kind === 'finished' ? 'input' : 'failure',
    sessionId: facts.sessionId,
    sessionTitle: facts.sessionTitle,
    harness: facts.harness,
    reason: facts.kind === 'finished' ? TODO_REASON_INPUT : facts.reason,
    occurredAt: facts.occurredAt,
    title: reminderHeadline(facts.kind),
    body: reminderBody(facts),
    target,
    targetKind: target === '/' ? 'wall' : 'session',
    waiting: true,
    request: null,
  };
}

/**
 * The todo of a permission request nobody answered yet.
 *
 * The body says that a request waits and nothing more: what the agent asked
 * for is shown in the request itself, not in the line of the todo.
 */
function approvalTodo(entry: PermissionRequestEntry): HubTodoView {
  const name = maskedName(entry);
  return {
    key: 'approval:' + entry.sessionId + '#' + String(entry.seq),
    category: 'approval',
    sessionId: entry.sessionId,
    sessionTitle: entry.sessionTitle,
    harness: entry.harness,
    reason: TODO_REASON_APPROVAL,
    occurredAt: entry.createdAt,
    title: '等你批准',
    body: '「' + name + '」有一个权限请求还没有回答。',
    target: '/sessions/' + encodeURIComponent(entry.sessionId),
    targetKind: 'session',
    waiting: isWaiting(entry),
    request: entry.request,
  };
}

/**
 * The permission requests of the sessions.
 *
 * Every request is an entry of the list, and the entry says whether it
 * still waits for an answer: a request the hub answered is a fact of the
 * record, and one nobody answered is a thing to do. The centre of the
 * permissions showed the same requests, and the todo centre shows them in
 * the same place where the other things that wait are.
 */
function approvalRequests(store: HubStore, bus?: EventBus): PermissionRequestEntry[] {
  return permissionRequestsOf({ store, bus }, undefined, TODO_LIMIT).requests;
}

/**
 * Whether a request still waits for an answer.
 *
 * The hub answers a request by itself unless a host hands the decision to
 * the person, so a request without an answer is the one that waits.
 */
function isWaiting(entry: PermissionRequestEntry): boolean {
  const outcome = entry.request.decision.outcome;
  return outcome === '' || outcome === 'pending';
}

/**
 * The name of the session of a request, masked.
 *
 * The title is a text a person wrote, and the mask is the one the hub puts
 * on every other text: a key that was pasted into a title does not leave
 * the hub in a todo.
 */
function maskedName(entry: PermissionRequestEntry): string {
  const title = redact(entry.sessionTitle).trim();
  if (title !== '') return title;
  return redact(entry.sessionId);
}
