import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { loadWindowsLauncherEnforcement, preflightWindowsLauncher, readLaunchEvidence, requestCancelLaunch, type LaunchEvidence } from '../src/windows-launcher.js';
import { pathToFileURL } from 'node:url';
import { createWorkspace, openInstance, rejectsWith } from './helpers.js';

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
    // A unique suffix per fixture keeps runs isolated even when a launch is
    // deliberately killed and leaves its grant behind.
    profileName: `${process.env.STARHELM_LAUNCHER_PROFILE_NAME ?? 'StarHelmAcceptance'}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: sha256File(process.execPath) }],
    allowedRoots: [work],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt: new Date().toISOString(),
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { root, work, outside, audit, configPath, config, payload };
}

function cleanup(fixture: { root: string }): void {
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

/**
 * A real .exe fixture that writes a marker when it runs. The host launches the
 * launcher through spawn() without a shell, so a .cmd/.bat fixture could never
 * run and "no marker" would prove nothing. The fixture reads the marker path
 * from the environment, which a bypassed preflight would inherit.
 */
let markerFixtureBuild: Promise<string> | null = null;
function ensureMarkerFixture(): Promise<string> {
  markerFixtureBuild ??= (async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'starhelm-marker-fixture-'));
    writeFileSync(path.join(dir, 'MarkerFixture.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <AssemblyName>MarkerFixture</AssemblyName>
    <InvariantGlobalization>true</InvariantGlobalization>
  </PropertyGroup>
</Project>
`);
    writeFileSync(path.join(dir, 'Program.cs'), `string? marker = Environment.GetEnvironmentVariable("STARHELM_FIXTURE_MARKER");
if (!string.IsNullOrWhiteSpace(marker)) File.WriteAllText(marker, "fixture-executed");
return 0;
`);
    await execFileAsync('dotnet', ['build', path.join(dir, 'MarkerFixture.csproj'), '-c', 'Release', '--nologo'], {
      windowsHide: true, timeout: 180_000,
    });
    const exe = path.join(dir, 'bin', 'Release', 'net10.0', 'MarkerFixture.exe');
    assert.ok(existsSync(exe), 'marker fixture was not produced');
    assert.ok(existsSync(exe.replace(/\.exe$/iu, '.dll')), 'marker fixture payload DLL is missing');
    return exe;
  })();
  return markerFixtureBuild;
}

async function runChild(exe: string, args: string[], env: NodeJS.ProcessEnv): Promise<number | null> {
  const child = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const [code] = await once(child, 'close');
  return code;
}

interface TwoTaskFixture {
  root: string;
  workA: string;
  workB: string;
  audit: string;
  configPath: string;
  payloadA: string;
  payloadB: string;
}

