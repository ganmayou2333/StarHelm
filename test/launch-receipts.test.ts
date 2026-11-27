import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApprovedTask, createWorkspace, openInstance, rejectsWith } from './helpers.js';
import { readLaunchEvidence } from '../src/windows-launcher.js';
import { createIsolationEnforcement } from '../src/isolation.js';

function temporaryAuditRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'starhelm-receipts-'));
}

function writeJson(file: string, value: unknown): void {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2));
  renameSync(temporary, file);
}

function writeReceipt(
  auditDir: string,
  launchId: string,
  taskId: string | null,
  overrides: Record<string, unknown> = {},
  hostOverrides: Record<string, unknown> = {},
): void {
  const launcherSha256 = 'a'.repeat(64);
  const configSha256 = 'b'.repeat(64);
  const host = {
    schemaVersion: 1,
    launchId,
    taskId,
    checkId: 'unit',
    receiptPath: path.join(auditDir, `${launchId}.receipt.json`),
    auditPath: path.join(auditDir, `${launchId}.audit.json`),
    launcherSha256,
    configSha256,
    startedAt: new Date().toISOString(),
    ...hostOverrides,
  };
  writeJson(path.join(auditDir, `host-${launchId}.json`), host);
  const receipt = {
    schemaVersion: 1,
    launchId,
    stage: 'armed',
    confirmed: false,
    activeProcesses: 1,
    pid: 424242,
    exitCode: null,
    disposition: null,
    purpose: 'checks',
    profileSid: 'S-1-15-2-1-2-3-4-5-6-7',
    launcherSha256,
    configSha256,
    cwd: auditDir,
    generatedAt: new Date().toISOString(),
    ...overrides,
  };
  writeJson(path.join(auditDir, `${launchId}.receipt.json`), receipt);
}

test('an armed receipt with a vanished PID still blocks new tasks across restart', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const first = await openInstance(workspace);
  const task = await first.createTask({ goal: 'differentiate launch evidence' });
  await first.rejectTask(task.id, { rejectedBy: 'test', reason: 'preserved for recovery test' });
  first.close();

  writeReceipt(auditDir, 'launch-armed-1', task.id);
  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /armed/u);

  const second = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => second.close());
  await rejectsWith(second.createTask({ goal: 'must stay blocked' }), 'PROCESS_UNCONFIRMED');
  await rejectsWith(
    second.resolveInterruption(task.id, { confirmProcessesStopped: true }),
    'PROCESS_UNCONFIRMED',
  );
});

test('no launch record means the task never started and does not block recovery', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const instance = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => instance.close());
  assert.deepEqual(readLaunchEvidence([auditDir]), []);
  const task = await instance.createTask({ goal: 'host exited before launch' });
  assert.equal(task.status, 'awaiting_approval');
});

test('timeout and cancel receipts are confirmed only with zero active processes and a real exit', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'timeout-cancel');
  mkdirSync(auditDir, { recursive: true });
  writeReceipt(auditDir, 'timeout-1', 'task-timeout', {
    stage: 'closed', confirmed: true, activeProcesses: 0, disposition: 'timeout', exitCode: 123,
  });
  writeReceipt(auditDir, 'cancel-1', 'task-cancel', {
    stage: 'closed', confirmed: true, activeProcesses: 0, disposition: 'cancelled', exitCode: 130,
  });
  writeReceipt(auditDir, 'cancel-uncertain', 'task-cancel-2', {
    stage: 'closed', confirmed: true, activeProcesses: 1, disposition: 'cancelled', exitCode: 130,
  });
  writeReceipt(auditDir, 'cancel-no-exit', 'task-cancel-3', {
    stage: 'closed', confirmed: true, activeProcesses: 0, disposition: 'cancelled', exitCode: null,
  });
  const evidence = readLaunchEvidence([auditDir]);
  const statuses = Object.fromEntries(evidence.map((item) => [item.host?.launchId, item.status]));
  assert.deepEqual(statuses, {
    'timeout-1': 'confirmed',
    'cancel-1': 'confirmed',
    'cancel-uncertain': 'unconfirmed',
    'cancel-no-exit': 'unconfirmed',
  });
});

