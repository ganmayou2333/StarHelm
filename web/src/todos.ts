/**
 * The mapping of the todo list of the hub onto the entries of the todo centre
 * (#97).
 *
 * The module is free of react and of the browser on purpose: the mapping is
 * the part of the ui that can be checked without a browser, and the tests of
 * the hub run it in node.
 *
 * The hub names the thing that waits, the kind of waiting it is and the page
 * it leads to; the front end only reads that answer and shows it. The text
 * of a notification is the text the hub wrote: the front end never reads the
 * body of an event, so a message of a harness cannot reach a notification
 * through this module.
 */

/** The kinds of waiting the todo centre knows. */
export type TodoCategory = 'input' | 'approval' | 'failure';

/** One choice the agent offered for its request. */
export interface TodoOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

/** What the hub answered to the request. */
export interface TodoDecision {
  readonly outcome: string;
  readonly optionId: string;
  readonly kind: string;
  readonly reason: string;
}

/** The request of a permission, as the hub hands it out. */
export interface TodoRequest {
  readonly toolCallId: string;
  readonly toolTitle: string;
  readonly toolKind: string;
  readonly toolStatus: string;
  readonly detail: string;
  readonly options: readonly TodoOption[];
  readonly decision: TodoDecision;
}

/** One thing that waits, as the hub hands it out. */
export interface TodoView {
  readonly key: string;
  readonly category: TodoCategory;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly harness: string | null;
  readonly reason: string;
  readonly occurredAt: string;
  readonly title: string;
  readonly body: string;
  readonly target: string;
  readonly targetKind: 'session' | 'wall';
  readonly waiting: boolean;
  readonly request: TodoRequest | null;
}

/** The answer of the hub: what waits, and whether the reminders are on. */
export interface TodoList {
  /** True when the reminders are raised at all. */
  readonly enabled: boolean;
  /** The things that wait. */
  readonly todos: readonly TodoView[];
}

/** One entry of the centre, as it is rendered. */
export interface TodoEntry {
  /** The key of the entry: the fact it comes from. */
  readonly key: string;
  /** The kind of waiting. */
  readonly category: TodoCategory;
  /** The session the entry is about. */
  readonly sessionId: string;
  /** The title of that session, or its id when it has none. */
  readonly sessionTitle: string;
  /** The harness of that session. */
  readonly harness: string | null;
  /** When the fact happened. */
  readonly occurredAt: string;
  /** The headline of the entry. */
  readonly title: string;
  /** The body of the entry. */
  readonly body: string;
  /** The page the entry leads to. */
  readonly target: string;
  /** Which page that is. */
  readonly targetKind: 'session' | 'wall';
  /** True when a person still has to answer the entry. */
  readonly waiting: boolean;
  /** The request, when the entry is a permission request. */
  readonly request: TodoRequest | null;
}

/**
 * The name of the kind of waiting, in the words of the person.
 *
 * The names are the ones of the hub, so an entry reads the same in the
 * centre and on the desktop.
 */
export function todoCategoryText(category: TodoCategory): string {
  switch (category) {
    case 'input':
      return '等待输入';
    case 'approval':
      return '等待批准';
    case 'failure':
      return '失败或退出未确认';
    default:
      return '待办';
  }
}

/**
 * The name of a session as the centre shows it.
 *
 * A session without a title is named by its id: the centre shows what the
 * hub knows, and an empty name would say nothing.
 */
export function todoSessionTitle(todo: TodoView): string {
  const title = todo.sessionTitle.trim();
  return title !== '' ? title : todo.sessionId;
}

/**
 * Maps one thing that waits onto the entry of the centre.
 *
 * The entry keeps the page the hub named: a session leads to its own page,
 * a gate leads to the wall of the hub.
 */
export function toTodoEntry(todo: TodoView): TodoEntry {
  return {
    key: todo.key,
    category: todo.category,
    sessionId: todo.sessionId,
    sessionTitle: todoSessionTitle(todo),
    harness: todo.harness,
    occurredAt: todo.occurredAt,
    title: todo.title,
    body: todo.body,
    target: todo.target,
    targetKind: todo.targetKind,
    waiting: todo.waiting,
    request: todo.request,
  };
}

/**
 * Maps the answer of the hub onto the entries of the three sections.
 *
 * Every entry is in one section and in one section only: the key of an
 * entry is the fact it comes from, so the same fact cannot show up twice
 * in the centre, not even when the hub hands out the same thing twice.
 */
export function toTodoEntries(list: TodoList): {
  input: TodoEntry[];
  approval: TodoEntry[];
  failure: TodoEntry[];
} {
  const input: TodoEntry[] = [];
  const approval: TodoEntry[] = [];
  const failure: TodoEntry[] = [];
  const seen = new Set<string>();
  for (const todo of list.todos) {
    if (seen.has(todo.key)) continue;
    seen.add(todo.key);
    const entry = toTodoEntry(todo);
    if (entry.category === 'input') input.push(entry);
    else if (entry.category === 'approval') approval.push(entry);
    else failure.push(entry);
  }
  return { input, approval, failure };
}

/**
 * The entries that wait for an answer.
 *
 * A request the hub already answered is a fact of the record and not a
 * thing to do: it stays in the list, but it is not waiting any more.
 */
export function waitingEntries(entries: readonly TodoEntry[]): TodoEntry[] {
  return entries.filter((entry) => entry.waiting);
}