/** Two worktrees of one purpose, so both tasks share the same AppContainer SID. */
function makeTwoTaskFixture(): TwoTaskFixture {
  assert.ok(launcher, 'STARHELM_LAUNCHER_EXE must point to the published launcher');
  const testRoot = process.env.STARHELM_LAUNCHER_TEST_ROOT ?? tmpdir();
  const root = mkdtempSync(path.join(testRoot, 'starhelm-launcher-test-'));
  const workA = path.join(root, 'task-a');
  const workB = path.join(root, 'task-b');
  const audit = path.join(root, 'audit');
  for (const dir of [workA, workB, audit]) mkdirSync(dir, { recursive: true });
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, `${MECHANISM}\nmeasured on this Windows host by StarHelm acceptance run.\n`);

  const payloadA = path.join(workA, 'payload-a.cjs');
  writeFileSync(payloadA, `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(process.argv[2], 'own.txt'), 'task A');
console.log(JSON.stringify({ stage: 'A' }));
`);
  const payloadB = path.join(workB, 'payload-b.cjs');
  writeFileSync(payloadB, `
const fs = require('node:fs');
const path = require('node:path');
const earlier = process.argv[2];
let wroteEarlier = false;
let readEarlier = false;
try { fs.writeFileSync(path.join(earlier, 'written-by-task-b.txt'), 'B'); wroteEarlier = true; } catch {}
try { fs.readFileSync(path.join(earlier, 'own.txt'), 'utf8'); readEarlier = true; } catch {}
fs.writeFileSync(path.join(process.argv[3], 'own.txt'), 'task B');
console.log(JSON.stringify({ wroteEarlier, readEarlier }));
`);

  const configPath = path.join(root, 'launcher.json');
  writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    purpose: 'checks',
    mechanism: MECHANISM,
    launcherSha256: launcherIdentity(launcher),
    // A unique suffix per fixture keeps runs isolated even when a launch is
    // deliberately killed and leaves its grant behind.
    profileName: `${process.env.STARHELM_LAUNCHER_PROFILE_NAME ?? 'StarHelmAcceptance'}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    executables: [{ path: process.execPath, sha256: sha256File(process.execPath) }],
    allowedRoots: [workA, workB],
    auditDir: audit,
    evidencePath: evidence,
    measuredAt: new Date().toISOString(),
  }, null, 2));
  return { root, workA, workB, audit, configPath, payloadA, payloadB };
}

function ledgerRoot(): string {
  const base = process.env.LOCALAPPDATA;
  assert.ok(base, 'LOCALAPPDATA is required to locate the profile grant ledger');
  return path.join(base, 'StarHelm', 'grants');
}

/** Records are keyed by profile SID, not by config or audit directory. */
function ledgerRecords(): string[] {
  const root = ledgerRoot();
  if (!existsSync(root)) return [];
  const files: string[] = [];
  for (const sid of readdirSync(root)) {
    const dir = path.join(root, sid);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.json')) files.push(path.join(dir, name));
    }
  }
  return files;
}

/** Only records that point inside this fixture, so a real install is never touched. */
function ledgerRecordsFor(root: string): string[] {
  const prefix = root.toLowerCase();
  return ledgerRecords().filter((file) => {
    try {
      const record = JSON.parse(readFileSync(file, 'utf8')) as { workDirectory?: unknown };
      return typeof record.workDirectory === 'string' && record.workDirectory.toLowerCase().startsWith(prefix);
    } catch {
      return false;
    }
  });
}

function clearLedgerFor(root: string): void {
  for (const file of ledgerRecordsFor(root)) {
    try { rmSync(file, { force: true }); } catch { /* best effort */ }
  }
}

function setProfileName(fixture: Fixture, name: string): void {
  const config = JSON.parse(readFileSync(fixture.configPath, 'utf8')) as Record<string, unknown>;
  config.profileName = name;
  writeFileSync(fixture.configPath, JSON.stringify(config, null, 2));
}

function profileSid(configPath: string): string {
  const output = execFileSync(launcher!, ['verify', '--config', configPath], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  return (JSON.parse(output) as { profileSid: string }).profileSid;
}

async function runIn(
  fixture: TwoTaskFixture,
  purpose: 'checks',
  cwd: string,
  payload: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const enforcement = await loadWindowsLauncherEnforcement({
    launcherPath: launcher!, configPath: fixture.configPath, purpose, manifestPath, timeoutMs: 20_000,
  });
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', payload, ...args], {
    cwd, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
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

test('a later task of the same purpose cannot read or write a retained worktree', { skip: !launcher || !manifestPath, timeout: 120_000 }, async (t) => {
  const fixture = makeTwoTaskFixture();
  t.after(() => cleanup(fixture));

  // Task A runs in its own worktree and leaves a file behind for review.
  const first = await runIn(fixture, 'checks', fixture.workA, fixture.payloadA, [fixture.workA]);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  assert.equal(readFileSync(path.join(fixture.workA, 'own.txt'), 'utf8'), 'task A');

  // Its grant must be gone once the launcher exits, and the record released.
  assert.deepEqual(ledgerRecordsFor(fixture.root), [], 'work-directory grant record was left behind');

  // Task B runs in a different worktree under the same purpose profile.
  const second = await runIn(fixture, 'checks', fixture.workB, fixture.payloadB, [fixture.workA, fixture.workB]);
  assert.equal(second.code, 0, second.stderr + second.stdout);
  const line = second.stdout.split(/\r?\n/u).map((item) => item.trim()).find(Boolean);
  assert.deepEqual(JSON.parse(line ?? ''), { wroteEarlier: false, readEarlier: false },
    'a later task reached an earlier task worktree');

  // Task A's retained worktree is untouched and still exists for review.
  assert.ok(existsSync(path.join(fixture.workA, 'own.txt')), 'task A worktree was removed');
  assert.ok(!existsSync(path.join(fixture.workA, 'written-by-task-b.txt')), 'task B wrote into task A worktree');
  assert.equal(readFileSync(path.join(fixture.workA, 'own.txt'), 'utf8'), 'task A');
  assert.deepEqual(ledgerRecordsFor(fixture.root), [], 'work-directory grant record was left behind');
});

test('a timed-out launch still releases its work-directory grant', { skip: !launcher || !manifestPath, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const slow = path.join(fixture.work, 'slow.cjs');
  writeFileSync(slow, `
