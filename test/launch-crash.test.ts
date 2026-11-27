import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { Store } from '../src/db.js';
import { LocalCheckExecutor } from '../src/checks.js';
import { NodeProcessControl, ProcessRegistry } from '../src/processes.js';
import { PermissionGate } from '../src/permissions.js';
import { loadWindowsLauncherEnforcement } from '../src/windows-launcher.js';
import type { StarHelm } from '../src/index.js';
import { baseConfig, createApprovedTask, createWorkspace, git, openInstance, executorWriting, rejectsWith, waitForFile } from './helpers.js';
import { readLaunchEvidence } from '../src/windows-launcher.js';

const launcher = process.env.STARHELM_LAUNCHER_EXE;
const manifestPath = process.env.STARHELM_LAUNCHER_MANIFEST;
const MECHANISM = 'windows-appcontainer-token';
const distModule = pathToFileURL(path.resolve('dist/src/windows-launcher.js')).href;

interface CrashFixture {
  root: string;
  work: string;
  audit: string;
  configPath: string;
  payload: string;
  marker: string;
}

/**
 * A real StarHelm host process that starts a launch through the product path and
 * then idles, so the test can kill the host while the payload is running.
 */
function writeHostScript(root: string): string {
  const script = path.join(root, 'crash-host.mjs');
  writeFileSync(script, `
import { writeFileSync } from 'node:fs';
const { loadWindowsLauncherEnforcement } = await import(process.env.SH_DIST);
const [configPath, work, payload, ready] = process.argv.slice(2);
const enforcement = await loadWindowsLauncherEnforcement({
  launcherPath: process.env.SH_LAUNCHER,
  configPath,
  purpose: 'checks',
  manifestPath: process.env.SH_MANIFEST,
  timeoutMs: 120000,
});
const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', payload], {
  cwd: work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
child.stderr.setEncoding('utf8').on('data', () => {});
writeFileSync(ready, String(child.pid));
setInterval(() => {}, 1000);
`);
  return script;
}

function makeCrashFixture(): CrashFixture {
  assert.ok(launcher && manifestPath, 'launcher env is required');
  const root = mkdtempSync(path.join(process.env.STARHELM_LAUNCHER_TEST_ROOT ?? tmpdir(), 'starhelm-crash-'));
  const work = path.join(root, 'work');
  const audit = path.join(root, 'audit');
  for (const dir of [work, audit]) mkdirSync(dir, { recursive: true });
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, `${MECHANISM}\ncrash fixture written on this Windows host for Issue #3.\n`);

  const payload = path.join(work, 'payload.cjs');
  const marker = path.join(work, 'payload.marker');
  writeFileSync(payload, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, 'started');
const end = Date.now() + 120000;
while (Date.now() < end) { /* stays alive until the test stops it */ }
`);

  const configPath = path.join(root, 'launcher.json');
  const identity = createHash('sha256')
    .update(readFileSync(launcher!))
    .update(readFileSync(launcher!.replace(/\.exe$/iu, '.dll')))
    .digest('hex');
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    purpose: 'checks',
    mechanism: MECHANISM,
    launcherSha256: identity,
    profileName: `StarHelmCrash-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: hashFile(process.execPath) }],
    allowedRoots: [work],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt: new Date().toISOString(),
  }, null, 2));
  return { root, work, audit, configPath, payload, marker };
}

