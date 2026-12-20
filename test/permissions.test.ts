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
  describeLaunchPath,
  isIsolationEnforcement,
  type ExecutorContext,
  type HelmCallContext,
  type IsolationEnforcement,
} from '../src/index.js';
import { Store } from '../src/db.js';
import {
  baseConfig,
  createWorkspace,
  executorWriting,
  rejectsWith,
  waitUntil,
} from './helpers.js';

function writeCompleteAttestation(root: string): {
  evidencePath: string;
  attestation: {
    mechanism: string;
    verifiedAt: string;
    verifiedBy: string;
    evidencePath: string;
    enforcementId: string;
  };
} {
  const evidencePath = path.join(root, 'isolation-evidence.txt');
  writeFileSync(
    evidencePath,
    [
      'mechanism: windows-job-object-restricted-token',
      'enforcement: windows-job-object-restricted-token-v1',
      'verification log: restricted token + job object escape attempt failed as expected',
      'network: command network access denied in workspace-write mode',
      'temporary files: outside the worktree were not readable',
      'x'.repeat(80),
    ].join('\n'),
    'utf8',
  );
  return {
    evidencePath,
    attestation: {
      mechanism: 'windows-job-object-restricted-token',
      verifiedAt: new Date().toISOString(),
      verifiedBy: 'tester',
      evidencePath,
      enforcementId: 'windows-job-object-restricted-token-v1',
    },
  };
}

test('a complete attestation is recorded but cannot let the check runner spawn a plain subprocess', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const store = new Store(path.join(workspace.dataDir, 'gate.db'));
  t.after(() => store.close());
  const control = new NodeProcessControl();
  const registry = new ProcessRegistry(store, control, () => new Date());
  const { attestation } = writeCompleteAttestation(workspace.root);
  const gate = new PermissionGate(attestation);
  const executor = new LocalCheckExecutor({
    gate,
    processes: registry,
    control,
    now: () => new Date(),
  });

  const status = gate.status();
  assert.equal(status.attestation.accepted, true, 'the file is a valid measurement record');
  assert.equal(status.enforcement.bound, false, 'no enforcing launch path is bound');
  assert.equal(status.verified, false, 'a record alone never authorises execution');
  assert.equal(describeLaunchPath().implemented, false);
  assert.ok(status.missing.includes('enforcement:bound'));
  assert.ok(status.missing.includes('enforcement:implemented'));

  const marker = path.join(workspace.root, 'check-spawned.txt');
  const logPath = path.join(workspace.root, 'check.log');
  await rejectsWith(
    executor.run(
      {
        id: 'unit',
        title: 'must not spawn',
        command: 'node',
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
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
  assert.equal(existsSync(marker), false, 'the check command never ran');
  assert.equal(existsSync(logPath), false, 'no log is produced for a refused check');
});

test('real Codex adapters refuse to spawn with or without an attestation', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const control = { isAlive: () => false, killTree: async () => {} };
  const { attestation } = writeCompleteAttestation(workspace.root);

  for (const gate of [new PermissionGate(undefined), new PermissionGate(attestation)]) {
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
  }
  assert.equal(existsSync(path.join(workspace.root, 'codex-exec.log')), false);
});

test('an attestation without real evidence is not even a valid record', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const gate = new PermissionGate({
    mechanism: 'windows-job-object-restricted-token',
    verifiedAt: new Date().toISOString(),
    verifiedBy: 'tester',
    evidencePath: path.join(workspace.root, 'missing-evidence.txt'),
    enforcementId: 'windows-job-object-restricted-token-v1',
  });
  const status = gate.status();
  assert.equal(status.verified, false);
  assert.equal(status.attestation.accepted, false);
  assert.ok(status.missing.some((item) => item.includes('evidencePath:exists')));
});

test('a plain object cannot impersonate an enforcing launch path', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const { attestation } = writeCompleteAttestation(workspace.root);

  const impersonator = {
    id: 'pretend-enforcement',
    mechanism: 'windows-job-object-restricted-token',
    measuredAt: new Date().toISOString(),
    evidencePath: attestation.evidencePath,
    spawn: () => {
      throw new Error('must never be called');
    },
  };
  assert.equal(isIsolationEnforcement(impersonator), false, 'needs the private enforcement brand');

  const gate = new PermissionGate(attestation, {
    enforcement: impersonator as unknown as IsolationEnforcement,
  });
  const status = gate.status();
  assert.equal(status.enforcement.bound, false);
  assert.equal(status.verified, false);
  assert.throws(
    () => gate.requireEnforcement('checks'),
    (error: unknown) => (error as { code?: string }).code === 'PERMISSION_UNVERIFIED',
  );
});

test('Codex args keep the sandbox bounded even though spawning is refused', () => {
  const writable = buildCodexArgs('workspace-write', {
    workdir: process.cwd(),
    prompt: 'do the work',
  });
  assert.equal(writable[writable.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(writable.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(writable.includes('--json'));

  const readonly = buildCodexArgs('read-only', { workdir: process.cwd(), prompt: 'plan' });
  assert.equal(readonly[readonly.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(!readonly.includes('sandbox_workspace_write.network_access=false'));

  assert.throws(
    () =>
      buildCodexArgs('workspace-write', {
        workdir: process.cwd(),
        prompt: 'x',
        extraArgs: ['--dangerously-bypass-approvals-and-sandbox'],
      }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
  );
});

test('a configured attestation does not let a task run its formal checks', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const marker = path.join(workspace.root, 'check-spawned.txt');
  workspace.checks[0].args = [
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`,
  ];
  const { attestation } = writeCompleteAttestation(workspace.root);
  const helm = new FakeHelm();
  const executor = executorWriting();
  // Deliberately no checkExecutor: the default local runner must refuse.
  const instance = await StarHelm.open({
    config: baseConfig(workspace, { isolation: attestation }),
    helm,
    executor,
  });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'needs a real enforcing boundary' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'PERMISSION_UNVERIFIED');
  assert.equal(helm.acceptCalls.length, 0, 'no acceptance without check evidence');
  assert.equal(existsSync(marker), false, 'attestation alone never spawns the check');
  const checkRun = finished.checks[0].latestRun;
  assert.equal(checkRun?.status, 'error');
  assert.equal(checkRun?.log_sha256, null);

  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'unverified');
  assert.equal(report.permissions.verified, false);
  assert.equal(report.permissions.enforcement.bound, false);
  assert.equal(report.permissions.enforcement.launchPathImplemented, false);
  assert.equal(report.permissions.attestation.accepted, true, 'the record is kept for audit');
  for (const purpose of ['checks', 'codex-readonly', 'codex-write', 'claude-code-readonly', 'claude-code-write'] as const) {
    const posture = finished.permissions.byPurpose[purpose];
    assert.equal(posture.verified, false);
    assert.equal(posture.enforcement.launchPathImplemented, false);
    assert.equal(posture.enforcement.bound, false);
  }
  assert.deepEqual(report.permissions.byPurpose, finished.permissions.byPurpose);
  assert.match(workspace.readReportMarkdown(finished), /正式检查：否/);
  assert.match(workspace.readReportMarkdown(finished), /Codex 验收与拟单（只读）：否/);
  assert.match(workspace.readReportMarkdown(finished), /Claude Code 验收与拟单（只读）：否/);
  assert.match(workspace.readReportMarkdown(finished), /Claude Code 执行（受限写入）：否/);
  assert.doesNotMatch(workspace.readReportMarkdown(finished), /可作为授权：是/);
  assert.ok(finished.worktreeExists, 'scene preserved');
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