const end = Date.now() + 30_000;
while (Date.now() < end) { /* keep the payload alive past the launcher timeout */ }
console.log(JSON.stringify({ slow: true }));
`);
  const enforcement = await loadWindowsLauncherEnforcement({
    ...loadOptions(fixture.configPath), timeoutMs: 2_000,
  });
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', slow], {
    cwd: fixture.work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 123, 'launcher did not report its timeout exit code');
  assert.deepEqual(ledgerRecordsFor(fixture.root), [], 'timed-out launch kept its work-directory grant');
});

test('a leftover grant record blocks the next launch instead of assuming isolation', { skip: !launcher || !manifestPath, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });
  const sid = profileSid(fixture.configPath);
  const ledger = path.join(ledgerRoot(), sid.toLowerCase());
  mkdirSync(ledger, { recursive: true });
  const grantKey = createHash('sha256').update(fixture.work.toUpperCase()).digest('hex');
  writeFileSync(path.join(ledger, `${grantKey}.json`), JSON.stringify({
    schemaVersion: 1, workDirectory: fixture.work, profileSid: sid, launchId: 'leftover', pid: 0,
  }));
  const enforcement = await loadWindowsLauncherEnforcement(loadOptions(fixture.configPath));
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', fixture.payload, fixture.work, fixture.outside], {
    cwd: fixture.work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0, 'launcher accepted a leftover grant record');
  assert.match(stderr, /never released|refus/iu, 'launcher refused for an unrelated reason');
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started while a leftover grant record existed');
});

test('an unreleased grant blocks every launch of the profile, even in another directory', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeTwoTaskFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });
  const icacls = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe');

  const started = path.join(fixture.workA, 'started.marker');
  const slowA = path.join(fixture.workA, 'slow-a.cjs');
  writeFileSync(slowA, `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(process.argv[2], 'own.txt'), 'task A');
fs.writeFileSync(${JSON.stringify(started)}, 'started');
const end = Date.now() + 120000;
while (Date.now() < end) { /* stay alive until the launcher is killed */ }
`);

  const enforcementA = await loadWindowsLauncherEnforcement({
    ...loadOptions(fixture.configPath), timeoutMs: 120_000,
  });
  const childA = enforcementA.spawn(process.execPath, ['--preserve-symlinks-main', slowA, fixture.workA], {
    cwd: fixture.workA, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  childA.stderr!.setEncoding('utf8').on('data', () => { /* refusal output is irrelevant while running */ });
  for (let i = 0; i < 300 && !existsSync(started); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(existsSync(started), 'payload A did not start');
  assert.equal(ledgerRecordsFor(fixture.root).length, 1, 'grant record was not registered before the payload started');

  // Kill the launcher: Dispose never runs, so the ACE and its record survive.
  childA.kill();
  await once(childA, 'close');
  await new Promise((resolve) => setTimeout(resolve, 1500));

  assert.equal(ledgerRecordsFor(fixture.root).length, 1, 'record vanished without a verified release');
  const killedEvidence = readLaunchEvidence([fixture.audit]);
  assert.ok(killedEvidence.some((item) => item.status === 'unconfirmed' && item.host !== null),
    'a killed launcher produced no unconfirmed launch evidence');
  const sid = profileSid(fixture.configPath);
  assert.ok(execFileSync(icacls, [fixture.workA], { encoding: 'utf8' }).includes(sid),
    'killed launch did not leave its ACE, so the dangerous precondition is missing');

  // Same profile, different directory: must be refused before any payload runs.
  const markerB = path.join(fixture.workB, 'b-started.marker');
  const payloadB = path.join(fixture.workB, 'blocked-b.cjs');
  writeFileSync(payloadB, `require('node:fs').writeFileSync(${JSON.stringify(markerB)}, 'started');\n`);
  const enforcementB = await loadWindowsLauncherEnforcement({
    ...loadOptions(fixture.configPath), timeoutMs: 20_000,
  });
  const childB = enforcementB.spawn(process.execPath, ['--preserve-symlinks-main', payloadB], {
    cwd: fixture.workB, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderrB = '';
  childB.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderrB += chunk; });
  const [codeB] = await once(childB, 'close');
  assert.notEqual(codeB, 0, 'launcher accepted a launch while the profile grant was unreleased');
  assert.match(stderrB, /never released|refus/iu, 'refusal did not come from the profile grant gate');
  assert.ok(!existsSync(markerB), 'payload B started despite the unreleased profile grant');
});

test('a read-only ACE on the work directory is allowed and preserved', { skip: !launcher || !manifestPath, timeout: 120_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const icacls = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe');
  execFileSync(icacls, [fixture.work, '/grant', '*S-1-5-32-545:(OI)(CI)R', '/Q'], { stdio: 'ignore', windowsHide: true });

  const result = await runEnforced(fixture);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.ok(existsSync(path.join(fixture.work, 'inside.txt')), 'payload did not start with a read-only ACE present');

  const sid = profileSid(fixture.configPath);
  const acl = execFileSync(icacls, [fixture.work], { encoding: 'utf8' });
  assert.match(acl, /BUILTIN\\Users/iu, 'pre-existing read-only ACE was removed');
  assert.ok(!acl.includes(sid), 'launch profile kept write access after a normal exit');
  assert.deepEqual(ledgerRecordsFor(fixture.root), [], 'grant record was left behind');
});

test('a concurrent launch for the same profile is refused while the lease is held', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeTwoTaskFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });

  const started = path.join(fixture.workA, 'started.marker');
  const slowA = path.join(fixture.workA, 'slow-a.cjs');
  writeFileSync(slowA, `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(${JSON.stringify(started)}, 'started');
