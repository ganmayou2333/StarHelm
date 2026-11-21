import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeExecutor } from '../src/index.js';
import {
  createWorkspace,
  executorWriting,
  openInstance,
  rejectsWith,
  waitUntil,
} from './helpers.js';

test('a second task is refused while one is active, and history stays readable', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const first = await openInstance(workspace, { executor: executorWriting() });
  const task = await first.createTask({ goal: 'first task' });

  const secondExecutor = new FakeExecutor();
  const second = await openInstance(workspace, { executor: secondExecutor });
  t.after(() => {
    second.close();
    first.close();
  });

  // History is readable from the second instance without taking the task lock.
  assert.equal(second.listTasks().length, 1);
  assert.equal(second.getTask(task.id)?.status, 'awaiting_approval');

  await rejectsWith(second.createTask({ goal: 'second task' }), 'TASK_BUSY');
  assert.equal(secondExecutor.starts, 0);
  assert.equal(second.listTasks().length, 1, 'busy tasks are refused, not queued');
});

test('a second task is refused while the first one is running', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const slow = new FakeExecutor({
    write: ({ worktreePath }) => {
      writeFileSync(path.join(worktreePath, 'src', 'app.ts'), 'export const value = 5;\n');
    },
    delayMs: 500,
  });
  const first = await openInstance(workspace, { executor: slow });
  t.after(() => first.close());

  const task = await first.createTask({ goal: 'slow task' });
  await first.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const running = first.runTask(task.id);
  await waitUntil(() => slow.starts === 1);

  const second = await openInstance(workspace, { executor: new FakeExecutor() });
  t.after(() => second.close());
  await rejectsWith(second.createTask({ goal: 'interloper' }), 'TASK_BUSY');
  assert.equal(second.listTasks().length, 1);

  const finished = await running;
  assert.equal(finished.status, 'ready_for_review');
});

test('cancelling stops the run and frees the instance for the next task', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const executor = new FakeExecutor({ delayMs: 30_000, write: () => {} });
  const instance = await openInstance(workspace, { executor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'cancel me' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const running = instance.runTask(task.id);
  await waitUntil(() => executor.starts === 1);

  const cancelled = await instance.cancelTask(task.id, { reason: 'user aborted' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.outcome, 'cancelled');
  assert.ok(cancelled.worktreeExists, 'cancelled tasks keep their scene');
  await running;
  assert.equal(instance.getTask(task.id)?.status, 'cancelled');

  const next = await instance.createTask({ goal: 'after cancel' });
  assert.equal(next.status, 'awaiting_approval');
});

test('an existing live lock from another process is honoured', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  writeFileSync(
    path.join(workspace.dataDir, 'starhelm.lock'),
    JSON.stringify({
      instanceId: 'another-instance',
      pid: process.pid,
      taskId: 'other-task',
      acquiredAt: new Date().toISOString(),
      host: 'test',
    }),
    'utf8',
  );

  const instance = await openInstance(workspace, {});
  t.after(() => instance.close());
  await rejectsWith(instance.createTask({ goal: 'blocked by lock' }), 'TASK_BUSY');
  assert.deepEqual(instance.listTasks(), [], 'nothing was written while another process owns the instance');
});

test('a stale lock from a dead process is cleared before work starts', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  writeFileSync(
    path.join(workspace.dataDir, 'starhelm.lock'),
    JSON.stringify({
      instanceId: 'dead-instance',
      pid: 999_999,
      taskId: 'dead-task',
      acquiredAt: new Date().toISOString(),
      host: 'test',
    }),
    'utf8',
  );

  const instance = await openInstance(workspace, {
    isPidAlive: (pid) => pid !== 999_999,
  });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'after stale lock' });
  assert.equal(task.status, 'awaiting_approval');
});

test('an unreadable lock blocks instead of guessing', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  writeFileSync(path.join(workspace.dataDir, 'starhelm.lock'), '', 'utf8');
  const instance = await openInstance(workspace, {});
  t.after(() => instance.close());

  await rejectsWith(instance.createTask({ goal: 'uncertain lock' }), 'LOCK_UNCERTAIN');
  assert.deepEqual(instance.listTasks(), []);
});
