import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CodexCliExecutor,
  CodexCliHelm,
  FakeHelm,
  LocalCheckExecutor,
  NodeProcessControl,
  PermissionGate,
  ProcessRegistry,
  StarHelm,
  buildCodexArgs,
  type ExecutorContext,
  type HelmCallContext,
} from '../src/index.js';
import { Store } from '../src/db.js';
import {
  baseConfig,
  createWorkspace,
  executorWriting,
  openInstance,
  rejectsWith,
  waitUntil,
} from './helpers.js';

test('the local check runner refuses to spawn until isolation is attested', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const store = new Store(path.join(workspace.dataDir, 'gate.db'));
  t.after(() => store.close());
  const control = new NodeProcessControl();
  const registry = new ProcessRegistry(store, control, () => new Date());
  const executor = new LocalCheckExecutor({
    gate: new PermissionGate(undefined),
    processes: registry,
    control,
    now: () => new Date(),
  });

  const logPath = path.join(workspace.root, 'check.log');
  await rejectsWith(
    executor.run(
      {
        id: 'unit',
        title: 'unit',
        command: 'node',
        args: ['-e', '0'],
        cwd: '.',
        required: true,
        timeoutMs: 5000,
      },
      {
        worktreePath: workspace.repoPath,
        logPath,
        signal: new AbortController().signal,
        taskId: 'task-1',
        track: () => () => {},
      },
    ),
    'PERMISSION_UNVERIFIED',
  );
  assert.equal(existsSync(logPath), false, 'nothing ran and nothing was logged');
});

test('real Codex adapters refuse to spawn without an attestation', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const control = { isAlive: () => false, killTree: async () => {} };
  const gate = new PermissionGate(undefined);

  const executor = new CodexCliExecutor({
    gate,
    control,
    cli: { executable: 'definitely-not-installed-codex' },
  });
  const executorContext: ExecutorContext = {
    signal: new AbortController().signal,
    timeoutMs: 1000,
    logPath: path.join(workspace.root, 'codex-exec.log'),
    track: () => () => {},
  };
  await rejectsWith(
    executor.run(
      {
        taskId: 'task-1',
        goal: 'write code',
        worktreePath: workspace.repoPath,
        baseSha: workspace.head,
        branch: 'starhelm/task-1',
        scope: { allowedPaths: ['**'], deniedPaths: [] },
        acceptanceCriteria: [],
        prompt: 'do the work',
      },
      executorContext,
    ),
    'PERMISSION_UNVERIFIED',
  );

  const helm = new CodexCliHelm({ gate, control });
  const helmContext: HelmCallContext = {
    signal: new AbortController().signal,
    timeoutMs: 1000,
    purpose: 'draft',
  };
  await rejectsWith(
    helm.draft(
      {
        taskId: 'task-1',
        goal: 'plan',
        repo: {
          path: workspace.repoPath,
          baseSha: workspace.head,
          branch: 'starhelm/task-1',
          worktreePath: workspace.repoPath,
        },
        workspace: { topLevelEntries: [], trackedFileCount: null },
        formalChecks: [],
        limits: { draftTimeoutMs: 1000 },
      },
      helmContext,
    ),
    'PERMISSION_UNVERIFIED',
  );
});

test('an attestation without real evidence does not count', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const gate = new PermissionGate({
    mechanism: 'windows-job-object-restricted-token',
    verifiedAt: new Date().toISOString(),
    verifiedBy: 'tester',
    evidencePath: path.join(workspace.root, 'missing-evidence.txt'),
  });
  const status = gate.status();
  assert.equal(status.verified, false);
  assert.ok(status.missing.some((item) => item.startsWith('evidencePath:exists')));
});

test('a complete attestation verifies, and Codex args keep the sandbox bounded', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const evidencePath = path.join(workspace.root, 'isolation-evidence.txt');
  writeFileSync(
    evidencePath,
    [
      'mechanism: windows-job-object-restricted-token',
      'verification log: restricted token + job object broke out attempt failed as expected',
      'network: command network access denied in workspace-write mode',
      'temporary files: outside the worktree were not readable',
      'x'.repeat(80),
    ].join('\n'),
    'utf8',
  );
  const gate = new PermissionGate({
    mechanism: 'windows-job-object-restricted-token',
    verifiedAt: new Date().toISOString(),
    verifiedBy: 'tester',
    evidencePath,
  });
  assert.equal(gate.status().verified, true);
  gate.assert('checks');

  const writable = buildCodexArgs('workspace-write', {
    workdir: workspace.repoPath,
    prompt: 'do the work',
  });
  assert.equal(writable[writable.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(writable.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(writable.includes('--json'));

  const readonly = buildCodexArgs('read-only', { workdir: workspace.repoPath, prompt: 'plan' });
  assert.equal(readonly[readonly.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(!readonly.includes('sandbox_workspace_write.network_access=false'));

  assert.throws(
    () =>
      buildCodexArgs('workspace-write', {
        workdir: workspace.repoPath,
        prompt: 'x',
        extraArgs: ['--dangerously-bypass-approvals-and-sandbox'],
      }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
  );
});

test('a task that needs a formal check ends unverified when the boundary is unproven', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  const executor = executorWriting();
  // Deliberately no checkExecutor: the default local runner must refuse.
  const instance = await StarHelm.open({
    config: baseConfig(workspace),
    helm,
    executor,
  });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'needs a verified boundary' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'PERMISSION_UNVERIFIED');
  assert.equal(helm.acceptCalls.length, 0, 'no acceptance without check evidence');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.permissions.verified, false);
});

test('process control detects and kills a real child process', async (t) => {
  const control = new NodeProcessControl();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  const pid = child.pid;
  assert.ok(pid);
  t.after(async () => {
    await control.killTree(pid);
  });

  assert.equal(control.isAlive(pid), true);
  await control.killTree(pid);
  await waitUntil(() => !control.isAlive(pid), 15_000);
});
