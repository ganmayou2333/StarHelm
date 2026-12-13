/**
 * The task plans that wait for a person, as the todo centre shows them (#106).
 *
 * The module is free of react and of the browser on purpose: the mapping is
 * the part of the ui that can be checked without a browser, and the tests of
 * the hub run it in node.
 *
 * The plan is read as the hub hands it out. The front end does not put the
 * pieces of a plan together itself, and a plan the hub could not read is
 * shown with the fields it has.
 */

/** One acceptance condition of a task plan. */
export interface ConfirmationCriterion {
  readonly id: string;
  readonly description: string;
}

/** One formal check that was snapshotted with the plan. */
export interface ConfirmationCheck {
  readonly id: string;
  readonly title: string;
  readonly required: boolean;
}

/** One task plan that waits for a person to confirm it. */
export interface ConfirmationView {
  /** The task the plan belongs to. */
  readonly taskId: string;
  /** The goal of the task. */
  readonly goal: string;
  /** The objective of the plan: what the task is about. */
  readonly objective: string;
  /** The branch the task works on. */
  readonly branch: string;
  /** The repository the task works in. */
  readonly repoPath: string;
  /** When the plan was written down. */
  readonly createdAt: string;
  /** The hash of the plan; the confirmation is bound to it. */
  readonly planHash: string;
  /** The paths the task may change. */
  readonly allowedPaths: readonly string[];
  /** The conditions the delivery has to meet. */
  readonly acceptanceCriteria: readonly ConfirmationCriterion[];
  /** The formal checks of the plan. */
  readonly checks: readonly ConfirmationCheck[];
}

/**
 * The answer of the hub to the question which plans wait for a person.
 *
 * A hub without a task library says so: the state is 'unavailable' and the
 * reason says why. The page shows that reason instead of an empty list that
 * would look like nothing waits.
 */
export interface ConfirmationList {
  readonly state: 'ok' | 'unavailable';
  readonly reason: string;
  readonly confirmations: readonly ConfirmationView[];
}

/** Reads the answer of the hub into the shape the centre works with. */
export function toConfirmationList(body: unknown): ConfirmationList {
  const row = asRecord(body);
  const list = Array.isArray(row.confirmations) ? row.confirmations : [];
  return {
    state: row.state === 'ok' ? 'ok' : 'unavailable',
    reason: typeof row.reason === 'string' ? row.reason : '',
    confirmations: list
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => toConfirmationView(entry)),
  };
}

/** Reads one plan out of the body the hub hands out. */
function toConfirmationView(row: Record<string, unknown>): ConfirmationView {
  return {
    taskId: typeof row.taskId === 'string' ? row.taskId : '',
    goal: typeof row.goal === 'string' ? row.goal : '',
    objective: typeof row.objective === 'string' ? row.objective : '',
    branch: typeof row.branch === 'string' ? row.branch : '',
    repoPath: typeof row.repoPath === 'string' ? row.repoPath : '',
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
    planHash: typeof row.planHash === 'string' ? row.planHash : '',
    allowedPaths: stringList(row.allowedPaths),
    acceptanceCriteria: criteriaOf(row.acceptanceCriteria),
    checks: checksOf(row.checks),
  };
}

/** The conditions of a plan. */
function criteriaOf(raw: unknown): ConfirmationCriterion[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
    .map((entry) => ({
      id: typeof entry.id === 'string' ? entry.id : '',
      description: typeof entry.description === 'string' ? entry.description : '',
    }));
}

/** The formal checks of a plan. */
function checksOf(raw: unknown): ConfirmationCheck[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
    .map((entry) => ({
      id: typeof entry.id === 'string' ? entry.id : '',
      title: typeof entry.title === 'string' ? entry.title : '',
      required: entry.required === true,
    }));
}

/** A list of texts. */
function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string');
}

/** A body as an object; a body that is not an object carries no fields. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The hash of the plan, in a form that fits into a narrow screen.
 *
 * The whole hash is always in the answer the person sends back: the short
 * form is only what is shown. A truncated hash is never sent - the hub would
 * refuse it, and rightly so.
 */
export function shortHash(hash: string): string {
  if (hash === '') return '';
  return hash.length <= 16 ? hash : hash.slice(0, 16) + '…';
}