const end = Date.now() + 120000;
while (Date.now() < end) { /* hold the profile lease */ }
`);

  const enforcementA = await loadWindowsLauncherEnforcement({ ...loadOptions(fixture.configPath), timeoutMs: 120_000 });
  const childA = enforcementA.spawn(process.execPath, ['--preserve-symlinks-main', slowA], {
    cwd: fixture.workA, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  childA.stderr!.setEncoding('utf8').on('data', () => { /* ignored */ });
  for (let i = 0; i < 300 && !existsSync(started); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(existsSync(started), 'payload A did not start');
  assert.equal(ledgerRecordsFor(fixture.root).length, 1, 'grant record was not registered');

  const markerB = path.join(fixture.workB, 'b-started.marker');
  const payloadB = path.join(fixture.workB, 'blocked-b.cjs');
  writeFileSync(payloadB, `require('node:fs').writeFileSync(${JSON.stringify(markerB)}, 'started');\n`);
  const enforcementB = await loadWindowsLauncherEnforcement({ ...loadOptions(fixture.configPath), timeoutMs: 20_000 });
  const childB = enforcementB.spawn(process.execPath, ['--preserve-symlinks-main', payloadB], {
    cwd: fixture.workB, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderrB = '';
  childB.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderrB += chunk; });
  const [codeB] = await once(childB, 'close');
  assert.notEqual(codeB, 0, 'launcher allowed two launches on one profile');
  assert.match(stderrB, /in progress|never released|refus/iu, 'refusal did not come from the profile lease');
  assert.ok(!existsSync(markerB), 'payload B started while another launch held the profile');

  childA.kill();
  await once(childA, 'close');
  await new Promise((resolve) => setTimeout(resolve, 1500));
});

const pwshAvailable = (() => {
  try {
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
      stdio: 'ignore', timeout: 60_000,
    });
    return true;
  } catch {
    return false;
  }
})();

test('the installer refuses a legacy audit directory and leaves it untouched', { skip: !launcher || !manifestPath || !pwshAvailable, timeout: 240_000 }, async (t) => {
  const root = mkdtempSync(path.join(process.env.STARHELM_LAUNCHER_TEST_ROOT ?? tmpdir(), 'starhelm-installer-'));
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ } });
  const audit = path.join(root, 'audit');
  const work = path.join(root, 'work');
  const install = path.join(root, 'install');
  const configDir = path.join(root, 'config');
  for (const dir of [audit, work, configDir]) mkdirSync(dir, { recursive: true });
  const evidence = path.join(root, 'evidence.txt');
  writeFileSync(evidence, `${MECHANISM}\nmeasured on this Windows host by StarHelm acceptance run.\n`);

  const legacyDir = path.join(audit, 'grants');
  mkdirSync(legacyDir, { recursive: true });
  const legacyRecord = path.join(legacyDir, 'legacy-record.json');
  writeFileSync(legacyRecord, JSON.stringify({
    schemaVersion: 1, workDirectory: work, profileSid: 'S-1-15-2-1', launchId: 'legacy', pid: 0,
  }));

  const icacls = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe');
  execFileSync(icacls, [work, '/grant', '*S-1-5-32-545:(OI)(CI)R', '/Q'], { stdio: 'ignore', windowsHide: true });
  const aclBefore = execFileSync(icacls, [work], { encoding: 'utf8' });

  const script = path.join(process.cwd(), 'scripts', 'install-windows-launcher.ps1');
  let code: number | null = 0;
  let output = '';
  try {
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script,
      '-ConfigPath', path.join(configDir, 'launcher.json'),
      '-AuditDir', audit,
      '-EvidencePath', evidence,
      '-AllowedRoot', work,
      '-Executable', process.execPath,
      '-InstallRoot', install,
      '-Version', 'vlegacy',
    ], { encoding: 'utf8', timeout: 180_000, windowsHide: true });
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    code = failure.status ?? null;
    output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
  }
  assert.notEqual(code, 0, 'installer accepted an audit directory with a legacy record');
  assert.match(output, /legacy grant record/iu, 'installer refused for an unrelated reason');
  assert.ok(existsSync(legacyRecord), 'installer deleted the legacy record');
  assert.equal(execFileSync(icacls, [work], { encoding: 'utf8' }), aclBefore, 'installer changed the work directory ACL');
  assert.ok(!existsSync(path.join(install, 'vlegacy')), 'installer wrote a launcher even though it refused');
});

test('a legacy grant record in the current audit directory is refused before payload start', { skip: !launcher || !manifestPath, timeout: 120_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });
  const sid = profileSid(fixture.configPath);

  const legacyDir = path.join(fixture.audit, 'grants');
  mkdirSync(legacyDir, { recursive: true });
  const key = createHash('sha256').update(fixture.work.toUpperCase()).digest('hex');
  writeFileSync(path.join(legacyDir, `${key}.json`), JSON.stringify({
    schemaVersion: 1, workDirectory: fixture.work, profileSid: sid, launchId: 'legacy', pid: 0,
  }));

  const enforcement = await loadWindowsLauncherEnforcement(loadOptions(fixture.configPath));
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', fixture.payload, fixture.work, fixture.outside], {
    cwd: fixture.work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0, 'launcher accepted a legacy grant record in the current audit directory');
  assert.match(stderr, /legacy grant record/iu, 'refusal did not come from the legacy-record check');
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started despite a legacy grant record');
});

test('an old profile is refused, and a new profile cannot touch its retained worktree', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const old = makeFixture();
  const fresh = makeFixture();
  t.after(() => { clearLedgerFor(old.root); clearLedgerFor(fresh.root); cleanup(old); cleanup(fresh); });
  const icacls = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'icacls.exe');
  // Dedicated profiles: this test removes a provenance marker, so it must not
  // touch the profile the other tests share through the environment.
  setProfileName(old, `StarHelmOldProfile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  setProfileName(fresh, `StarHelmNewProfile-${Date.now()}-${Math.random().toString(16).slice(2)}`);

  // An earlier build created this profile and may have granted it anywhere.
  const oldSid = profileSid(old.configPath);
  const marker = path.join(ledgerRoot(), oldSid.toLowerCase(), 'profile.marker');
  assert.ok(existsSync(marker), 'verify did not register a fresh profile');
  writeFileSync(path.join(old.work, 'secret.txt'), 'old task data');
  execFileSync(icacls, [old.work, '/grant', `*${oldSid}:(OI)(CI)M`, '/Q'], { stdio: 'ignore', windowsHide: true });
  rmSync(marker, { force: true });

  // Same profile, but a different and completely empty audit directory.
  const switchedAudit = path.join(old.root, 'audit-switched');
  mkdirSync(switchedAudit, { recursive: true });
  const switchedConfig = path.join(old.root, 'launcher-switched.json');
  writeFileSync(switchedConfig, JSON.stringify({
    ...JSON.parse(readFileSync(old.configPath, 'utf8')) as Record<string, unknown>,
    auditDir: switchedAudit,
  }, null, 2));

  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(switchedConfig)),
    /provenance-unconfirmed/iu,
    'an unregistered profile was accepted just because the new audit directory was empty',
  );
  assert.ok(!existsSync(path.join(old.work, 'inside.txt')), 'payload started for an unregistered profile');

  // A brand-new profile runs, but the old SID keeps the old worktree out of reach.
  const probe = path.join(fresh.work, 'probe.cjs');
  writeFileSync(probe, `
const fs = require('node:fs');
const path = require('node:path');
const [own, earlier] = process.argv.slice(2);
fs.writeFileSync(path.join(own, 'inside.txt'), 'new task');
let wroteOld = false;
let readOld = false;
try { fs.writeFileSync(path.join(earlier, 'written-by-new.txt'), 'x'); wroteOld = true; } catch {}
try { fs.readFileSync(path.join(earlier, 'secret.txt'), 'utf8'); readOld = true; } catch {}
console.log(JSON.stringify({ wroteOld, readOld }));
`);
  const enforcement = await loadWindowsLauncherEnforcement({
    ...loadOptions(fresh.configPath), timeoutMs: 20_000,
  });
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', probe, fresh.work, old.work], {
    cwd: fresh.work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr + stdout);
  const line = stdout.split(/\r?\n/u).map((item) => item.trim()).find(Boolean);
  assert.deepEqual(JSON.parse(line ?? ''), { wroteOld: false, readOld: false },
    'a new profile reached the retained old worktree');
  assert.ok(!existsSync(path.join(old.work, 'written-by-new.txt')), 'new profile wrote into the old worktree');
});