test('only a launch-bound closed receipt with zero active processes clears the barrier', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const first = await openInstance(workspace);
  const task = await first.createTask({ goal: 'bind exit proof' });
  await first.rejectTask(task.id, { rejectedBy: 'test', reason: 'preserved for recovery test' });
  first.close();

  // A closed-looking receipt for another config cannot substitute for proof.
  writeReceipt(auditDir, 'launch-mismatch-1', task.id, {
    stage: 'closed', confirmed: true, activeProcesses: 0, configSha256: 'c'.repeat(64),
  });
  const mismatched = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  await rejectsWith(mismatched.createTask({ goal: 'mismatched proof' }), 'PROCESS_UNCONFIRMED');
  mismatched.close();

  writeReceipt(auditDir, 'launch-mismatch-1', task.id, {
    stage: 'closed', confirmed: true, activeProcesses: 0, exitCode: 0, disposition: 'exited',
  });
  const restored = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => restored.close());
  assert.equal(readLaunchEvidence([auditDir])[0].status, 'confirmed');
  const resolved = await restored.resolveInterruption(task.id, { confirmProcessesStopped: true });
  assert.equal(resolved.status, 'rejected');
  const next = await restored.createTask({ goal: 'unblocked after proof' });
  assert.equal(next.status, 'awaiting_approval');
  assert.ok(readFileSync(path.join(auditDir, 'host-launch-mismatch-1.json'), 'utf8').length > 0);
});

test('a host record without a receipt or a host-observed exit stays unconfirmed', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const first = await openInstance(workspace);
  const task = await first.createTask({ goal: 'host died before the launcher ran' });
  await first.rejectTask(task.id, { rejectedBy: 'test', reason: 'never launched' });
  first.close();

  // The host record is written before spawn: until the launcher exit is
  // observed, a spawned-but-quiet launcher could still write a claim.
  const launchId = 'launch-quiet-launcher';
  writeJson(path.join(auditDir, `host-${launchId}.json`), {
    schemaVersion: 1,
    launchId,
    taskId: task.id,
    checkId: null,
    receiptPath: path.join(auditDir, `${launchId}.receipt.json`),
    auditPath: path.join(auditDir, `${launchId}.audit.json`),
    launcherSha256: 'a'.repeat(64),
    configSha256: 'b'.repeat(64),
    startedAt: new Date().toISOString(),
  });

  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /claim/iu);

  const second = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => second.close());
  await rejectsWith(second.createTask({ goal: 'late launch must not be excluded' }), 'PROCESS_UNCONFIRMED');
  await rejectsWith(
    second.resolveInterruption(task.id, { confirmProcessesStopped: true }),
    'PROCESS_UNCONFIRMED',
  );
});

test('a host-observed launcher exit without a claim proves the launch never started', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const first = await openInstance(workspace);
  const task = await first.createTask({ goal: 'launcher exited before its claim' });
  await first.rejectTask(task.id, { rejectedBy: 'test', reason: 'never launched' });
  first.close();

  const launchId = 'launch-never-started';
  writeJson(path.join(auditDir, `host-${launchId}.json`), {
    schemaVersion: 1,
    launchId,
    taskId: task.id,
    checkId: null,
    receiptPath: path.join(auditDir, `${launchId}.receipt.json`),
    auditPath: path.join(auditDir, `${launchId}.audit.json`),
    launcherSha256: 'a'.repeat(64),
    configSha256: 'b'.repeat(64),
    startedAt: new Date().toISOString(),
    closedAt: new Date().toISOString(),
  });

  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'never-started');
  assert.match(evidence[0].reason, /host-observed launcher exit/iu);

  const second = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => second.close());
  const next = await second.createTask({ goal: 'allowed because nothing ever started' });
  assert.equal(next.status, 'awaiting_approval');
});

