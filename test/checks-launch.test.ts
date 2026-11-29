import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  baseConfig,
  createApprovedTask,
  createWorkspace,
  openInstance,
  executorWriting,
  rejectsWith,
} from './helpers.js';
import { readLaunchEvidence } from '../src/windows-launcher.js';
import { FakeExecutor, FakeHelm, StarHelm } from '../src/index.js';

/**
 * Opens the instance exactly like production does: the config's
 * checksLaunchPath is the only way a real launch path gets bound, and core's
 * default LocalCheckExecutor is the only consumer of it.
 */
/** The enforcement id loadWindowsLauncherEnforcement mints for this snapshot. */
function enforcementIdFor(fixture: LaunchFixture): string {
  const digest = createHash('sha256').update(`${path.resolve(launcher!)}\0${path.resolve(fixture.configPath)}`).digest('hex');
  return `windows-appcontainer-checks-${digest.slice(0, 12)}`;
}

async function openWithLaunchPath(workspace: ReturnType<typeof createWorkspace>, fixture: LaunchFixture): Promise<Awaited<ReturnType<typeof StarHelm.open>>> {
  return StarHelm.open({
    config: baseConfig(workspace, {
      checksLaunchPath: {
        mechanism: MECHANISM,
        launcherPath: launcher!,
        configPath: fixture.configPath,
        manifestPath: manifestPath!,
      },
      isolation: {
        mechanism: MECHANISM,
        verifiedAt: fixture.measuredAt,
        verifiedBy: 'starhelm-launcher-install-snapshot',
        evidencePath: fixture.evidencePath,
        enforcementId: enforcementIdFor(fixture),
      },
    }),
    helm: new FakeHelm(),
    executor: executorWriting(),
  });
}

const launcher = process.env.STARHELM_LAUNCHER_EXE;
const manifestPath = process.env.STARHELM_LAUNCHER_MANIFEST;
const MECHANISM = 'windows-appcontainer-token';

interface LaunchFixture {
  root: string;
  configPath: string;
  audit: string;
  measuredAt: string;
  evidencePath: string;
}