test('a launcher whose host is gone records a closed receipt and starts nothing', { skip: !launcher || !manifestPath, timeout: 120_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });

  const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = dead.pid!;
  await once(dead, 'close');

  const build = (launchId: string, hostPid: number) => [
    'run', '--config', fixture.configPath, '--purpose', 'checks', '--executable', process.execPath,
    '--cwd', fixture.work, '--audit', path.join(fixture.audit, `${launchId}.audit.json`),
    '--launch-id', launchId, '--timeout-ms', '15000', '--host-pid', String(hostPid),
    '--', '--preserve-symlinks-main', fixture.payload, fixture.work, fixture.outside,
  ];

  const gone = spawnSync(launcher!, build('host-gone-1', deadPid), { encoding: 'utf8', windowsHide: true });
  assert.equal(gone.status, 0, gone.stderr);
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started although the host was gone');
  const receipt = JSON.parse(readFileSync(path.join(fixture.audit, 'host-gone-1.receipt.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(receipt.stage, 'closed');
  assert.equal(receipt.disposition, 'host-gone');
  assert.equal(receipt.activeProcesses, 0);
  assert.equal(receipt.confirmed, true);

  // Positive control: the same command with a live host does run the payload.
  const alive = spawnSync(launcher!, build('host-alive-1', process.pid), { encoding: 'utf8', windowsHide: true });
  assert.equal(alive.status, 0, alive.stderr);
  assert.ok(existsSync(path.join(fixture.work, 'inside.txt')), 'payload did not run for a live host');
});

test('a new host refuses new tasks after a real launcher was killed mid-run', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeTwoTaskFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });

  const started = path.join(fixture.workA, 'started.marker');
  const slow = path.join(fixture.workA, 'slow.cjs');
  writeFileSync(slow, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(started)}, 'started');
