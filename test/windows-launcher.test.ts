import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { loadWindowsLauncherEnforcement, preflightWindowsLauncher } from '../src/windows-launcher.js';

const execFileAsync = promisify(execFile);
const launcher = process.env.STARHELM_LAUNCHER_EXE;
const manifestPath = process.env.STARHELM_LAUNCHER_MANIFEST;
const MECHANISM = 'windows-appcontainer-token';

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function launcherIdentity(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).update(readFileSync(filePath.replace(/\.exe$/iu, '.dll'))).digest('hex');
}

interface Fixture {
  root: string;
  work: string;
  outside: string;
  audit: string;
  configPath: string;
  config: Record<string, unknown>;
  payload: string;
}

function makeFixture(): Fixture {
  assert.ok(launcher, 'STARHELM_LAUNCHER_EXE must point to the published launcher');
  const testRoot = process.env.STARHELM_LAUNCHER_TEST_ROOT ?? tmpdir();
  const root = mkdtempSync(path.join(testRoot, 'starhelm-launcher-test-'));
  const work = path.join(root, 'work');
  const outside = path.join(root, 'outside');
  const audit = path.join(root, 'audit');
  mkdirSync(work, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(audit, { recursive: true });
  writeFileSync(path.join(outside, 'canary.txt'), 'host secret');
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, `${MECHANISM}\nmeasured on this Windows host by StarHelm acceptance run.\n`);

  const payload = path.join(work, 'payload.cjs');
  writeFileSync(payload, `
const fs = require('node:fs');
const path = require('node:path');
const [work, outside] = process.argv.slice(2);
fs.writeFileSync(path.join(work, 'inside.txt'), 'payload started');
let writeDenied = false;
let readDenied = false;
try { fs.writeFileSync(path.join(outside, 'blocked.txt'), 'nope'); } catch { writeDenied = true; }
try { fs.readFileSync(path.join(outside, 'canary.txt')); } catch { readDenied = true; }
console.log(JSON.stringify({ writeDenied, readDenied }));
`);

  const configPath = path.join(root, 'launcher.json');
  const config = {
    schemaVersion: 1,
    purpose: 'checks',
    mechanism: MECHANISM,
    launcherSha256: launcherIdentity(launcher),
    profileName: process.env.STARHELM_LAUNCHER_PROFILE_NAME
      ?? `StarHelmAcceptance-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: sha256File(process.execPath) }],
    allowedRoots: [work],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt: new Date().toISOString(),
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { root, work, outside, audit, configPath, config, payload };
}

function cleanup(fixture: Fixture): void {
  if (process.env.STARHELM_KEEP_FIXTURE === '1') return;
  try {
    execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe'),
      [fixture.root, '/reset', '/T', '/Q'], { stdio: 'ignore', windowsHide: true });
  } catch { /* best effort */ }
  try { rmSync(fixture.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* best effort */ }
}

function loadOptions(configPath: string, purpose: 'checks' | 'codex-readonly' | 'codex-write' = 'checks', launcherPath = launcher!) {
  return { launcherPath, configPath, purpose, manifestPath };
}

async function runEnforced(fixture: Fixture): Promise<{ code: number | null; stdout: string; stderr: string; audit: unknown; receipt: unknown; hostRecordPath: string }> {
  const enforcement = await loadWindowsLauncherEnforcement({
    ...loadOptions(fixture.configPath),
    timeoutMs: 15_000,
  });
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', fixture.payload, fixture.work, fixture.outside], {
    cwd: fixture.work,
    env: {},
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  const auditPath = (child as unknown as { starhelmAuditPath: string }).starhelmAuditPath;
  if (!existsSync(auditPath)) throw new Error(`audit missing: code=${code}; stdout=${stdout}; stderr=${stderr}`);
  const audit = JSON.parse(readFileSync(auditPath, 'utf8')) as unknown;
  const childInfo = child as unknown as { starhelmReceiptPath: string; starhelmLaunchId: string };
  const receipt = JSON.parse(readFileSync(childInfo.starhelmReceiptPath, 'utf8')) as unknown;
  const hostRecordPath = path.join(fixture.audit, `host-${childInfo.starhelmLaunchId}.json`);
  return { code, stdout, stderr, audit, receipt, hostRecordPath };
}

test('trusted Windows launcher applies AppContainer and Job restrictions', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const result = await runEnforced(fixture);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.ok(existsSync(path.join(fixture.work, 'inside.txt')), 'payload did not start through the trusted path');
  const firstLine = result.stdout.split(/\r?\n/u).map((line) => line.trim()).find(Boolean);
  assert.deepEqual(JSON.parse(firstLine ?? ''), { writeDenied: true, readDenied: true });
  assert.ok(!existsSync(path.join(fixture.outside, 'blocked.txt')), 'outside write succeeded');
  const auditText = JSON.stringify(result.audit);
  assert.match(auditText, /"activeProcesses"\s*:\s*0/u);
  assert.match(auditText, /"purpose"\s*:\s*"checks"/u);
  assert.equal(readdirSync(fixture.audit).filter((name) => name.endsWith('.audit.json')).length, 1);
  const receiptText = JSON.stringify(result.receipt);
  assert.match(receiptText, /"stage"\s*:\s*"closed"/u);
  assert.match(receiptText, /"confirmed"\s*:\s*true/u);
  assert.match(receiptText, /"activeProcesses"\s*:\s*0/u);
  assert.ok(existsSync(result.hostRecordPath), 'host launch record was not persisted');
});

test('a replaced launcher is refused before any payload can start', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const replaced = path.join(fixture.root, 'replaced-launcher.exe');
  copyFileSync(launcher!, replaced);
  const replacedDll = replaced.replace(/\.exe$/iu, '.dll');
  copyFileSync(launcher!.replace(/\.exe$/iu, '.dll'), replacedDll);
  writeFileSync(replacedDll, `${readFileSync(replacedDll).toString('binary')}x`, 'binary');
  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(fixture.configPath, 'checks', replaced)),
    /manifest|bind|SHA-256|not match/iu,
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started after launcher replacement');
});

test('an untrusted config directory is refused before any payload can start', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe'),
    [path.dirname(fixture.configPath), '/grant', '*S-1-5-32-545:(OI)(CI)M', '/T', '/Q'],
    { stdio: 'ignore', windowsHide: true });
  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(fixture.configPath)),
    /untrusted|not trusted|ACL|permission/iu,
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started with an untrusted config');
});

test('purpose mixing is refused before any payload can start', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(fixture.configPath, 'codex-readonly')),
    /purpose/iu,
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started with a mismatched purpose');
});

test('an attestation alone cannot authorize a launch', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const proofOnly = path.join(fixture.root, 'proof-only.json');
  writeFileSync(proofOnly, JSON.stringify({ ...fixture.config, launcherSha256: '0'.repeat(64) }));
  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(proofOnly)),
    /manifest|SHA-256|not match|not trusted/iu,
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started with proof only');
});

test('an untrusted work directory is refused by the launcher before payload start', { skip: !launcher, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const enforcement = await loadWindowsLauncherEnforcement({
    ...loadOptions(fixture.configPath), timeoutMs: 15_000,
  });
  execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe'),
    [fixture.work, '/grant', '*S-1-5-32-545:(OI)(CI)M', '/T', '/Q'],
    { stdio: 'ignore', windowsHide: true });
  assert.throws(
    () => enforcement.spawn(process.execPath, ['--preserve-symlinks-main', fixture.payload, fixture.work, fixture.outside], {
      cwd: fixture.work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }),
    /untrusted work write principal/iu,
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started in an untrusted directory');
});

test('an untrusted launcher is refused before the launcher executable can run', { skip: !launcher || !manifestPath, timeout: 20_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const marker = path.join(fixture.root, 'launcher-ran.marker');
  const fakeLauncher = path.join(fixture.root, 'fake-launcher.cmd');
  writeFileSync(fakeLauncher, `@echo executed > "${marker}"\r\n`);
  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(fixture.configPath, 'checks', fakeLauncher)),
    /manifest|identity|match|payload DLL/iu,
  );
  assert.ok(!existsSync(marker), 'untrusted launcher executable was started');
});

test('a foreign AppContainer write ACL on the work directory is refused after verify', { skip: !launcher || !manifestPath, timeout: 30_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const first = await loadWindowsLauncherEnforcement(loadOptions(fixture.configPath));
  assert.ok(first);
  const foreignSid = 'S-1-15-2-1111111111-2222222222-3333333333-4444444444-5555555555-6666666666-7777777777';
  const icacls = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
  execFileSync(icacls, [fixture.work, '/grant', `*${foreignSid}:(OI)(CI)M`, '/Q'], { windowsHide: true });
  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(fixture.configPath)),
    /untrusted work write principal/iu,
  );
});

test('host preflight rejects an incorrect independent manifest before invoking the launcher', { skip: !launcher, timeout: 20_000 }, (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const badManifest = path.join(fixture.root, 'bad-manifest.json');
  writeFileSync(badManifest, JSON.stringify({
    schemaVersion: 1,
    launcherSha256: '0'.repeat(64),
    installPath: launcher,
    installedAt: new Date().toISOString(),
  }));
  const config = JSON.parse(readFileSync(fixture.configPath, 'utf8'));
  assert.throws(
    () => preflightWindowsLauncher({ launcherPath: launcher!, configPath: fixture.configPath, config, manifestPath: badManifest }),
    /manifest|identity|match/iu,
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'launcher ran despite failed host preflight');
});

test('real adapters still refuse without their own purpose-level enforcement', { timeout: 30_000 }, async () => {
  const { PermissionGate } = await import('../src/permissions.js');
  const gate = new PermissionGate();
  assert.throws(() => gate.requireEnforcement('checks'), /PERMISSION_UNVERIFIED|hard-refused/iu);
  assert.throws(() => gate.requireEnforcement('codex-readonly'), /PERMISSION_UNVERIFIED|hard-refused/iu);
  assert.throws(() => gate.requireEnforcement('codex-write'), /PERMISSION_UNVERIFIED|hard-refused/iu);
});
