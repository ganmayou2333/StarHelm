import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NodeProcessControl } from '../src/index.js';
import {
  createWorkspace,
  executorWriting,
  openInstance,
  readJsonFile,
  rejectsWith,
  waitForFile,
  waitUntil,
} from './helpers.js';

const childScript = fileURLToPath(new URL('./support/crash-child.js', import.meta.url));

test('a real crash interrupts the task, never reruns it, and blocks until children are confirmed dead', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const markerDir = path.join(workspace.root, 'markers');
  mkdirSync(markerDir, { recursive: true });

  const child = spawn(process.execPath, [childScript, workspace.dataDir, workspace.repoPath, markerDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let childStderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    childStderr += chunk.toString('utf8');
  });
  t.after(() => {
    try {
      child.kill();
    } catch {
      // already gone
    }
  });

  const marker = path.join(markerDir, 'executor-started.json');
  try {
    await waitForFile(marker, 90_000);
  } catch (error) {
    throw new Error(`crash fixture did not start: ${String(error)}\n${childStderr}`);
  }
  const info = readJsonFile<{ taskId: string; sleeperPid?: number }>(marker);
  assert.ok(info.taskId);
  assert.ok(info.sleeperPid, 'executor registered a child process');

  // The real crash: kill the StarHelm process mid-run, leaving its lock file,
  // its SQLite run state, and a live child process behind.
  child.kill();
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.once('exit', () => resolve());
  });

  const control = new NodeProcessControl();
  t.after(async () => {
    await control.killTree(info.sleeperPid!);
  });

  const executor = executorWriting();
  const instance = await openInstance(workspace, { executor });
  t.after(() => instance.close());

  const interrupted = instance.getTask(info.taskId);
  assert.ok(interrupted);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.failure?.code, 'INTERRUPTED');
  assert.equal(executor.starts, 0, 'recovery must not redispatch the task');
  assert.ok(interrupted.worktreeExists, 'crashed scene is preserved');

  const report = workspace.readReportJson(interrupted) as any;
  assert.equal(report.outcome, 'interrupted');
  assert.match(workspace.readReportMarkdown(interrupted), /中断/);

  // The interrupted task cannot be silently resumed.
  await rejectsWith(instance.runTask(info.taskId), 'TASK_WRONG_STATE');

  // A live, unconfirmed child process blocks the whole instance.
  await rejectsWith(instance.createTask({ goal: 'must be blocked' }), 'PROCESS_UNCONFIRMED');

  await control.killTree(info.sleeperPid!);
  await waitUntil(() => !control.isAlive(info.sleeperPid!), 15_000);

  const resolved = await instance.resolveInterruption(info.taskId, {
    confirmProcessesStopped: true,
  });
  assert.equal(resolved.status, 'interrupted');

  const next = await instance.createTask({ goal: 'after recovery' });
  assert.equal(next.status, 'awaiting_approval');
});

test('a task awaiting approval survives a restart and is not auto-executed', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const first = await openInstance(workspace, { executor: executorWriting() });
  const task = await first.createTask({ goal: 'approve after restart' });
  first.close();

  const executor = executorWriting();
  const second = await openInstance(workspace, { executor });
  t.after(() => second.close());

  const restored = second.getTask(task.id);
  assert.equal(restored?.status, 'awaiting_approval');
  assert.equal(executor.starts, 0, 'restart does not start the executor');

  // It still owns the instance until a human resolves it.
  await rejectsWith(second.createTask({ goal: 'second while pending' }), 'TASK_BUSY');

  await second.approveTask(task.id, { approvedBy: 'human:after-restart', planHash: task.planHash! });
  const finished = await second.runTask(task.id);
  assert.equal(finished.status, 'ready_for_review');
  assert.equal(executor.starts, 1);
});
