/**
 * 人工确认与拒绝：人按指定任务单授权开始执行，或拒绝它。
 *
 * 这份契约只有一处实现。命令行（core.approveTask / core.rejectTask）与中枢
 * 的网页（窄屏上的人工确认）走的是同一段代码：校验的信息、写的记录和失败的
 * 原因都是同一份。窄屏不降级——手机上确认时带的 approvedBy 与 planHash，和
 * 桌面上确认时带的完全一样，哈希对不上照样被拒绝。
 *
 * 这个模块只做决定：把「人的决定」写进任务单那一行。谁来写、谁来清理由调用
 * 的人负责——核心还会去收进程、写报告，中枢不会，因为那里没有那些进程。
 */

import { Store } from './db.js';
import { ErrorCode, fail } from './errors.js';

/**
 * The meta key that points at the one task that is active in the instance.
 *
 * It lives here because two callers need it: the core, which clears it when a
 * task is rejected, and the hub, which does the same when a person rejects a
 * task from a narrow screen.
 */
export const ACTIVE_TASK_KEY = 'active_task_id';

/** The status a task waits in until a person confirms its plan. */
export const AWAITING_CONFIRMATION_STATUS = 'awaiting_approval';

/** The confirmation a person gave, as it is written down. */
export interface TaskConfirmation {
  /** Who confirmed: the human identity, never empty. */
  readonly approvedBy: string;
  /** When the confirmation was given. */
  readonly at: string;
  /** The hash of the plan that was shown; the confirmation is bound to it. */
  readonly planHash: string;
}

/** The rejection a person gave, as it is written down. */
export interface TaskRejection {
  /** Who rejected: the human identity, never empty. */
  readonly rejectedBy: string;
  /** Why the task was rejected; never empty. */
  readonly reason: string;
  /** When the rejection was given. */
  readonly at: string;
}

/**
 * Confirms a task: the person authorizes the execution of the plan that was
 * shown to them.
 *
 * The confirmation is bound to the plan: the hash that comes with the request
 * has to be the hash of the plan the task is waiting with. A hash that does
 * not match is refused with APPROVAL_MISMATCH, so a confirmation of a plan
 * that is not the one on the screen cannot slip through.
 *
 * The read and the write happen in one write transaction: two people who
 * confirm at the same time cannot both write a confirmation down.
 */
export function confirmTaskInStore(
  store: Store,
  taskId: string,
  options: { approvedBy: string; planHash: string },
  now: () => Date,
): TaskConfirmation {
  const approvedBy = typeof options?.approvedBy === 'string' ? options.approvedBy.trim() : '';
  if (approvedBy === '') fail(ErrorCode.InvalidInput, 'approval requires a human identity in approvedBy');
  const planHash = typeof options?.planHash === 'string' ? options.planHash : '';

  return store.withWrite(() => {
    const row = store.getTask(taskId);
    if (!row) fail(ErrorCode.TaskNotFound, `task not found: ${taskId}`, { taskId });
    if (row.status !== AWAITING_CONFIRMATION_STATUS) {
      if (row.status === 'approved') fail(ErrorCode.TaskWrongState, 'task is already approved', { taskId });
      fail(ErrorCode.TaskWrongState, `task cannot be approved from status ${row.status}`, {
        taskId,
        status: row.status,
      });
    }
    if (!row.plan_hash) fail(ErrorCode.TaskWrongState, 'task has no plan to approve', { taskId });
    if (planHash !== row.plan_hash) {
      fail(ErrorCode.ApprovalMismatch, 'approval does not match the plan and formal checks shown at confirmation', {
        taskId,
        expectedPlanHash: row.plan_hash,
        receivedPlanHash: planHash,
      });
    }
    const at = now().toISOString();
    const approval: TaskConfirmation = { approvedBy, at, planHash };
    store.updateTask(taskId, {
      status: 'approved',
      approval_json: JSON.stringify(approval),
      updated_at: at,
    });
    return approval;
  });
}

/**
 * Rejects a task: the person refuses the plan.
 *
 * A rejection carries the human identity and the reason. The reason is never
 * empty: a refusal without a reason says nothing to the agent that is going
 * to read it.
 *
 * The task is finished when it is rejected, and the instance does not keep it
 * as the active task any more.
 */
export function rejectTaskInStore(
  store: Store,
  taskId: string,
  options: { rejectedBy: string; reason: string },
  now: () => Date,
): TaskRejection {
  const rejectedBy = typeof options?.rejectedBy === 'string' ? options.rejectedBy.trim() : '';
  if (rejectedBy === '') fail(ErrorCode.InvalidInput, 'rejection requires a human identity in rejectedBy');
  const reason = typeof options?.reason === 'string' ? options.reason.trim() : '';
  if (reason === '') fail(ErrorCode.InvalidInput, 'rejection requires a reason');

  return store.withWrite(() => {
    const row = store.getTask(taskId);
    if (!row) fail(ErrorCode.TaskNotFound, `task not found: ${taskId}`, { taskId });
    if (row.status !== AWAITING_CONFIRMATION_STATUS) {
      fail(ErrorCode.TaskWrongState, `task cannot be rejected from status ${row.status}`, {
        taskId,
        status: row.status,
      });
    }
    const at = now().toISOString();
    const rejection: TaskRejection = { rejectedBy, reason, at };
    store.updateTask(taskId, {
      status: 'rejected',
      outcome: 'rejected',
      rejection_json: JSON.stringify(rejection),
      failure_code: 'REJECTED',
      failure_reason: reason,
      finished_at: at,
      updated_at: at,
    });
    // The instance keeps one active task. A rejected task is not it any more.
    if (store.getMeta(ACTIVE_TASK_KEY) === taskId) store.deleteMeta(ACTIVE_TASK_KEY);
    return rejection;
  });
}