function hashFile(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * A repo-external trusted launcher snapshot for the `checks` purpose. Each test
 * gets its own profile so the grant ledger never collides across tests.
 */
function makeLaunchFixture(allowedRoot: string): LaunchFixture {
  assert.ok(launcher && manifestPath, 'launcher env is required');
  const root = mkdtempSync(path.join(process.env.STARHELM_LAUNCHER_TEST_ROOT ?? tmpdir(), 'starhelm-checks-'));
  const audit = path.join(root, 'audit');
  mkdirSync(audit, { recursive: true });
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, `${MECHANISM}\nchecks launch fixture written on this Windows host for Issue #4.\n`);
  const configPath = path.join(root, 'launcher.json');
  const identity = createHash('sha256')
    .update(readFileSync(launcher!))
    .update(readFileSync(launcher!.replace(/\.exe$/iu, '.dll')))
    .digest('hex');
  const measuredAt = new Date().toISOString();
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    purpose: 'checks',
    mechanism: MECHANISM,
    launcherSha256: identity,
    profileName: `StarHelmChecks-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: hashFile(process.execPath) }],
    allowedRoots: [allowedRoot],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt,
  }, null, 2));
  return { root, configPath, audit, measuredAt, evidencePath: evidence };
}

function cleanupFixture(fixture: LaunchFixture): void {
  rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

test('checksLaunchPath is validated as an absolute, repo-external trusted snapshot', (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const inside = path.join(workspace.repoPath, 'launcher.json');
  writeFileSync(inside, '{}');
  rejectsWith(
    openInstance(workspace, {
      config: baseConfig(workspace, {
        checksLaunchPath: {
          mechanism: MECHANISM,
          launcherPath: process.execPath,
          configPath: inside,
        },
      }),
    }),
    'CONFIG_INVALID',
  );
  rejectsWith(
    openInstance(workspace, {
      config: baseConfig(workspace, {
        checksLaunchPath: {
          mechanism: 'some-other-mechanism',
          launcherPath: process.execPath,
          configPath: path.join(workspace.root, 'launcher.json'),
        },
      } as unknown as Parameters<typeof baseConfig>[1]),
    }),
    'CONFIG_INVALID',
  );
});

test('a real required check runs through the verified launch path and binds its evidence', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    checks: [{
      id: 'unit', title: 'real node check', command: process.execPath,
      args: ['-e', 'process.stdout.write("check-ok")'], cwd: '.', required: true, timeoutMs: 60_000,
    }],
  });
  const fixture = makeLaunchFixture(workspace.root);
  t.after(() => { workspace.cleanup(); cleanupFixture(fixture); });

  const instance = await openWithLaunchPath(workspace, fixture);
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'ready_for_review', `failure=${JSON.stringify(finished.failure)}`);
  assert.equal(finished.outcome, 'passed');

  const report = workspace.readReportJson(finished) as { checks: Array<Record<string, unknown>> };
  const [view] = report.checks;
  assert.ok(view, 'the report carries the formal check evidence');
  assert.equal(view.exitCode, 0);
  assert.equal(view.status, 'passed');
  assert.equal(view.timedOut, false);
  assert.equal(typeof view.durationMs, 'number');
  const logPath = view.logPath as string;
  assert.ok(logPath && existsSync(logPath), 'a readable log was saved');
  const logContent = readFileSync(logPath, 'utf8');
  assert.match(logContent, /check-ok/u, 'the log contains the real check output');
  assert.equal(view.logSha256, createHash('sha256').update(logContent).digest('hex'), 'the persisted hash matches the log bytes');

  // The check ran as a real isolated launch bound to this task.
  const [proof] = readLaunchEvidence([fixture.audit]);
  assert.equal(proof.status, 'confirmed', proof.reason);
  assert.equal(proof.host?.taskId, approved.id);
  assert.equal(proof.receipt?.disposition, 'exited');
  assert.equal(proof.receipt?.exitCode, 0);
  assert.equal(proof.receipt?.activeProcesses, 0);
});

test('a real required check failure is failed / CHECK_FAILED and preserves the scene', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    checks: [{
      id: 'unit', title: 'failing real check', command: process.execPath,
      args: ['-e', 'process.exit(1)'], cwd: '.', required: true, timeoutMs: 60_000,
    }],
  });
  const fixture = makeLaunchFixture(workspace.root);
  t.after(() => { workspace.cleanup(); cleanupFixture(fixture); });

  const instance = await openWithLaunchPath(workspace, fixture);
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'failed', `failure=${JSON.stringify(finished.failure)}`);
  assert.equal(finished.outcome, 'failed');
  assert.equal(finished.failure?.code, 'CHECK_FAILED');
  assert.ok(existsSync(approved.worktreePath), 'the worktree and its changes stay in place');

  const report = workspace.readReportJson(finished) as { checks: Array<Record<string, unknown>> };
  assert.equal(report.checks[0]?.exitCode, 1);
  assert.equal(report.checks[0]?.status, 'failed');
  assert.ok(report.checks[0]?.logSha256, 'the failing run still saves its log evidence');

  const [proof] = readLaunchEvidence([fixture.audit]);
  assert.equal(proof.status, 'confirmed', proof.reason);
  assert.equal(proof.receipt?.exitCode, 1);
});

test('a check that runs out of time records a timeout, not a cancellation', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    checks: [{
      id: 'unit', title: 'slow real check', command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000)'], cwd: '.', required: true, timeoutMs: 3_000,
    }],
  });
  const fixture = makeLaunchFixture(workspace.root);
  t.after(() => { workspace.cleanup(); cleanupFixture(fixture); });

  const instance = await openWithLaunchPath(workspace, fixture);
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'failed', `failure=${JSON.stringify(finished.failure)}`);
  assert.equal(finished.failure?.code, 'CHECK_FAILED');

  const report = workspace.readReportJson(finished) as { checks: Array<Record<string, unknown>> };
  const [view] = report.checks;
  assert.equal(view?.status, 'timed_out', 'the formal check ran out of time');
  assert.equal(view?.timedOut, true);

  // The stop request carried its reason, so the bound receipt says the launcher
  // was stopped because the check timed out — not because a human cancelled it.
  const [proof] = readLaunchEvidence([fixture.audit]);
  assert.equal(proof.status, 'confirmed', proof.reason);
  assert.equal(proof.receipt?.disposition, 'timeout');
  assert.equal(proof.receipt?.exitCode, 123);
  assert.equal(proof.receipt?.activeProcesses, 0);
  assert.ok(existsSync(approved.worktreePath), 'the timed-out run preserves the scene');
});

test('an ESM check runs through the verified launch path', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    files: {
      'README.md': '# demo repository\n',
      'src/app.ts': 'export const value = 1;\n',
      'check.mjs': [
        "import { readFileSync } from 'node:fs';",
        "const text = readFileSync(new URL('./README.md', import.meta.url), 'utf8');",
        "process.stdout.write('esm-ok ' + text.trim() + '\\n');",
      ].join('\n'),
    },
    checks: [{
      id: 'unit', title: 'real ESM check', command: process.execPath,
      args: ['--preserve-symlinks-main', './check.mjs'], cwd: '.', required: true, timeoutMs: 60_000,
    }],
  });
  const fixture = makeLaunchFixture(workspace.root);
  t.after(() => { workspace.cleanup(); cleanupFixture(fixture); });

  const instance = await openWithLaunchPath(workspace, fixture);
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'ready_for_review', `failure=${JSON.stringify(finished.failure)}`);

  const report = workspace.readReportJson(finished) as { checks: Array<Record<string, unknown>> };
  const [view] = report.checks;
  assert.equal(view?.status, 'passed');
  assert.equal(view?.exitCode, 0);
  assert.match(readFileSync(view?.logPath as string, 'utf8'), /esm-ok # demo repository/u);

  const [proof] = readLaunchEvidence([fixture.audit]);
  assert.equal(proof.status, 'confirmed', proof.reason);
  assert.equal(proof.receipt?.disposition, 'exited');
});

test('a nested test runner never becomes a silent pass inside the boundary', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  // The supported toolchain scope (Issue #4) is a directly launched, allowlisted
  // executable. `node --test` starts its own supervised children and, measured on
  // this host, never finishes inside the AppContainer. This test does not demand
  // that it fail for ever: it demands that the two possible outcomes stay honest.
  // Either the shape still cannot run - then the task must end failed with a
  // timed-out check and a bound timeout receipt - or a later build made it work,
  // and then it must be a real pass with exit code 0 and the runner's own output.
  // What it must never be is a success state without that evidence.
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    files: {
      'README.md': '# demo repository\n',
      'src/app.ts': 'export const value = 1;\n',
      'unit.cjs': [
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "test('unit', () => { assert.equal(1, 1); });",
      ].join('\n'),
    },
    checks: [{
      id: 'unit', title: 'nested node test runner', command: process.execPath,
      args: ['--preserve-symlinks-main', '--test', './unit.cjs'], cwd: '.', required: true, timeoutMs: 10_000,
    }],
  });
  const fixture = makeLaunchFixture(workspace.root);
  t.after(() => { workspace.cleanup(); cleanupFixture(fixture); });

  const instance = await openWithLaunchPath(workspace, fixture);
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);

  const report = workspace.readReportJson(finished) as { checks: Array<Record<string, unknown>> };
  const [view] = report.checks;
  const logPath = view?.logPath as string;
  const logContent = logPath && existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';

  if (finished.status === 'ready_for_review') {
    // The runner completed: it has to be a genuine pass, not an empty success.
    assert.equal(view?.status, 'passed');
    assert.equal(view?.exitCode, 0);
    assert.match(logContent, /# tests/u, 'a real runner pass prints its own report');
  } else {
    assert.equal(finished.status, 'failed', `failure=${JSON.stringify(finished.failure)}`);
    assert.equal(finished.failure?.code, 'CHECK_FAILED');
    assert.equal(view?.status, 'timed_out', 'the nested runner did not complete inside the boundary');
    assert.equal(view?.timedOut, true);
  }

  // In both outcomes the launch itself is a confirmed, bound exit. When it timed
  // out, the receipt must say so: a timeout, not an operator cancellation.
  const [proof] = readLaunchEvidence([fixture.audit]);
  assert.equal(proof.status, 'confirmed', proof.reason);
  assert.equal(proof.receipt?.activeProcesses, 0);
  assert.ok(
    proof.receipt?.disposition === 'exited' || proof.receipt?.disposition === 'timeout',
    `unexpected disposition ${String(proof.receipt?.disposition)}`,
  );
});

test('a command outside the launcher allowlist is refused before any process starts', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const workspace = createWorkspace({
    tempRoot: process.env.STARHELM_LAUNCHER_TEST_ROOT ?? undefined,
    checks: [{
      id: 'unit', title: 'non-allowlisted toolchain', command: 'C:\\Windows\\System32\\where.exe',
      args: ['node.exe'], cwd: '.', required: true, timeoutMs: 60_000,
    }],
  });
  const fixture = makeLaunchFixture(workspace.root);
  t.after(() => { workspace.cleanup(); cleanupFixture(fixture); });

  const instance = await openWithLaunchPath(workspace, fixture);
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'PERMISSION_UNVERIFIED');
  assert.ok(existsSync(approved.worktreePath), 'an unverified run preserves the scene');

  // The refusal happened in the host preflight: no launcher ran, no receipt exists.
  assert.equal(readLaunchEvidence([fixture.audit]).length, 0, 'no launch record was created');
});
