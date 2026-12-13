/**
 * 等待人工确认的任务单：中枢这一侧怎么读、怎么回答（#106）。
 *
 * 任务单住在核心的任务库里，中枢从这里读它。决定本身不在这里：确认与拒绝
 * 走的是核心同一段契约（src/confirmation.ts），所以手机上确认时带的
 * approvedBy 与 planHash，和命令台上带的完全一样，哈希对不上照样被拒。
 *
 * 中枢不做核心做的事：那里没有执行代理的进程，也没有报告要写。中枢做的
 * 只有一件事——把人的决定写回任务单那一行。
 */

import { existsSync } from 'node:fs';
import { Store } from '../db.js';
import {
  AWAITING_CONFIRMATION_STATUS,
  confirmTaskInStore,
  rejectTaskInStore,
  type TaskConfirmation,
  type TaskRejection,
} from '../confirmation.js';
import { ErrorCode, fail, messageOf } from '../errors.js';

/** One acceptance condition of a task plan, as the person reads it. */
export interface ConfirmationCriterion {
  readonly id: string;
  readonly description: string;
}

/** One task plan that waits for a person to confirm it. */
export interface HubConfirmationView {
  /** The task the plan belongs to. */
  readonly taskId: string;
  /** The goal of the task, in the words of the person who asked for it. */
  readonly goal: string;
  /** The objective of the plan: what the task is about. */
  readonly objective: string;
  /** The branch the task works on. */
  readonly branch: string;
  /** The repository the task works in. */
  readonly repoPath: string;
  /** When the plan was written down. */
  readonly createdAt: string;
  /**
   * The hash of the plan.
   *
   * The confirmation is bound to it: the hash that comes with the request has
   * to be this one, so a confirmation of a plan that is not the one on the
   * screen is refused.
   */
  readonly planHash: string;
  /** The paths the task may change. */
  readonly allowedPaths: readonly string[];
  /** The conditions the delivery has to meet. */
  readonly acceptanceCriteria: readonly ConfirmationCriterion[];
  /** The formal checks that were snapshotted with the plan. */
  readonly checks: readonly { readonly id: string; readonly title: string; readonly required: boolean }[];
}

/**
 * The state of the task library of the machine.
 *
 * A hub that has no task library is not broken: the machine simply has no
 * controlled task yet. The state says so, so the page can say it too instead
 * of showing an empty list that looks like nothing waits.
 */
export interface ConfirmationList {
  /** 'ok' when the task library was read; 'unavailable' when it was not. */
  readonly state: 'ok' | 'unavailable';
  /** Why the library was not read; empty when it was. */
  readonly reason: string;
  /** The plans that wait for a person. */
  readonly confirmations: readonly HubConfirmationView[];
}

export interface TaskConfirmationsOptions {
  /**
   * The task library of the core.
   *
   * It is the file starhelm.db of the data directory of the core. When it is
   * not given, the hub has no task library and says so.
   */
  readonly dbPath?: string | undefined;
  /** The clock of the records that are written down. */
  readonly now?: () => Date;
}

/**
 * The plans that wait for a person, read from the task library of the core.
 *
 * The library is opened once and kept open: opening it runs the schema of the
 * core, and doing that on every request would take the write lock of the
 * library away from the core again and again.
 */
export class TaskConfirmations {
  readonly dbPath: string | undefined;
  private readonly now: () => Date;
  private store: Store | null = null;
  /** The reason the library could not be opened; empty when it could. */
  private failure = '';

  constructor(options: TaskConfirmationsOptions) {
    this.dbPath = options.dbPath;
    this.now = options.now ?? (() => new Date());
  }

  /** The plans that wait for a person. */
  list(): ConfirmationList {
    const store = this.open();
    if (store === null) {
      return { state: 'unavailable', reason: this.failure, confirmations: [] };
    }
    try {
      const rows = store.listTasksByStatuses([AWAITING_CONFIRMATION_STATUS]);
      return {
        state: 'ok',
        reason: '',
        confirmations: rows.map((row) =>
          toConfirmationView(
            row.id,
            row.goal,
            row.branch,
            row.repo_path,
            row.created_at,
            row.plan_hash,
            row.plan_json,
          ),
        ),
      };
    } catch (error) {
      return { state: 'unavailable', reason: '读任务库失败：' + messageOf(error), confirmations: [] };
    }
  }

