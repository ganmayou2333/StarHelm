import { execFile, execFileSync, spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ErrorCode, fail } from './errors.js';
import {
  createIsolationEnforcement,
  shipLaunchPath,
  SPAWN_PURPOSES,
  type EnforcedSpawn,
  type IsolationEnforcement,
  type SpawnPurpose,
} from './isolation.js';

const execFileAsync = promisify(execFile);
export const WINDOWS_LAUNCHER_MECHANISM = 'windows-appcontainer-token' as const;
/**
 * Job-only mode: StarHelm confines the process tree (Job) and hands the
 * working copy over as a disposable snapshot, but imposes no filesystem
 * restriction on the payload — the payload carries its own sandbox. The name
 * says so, because a report must never imply a boundary StarHelm does not
 * enforce.
 */
export const WINDOWS_DELEGATED_SANDBOX_MECHANISM = 'windows-job-object-delegated-sandbox' as const;
export const WINDOWS_LAUNCHER_MECHANISMS = [WINDOWS_LAUNCHER_MECHANISM, WINDOWS_DELEGATED_SANDBOX_MECHANISM] as const;
export type WindowsLauncherMechanism = (typeof WINDOWS_LAUNCHER_MECHANISMS)[number];

interface LauncherConfig {
  schemaVersion: number;
  purpose: SpawnPurpose;
  mechanism: WindowsLauncherMechanism;
  launcherSha256: string;
  profileName: string;
  executables: Array<{ path: string; sha256: string }>;
  allowedRoots: string[];
  auditDir: string;
  evidencePath: string;
  measuredAt: string;
  /** "appcontainer" (default) confines the payload; "job-only" delegates the sandbox. */
  tokenMode?: 'appcontainer' | 'job-only';
  /** Names the launcher may hand to the payload (Codex purposes need CODEX_HOME). */
  envAllowlist?: string[];
  /** AppContainer capabilities this purpose requests (only the Codex purposes). */
  capabilities?: string[];
}

interface VerifyResult {
  schemaVersion: number;
  trusted: boolean;
  purpose: string;
  mechanism: string;
  launcherSha256: string;
  profileSid: string;
  reasons: string[];
}

export interface WindowsLauncherOptions {
  /** Absolute path to the published, installed StarHelmLauncher.exe. */
  launcherPath: string;
  /** Absolute path to the repository-external launcher config JSON. */
  configPath: string;
  /** The single purpose this enforcement may be used for. */
  purpose: SpawnPurpose;
  /**
   * The mechanism the caller's configuration declared for this launch path.
   * When it is supplied it must equal the mechanism inside the verified launcher
   * config: a read-only path must not silently bind to a different mechanism
   * than the one it claims.
   */
  declaredMechanism?: string;
  /** Maximum lifetime of one launched process, in milliseconds. */
  timeoutMs?: number;
  verifyTimeoutMs?: number;
  /** Independent install manifest; defaults to install-manifest.json beside the launcher. */
  manifestPath?: string;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** The apphost alone does not change with code; bind the managed DLL as well. */
function launcherIdentity(launcherPath: string): string {
  const dllPath = launcherPath.replace(/\.exe$/iu, '.dll');
  if (!existsSync(dllPath)) throw new Error('launcher payload DLL is missing');
  return createHash('sha256').update(readFileSync(launcherPath)).update(readFileSync(dllPath)).digest('hex');
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readConfig(configPath: string): LauncherConfig {
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<LauncherConfig>;
  if (raw.schemaVersion !== 1) throw new Error('unsupported launcher config schemaVersion');
  if (!SPAWN_PURPOSES.some((purpose) => purpose === raw.purpose)) throw new Error('invalid launcher config purpose');
  if (!WINDOWS_LAUNCHER_MECHANISMS.some((mechanism) => mechanism === raw.mechanism)) {
    throw new Error('invalid launcher config mechanism');
  }
  const tokenMode = raw.tokenMode ?? 'appcontainer';
  if (tokenMode !== 'appcontainer' && tokenMode !== 'job-only') throw new Error('invalid launcher config tokenMode');
  if (tokenMode === 'job-only' && raw.mechanism !== WINDOWS_DELEGATED_SANDBOX_MECHANISM) {
    throw new Error('job-only token mode requires the delegated sandbox mechanism');
  }
  if (tokenMode === 'appcontainer' && raw.mechanism !== WINDOWS_LAUNCHER_MECHANISM) {
    throw new Error('appcontainer token mode requires the appcontainer mechanism');
  }
  if (typeof raw.launcherSha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(raw.launcherSha256)) {
    throw new Error('invalid launcherSha256');
  }
  if (typeof raw.profileName !== 'string' || !raw.profileName.trim()) throw new Error('invalid profileName');
  if (!Array.isArray(raw.executables) || raw.executables.length === 0) throw new Error('executables must not be empty');
  for (const item of raw.executables) {
    if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path)) throw new Error('invalid executable path');
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(item.sha256)) throw new Error('invalid executable sha256');
  }
  if (!Array.isArray(raw.allowedRoots) || raw.allowedRoots.length === 0) throw new Error('allowedRoots must not be empty');
  for (const root of raw.allowedRoots) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('invalid allowed root');
  }
  if (typeof raw.auditDir !== 'string' || !path.isAbsolute(raw.auditDir)) throw new Error('invalid auditDir');
  if (typeof raw.evidencePath !== 'string' || !path.isAbsolute(raw.evidencePath)) throw new Error('invalid evidencePath');
  if (typeof raw.measuredAt !== 'string' || Number.isNaN(Date.parse(raw.measuredAt))) throw new Error('invalid measuredAt');
  return raw as LauncherConfig;
}