function hashFile(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function startHost(fixture: CrashFixture): Promise<{ child: ReturnType<typeof spawn>; launcherPid: string }> {
  const ready = path.join(fixture.root, 'ready.txt');
  const script = writeHostScript(fixture.root);
  const child = spawn(process.execPath, [script, fixture.configPath, fixture.work, fixture.payload, ready], {
    env: { ...process.env, SH_DIST: distModule, SH_LAUNCHER: launcher!, SH_MANIFEST: manifestPath! },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hostLog = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { hostLog += chunk; });
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { hostLog += chunk; });
  for (let i = 0; i < 600 && !existsSync(ready); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(ready), `host did not spawn a launcher: ${hostLog.slice(0, 400)}`);
  const launcherPid = readFileSync(ready, 'utf8').trim();
  for (let i = 0; i < 600 && !existsSync(fixture.marker); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(fixture.marker), 'payload did not start, so there is no running tree to crash');
  return { child, launcherPid };
}

function stopTree(launcherPid: string): void {
  try { process.kill(Number(launcherPid)); } catch { /* already gone */ }
}

test('host crash mid-run leaves the launch unconfirmed and blocks admission and cleanup', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeCrashFixture();
  const { child, launcherPid } = await startHost(fixture);
  t.after(() => { stopTree(launcherPid); try { child.kill('SIGKILL'); } catch { /* gone */ } });

  const before = readLaunchEvidence([fixture.audit]);
  assert.equal(before.length, 1, 'expected exactly one launch record');
  assert.equal(before[0].status, 'unconfirmed', 'an armed launch must not read as confirmed');

  child.kill('SIGKILL');
  await once(child, 'close');
  await new Promise((r) => setTimeout(r, 1000));

  const after = readLaunchEvidence([fixture.audit]);
  assert.equal(after.length, 1, 'the crashed host must not create extra launch records');
  assert.equal(after[0].status, 'unconfirmed', 'a crashed host must not turn an armed launch into never-started');

  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { launchReceiptDirs: [fixture.audit] });
  t.after(() => instance.close());

  await rejectsWith(instance.createTask({ goal: 'must stay blocked after a host crash' }), 'PROCESS_UNCONFIRMED');
  assert.equal(readdirSync(fixture.audit).filter((name) => name.startsWith('host-')).length, 1,
    'no task was redispatched automatically');
});

test('killing the launcher (cancel path) leaves no closed receipt and blocks cleanup', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeCrashFixture();
  const { child, launcherPid } = await startHost(fixture);
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });

  // This is what cancelTask does today: it kills the process tree, and the
  // launcher has no chance to write a closed receipt.
  stopTree(launcherPid);
  await new Promise((r) => setTimeout(r, 2000));

  const evidence = readLaunchEvidence([fixture.audit]);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].status, 'unconfirmed');
  assert.match(evidence[0].reason, /claim|armed|closed/iu);
  assert.equal(evidence[0].receipt?.stage === 'closed', false, 'cancel must not look like a confirmed exit');

  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { launchReceiptDirs: [fixture.audit] });
  t.after(() => instance.close());
  await rejectsWith(instance.createTask({ goal: 'must stay blocked after a cancelled launch' }), 'PROCESS_UNCONFIRMED');
});

