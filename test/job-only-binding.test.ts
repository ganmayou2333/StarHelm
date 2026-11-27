import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { baseConfig, createWorkspace, openInstance, rejectsWith } from './helpers.js';
import { loadWindowsLauncherEnforcement } from '../src/windows-launcher.js';

// Issue #5 job-only regressions: "job-only" confines the process tree and hands
// the payload its own sandbox, so it must never stand in for the checks
// mechanism — not in configuration, not in an install, not in the launcher, and
// not bound behind a different declared mechanism.

const launcher = process.env.STARHELM_LAUNCHER_EXE;
const testRoot = process.env.STARHELM_LAUNCHER_TEST_ROOT ?? tmpdir();

test('the checks launch path refuses the delegated sandbox mechanism', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const configPath = path.join(workspace.root, 'launcher.json');
  writeFileSync(configPath, '{}');
  await rejectsWith(
    openInstance(workspace, {
      config: baseConfig(workspace, {
        checksLaunchPath: {
          mechanism: 'windows-job-object-delegated-sandbox',
          launcherPath: process.execPath,
          configPath,
        },
      } as unknown as Parameters<typeof baseConfig>[1]),
    }),
    'CONFIG_INVALID',
  );
});

test('a declared mechanism that differs from the verified launcher is refused', { skip: !launcher }, async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const configPath = path.join(workspace.root, 'launcher.json');
  const audit = path.join(workspace.root, 'audit');
  mkdirSync(audit, { recursive: true });
  const evidence = path.join(workspace.root, 'evidence.txt');
  writeFileSync(evidence, 'windows-appcontainer-token\njob-only binding regression evidence file.\n');
  const identity = createHash('sha256')
    .update(readFileSync(launcher!))
    .update(readFileSync(launcher!.replace(/\.exe$/iu, '.dll')))
    .digest('hex');
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    purpose: 'checks',
    mechanism: 'windows-appcontainer-token',
    launcherSha256: identity,
    profileName: `StarHelmJobOnlyMismatch-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex') }],
    allowedRoots: [workspace.root],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt: new Date().toISOString(),
  }, null, 2));
  await rejectsWith(
    loadWindowsLauncherEnforcement({
      launcherPath: launcher!,
      configPath,
      purpose: 'checks',
      declaredMechanism: 'windows-job-object-delegated-sandbox',
    }),
    'PERMISSION_UNVERIFIED',
  );
});

test('the installer refuses to install job-only as the checks purpose', { skip: !launcher, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(path.join(testRoot, 'starhelm-job-only-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true, retryDelay: 200, maxRetries: 5 }));
  const audit = path.join(root, 'audit');
  const allowed = path.join(root, 'work');
  const configDir = path.join(root, 'config');
  for (const dir of [audit, allowed, configDir]) mkdirSync(dir, { recursive: true });
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, 'windows-appcontainer-token\ninstaller refusal regression evidence file.\n');
  const installRoot = path.join(root, 'install');
  const script = path.resolve('scripts/install-windows-launcher.ps1');
  let failed = false;
  try {
    execFileSync('pwsh', [
      '-NoProfile', '-File', script,
      '-ConfigPath', path.join(configDir, 'launcher.json'),
      '-InstallRoot', installRoot,
      '-Version', 'v-job-only-refused',
      '-AuditDir', audit,
      '-EvidencePath', evidence,
      '-AllowedRoot', allowed,
      '-Executable', process.execPath,
      '-Purpose', 'checks',
      '-TokenMode', 'job-only',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    failed = true;
    assert.match(String((error as { stderr?: string }).stderr ?? (error as Error).message), /job-only token mode is not allowed for the checks purpose/u);
  }
  assert.ok(failed, 'the installer accepted job-only for the checks purpose');
  assert.ok(!existsSync(path.join(installRoot, 'v-job-only-refused')), 'a refused install created a version directory');
});

test('the launcher itself refuses a job-only checks config', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(path.join(testRoot, 'starhelm-job-only-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true, retryDelay: 200, maxRetries: 5 }));
  const audit = path.join(root, 'audit');
  const allowed = path.join(root, 'work');
  for (const dir of [audit, allowed]) mkdirSync(dir, { recursive: true });
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, 'windows-job-object-delegated-sandbox\nlauncher refusal regression evidence file.\n');
  const identity = createHash('sha256')
    .update(readFileSync(launcher!))
    .update(readFileSync(launcher!.replace(/\.exe$/iu, '.dll')))
    .digest('hex');
  const configPath = path.join(root, 'launcher.json');
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    purpose: 'checks',
    mechanism: 'windows-job-object-delegated-sandbox',
    launcherSha256: identity,
    profileName: `StarHelmJobOnlyVerify-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex') }],
    allowedRoots: [allowed],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt: new Date().toISOString(),
    tokenMode: 'job-only',
  }, null, 2));
  let stdout = '';
  try {
    stdout = execFileSync(launcher!, ['verify', '--config', configPath], { encoding: 'utf8', windowsHide: true });
  } catch (error) {
    // A refused verify exits non-zero and writes the JSON verdict to stderr.
    stdout = String((error as { stdout?: string }).stdout ?? '') || String((error as { stderr?: string }).stderr ?? '');
  }
  const result = JSON.parse(stdout) as { trusted: boolean; reasons: string[] };
  assert.equal(result.trusted, false);
  assert.ok(result.reasons.includes('config:token-mode-for-checks-purpose'),
    `expected the job-only checks refusal, got ${result.reasons.join(', ')}`);
});