interface InstallManifest {
  schemaVersion: number;
  launcherSha256: string;
  installPath: string;
  installedAt: string;
}

export interface HostLaunchRecord {
  schemaVersion: 1;
  launchId: string;
  taskId: string | null;
  checkId: string | null;
  receiptPath: string;
  auditPath: string;
  launcherSha256: string;
  configSha256: string;
  startedAt: string;
  /** Host-observed launcher exit (or a spawn failure): no claim can appear after this. */
  closedAt?: string;
  /** Set when the launcher process could not be spawned at all. */
  spawnError?: string;
}

export interface LaunchReceipt {
  schemaVersion: 1;
  launchId: string;
  stage: 'claim' | 'armed' | 'closed';
  confirmed: boolean;
  activeProcesses: number;
  pid: number | null;
  exitCode: number | null;
  disposition: string | null;
  purpose: string;
  profileSid: string;
  launcherSha256: string;
  configSha256: string;
  cwd: string;
  generatedAt: string;
}

export interface LaunchEvidence {
  /** Null when a receipt exists without its host record (orphaned evidence). */
  host: HostLaunchRecord | null;
  receipt: LaunchReceipt | null;
  status: 'never-started' | 'confirmed' | 'unconfirmed';
  reason: string;
}

export interface LauncherPreflight {
  manifestPath: string;
  manifest: InstallManifest;
  launcherSha256: string;
  checkedPaths: string[];
}

const ACL_SCRIPT = `
$ErrorActionPreference = 'Stop'
"ME=$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)"
$paths = $env:STARHELM_ACL_PATHS | ConvertFrom-Json
foreach ($p in $paths) {
  if (-not (Test-Path -LiteralPath $p)) { "$p|MISSING|"; continue }
  $acl = Get-Acl -LiteralPath $p
  foreach ($rule in $acl.Access) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
    try { $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }
    catch { $sid = 'UNKNOWN' }
    "$p|$sid|$($rule.FileSystemRights)"
  }
}
`;

const WRITE_RIGHT = /(FullControl|Modify|Write|WriteData|CreateFiles|CreateDirectories|AppendData|WriteAttributes|WriteExtendedAttributes|Delete|DeleteSubdirectoriesAndFiles|ChangePermissions|TakeOwnership)/iu;

