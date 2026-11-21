import { execFile, spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ErrorCode, fail } from './errors.js';
import {
  createIsolationEnforcement,
  SPAWN_PURPOSES,
  type EnforcedSpawn,
  type IsolationEnforcement,
  type SpawnPurpose,
} from './isolation.js';

const execFileAsync = promisify(execFile);
export const WINDOWS_LAUNCHER_MECHANISM = 'windows-appcontainer-token' as const;

interface LauncherConfig {
  schemaVersion: number;
  purpose: SpawnPurpose;
  mechanism: string;
  launcherSha256: string;
  profileName: string;
  executables: Array<{ path: string; sha256: string }>;
  allowedRoots: string[];
  auditDir: string;
  evidencePath: string;
  measuredAt: string;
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
  /** Maximum lifetime of one launched process, in milliseconds. */
  timeoutMs?: number;
  verifyTimeoutMs?: number;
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
  if (raw.mechanism !== WINDOWS_LAUNCHER_MECHANISM) throw new Error('invalid launcher config mechanism');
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
 * the launcher has verified its own identity, the config and the directory ACLs.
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
  const actualHash = launcherIdentity(launcherPath);
  if (actualHash !== config.launcherSha256.toLowerCase()) {
    fail(ErrorCode.PermissionUnverified, 'Windows launcher binary does not match the attested SHA-256');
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
  if (verification.purpose !== options.purpose || verification.mechanism !== WINDOWS_LAUNCHER_MECHANISM) {
    fail(ErrorCode.PermissionUnverified, 'Windows launcher verified a different purpose or mechanism');
  }
  if (verification.launcherSha256.toLowerCase() !== actualHash || !verification.profileSid.trim()) {
    fail(ErrorCode.PermissionUnverified, 'Windows launcher verification did not bind this binary and profile');
  }

  const timeoutMs = options.timeoutMs ?? 300_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) fail(ErrorCode.PermissionUnverified, 'invalid launcher timeout');

  const spawn: EnforcedSpawn = (command, args, spawnOptions) => {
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
    const child = spawnChild(launcherPath, [
      'run',
      '--config', configPath,
      '--purpose', options.purpose,
      '--executable', command,
      '--cwd', spawnOptions.cwd,
      '--audit', auditPath,
      '--timeout-ms', String(timeoutMs),
      '--', ...args.map(String),
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: spawnOptions.windowsHide ?? true });
    Object.defineProperty(child, 'starhelmAuditPath', { value: auditPath, enumerable: true });
    return child;
  };

  return createIsolationEnforcement({
    id: `windows-appcontainer-${options.purpose}-${createHash('sha256').update(`${launcherPath}\0${configPath}`).digest('hex').slice(0, 12)}`,
    purpose: options.purpose,
    mechanism: WINDOWS_LAUNCHER_MECHANISM,
    measuredAt: config.measuredAt,
    evidencePath: config.evidencePath,
    spawn,
  });
}
