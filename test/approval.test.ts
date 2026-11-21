import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeCheckExecutor, FakeHelm, type StarHelmEvent } from '../src/index.js';
import { createWorkspace, executorWriting, openInstance, rejectsWith } from './helpers.js';

test('no approval means no write-capable execution', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const executor = executorWriting();
  const helm = new FakeHelm();
  const instance = await openInstance(workspace, { helm, executor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'needs approval' });
  await rejectsWith(instance.runTask(task.id), 'APPROVAL_REQUIRED');

  assert.equal(executor.starts, 0);
  assert.equal(helm.acceptCalls.length, 0);
  assert.equal(instance.getTask(task.id)?.status, 'awaiting_approval');
});

test('approval is bound to the plan hash and the formal checks shown at confirmation', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const events: StarHelmEvent[] = [];
  const checkExecutor = new FakeCheckExecutor();
  const instance = await openInstance(workspace, {
    executor: executorWriting(),
    checkExecutor,
    onEvent: (event) => events.push(event as StarHelmEvent),
  });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'snapshot the checks' });
  assert.equal(task.planHash?.length, 64);
  assert.equal(task.checks.length, 1);

  // What the human was shown at confirmation.
  const awaiting = events.find((event) => event.type === 'task.awaiting_approval');
  assert.ok(awaiting, 'awaiting_approval event carries the confirmation payload');
  const payload = awaiting.payload as {
    planHash: string;
    checks: Array<{ id: string; commandLine: string; required: boolean }>;
  };
  assert.equal(payload.planHash, task.planHash);
  assert.equal(payload.checks.length, 1);
  assert.equal(payload.checks[0].id, 'unit');
  assert.equal(payload.checks[0].required, true);
  assert.match(payload.checks[0].commandLine, /node/);

  // Editing the live config after confirmation must not change what runs.
  instance.config.checks.push({
    id: 'lint',
    title: 'lint added after confirmation',
    command: 'node',
    args: ['-e', '0'],
    cwd: '.',
    required: true,
    timeoutMs: 15_000,
  });

  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.equal(finished.status, 'ready_for_review');
  assert.deepEqual(
    checkExecutor.calls.map((call) => call.checkId),
    ['unit'],
    'only the approved snapshot runs',
  );
  assert.deepEqual(
    finished.checks.map((check) => check.id),
    ['unit'],
  );
});

test('a rejected task never executes and preserves its plan for history', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const executor = executorWriting();
  const instance = await openInstance(workspace, { executor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'reject me' });
  const rejected = await instance.rejectTask(task.id, {
    rejectedBy: 'human:tester',
    reason: 'the plan is too broad',
  });

  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.rejection?.reason, 'the plan is too broad');
  assert.equal(executor.starts, 0);
  assert.ok(rejected.plan, 'plan retained for the report');
  assert.ok(rejected.worktreeExists, 'worktree preserved');
  const report = workspace.readReportJson(rejected) as any;
  assert.equal(report.outcome, 'rejected');
  assert.equal(report.rejection.reason, 'the plan is too broad');

  // Rejecting frees the instance.
  const next = await instance.createTask({ goal: 'next task' });
  assert.equal(next.status, 'awaiting_approval');
});

test('approval requires a human identity and a terminal task cannot run again', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { executor: executorWriting() });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'identity check' });
  await rejectsWith(
    instance.approveTask(task.id, { approvedBy: '   ', planHash: task.planHash! }),
    'INVALID_INPUT',
  );
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);
  assert.equal(finished.status, 'ready_for_review');

  await rejectsWith(instance.runTask(task.id), 'TASK_WRONG_STATE');
  await rejectsWith(
    instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! }),
    'TASK_WRONG_STATE',
  );
  await rejectsWith(instance.cancelTask(task.id), 'TASK_WRONG_STATE');
});
