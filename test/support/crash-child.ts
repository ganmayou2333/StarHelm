/**
 * Child process used by recovery.test.ts to create a REAL crash: it starts a
 * task, begins execution, spawns a long-lived sleeper the executor registered,
 * then the parent kills this process. Not a test file (excluded by the glob).
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  FakeCheckExecutor,
  FakeExecutor,
  FakeHelm,
  StarHelm,
  writeWorktreeFile,
} from '../../src/index.js';

const [dataDir, repoPath, markerDir] = process.argv.slice(2);
if (!dataDir || !repoPath || !markerDir) {
  console.error('usage: crash-child.js <dataDir> <repoPath> <markerDir>');
  process.exit(2);
}

const checks = [
  {
    id: 'unit',
    title: 'unit tests',
    command: 'node',
    args: ['-e', '0'],
    cwd: '.',
    required: true,
    timeoutMs: 15_000,
  },
];

let taskId = '';

const executor = new FakeExecutor({
  write: ({ worktreePath, context }) => {
    writeWorktreeFile(worktreePath, 'src/app.ts', 'export const value = 9;\n');
    // Detached so it survives this process being killed, which is exactly the
    // "cannot confirm the old child exited" case StarHelm must block on.
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    sleeper.unref();
    if (sleeper.pid) context.track(sleeper.pid, 'sleeper', { kind: 'sleeper' });
    writeFileSync(
      path.join(markerDir, 'executor-started.json'),
      JSON.stringify({ taskId, sleeperPid: sleeper.pid, at: new Date().toISOString() }),
    );
  },
  delayMs: 120_000,
});

const instance = await StarHelm.open({
  config: { repoPath, dataDir, checks },
  helm: new FakeHelm(),
  executor,
  checkExecutor: new FakeCheckExecutor(),
});

const task = await instance.createTask({ goal: 'crash recovery fixture' });
taskId = task.id;
writeFileSync(path.join(markerDir, 'task-created.json'), JSON.stringify({ taskId }));
if (!task.planHash) throw new Error('fixture task has no plan hash');
await instance.approveTask(task.id, { approvedBy: 'human:fixture', planHash: task.planHash });
writeFileSync(path.join(markerDir, 'approved.json'), JSON.stringify({ taskId }));

// Hangs inside the executor until the parent kills this process.
await instance.runTask(task.id);