function assertTrustedAcls(target: string, checkedPaths: string[], kind: 'protected' | 'work', profileSid?: string): void {
  const parent = path.dirname(path.resolve(target));
  const volumeRoot = path.parse(path.resolve(target)).root;
  const candidates = [target, ...(parent && parent !== volumeRoot ? [parent] : [])];
  for (const candidate of candidates) checkedPaths.push(candidate);
  // Windows PowerShell 5.1 cannot autoload Microsoft.PowerShell.Security when
  // the process inherits PowerShell 7 module paths from PSModulePath; pin its
  // own module directory so host preflight stays independent of the caller shell.
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ACL_SCRIPT], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024,
    env: {
      ...process.env,
      PSModulePath: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      STARHELM_ACL_PATHS: JSON.stringify(candidates),
    },
  });
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const currentSid = lines.find((line) => line.startsWith('ME='))?.slice(3) ?? '';
  if (!currentSid) throw new Error('could not determine the current trust principal');
  for (const line of lines) {
    if (line.startsWith('ME=')) continue;
    const [targetPath, sid, rights] = line.split('|');
    if (!targetPath || !sid || targetPath === 'MISSING') throw new Error(`trust path is missing: ${target}`);
    if (!WRITE_RIGHT.test(rights ?? '')) continue;
    const base = sid === currentSid || sid === 'S-1-5-18' || sid === 'S-1-5-32-544';
    // Protected directories never accept an AppContainer writer. A task work
    // directory accepts only the profile SID bound to this verified launch;
    // before verify has supplied one, any AppContainer SID is still provisional.
    const appContainerWrite = kind === 'work' && /^S-1-15-2-/u.test(sid) &&
      (profileSid ? sid.toLowerCase() === profileSid.toLowerCase() : true);
    if (!base && !appContainerWrite) throw new Error(`untrusted ${kind} write principal ${sid} on ${targetPath}`);
  }
}

/**
 * Host-side preflight: identity comes from an independent install manifest and
 * ACLs are inspected by the host before the launcher is executed at all.
 */
export function preflightWindowsLauncher(options: {
  launcherPath: string;
  configPath: string;
  config: LauncherConfig;
  manifestPath?: string;
  /** Once verify has returned, only this profile SID may write task work directories. */
  profileSid?: string;
}): LauncherPreflight {
  const launcherPath = path.resolve(options.launcherPath);
  const manifestPath = path.resolve(options.manifestPath ?? path.join(path.dirname(launcherPath), 'install-manifest.json'));
  const checkedPaths: string[] = [];
  assertTrustedAcls(manifestPath, checkedPaths, 'protected');
  if (!existsSync(manifestPath)) throw new Error('install manifest is missing');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<InstallManifest>;
  if (manifest.schemaVersion !== 1) throw new Error('unsupported install manifest schemaVersion');
  if (typeof manifest.installedAt !== 'string' || Number.isNaN(Date.parse(manifest.installedAt))) {
    throw new Error('invalid install manifest installedAt');
  }
  if (typeof manifest.installPath !== 'string' || path.resolve(manifest.installPath).toLowerCase() !== launcherPath.toLowerCase()) {
    throw new Error('install manifest does not bind this launcher path');
  }
  const identity = launcherIdentity(launcherPath);
  if (typeof manifest.launcherSha256 !== 'string' || manifest.launcherSha256.toLowerCase() !== identity) {
    throw new Error('launcher identity does not match the independent install manifest');
  }
  if (options.config.launcherSha256.toLowerCase() !== identity) {
    throw new Error('launcher config does not match the independent install manifest');
  }
  assertTrustedAcls(options.configPath, checkedPaths, 'protected');
  assertTrustedAcls(options.config.auditDir, checkedPaths, 'protected');
  for (const root of options.config.allowedRoots) assertTrustedAcls(root, checkedPaths, 'work', options.profileSid);
  return { manifestPath, manifest: manifest as InstallManifest, launcherSha256: identity, checkedPaths };
}

function hostObservedExit(host: HostLaunchRecord): boolean {
  return typeof host.closedAt === 'string' && !Number.isNaN(Date.parse(host.closedAt));
}

/**
 * Bound no-start proof: the launcher checked host liveness immediately before
 * the only code path that can create a payload, found the host gone, and closed
 * the receipt without a pid. Nothing ran and nothing can appear later.
 */
