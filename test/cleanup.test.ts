import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { writeWorktreeFile } from '../src/index.js';
import {
  createApprovedTask,
  createWorkspace,
  executorWriting,
  git,
  openInstance,
  rejectsWith,
} from './helpers.js';

/** Discards the task's own uncommitted changes (a human decision, not automatic). */
function discardWorktreeChanges(worktreePath: string): void {
  git(worktreePath, ['checkout', '--', '.']);
  git(worktreePath, ['clean', '-fd']);
}

test('cleanup refuses a worktree with unsaved changes and never deletes reports', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { executor: executorWriting() });
  t.after(() => instance.close());

  const approved = await createApprovedTask(instance);
  const task = await instance.runTask(approved.id);
  assert.equal(task.status, 'ready_for_review');

  // The accepted task's changes are uncommitted by design, so its worktree is
  // "unsaved work" and cleanup must refuse to delete it.
  const error = await rejectsWith(instance.cleanupTask(task.id, { confirm: true }), 'WORKTREE_DIRTY');
  assert.match(error.message, /unsaved changes/);
  assert.ok(existsSync(task.worktreePath), 'worktree is kept');

  const before = await instance.readReport(task.id);
  assert.ok(before.markdown, 'report retained after a refused cleanup');

  // Explicit human decision: discard the changes, then cleanup may proceed.
  discardWorktreeChanges(task.worktreePath);
  const result = await instance.cleanupTask(task.id, { confirm: true });
  assert.equal(result.worktreeRemoved, true);
  assert.equal(existsSync(task.worktreePath), false);
  assert.equal(result.branchKept, true, 'branch is kept unless deletion is requested');
  assert.ok(result.reports.length >= 2, 'report index is returned');
  for (const report of result.reports) {
    assert.ok(existsSync(report.path), `report kept on disk: ${report.path}`);
  }

  const after = await instance.readReport(task.id);
  assert.ok(after.markdown?.includes('任务报告'), 'report readable after worktree removal');
  assert.equal(workspace.git(['status', '--porcelain']).trim(), '', 'target repo stays clean');
});

test('cleanup requires explicit confirmation and a terminal task', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { executor: executorWriting() });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'active task' });
  await rejectsWith(instance.cleanupTask(task.id, { confirm: true }), 'TASK_WRONG_STATE');
  await rejectsWith(instance.cleanupTask(task.id, { confirm: false }), 'INVALID_INPUT');
  assert.ok(existsSync(task.worktreePath), 'active worktree untouched');
});

test('a branch with no commits can be deleted on explicit request', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { executor: executorWriting() });
  t.after(() => instance.close());

  const approved = await createApprovedTask(instance);
  const task = await instance.runTask(approved.id);
  assert.equal(task.status, 'ready_for_review');
  discardWorktreeChanges(task.worktreePath);

  const result = await instance.cleanupTask(task.id, { confirm: true, deleteBranch: true });
  assert.equal(result.branchKept, false);
  assert.equal(result.branchCommitsAhead, 0);
  assert.throws(() => workspace.git(['rev-parse', '--verify', `starhelm/task-${task.id}`]));
  const after = await instance.readReport(task.id);
  assert.ok(after.markdown, 'reports survive branch deletion too');
});

test('cleanup refuses to delete a worktree with brand-new unsaved files', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { executor: executorWriting() });
  t.after(() => instance.close());

  const approved = await createApprovedTask(instance);
  const task = await instance.runTask(approved.id);
  discardWorktreeChanges(task.worktreePath);

  // A reviewer adds a local scratch file after the task finished.
  writeWorktreeFile(task.worktreePath, 'scratch/notes.txt', 'do not delete me\n');

  const error = await rejectsWith(instance.cleanupTask(task.id, { confirm: true }), 'WORKTREE_DIRTY');
  assert.match(JSON.stringify(error.details.entries), /scratch/);
  assert.ok(existsSync(task.worktreePath));
});
