import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FakeExecutor,
  FakeHelm,
  StarHelm,
  loadConfigFile,
  writeWorktreeFile,
} from '../src/index.js';
import {
  baseConfig,
  createWorkspace,
  executorWriting,
  git,
  openInstance,
  rejectsWith,
  writeJsonFile,
} from './helpers.js';

test('entry workspace with uncommitted changes is rejected', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace);
  t.after(() => instance.close());

  writeFileSync(path.join(workspace.repoPath, 'src', 'app.ts'), 'export const value = 99;\n');
  await rejectsWith(instance.createTask({ goal: 'dirty tracked file' }), 'REPO_DIRTY');

  workspace.git(['checkout', '--', '.']);
  writeFileSync(path.join(workspace.repoPath, 'untracked.txt'), 'x\n');
  await rejectsWith(instance.createTask({ goal: 'untracked file' }), 'REPO_DIRTY');

  assert.equal(instance.listTasks().length, 0, 'no task record is created for a rejected repo');
});

test('dataDir and config file inside the target repository are rejected', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  await rejectsWith(
    StarHelm.open({
      config: { ...baseConfig(workspace), dataDir: path.join(workspace.repoPath, '.starhelm') },
      helm: new FakeHelm(),
      executor: new FakeExecutor(),
    }),
    'PATH_INSIDE_REPO',
  );

  const configPath = path.join(workspace.repoPath, 'starhelm.config.json');
  writeJsonFile(configPath, {
    repoPath: workspace.repoPath,
    dataDir: path.join(workspace.root, 'instance2'),
    checks: workspace.checks,
  });
  await rejectsWith(loadConfigFile(configPath), 'PATH_INSIDE_REPO');
});

test('non-git target and repository without a commit are rejected', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-guard-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Windows may still hold a handle; the temp directory is disposable.
    }
  });

  const notGit = path.join(root, 'not-git');
  mkdirSync(notGit, { recursive: true });
  const openA = await StarHelm.open({
    config: { repoPath: notGit, dataDir: path.join(root, 'data-a'), checks: [] },
    helm: new FakeHelm(),
    executor: new FakeExecutor(),
  });
  t.after(() => openA.close());
  await rejectsWith(openA.createTask({ goal: 'not git' }), 'REPO_NOT_GIT');

  const empty = path.join(root, 'empty');
  mkdirSync(empty, { recursive: true });
  git(empty, ['init', '-q', '-b', 'main']);
  const openB = await StarHelm.open({
    config: { repoPath: empty, dataDir: path.join(root, 'data-b'), checks: [] },
    helm: new FakeHelm(),
    executor: new FakeExecutor(),
  });
  t.after(() => openB.close());
  await rejectsWith(openB.createTask({ goal: 'no commit' }), 'REPO_NO_COMMIT');
});

test('changes outside the approved scope fail the task', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const helm = new FakeHelm({
    draft: (request) => ({
      objective: request.goal,
      scope: { allowedPaths: ['src'], deniedPaths: [] },
      acceptanceCriteria: [{ id: 'ac-1', description: 'src changes only' }],
    }),
  });
  const executor = executorWriting({ 'README.md': '# out of scope\n' });
  const instance = await openInstance(workspace, { helm, executor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'stay in scope' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.equal(finished.status, 'failed');
  assert.equal(finished.failure?.code, 'SCOPE_VIOLATION');
  assert.match(finished.failure?.reason ?? '', /README\.md/);
  assert.equal(helm.acceptCalls.length, 0, 'acceptance is not consulted on a scope violation');
  assert.ok(finished.worktreeExists, 'scene preserved');
});

test('an execution agent that moves HEAD is rejected', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const executor = new FakeExecutor({
    write: ({ worktreePath }) => {
      writeWorktreeFile(worktreePath, 'src/app.ts', 'export const value = 7;\n');
      git(worktreePath, ['add', '-A']);
      git(worktreePath, ['commit', '-q', '-m', 'executor should not commit']);
    },
  });
  const instance = await openInstance(workspace, { executor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'no commits' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.equal(finished.status, 'failed');
  assert.equal(finished.failure?.code, 'HISTORY_MUTATED');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.evidenceChain.headUnchanged, false);
});

test('an execution that produces no changes is not a success', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const executor = new FakeExecutor({ write: () => {} });
  const instance = await openInstance(workspace, { executor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'do nothing' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.equal(finished.status, 'failed');
  assert.equal(finished.failure?.code, 'EXECUTOR_FAILED');
  assert.match(finished.failure?.reason ?? '', /no changes/);
});

test('an invalid Helm draft fails the task without starting execution', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const helm = new FakeHelm({ draft: () => ({ objective: 'missing everything else' }) });
  const executor = executorWriting();
  const instance = await openInstance(workspace, { helm, executor });
  t.after(() => instance.close());

  await rejectsWith(instance.createTask({ goal: 'bad draft' }), 'HELM_INVALID_DRAFT');
  assert.equal(executor.starts, 0);
  const tasks = instance.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'failed');
  assert.equal(tasks[0].failure?.code, 'HELM_INVALID_DRAFT');
  const report = workspace.readReportJson(tasks[0]) as any;
  assert.equal(report.outcome, 'failed');
});

test('a draft scope that escapes the worktree is rejected', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const helm = new FakeHelm({
    draft: (request) => ({
      objective: request.goal,
      scope: { allowedPaths: ['../escape'], deniedPaths: [] },
      acceptanceCriteria: [{ id: 'ac-1', description: 'x' }],
    }),
  });
  const instance = await openInstance(workspace, { helm });
  t.after(() => instance.close());

  await rejectsWith(instance.createTask({ goal: 'escape scope' }), 'HELM_INVALID_DRAFT');
});
