/**
 * The controlled tasks of the hub (#119).
 *
 * The hub does not implement a second task machine: it wraps the task core
 * (StarHelm) that already owns the state machine, the worktree, the plan
 * hash, the approval binding, the independent checks, the evidence report
 * and the recovery barriers. This module only adds the hub-shaped operations
 * around it:
 *
 * - listing and reading tasks;
 * - creating a task with an optional idempotency key;
 * - approving with approvedBy + the full planHash, or rejecting with a
 *   reason, with a stable answer when the same decision is retried;
 * - starting a run in the background (the HTTP request does not wait for a
 *   long turn), cancelling, resolving an interruption and cleaning up;
 * - reading the review view and the report.
 *
 * The production hub leaves the task service unconfigured until #118 brings
 * the real controlled Claude Code executor; when it is not configured the
 * API says so instead of substituting a fake executor. Tests inject a real
 * StarHelm instance with the fake agents of the core.
 */

import { createHash } from 'node:crypto';
import type { StarHelm, TaskSnapshot } from '../core.js';
import { ErrorCode, fail } from '../errors.js';
import type { TaskReviewView } from '../review.js';
import type { HubStore } from './store.js';

/** The options of the task service of the hub. */
export interface HubTasksOptions {
  /** The hub store, used for durable idempotency keys. */
  readonly store: HubStore;
  /** The task core instance (real persistence; agents may be test doubles). */
  readonly helm: StarHelm;
}

/** The result of creating or deciding a task. */
export interface HubTaskResult {
  readonly task: TaskSnapshot;
  /** True when the same idempotency key or decision was already applied. */
  readonly replayed: boolean;
}

const IDEMPOTENCY_PREFIX = 'hub-task-create:';
const MAX_GOAL_CHARS = 4000;
const MAX_IDEMPOTENCY_CHARS = 200;
const MAX_ACTOR_CHARS = 200;
const MAX_REASON_CHARS = 2000;
const PLAN_HASH_PATTERN = /^[0-9a-f]{64}$/i;

function requiredText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(ErrorCode.InvalidInput, 'the ' + field + ' must be a non-empty string', { field });
  }
  const text = value.trim();
  if (text.length > maxChars) {
    fail(ErrorCode.InvalidInput, 'the ' + field + ' is too long', { field, maxChars });
  }
  return text;
}

function optionalText(value: unknown, field: string, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    fail(ErrorCode.InvalidInput, 'the ' + field + ' must be a string', { field });
  }
  const text = value.trim();
  if (text === '') return undefined;
  if (text.length > maxChars) {
    fail(ErrorCode.InvalidInput, 'the ' + field + ' is too long', { field, maxChars });
  }
  return text;
}

function goalHash(goal: string): string {
  return createHash('sha256').update(goal, 'utf8').digest('hex');
}

/** The task service the hub hands out over HTTP. */
export class HubTasks {
  readonly helm: StarHelm;
  private readonly store: HubStore;
  /** Runs that were started and whose promise has not settled yet. */
  private readonly starting = new Set<string>();
  /** Serialises create requests so an idempotency key cannot race itself. */
  private createTail: Promise<void> = Promise.resolve();

  constructor(options: HubTasksOptions) {
    this.store = options.store;
    this.helm = options.helm;
  }

  /** The tasks of the instance, newest first. */
  list(): TaskSnapshot[] {
    return this.helm.listTasks(100);
  }

  /** One task, or TASK_NOT_FOUND. */
  get(taskId: string): TaskSnapshot {
    if (taskId.trim() === '') fail(ErrorCode.InvalidInput, 'the task id is required', {});
    const task = this.helm.getTask(taskId);
    if (task === null) {
      fail(ErrorCode.TaskNotFound, 'the task does not exist', { taskId });
    }
    return task;
  }