test('refusal receipts are confirmed only with a host-observed launcher exit', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'refused');
  mkdirSync(auditDir, { recursive: true });
  writeReceipt(auditDir, 'refuse-observed', 'task-refused', {
    stage: 'closed', confirmed: true, activeProcesses: 0, disposition: 'refused', exitCode: 0, pid: null,
  }, { closedAt: new Date().toISOString() });
  writeReceipt(auditDir, 'refuse-unobserved', 'task-refused-2', {
    stage: 'closed', confirmed: true, activeProcesses: 0, disposition: 'refused', exitCode: 0, pid: null,
  });
  const evidence = readLaunchEvidence([auditDir]);
  const statuses = Object.fromEntries(evidence.map((item) => [item.host?.launchId, item.status]));
  assert.deepEqual(statuses, { 'refuse-observed': 'confirmed', 'refuse-unobserved': 'unconfirmed' });
});

test('only a bound host-gone receipt without a pid proves a launch never started', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'no-start');
  mkdirSync(auditDir, { recursive: true });
  const closed = { stage: 'closed', confirmed: true, activeProcesses: 0, exitCode: 0, pid: null };
  writeReceipt(auditDir, 'proved-no-start', 'task', { ...closed, disposition: 'host-gone' });
  writeReceipt(auditDir, 'contradictory-host-gone', 'task', { ...closed, disposition: 'host-gone', pid: 42 });
  writeReceipt(auditDir, 'closed-no-disposition', 'task', { ...closed, disposition: null, exitCode: 0 });
  const evidence = readLaunchEvidence([auditDir]);
  const statuses = Object.fromEntries(evidence.map((item) => [item.host?.launchId, item.status]));
  assert.deepEqual(statuses, {
    'proved-no-start': 'never-started',
    'contradictory-host-gone': 'unconfirmed',
    'closed-no-disposition': 'unconfirmed',
  });
});

test('a host record whose launchId does not bind its filename is unconfirmed', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'misbound');
  mkdirSync(auditDir, { recursive: true });
  writeJson(path.join(auditDir, 'host-launch-a.json'), {
    schemaVersion: 1,
    launchId: 'launch-b',
    taskId: null,
    checkId: null,
    receiptPath: path.join(auditDir, 'launch-b.receipt.json'),
    auditPath: path.join(auditDir, 'launch-b.audit.json'),
    launcherSha256: 'a'.repeat(64),
    configSha256: 'b'.repeat(64),
    startedAt: new Date().toISOString(),
    closedAt: new Date().toISOString(),
  });
  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /malformed/iu);
});

test('an audit directory that cannot be read is an unconfirmed evidence entry, not empty', (t) => {
  const root = temporaryAuditRoot();
  const missing = path.join(root, 'missing');
  const evidence = readLaunchEvidence([missing]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.equal(evidence[0].host, null);
  assert.match(evidence[0].reason, /cannot be read/iu);
});

test('a receipt without its host record blocks new tasks', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const launchId = 'launch-orphan';
  writeJson(path.join(auditDir, `${launchId}.receipt.json`), {
    schemaVersion: 1,
    launchId,
    stage: 'armed',
    confirmed: false,
    activeProcesses: 1,
    pid: 4242,
    exitCode: null,
    disposition: null,
    purpose: 'checks',
    profileSid: 'S-1-15-2-1-2-3-4-5-6-7',
    launcherSha256: 'a'.repeat(64),
    configSha256: 'b'.repeat(64),
    cwd: auditDir,
    generatedAt: new Date().toISOString(),
  });

  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.equal(evidence[0].host, null);

  const instance = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => instance.close());
  await rejectsWith(instance.createTask({ goal: 'orphan receipt must block' }), 'PROCESS_UNCONFIRMED');
});

test('worktree cleanup reads launch evidence even when no barrier was persisted', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const instance = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => instance.close());
  const task = await instance.createTask({ goal: 'cleanup must consult evidence' });
  await instance.rejectTask(task.id, { rejectedBy: 'test', reason: 'no launch happened while opening' });

  // The instance opened before any evidence existed, so there is no barrier at
  // all. The armed receipt appears afterwards: only a direct read can catch it.
  writeReceipt(auditDir, 'launch-after-open', task.id);

  await rejectsWith(
    instance.cleanupTask(task.id, { confirm: true }),
    'PROCESS_UNCONFIRMED',
  );
});

