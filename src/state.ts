import { ErrorCode, fail } from './errors.js';

/**
 * Task lifecycle. `running` / `checking` / `verifying` are distinct so a report
 * can say exactly where evidence was last captured when the process died.
 */
export type TaskStatus =
  | 'preparing'
  | 'awaiting_approval'
  | 'approved'
  | 'running'
  | 'checking'
  | 'verifying'
  | 'ready_for_review'
  | 'failed'
  | 'unverified'
  | 'cancelled'
  | 'interrupted'
  | 'rejected';

/** Statuses that mean "this task still owns the instance". */
export const ACTIVE_STATUSES: readonly TaskStatus[] = [
  'preparing',
  'awaiting_approval',
  'approved',
  'running',
  'checking',
  'verifying',
];

export const TERMINAL_STATUSES: readonly TaskStatus[] = [
  'ready_for_review',
  'failed',
  'unverified',
  'cancelled',
  'interrupted',
  'rejected',
];

/** Statuses a second instance may find after a crash; recovered to `interrupted`. */
export const RUNNING_STATUSES: readonly TaskStatus[] = ['preparing', 'approved', 'running', 'checking', 'verifying'];

export const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  preparing: ['awaiting_approval', 'failed', 'cancelled', 'interrupted'],
  awaiting_approval: ['approved', 'rejected', 'cancelled', 'failed', 'interrupted'],
  approved: ['running', 'failed', 'cancelled', 'interrupted'],
  running: ['checking', 'failed', 'unverified', 'cancelled', 'interrupted'],
  checking: ['verifying', 'failed', 'unverified', 'cancelled', 'interrupted'],
  verifying: ['ready_for_review', 'failed', 'unverified', 'cancelled', 'interrupted'],
  ready_for_review: [],
  failed: [],
  unverified: [],
  cancelled: [],
  interrupted: [],
  rejected: [],
};

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export function isActive(status: TaskStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  const allowed = TRANSITIONS[from];
  if (!allowed.includes(to)) {
    fail(ErrorCode.TaskWrongState, `illegal task transition ${from} -> ${to}`, { from, to });
  }
}