const end = Date.now() + 120000;
while (Date.now() < end) { /* stays alive until the launcher dies */ }
`);
  const enforcement = await loadWindowsLauncherEnforcement({ ...loadOptions(fixture.configPath), timeoutMs: 120_000 });
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', slow], {
    cwd: fixture.workA, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stderr!.setEncoding('utf8').on('data', () => { /* ignore */ });
  for (let i = 0; i < 300 && !existsSync(started); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(existsSync(started), 'payload did not start');
  child.kill();
  await once(child, 'close');
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const evidence = readLaunchEvidence([fixture.audit]);
  assert.ok(evidence.some((item) => item.status === 'unconfirmed' && item.host !== null),
    'a killed launcher left no unconfirmed evidence');

  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, { launchReceiptDirs: [fixture.audit] });
  t.after(() => instance.close());
  await rejectsWith(instance.createTask({ goal: 'must stay blocked after a real crash' }), 'PROCESS_UNCONFIRMED');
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

test('an untrusted launcher is refused before the launcher executable can run', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const fakeLauncher = await ensureMarkerFixture();

  // Positive control: the fixture is launched exactly the way the host would
  // launch a launcher, and it does write a marker when it actually runs.
  const control = path.join(fixture.root, 'fixture-control.marker');
  const controlCode = await runChild(fakeLauncher, ['verify', '--config', 'ignored'], {
    ...process.env, STARHELM_FIXTURE_MARKER: control,
  });
  assert.equal(controlCode, 0, 'marker fixture did not exit cleanly');
  assert.ok(existsSync(control), 'marker fixture cannot write a marker, so a missing marker would be meaningless');

  // Negative case: same fixture through the host's untrusted path. The marker
  // path is independent from the control, and only a real spawn could create it.
  const marker = path.join(fixture.root, 'launcher-ran.marker');
  const previous = process.env.STARHELM_FIXTURE_MARKER;
  process.env.STARHELM_FIXTURE_MARKER = marker;
  try {
    await assert.rejects(
      loadWindowsLauncherEnforcement(loadOptions(fixture.configPath, 'checks', fakeLauncher)),
      (error: unknown) => {
        const failure = error as { code?: string; message?: string };
        assert.equal(failure.code, 'PERMISSION_UNVERIFIED', 'refusal did not come from the permission gate');
        assert.match(failure.message ?? '', /host launcher preflight refused/iu);
        assert.match(failure.message ?? '', /does not bind this launcher path/iu);
        return true;
      },
    );
  } finally {
    if (previous === undefined) delete process.env.STARHELM_FIXTURE_MARKER;
    else process.env.STARHELM_FIXTURE_MARKER = previous;
  }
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

test('a foreign AppContainer write ACL on a protected directory is refused before the launcher runs', { skip: !launcher || !manifestPath, timeout: 60_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => cleanup(fixture));
  const foreignSid = 'S-1-15-2-1111111111-2222222222-3333333333-4444444444-5555555555-6666666666-7777777777';
  const icacls = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
  // The audit directory holds receipts and launch records: it is protected, so
  // no AppContainer principal may write it — not even a profile that a launch
  // legitimately used for its work directory.
  execFileSync(icacls, [fixture.audit, '/grant', `*${foreignSid}:(OI)(CI)M`, '/Q'], { windowsHide: true });
  t.after(() => {
    // cleanup() resets the whole tree, so this only has to run while the
    // fixture still exists; a missing directory would just add noise.
    if (!existsSync(fixture.audit)) return;
    try { execFileSync(icacls, [fixture.audit, '/remove:g', `*${foreignSid}`, '/Q'], { stdio: 'ignore', windowsHide: true }); }
    catch { /* cleanup() resets the tree anyway */ }
  });

  await assert.rejects(
    loadWindowsLauncherEnforcement(loadOptions(fixture.configPath)),
    (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.equal(failure.code, 'PERMISSION_UNVERIFIED', 'refusal did not come from the permission gate');
      assert.match(failure.message ?? '', /untrusted protected write principal/iu);
      return true;
    },
  );
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'the launcher ran despite an untrusted protected write principal');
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
  // A shipped launch path (this file loads the real checks launcher) refuses
  // with "no isolation enforcement is bound"; unshipped ones hard-refuse. Both
  // are fail-closed PERMISSION_UNVERIFIED rejections.
  assert.throws(() => gate.requireEnforcement('checks'), /PERMISSION_UNVERIFIED|hard-refused|no isolation enforcement is bound/iu);
  assert.throws(() => gate.requireEnforcement('codex-readonly'), /PERMISSION_UNVERIFIED|hard-refused/iu);
  assert.throws(() => gate.requireEnforcement('codex-write'), /PERMISSION_UNVERIFIED|hard-refused/iu);
});

test('a cancel sentinel stops the payload and writes a closed cancelled receipt', { skip: !launcher || !manifestPath, timeout: 180_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });
  const slow = path.join(fixture.work, 'slow.cjs');
  writeFileSync(slow, `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(process.argv[2], 'inside.txt'), 'started');