  /**
   * Creates a task from a goal. A repeated request with the same
   * idempotency key and goal returns the task created the first time; the
   * same key with another goal is refused.
   */
  create(input: { goal?: unknown; idempotencyKey?: string | undefined }): Promise<HubTaskResult> {
    // The core's instance lock is reentrant, so two concurrent createTask
    // calls could both pass the active-task check. Serialise creates here:
    // the second request sees the idempotency record or the active task.
    const run = this.createTail.then(() => this.createExclusive(input));
    this.createTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async createExclusive(input: { goal?: unknown; idempotencyKey?: string | undefined }): Promise<HubTaskResult> {
    const goal = requiredText(input.goal, 'goal', MAX_GOAL_CHARS);
    const key = optionalText(input.idempotencyKey, 'idempotency key', MAX_IDEMPOTENCY_CHARS);
    const hash = goalHash(goal);
    if (key !== undefined) {
      const stored = this.store.getSetting(IDEMPOTENCY_PREFIX + key);
      if (stored !== undefined) {
        let record: { taskId?: unknown; goalHash?: unknown };
        try {
          record = JSON.parse(stored) as { taskId?: unknown; goalHash?: unknown };
        } catch {
          fail(ErrorCode.Internal, 'the recorded idempotency key is not readable', { key });
        }
        if (record.goalHash !== hash) {
          fail(
            ErrorCode.InvalidInput,
            'the idempotency key was already used with a different goal',
            { key },
          );
        }
        if (typeof record.taskId !== 'string' || record.taskId === '') {
          fail(ErrorCode.Internal, 'the recorded idempotency key names no task', { key });
        }
        const existing = this.helm.getTask(record.taskId);
        if (existing !== null) return { task: existing, replayed: true };
        fail(ErrorCode.TaskNotFound, 'the task of the idempotency key no longer exists', {
          taskId: record.taskId,
        });
      }
    }
    const task = await this.helm.createTask({ goal });
    if (key !== undefined) {
      this.store.setSetting(
        IDEMPOTENCY_PREFIX + key,
        JSON.stringify({ taskId: task.id, goalHash: hash }),
      );
    }
    return { task, replayed: false };
  }

  /**
   * Approves an awaiting task with the actor and the full plan hash.
   * Retrying the same approval returns the same task without touching it.
   */
  async approve(
    taskId: string,
    input: { approvedBy?: unknown; planHash?: unknown },
  ): Promise<HubTaskResult> {
    const approvedBy = requiredText(input.approvedBy, 'approvedBy', MAX_ACTOR_CHARS);
    const planHashInput = requiredText(input.planHash, 'planHash', 128);
    if (!PLAN_HASH_PATTERN.test(planHashInput)) {
      fail(ErrorCode.ApprovalMismatch, 'the planHash must be the full 64-character hex fingerprint', {
        taskId,
        planHashLength: planHashInput.length,
      });
    }
    // The core compares the plan hash in its canonical lower-case form.
    const planHash = planHashInput.toLowerCase();
    const current = this.get(taskId);
    if (
      current.status === 'approved' &&
      current.approval !== null &&
      current.approval.approvedBy === approvedBy &&
      current.approval.planHash.toLowerCase() === planHash
    ) {
      return { task: current, replayed: true };
    }
    const task = await this.helm.approveTask(taskId, { approvedBy, planHash });
    return { task, replayed: false };
  }

  /**
   * Rejects an awaiting task with the actor and a reason. Retrying the same
   * rejection returns the same task without starting any write.
   */
  async reject(
    taskId: string,
    input: { rejectedBy?: unknown; reason?: unknown },
  ): Promise<HubTaskResult> {
    const rejectedBy = requiredText(input.rejectedBy, 'rejectedBy', MAX_ACTOR_CHARS);
    const reason = requiredText(input.reason, 'reason', MAX_REASON_CHARS);
    const current = this.get(taskId);
    if (
      current.status === 'rejected' &&
      current.rejection !== null &&
      current.rejection.rejectedBy === rejectedBy &&
      current.rejection.reason === reason
    ) {
      return { task: current, replayed: true };
    }
    const task = await this.helm.rejectTask(taskId, { rejectedBy, reason });
    return { task, replayed: false };
  }

  /**
   * Starts an approved task in the background.
   *
   * The HTTP request does not wait for the turn: the client polls the task.
   * Starting the same running task again is stable and returns it as it is.
   */
  async startRun(taskId: string): Promise<TaskSnapshot> {
    const current = this.get(taskId);
    if (current.status === 'running' || current.status === 'checking' || current.status === 'verifying') {
      return current;
    }
    if (this.starting.has(taskId)) return current;
    if (current.status !== 'approved') {
      fail(ErrorCode.TaskWrongState, 'only an approved task can run', {
        taskId,
        status: current.status,
      });
    }
    this.starting.add(taskId);
    let run: Promise<TaskSnapshot>;
    try {
      run = this.helm.runTask(taskId);
    } catch (error) {
      this.starting.delete(taskId);
      throw error;
    }
    // runTask may reject before the pipeline starts (busy, unconfirmed exit,
    // lock). Let the current microtasks settle; an early rejection is handed
    // back to the caller so the HTTP request does not answer 202 in vain.
    const early: { current: { ok: boolean; value?: TaskSnapshot; error?: unknown } | null } = {
      current: null,
    };
    run.then(
      (value) => {
        if (early.current === null) early.current = { ok: true, value };
      },
      (error) => {
        if (early.current === null) early.current = { ok: false, error };
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (early.current !== null && !early.current.ok) {
      this.starting.delete(taskId);
      throw early.current.error;
    }
    // The core writes the terminal state (failed or unverified) when the
    // pipeline cannot finish; the background promise must not be unhandled.
    void run.catch(() => {}).finally(() => {
      this.starting.delete(taskId);
    });
    return this.helm.getTask(taskId) ?? current;
  }

  /** Cancels a task; a repeated cancel of a cancelled task is stable. */
  async cancel(taskId: string, input: { reason?: unknown } = {}): Promise<HubTaskResult> {
    const reason = optionalText(input.reason, 'reason', MAX_REASON_CHARS);
    const current = this.get(taskId);
    if (current.status === 'cancelled') return { task: current, replayed: true };
    const task = await this.helm.cancelTask(taskId, reason === undefined ? {} : { reason });
    return { task, replayed: false };
  }

  /** Resolves the process interruption of a task after the operator confirms it. */
  async resolveInterruption(taskId: string): Promise<TaskSnapshot> {
    return this.helm.resolveInterruption(taskId, { confirmProcessesStopped: true });
  }

  /** Removes a clean worktree of a terminal task; reports are kept. */
  async cleanup(
    taskId: string,
    input: { confirm?: unknown; deleteBranch?: unknown },
  ): Promise<Awaited<ReturnType<StarHelm['cleanupTask']>>> {
    if (input.confirm !== true) {
      fail(ErrorCode.InvalidInput, 'cleanup requires confirm: true', { taskId });
    }
    if (input.deleteBranch !== undefined && typeof input.deleteBranch !== 'boolean') {
      fail(ErrorCode.InvalidInput, 'deleteBranch must be a boolean', { taskId });
    }
    return this.helm.cleanupTask(taskId, {
      confirm: true,
      ...(input.deleteBranch === true ? { deleteBranch: true } : {}),
    });
  }

  /** The read-only review view of a task. */
  async review(taskId: string): Promise<TaskReviewView> {
    this.get(taskId);
    return this.helm.getTaskReview(taskId);
  }

  /** The report of a task, with its markdown and json. */
  async report(taskId: string): Promise<Awaited<ReturnType<StarHelm['readReport']>>> {
    this.get(taskId);
    return this.helm.readReport(taskId);
  }

  /**
   * Runs the recovery scan only while no task is active in this instance.
   * The core's recover() treats approved/preparing tasks as interrupted and
   * relies on the instance lock being held by a dead process; calling it on
   * a live hub would break a task that is waiting or running.
   */
  async recover(): Promise<Awaited<ReturnType<StarHelm['recover']>>> {
    const activeStatuses = ['preparing', 'approved', 'running', 'checking', 'verifying'];
    const active = this.list().find((task) => activeStatuses.includes(task.status));
    if (active !== undefined || this.starting.size > 0) {
      fail(
        ErrorCode.TaskWrongState,
        'cannot recover while this task instance has an active task',
        { taskId: active?.id ?? [...this.starting][0] ?? null },
      );
    }
    return this.helm.recover();
  }
}