function provesNoStart(receipt: LaunchReceipt): boolean {
  return receipt.disposition === 'host-gone' && receipt.pid === null && receipt.exitCode === 0;
}

/** Dispositions whose closed receipt carries a real, bound process exit. */
const EXIT_DISPOSITIONS = new Set(['exited', 'cancelled', 'timeout']);

export function readLaunchEvidence(auditDirs: readonly string[]): LaunchEvidence[] {
  const result: LaunchEvidence[] = [];
  for (const dir of auditDirs) {
    let names: string[];
    try { names = readdirSync(dir); }
    catch {
      // An unreadable audit directory must not read as "no launches".
      result.push({ host: null, receipt: null, status: 'unconfirmed', reason: `audit directory ${dir} cannot be read` });
      continue;
    }
    const receiptIds = new Set(
      names.filter((name) => name.endsWith('.receipt.json')).map((name) => name.slice(0, -'.receipt.json'.length)),
    );
    const hostIds = new Set<string>();
    for (const name of names) {
      if (!name.startsWith('host-') || !name.endsWith('.json')) continue;
      let host: HostLaunchRecord;
      try {
        host = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as HostLaunchRecord;
      } catch {
        result.push({ host: null, receipt: null, status: 'unconfirmed', reason: `host record ${name} cannot be read` });
        continue;
      }
      if (!host || host.schemaVersion !== 1 || typeof host.launchId !== 'string' ||
          !/^[a-z0-9_-]+$/iu.test(host.launchId) || name !== `host-${host.launchId}.json`) {
        result.push({ host: null, receipt: null, status: 'unconfirmed', reason: `host record ${name} is malformed` });
        continue;
      }
      hostIds.add(host.launchId);
      const hostBound = typeof host.launcherSha256 === 'string' && typeof host.configSha256 === 'string';
      const hostLauncherSha = hostBound ? host.launcherSha256.toLowerCase() : '';
      const hostConfigSha = hostBound ? host.configSha256.toLowerCase() : '';
      // The host record is written before spawn, so a missing receipt alone does
      // not exclude a launcher that has been spawned but has not reached its
      // claim yet. Only a host-observed launcher exit closes that window: the
      // claim precedes payload creation, so an exited launcher with no receipt
      // on disk can never create a payload, and no late launch is possible.
      const receiptPath = path.join(dir, `${host.launchId}.receipt.json`);
      let receipt: LaunchReceipt | null = null;
      let reason = 'no durable receipt; a spawned launcher may not have reached its claim yet';
      let status: LaunchEvidence['status'] = 'unconfirmed';
      try {
        const parsed: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) reason = 'receipt is malformed';
        else receipt = parsed as LaunchReceipt;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reason = 'receipt cannot be read';
      }
      if (receipt) {
        const receiptLauncherSha = typeof receipt.launcherSha256 === 'string' ? receipt.launcherSha256.toLowerCase() : null;
        const receiptConfigSha = typeof receipt.configSha256 === 'string' ? receipt.configSha256.toLowerCase() : null;
        const bound = receipt.launchId === host.launchId &&
          receiptLauncherSha === hostLauncherSha && receiptConfigSha === hostConfigSha;
        if (hostBound && receipt.schemaVersion === 1 && bound &&
            receipt.stage === 'closed' && receipt.confirmed === true && receipt.activeProcesses === 0) {
          if (provesNoStart(receipt)) {
            status = 'never-started';
            reason = 'bound host-gone receipt proves no payload was created';
          } else if (receipt.disposition === 'refused') {
            // A refusal never created a payload, but the tree-exit proof is the
            // launcher process exit, which only its host can observe.
            if (hostObservedExit(host)) {
              status = 'confirmed';
              reason = 'closed refusal bound to this launch; the host observed the launcher exit';
            } else reason = 'refusal receipt without a host-observed launcher exit';
          } else if (EXIT_DISPOSITIONS.has(receipt.disposition ?? '') &&
              typeof receipt.exitCode === 'number' && Number.isInteger(receipt.exitCode)) {
            status = 'confirmed';
            reason = 'closed receipt bound to this launch';
          } else {
            reason = 'closed receipt lacks a valid exit or no-start disposition';
          }
        } else if (!hostBound) {
          reason = 'host record has no binding hashes';
        } else if (receipt.schemaVersion !== 1) {
          reason = 'receipt has an unsupported schema version';
        } else if (!bound) {
          reason = 'receipt is not bound to this host record';
        } else if (receipt.stage !== 'closed') {
          reason = `receipt reached ${receipt.stage}, not closed`;
        } else if (receipt.confirmed !== true) {
          reason = 'closed receipt is not confirmed';
        } else if (receipt.activeProcesses !== 0) {
          reason = `receipt reports ${receipt.activeProcesses} active processes`;
        }
      } else if (hostObservedExit(host)) {
        status = 'never-started';
        reason = 'host-observed launcher exit with no claim: no payload process was created';
      }
      result.push({ host, receipt, status, reason });
    }
    // A receipt whose host record is gone still proves a launch happened, and
    // nothing proves it exited.
    for (const launchId of receiptIds) {
      if (hostIds.has(launchId)) continue;
      let receipt: LaunchReceipt | null = null;
      let reason = 'receipt has no host record binding it to a launch';
      try { receipt = JSON.parse(readFileSync(path.join(dir, `${launchId}.receipt.json`), 'utf8')) as LaunchReceipt; }
      catch { receipt = null; reason = 'orphan receipt exists but cannot be read'; }
      result.push({ host: null, receipt, status: 'unconfirmed', reason });
    }
  }
  return result;
}