const end = Date.now() + 120000;
while (Date.now() < end) { /* cancelled while running */ }
`);
  const enforcement = await loadWindowsLauncherEnforcement({ ...loadOptions(fixture.configPath), timeoutMs: 120_000 });
  const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', slow, fixture.work], {
    cwd: fixture.work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stderr!.setEncoding('utf8').on('data', () => { /* ignore */ });
  for (let i = 0; i < 600 && !existsSync(path.join(fixture.work, 'inside.txt')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(existsSync(path.join(fixture.work, 'inside.txt')), 'payload did not start');

  requestCancelLaunch(child);
  const [code] = await once(child, 'close');
  assert.equal(code, 130, 'launcher did not report the cancelled exit code');

  const evidence = readLaunchEvidence([fixture.audit]);
  const entry = evidence.find((item) => item.host !== null);
  assert.ok(entry, 'no launch evidence was recorded');
  assert.equal(entry.status, 'confirmed', `expected a confirmed exit, got ${entry.status}: ${entry.reason}`);
  assert.equal(entry.receipt?.disposition, 'cancelled');
  assert.equal(entry.receipt?.activeProcesses, 0);
  assert.equal(entry.receipt?.confirmed, true);
});

test('a host-requested stop tells the launcher why it is stopping', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-sentinel-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const child = {
    starhelmAuditPath: path.join(root, 'launch.audit.json'),
    starhelmLaunchId: 'sentinel-launch',
  };
  const sentinel = path.join(root, 'sentinel-launch.cancel');

  requestCancelLaunch(child as unknown as Parameters<typeof requestCancelLaunch>[0], 'timeout');
  assert.equal(readFileSync(sentinel, 'utf8').trim(), 'timeout', '计时结束必须带着 timeout 原因');

  // The sentinel is written exactly once: a later cancel cannot rewrite the
  // reason the first request gave, so the receipt cannot flip a timeout into a
  // cancellation (or the other way round).
  requestCancelLaunch(child as unknown as Parameters<typeof requestCancelLaunch>[0], 'cancel');
  assert.equal(readFileSync(sentinel, 'utf8').trim(), 'timeout');

  // The launcher polls this path while the payload runs, so the reason must be
  // published complete: no staging file may be left in the audit directory.
  assert.deepEqual(readdirSync(root).filter((name) => name !== 'sentinel-launch.cancel'), []);
});

test('a host that dies during authorization leaves the launch unconfirmed and starts no payload', { skip: !launcher || !manifestPath, timeout: 240_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });

  const hostScript = path.join(fixture.root, 'host.mjs');
  writeFileSync(hostScript, `
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadWindowsLauncherEnforcement } = await import(${JSON.stringify(pathToFileURL(path.resolve('dist/src/windows-launcher.js')).href)});
const [configPath, work, payload, ready] = process.argv.slice(2);
const enforcement = await loadWindowsLauncherEnforcement({
  launcherPath: process.env.SH_LAUNCHER, configPath, purpose: 'checks',
  manifestPath: process.env.SH_MANIFEST, timeoutMs: 120000,
});
const child = enforcement.spawn(process.execPath, ['--preserve-symlinks-main', payload], {
  cwd: work, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
child.stderr.setEncoding('utf8').on('data', (c) => {
  try { writeFileSync(process.env.SH_LAUNCHER_LOG, c, { flag: 'a' }); } catch { /* ignore */ }
});
writeFileSync(ready, String(child.pid));
setInterval(() => {}, 1000);
`);

  const ready = path.join(fixture.root, 'ready.txt');
  const launcherLog = path.join(fixture.root, 'launcher.log');
  const hostLog: string[] = [];
  const host = spawn(process.execPath, [hostScript, fixture.configPath, fixture.work, fixture.payload, ready], {
    env: { ...process.env, SH_LAUNCHER: launcher!, SH_MANIFEST: manifestPath!, SH_LAUNCHER_LOG: launcherLog },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  host.stderr.setEncoding('utf8').on('data', (c) => { hostLog.push(c); });
  for (let i = 0; i < 600 && !existsSync(ready); i += 1) {
    if (host.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(existsSync(ready), `host did not spawn a launcher: ${hostLog.join(' ').slice(0, 400)}`);

  // Kill the host once the grant has started. The claim is already durable at
  // that point, so no reader may see "never started" while the launcher moves.
  const icacls = path.join(process.env.WINDIR ?? 'C://Windows', 'System32', 'icacls.exe');
  let aceSeen = false;
  for (let i = 0; i < 400 && !aceSeen; i += 1) {
    if (/S-1-15-2-/u.test(spawnSync(icacls, [fixture.work], { encoding: 'utf8' }).stdout)) aceSeen = true;
    else await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(aceSeen, 'grant never reached the work directory, so the window was missed');
  host.kill('SIGKILL');
  await once(host, 'close');
  // This harness terminates the whole process tree when it kills the host (the
  // child is in the command's job), so the launcher itself dies with the host
  // and cannot write a closed receipt. That is the documented "launcher killed"
  // boundary: evidence stays claim/unconfirmed and the instance stays blocked.
  // The receipt-writing path when the launcher does survive is covered by the
  // direct-launcher test below.
  const atDeath = readLaunchEvidence([fixture.audit]).find((item) => item.host !== null);
  assert.ok(atDeath, 'no launch evidence was recorded');
  assert.notEqual(atDeath.status, 'never-started', `decision at host death: ${atDeath.status} (${atDeath.reason})`);

  // Either the launcher closed the launch itself (host-gone receipt) or it was
  // killed with the host. Both keep the instance blocked, which is the
  // conservative outcome; neither may turn into "never started" or a payload.
  await new Promise((r) => setTimeout(r, 5000));
  const evidence = readLaunchEvidence([fixture.audit]);
  const entry = evidence.find((item) => item.host !== null);
  assert.ok(entry, 'no launch evidence was recorded');
  assert.notEqual(entry.status, 'never-started', `decision after host death: ${entry.status} (${entry.reason})`);
  if (entry.status === 'confirmed') {
    assert.equal(entry.receipt?.disposition, 'host-gone');
    assert.equal(entry.receipt?.activeProcesses, 0);
  }
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started although the host was gone');
});

test('a launcher that survives its host records a closed host-gone receipt', { skip: !launcher || !manifestPath, timeout: 120_000 }, async (t) => {
  const fixture = makeFixture();
  t.after(() => { clearLedgerFor(fixture.root); cleanup(fixture); });

  const launchId = `host-gone-${Date.now()}`;
  const auditPath = path.join(fixture.audit, `${launchId}.audit.json`);
  const receiptPath = path.join(fixture.audit, `${launchId}.receipt.json`);
  writeFileSync(path.join(fixture.audit, `host-${launchId}.json`), JSON.stringify({
    schemaVersion: 1,
    launchId,
    taskId: 'task-review-host-gone',
    checkId: 'unit',
    receiptPath,
    auditPath,
    launcherSha256: launcherIdentity(launcher!),
    configSha256: sha256File(fixture.configPath),
    startedAt: new Date().toISOString(),
  }, null, 2));

  const host = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { host.kill(); } catch { /* gone */ } });
  await new Promise((r) => setTimeout(r, 300));

  // The test process holds the launcher's pipes, so the launcher survives the
  // dummy host and reaches its pre-CreateProcessW re-check. This is the path a
  // host crash takes when it does not take the launcher down with it.
  const child = spawn(launcher!, [
    'run', '--config', fixture.configPath, '--purpose', 'checks', '--executable', process.execPath,
    '--cwd', fixture.work, '--audit', auditPath, '--launch-id', launchId,
    '--timeout-ms', '120000', '--host-pid', String(host.pid),
    '--', '--preserve-symlinks-main', fixture.payload, fixture.work, fixture.outside,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  child.stdout!.setEncoding('utf8').on('data', () => { /* drain */ });
  child.stderr!.setEncoding('utf8').on('data', () => { /* drain */ });

  // The claim is the launcher's first durable action; kill the host as soon as
  // it exists so the launcher must stop at its re-check instead of launching.
  for (let i = 0; i < 600 && !existsSync(receiptPath); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(existsSync(receiptPath), 'launcher never wrote its claim');
  host.kill('SIGKILL');

  const [code] = await once(child, 'close');
  assert.equal(code, 0, 'launcher did not finish the host-gone refusal');
  const entry = readLaunchEvidence([fixture.audit]).find((item) => item.host !== null);
  assert.ok(entry, 'no launch evidence was recorded');
  // A bound host-gone receipt with no pid is positive no-start proof: nothing
  // ran, so recovery may treat this launch as never-started.
  assert.equal(entry.status, 'never-started', `expected no-start host-gone evidence, got ${entry.status}: ${entry.reason}`);
  assert.equal(entry.receipt?.disposition, 'host-gone');
  assert.equal(entry.receipt?.activeProcesses, 0);
  assert.ok(!existsSync(path.join(fixture.work, 'inside.txt')), 'payload started although the host was gone');
});