test('an unreadable receipt is unconfirmed instead of never-started', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'unreadable');
  mkdirSync(auditDir, { recursive: true });
  writeReceipt(auditDir, 'corrupt-1', 'task-corrupt');
  writeFileSync(path.join(auditDir, 'corrupt-1.receipt.json'), '{"schemaVersion":1,"launchId":"corrupt-1","stage":"arm');

  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /cannot be read/iu);
});

test('unattributed evidence blocks scoped cleanup instead of being dropped', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const instance = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => instance.close());
  const task = await instance.createTask({ goal: 'cleanup must stay blocked by unattributed evidence' });
  await instance.rejectTask(task.id, { rejectedBy: 'review', reason: 'probe' });

  // The host record has no task binding (the shape agent launches produce today).
  writeReceipt(auditDir, 'launch-unattributed', null);
  await rejectsWith(instance.cleanupTask(task.id, { confirm: true }), 'PROCESS_UNCONFIRMED');
  assert.ok(existsSync(task.worktreePath), 'worktree must be preserved while evidence is unconfirmed');
});

test('a receipt without a host record blocks scoped cleanup too', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const instance = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => instance.close());
  const task = await instance.createTask({ goal: 'orphan evidence must block scoped cleanup' });
  await instance.rejectTask(task.id, { rejectedBy: 'review', reason: 'probe' });

  writeReceipt(auditDir, 'launch-orphan-cleanup', null);
  rmSync(path.join(auditDir, 'host-launch-orphan-cleanup.json'));
  await rejectsWith(instance.cleanupTask(task.id, { confirm: true }), 'PROCESS_UNCONFIRMED');
});

test('a valid JSON receipt missing binding fields is unconfirmed, not a crash', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'incomplete');
  mkdirSync(auditDir, { recursive: true });
  writeReceipt(auditDir, 'incomplete-1', 'task-incomplete', {
    stage: 'closed', confirmed: true, activeProcesses: 0, exitCode: 0,
    launcherSha256: undefined, configSha256: undefined,
  });
  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /not bound/iu);
});

test('an unreadable host record is unconfirmed, not a crash', (t) => {
  const auditDir = path.join(temporaryAuditRoot(), 'broken-host');
  mkdirSync(auditDir, { recursive: true });
  writeFileSync(path.join(auditDir, 'host-broken.json'), '{"schemaVersion":1,');
  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /cannot be read/iu);
});

test('runTask reads launch evidence directly before starting', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const instance = await openInstance(workspace, { launchReceiptDirs: [auditDir] });
  t.after(() => instance.close());
  const task = await createApprovedTask(instance, 'late claim must stop runTask');

  // The instance opened before the launch existed, so no barrier was persisted.
  writeReceipt(auditDir, 'launch-late-claim', task.id);
  await rejectsWith(instance.runTask(task.id), 'PROCESS_UNCONFIRMED');
});

test('an enforcement audit directory is wired into launch evidence', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'launcher-audit');
  mkdirSync(auditDir, { recursive: true });
  writeReceipt(auditDir, 'launch-wired', 'task-wired');
  const enforcement = createIsolationEnforcement({
    id: 'test-wired-enforcement',
    purpose: 'checks',
    mechanism: 'windows-appcontainer-token',
    measuredAt: new Date().toISOString(),
    evidencePath: path.join(workspace.root, 'evidence.txt'),
    auditDir,
    spawn: () => { throw new Error('this test never spawns'); },
  });
  const instance = await openInstance(workspace, { isolationEnforcement: enforcement });
  t.after(() => instance.close());
  await rejectsWith(instance.createTask({ goal: 'enforcement evidence must block' }), 'PROCESS_UNCONFIRMED');
});