test('cancelTask drains a real isolated check and a fresh host admits work and cleans the retained worktree', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const fixture = makeCrashFixture();
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    checks: [{
      id: 'cancel-check', title: 'cooperative cancel fixture', command: process.execPath,
      args: ['--preserve-symlinks-main', 'cancel-fixture.cjs'], cwd: '.', required: true, timeoutMs: 90_000,
    }],
    files: { 'src/app.ts': 'export const value = 1;\n', 'cancel-fixture.cjs': `require('node:fs').writeFileSync('started.marker', 'started'); setInterval(() => {}, 1000);` },
  });
  let instance: Awaited<ReturnType<typeof openInstance>> | undefined;
  let store: Store | undefined;
  let running: ReturnType<StarHelm['runTask']> | undefined;
  let freshHost: ReturnType<typeof spawn> | undefined;
  let taskId: string | undefined;
  t.after(async () => {
    if (freshHost && freshHost.exitCode === null && freshHost.signalCode === null) {
      const exited = once(freshHost, 'close');
      freshHost.kill();
      await exited;
    }
    if (instance && running && taskId) {
      try { await instance.cancelTask(taskId); } catch { /* run already finished */ }
      await running.catch(() => {});
    }
    instance?.close();
    store?.close();
    workspace.cleanup();
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // The task worktree lives inside the workspace, so the launcher's allowed
  // root must cover it; the fixture config is outside the repository.
  const config = JSON.parse(readFileSync(fixture.configPath, 'utf8'));
  config.allowedRoots = [workspace.root];
  writeFileSync(fixture.configPath, JSON.stringify(config));
  const enforcement = await loadWindowsLauncherEnforcement({
    launcherPath: launcher!, manifestPath: manifestPath!, configPath: fixture.configPath,
    purpose: 'checks', timeoutMs: 120_000,
  });
  // Inject only the verified launcher into the test executor; production
  // permission defaults are unchanged.
  class FixtureGate extends PermissionGate {
    override requireEnforcement(purpose: Parameters<PermissionGate['requireEnforcement']>[0]) {
      assert.equal(purpose, 'checks');
      return enforcement;
    }
  }
  store = new Store(path.join(fixture.root, 'fixture.sqlite'));
  const control = new NodeProcessControl();
  const now = (): Date => new Date();
  const checkExecutor = new LocalCheckExecutor({
    gate: new FixtureGate(),
    processes: new ProcessRegistry(store, control, now),
    control, now,
  });
  instance = await openInstance(workspace, {
    executor: executorWriting({ 'src/app.ts': 'export const value = 2;\n' }),
    checkExecutor,
    isolationEnforcement: enforcement,
  });
  const approved = await createApprovedTask(instance);
  taskId = approved.id;
  running = instance.runTask(approved.id);
  const started = path.join(approved.worktreePath, 'started.marker');
  await waitForFile(started, 45_000);
  assert.equal(readLaunchEvidence([fixture.audit])[0].receipt?.stage, 'armed');

  const cancelled = await instance.cancelTask(approved.id);
  await running;
  assert.equal(cancelled.status, 'cancelled');
  const [proof] = readLaunchEvidence([fixture.audit]);
  assert.equal(proof.status, 'confirmed', proof.reason);
  assert.equal(proof.host?.taskId, approved.id);
  assert.equal(proof.receipt?.disposition, 'cancelled');
  assert.equal(proof.receipt?.activeProcesses, 0);

  // Explicitly discard only this fixture's changes before testing clean removal.
  unlinkSync(started);
  git(approved.worktreePath, ['restore', '--', 'src/app.ts']);
  instance.close();

  const recoveryScript = path.join(fixture.root, 'recover-cancelled.mjs');
  writeFileSync(recoveryScript, `
import assert from 'node:assert/strict';
const { StarHelm, FakeHelm, FakeExecutor, FakeCheckExecutor } = await import(${JSON.stringify(pathToFileURL(path.resolve('dist/src/index.js')).href)});
const [config, auditDir, id] = process.argv.slice(2);
const host = await StarHelm.open({ config: JSON.parse(config), helm: new FakeHelm(), executor: new FakeExecutor(), checkExecutor: new FakeCheckExecutor(), launchReceiptDirs: [auditDir] });
try {
  assert.equal(host.getTask(id)?.status, 'cancelled');
  assert.equal((await host.cleanupTask(id, { confirm: true })).worktreeRemoved, true);
  assert.equal((await host.createTask({ goal: 'admitted after verified cancellation' })).status, 'awaiting_approval');
} finally { host.close(); }
`);
  freshHost = spawn(process.execPath, [recoveryScript, JSON.stringify(baseConfig(workspace)), fixture.audit, approved.id], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = '';
  freshHost.stderr!.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
  const [code] = await once(freshHost, 'close', { signal: AbortSignal.timeout(25_000) });
  assert.equal(code, 0, errors);
  assert.equal(existsSync(approved.worktreePath), false);
  assert.equal(readLaunchEvidence([fixture.audit]).length, 1, 'fresh host did not redispatch the cancelled task');
});