/**
 * Asks a running launch to wind down: the launcher terminates its job and
 * writes a closed receipt carrying the reason the host recorded. A check that
 * ran out of time and a task the operator cancelled are both bound exits, but
 * they are not the same outcome, so the intent travels with the request and the
 * receipt says `timeout` or `cancelled` accordingly.
 */
export function requestCancelLaunch(child: ChildProcess, reason: 'cancel' | 'timeout' = 'cancel'): void {
  const info = child as unknown as { starhelmAuditPath?: string; starhelmLaunchId?: string };
  if (typeof info.starhelmAuditPath !== 'string' || typeof info.starhelmLaunchId !== 'string') return;
  const sentinel = path.join(path.dirname(info.starhelmAuditPath), `${info.starhelmLaunchId}.cancel`);
  // The launcher polls this file while the payload runs, so it must never see a
  // half-written reason: write the content first and publish it with a hard link,
  // which is atomic on NTFS and fails when another request already published one.
  // First writer wins, and a race between a timeout and a cancel cannot make the
  // receipt claim the wrong reason.
  const staging = `${sentinel}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(staging, `${reason}\n`);
    try {
      linkSync(staging, sentinel);
    } catch {
      // Another stop request already published the sentinel; its reason stands.
    }
  } catch {
    // A filesystem without hard links must not lose the stop request entirely.
    try { writeFileSync(sentinel, `${reason}\n`, { flag: 'wx' }); } catch { /* the launcher keeps running */ }
  } finally {
    try { unlinkSync(staging); } catch { /* staging file was never created */ }
  }
}

async function verifyLauncher(launcherPath: string, configPath: string, timeoutMs: number): Promise<VerifyResult> {
  const { stdout } = await execFileAsync(launcherPath, ['verify', '--config', configPath], {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  let result: VerifyResult;
  try {
    result = JSON.parse(stdout) as VerifyResult;
  } catch {
    throw new Error('launcher verify did not return JSON');
  }
  if (!result || result.schemaVersion !== 1 || typeof result.trusted !== 'boolean' || !Array.isArray(result.reasons)) {
    throw new Error('launcher verify returned an invalid result');
  }
  return result;
}

/**
 * Loads the trusted Windows launcher and mints a branded enforcement only after
 * host preflight has independently verified identity and ACLs, and the launcher
 * has passed its own verify.
 * This function is never called by configuration parsing or by the CLI's demo
 * path; real adapters opt in separately after their own purpose-level evidence.
 */
export async function loadWindowsLauncherEnforcement(options: WindowsLauncherOptions): Promise<IsolationEnforcement> {
  const launcherPath = path.resolve(options.launcherPath);
  const configPath = path.resolve(options.configPath);
  if (!path.isAbsolute(options.launcherPath) || !existsSync(launcherPath) || !path.isAbsolute(options.configPath) || !existsSync(configPath)) {
    fail(ErrorCode.PermissionUnverified, 'Windows launcher or config path is missing or not absolute');
  }
  if (!SPAWN_PURPOSES.some((purpose) => purpose === options.purpose)) {
    fail(ErrorCode.PermissionUnverified, 'invalid Windows launcher purpose');
  }

  const config = readConfig(configPath);
  if (config.purpose !== options.purpose) {
    fail(ErrorCode.PermissionUnverified, 'launcher config purpose does not match the requested purpose');
  }
  if (options.declaredMechanism !== undefined && options.declaredMechanism !== config.mechanism) {
    fail(
      ErrorCode.PermissionUnverified,
      `declared launch-path mechanism ${options.declaredMechanism} does not match the verified launcher mechanism ${config.mechanism}`,
    );
  }
  let actualHash: string;
  try {
    actualHash = preflightWindowsLauncher({ launcherPath, configPath, config, manifestPath: options.manifestPath }).launcherSha256;
  } catch (error) {
    fail(ErrorCode.PermissionUnverified, `host launcher preflight refused: ${String(error)}`);
  }

  let verification: VerifyResult;
  try {
    verification = await verifyLauncher(launcherPath, configPath, options.verifyTimeoutMs ?? 10_000);
  } catch (error) {
    fail(ErrorCode.PermissionUnverified, `Windows launcher verification failed: ${String(error)}`);
  }
  if (!verification.trusted || verification.reasons.length > 0) {
    fail(ErrorCode.PermissionUnverified, `Windows launcher is not trusted: ${verification.reasons.join('; ')}`);
  }
  if (verification.purpose !== options.purpose || verification.mechanism !== config.mechanism) {
    fail(ErrorCode.PermissionUnverified, 'Windows launcher verified a different purpose or mechanism');
  }
  if (verification.launcherSha256.toLowerCase() !== actualHash || !verification.profileSid.trim()) {
    fail(ErrorCode.PermissionUnverified, 'Windows launcher verification did not bind this binary and profile');
  }
  const profileSid = verification.profileSid.trim();
  try {
    preflightWindowsLauncher({ launcherPath, configPath, config, manifestPath: options.manifestPath, profileSid });
  } catch (error) {
    fail(ErrorCode.PermissionUnverified, `host work-directory preflight refused: ${String(error)}`);
  }

  const timeoutMs = options.timeoutMs ?? 300_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) fail(ErrorCode.PermissionUnverified, 'invalid launcher timeout');

  // The purpose's launch path ships here and only here: the binary, the config
  // and the ACLs have all verified, so this build really integrates the path.
  shipLaunchPath(options.purpose);

  const spawn: EnforcedSpawn = (command, args, spawnOptions) => {
    try {
      preflightWindowsLauncher({ launcherPath, configPath, config, manifestPath: options.manifestPath, profileSid });
    } catch (error) {
      fail(ErrorCode.PermissionUnverified, `host preflight refused this run: ${String(error)}`);
    }
    if (!path.isAbsolute(command) || !existsSync(command)) {
      fail(ErrorCode.PermissionUnverified, 'enforced command must be an absolute, existing executable');
    }
    if (!config.executables.some((item) => path.resolve(item.path) === path.resolve(command))) {
      fail(ErrorCode.PermissionUnverified, 'command is not in the trusted executable allowlist');
    }
    if (!path.isAbsolute(spawnOptions.cwd) || !existsSync(spawnOptions.cwd)) {
      fail(ErrorCode.PermissionUnverified, 'enforced cwd must be an absolute, existing directory');
    }
    if (!config.allowedRoots.some((root) => isInside(root, spawnOptions.cwd))) {
      fail(ErrorCode.PermissionUnverified, 'enforced cwd is outside the trusted roots');
    }
    if (spawnOptions.stdio[0] !== 'ignore' || spawnOptions.stdio[1] !== 'pipe' || spawnOptions.stdio[2] !== 'pipe') {
      fail(ErrorCode.PermissionUnverified, 'enforced stdio must be ignore/pipe/pipe');
    }
    if (spawnOptions.shell !== false && spawnOptions.shell !== undefined) {
      fail(ErrorCode.PermissionUnverified, 'enforced spawn must not use a shell');
    }
    const auditPath = path.join(
      config.auditDir,
      `starhelm-${options.purpose}-${Date.now()}-${Math.random().toString(16).slice(2)}.audit.json`,
    );
    const launchId = randomUUID();
    const receiptPath = path.join(config.auditDir, `${launchId}.receipt.json`);
    const hostRecordPath = path.join(config.auditDir, `host-${launchId}.json`);
    const hostRecord: HostLaunchRecord = {
      schemaVersion: 1,
      launchId,
      taskId: typeof spawnOptions.env.STARHELM_TASK_ID === 'string' ? spawnOptions.env.STARHELM_TASK_ID : null,
      checkId: typeof spawnOptions.env.STARHELM_CHECK_ID === 'string' ? spawnOptions.env.STARHELM_CHECK_ID : null,
      receiptPath,
      auditPath,
      launcherSha256: actualHash,
      configSha256: sha256File(configPath),
      startedAt: new Date().toISOString(),
    };
    writeFileSync(hostRecordPath, JSON.stringify(hostRecord, null, 2), { flag: 'wx' });
    let child: ChildProcess;
    try {
      // The launcher decides which environment names reach the payload; the
      // host only forwards the values the caller asked for, by name, so the
      // allowlist stays a property of the verified launcher config.
      const launcherEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const name of config.envAllowlist ?? []) {
        const value = spawnOptions.env[name];
        if (typeof value === 'string') launcherEnv[name] = value;
      }
      child = spawnChild(launcherPath, [
        'run',
        '--config', configPath,
        '--purpose', options.purpose,
        '--executable', command,
        '--cwd', spawnOptions.cwd,
        '--audit', auditPath,
        '--launch-id', launchId,
        '--timeout-ms', String(timeoutMs),
        '--host-pid', String(process.pid),
        '--', ...args.map(String),
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: spawnOptions.windowsHide ?? true, env: launcherEnv });
    } catch (error) {
      // Nothing was spawned, so no claim can ever appear for this launchId.
      // Record the host-observed end of the launch so recovery can prove
      // never-started instead of blocking on an impossible receipt.
      try {
        writeFileSync(hostRecordPath, JSON.stringify({
          ...hostRecord,
          closedAt: new Date().toISOString(),
          spawnError: error instanceof Error ? error.message : String(error),
        }, null, 2));
      } catch { /* the conservative unconfirmed verdict stays safe */ }
      throw error;
    }
    Object.defineProperties(child, {
      starhelmAuditPath: { value: auditPath, enumerable: true },
      starhelmLaunchId: { value: launchId, enumerable: true },
      starhelmReceiptPath: { value: receiptPath, enumerable: true },
    });
    child.once('close', () => {
      try { writeFileSync(hostRecordPath, JSON.stringify({ ...hostRecord, closedAt: new Date().toISOString() }, null, 2)); }
      catch { /* the launcher receipt remains authoritative */ }
    });
    return child;
  };

  // The enforcement id keeps the historic AppContainer spelling
  // (`windows-appcontainer-<purpose>-<digest>`) so operator attestations that
  // were recorded against the already-accepted launch path keep matching. Only
  // a different mechanism takes a different prefix, because it authorizes a
  // different boundary and must not inherit that attestation.
  const idPrefix = config.mechanism === WINDOWS_LAUNCHER_MECHANISM ? 'windows-appcontainer' : config.mechanism;

  return createIsolationEnforcement({
    id: `${idPrefix}-${options.purpose}-${createHash('sha256').update(`${launcherPath}\0${configPath}`).digest('hex').slice(0, 12)}`,
    purpose: options.purpose,
    mechanism: config.mechanism,
    measuredAt: config.measuredAt,
    evidencePath: config.evidencePath,
    auditDir: config.auditDir,
    spawn,
  });
}