  /**
   * Confirms a task: the person authorizes the plan that was shown.
   *
   * The request carries the identity of the person and the hash of the plan.
   * Both are checked by the shared contract; the hub only carries them.
   */
  approve(taskId: string, options: { approvedBy: string; planHash: string }): TaskConfirmation {
    const store = this.requireStore();
    return confirmTaskInStore(store, taskId, options, () => this.now());
  }

  /** Rejects a task: the person refuses the plan, with a reason. */
  reject(taskId: string, options: { rejectedBy: string; reason: string }): TaskRejection {
    const store = this.requireStore();
    return rejectTaskInStore(store, taskId, options, () => this.now());
  }

  /** Closes the library; the host calls it when it stops. */
  close(): void {
    this.store?.close();
    this.store = null;
  }

  /**
   * The library of the core, or null when it cannot be read.
   *
   * A library that is not there is not an error: the machine has no
   * controlled task yet, and the page says that.
   */
  private open(): Store | null {
    if (this.store !== null) return this.store;
    const path = this.dbPath;
    if (path === undefined || path === '') {
      this.failure = '本机没有配置任务库（hub.json 里的 taskDbPath），中枢看不到等待确认的任务单。';
      return null;
    }
    if (!existsSync(path)) {
      this.failure = '本机还没有受控任务库（' + path + '），没有等待确认的任务单。';
      return null;
    }
    try {
      this.store = new Store(path);
      this.failure = '';
      return this.store;
    } catch (error) {
      this.failure = '任务库打不开（' + path + '）：' + messageOf(error);
      return null;
    }
  }

  /** The library, or a refusal that says why there is none. */
  private requireStore(): Store {
    const store = this.open();
    if (store === null) {
      fail(ErrorCode.InvalidInput, this.failure || 'this hub has no task library to decide on', {});
    }
    return store;
  }
}

/**
 * One plan, as the page shows it.
 *
 * The plan is read as it was written down: the front end does not put the
 * pieces of a plan together itself, and a plan it cannot read is shown with
 * the fields it has.
 */
function toConfirmationView(
  taskId: string,
  goal: string,
  branch: string,
  repoPath: string,
  createdAt: string,
  planHash: string | null,
  planJson: string | null,
): HubConfirmationView {
  const plan = parsePlan(planJson);
  return {
    taskId,
    goal,
    objective: plan.objective !== '' ? plan.objective : goal,
    branch: plan.branch !== '' ? plan.branch : branch,
    repoPath: plan.repoPath !== '' ? plan.repoPath : repoPath,
    createdAt,
    planHash: planHash ?? '',
    allowedPaths: plan.allowedPaths,
    acceptanceCriteria: plan.acceptanceCriteria,
    checks: plan.checks,
  };
}

/** The parts of a plan the person reads before confirming it. */
interface PlanView {
  readonly objective: string;
  readonly branch: string;
  readonly repoPath: string;
  readonly allowedPaths: readonly string[];
  readonly acceptanceCriteria: readonly ConfirmationCriterion[];
  readonly checks: readonly { readonly id: string; readonly title: string; readonly required: boolean }[];
}

/** Reads a plan out of the body it was written down in. */
function parsePlan(planJson: string | null): PlanView {
  const empty: PlanView = {
    objective: '',
    branch: '',
    repoPath: '',
    allowedPaths: [],
    acceptanceCriteria: [],
    checks: [],
  };
  if (planJson === null || planJson.trim() === '') return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(planJson);
  } catch {
    // A plan the hub cannot read is shown with the fields it has.
    return empty;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  const row = parsed as Record<string, unknown>;
  const scope = asRecord(row.scope);
  const allowedPaths = Array.isArray(scope.allowedPaths)
    ? scope.allowedPaths.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const acceptanceCriteria = Array.isArray(row.acceptanceCriteria)
    ? row.acceptanceCriteria
        .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
        .map((entry) => ({
          id: typeof entry.id === 'string' ? entry.id : '',
          description: typeof entry.description === 'string' ? entry.description : '',
        }))
    : [];
  const checks = Array.isArray(row.checks)
    ? row.checks
        .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
        .map((entry) => ({
          id: typeof entry.id === 'string' ? entry.id : '',
          title: typeof entry.title === 'string' ? entry.title : '',
          required: entry.required === true,
        }))
    : [];
  return {
    objective: typeof row.objective === 'string' ? row.objective : '',
    branch: typeof row.branch === 'string' ? row.branch : '',
    repoPath: typeof row.repoPath === 'string' ? row.repoPath : '',
    allowedPaths,
    acceptanceCriteria,
    checks,
  };
}

/** A body as an object; a body that is not an object carries no fields. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
