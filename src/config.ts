import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ErrorCode, fail } from './errors.js';
import { SPAWN_PURPOSES, type SpawnPurpose } from './isolation.js';

/**
 * Formal checks come from a local configuration file that lives OUTSIDE the
 * target repository. A model may never invent or relax a formal check: the core
 * only executes checks from this snapshot, taken from this config.
 */
export interface CheckConfig {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  required: boolean;
  timeoutMs: number;
}

export interface LimitsConfig {
  executorTimeoutMs: number;
  helmTimeoutMs: number;
  checkDefaultTimeoutMs: number;
  cancelGraceMs: number;
}

export interface RawIsolationAttestation {
  mechanism: string;
  verifiedAt: string;
  verifiedBy: string;
  evidencePath: string;
  /**
   * Which enforcing launch path was measured. A record can only ever support a
   * matching enforcement; it never authorises one by itself.
   */
  enforcementId?: string;
  notes?: string;
}

/**
 * A repo-external, verified Windows launch path for formal checks (Issue #4).
 * The launcher config carries the executable allowlist, the allowed roots and
 * the audit directory; the host independently verifies launcher identity and
 * ACLs before every verify and every spawn. An attestation record alone can
 * never authorize this section.
 */
export interface ChecksLaunchPathConfig {
  mechanism: 'windows-appcontainer-token' | 'windows-job-object-delegated-sandbox';
  /** Absolute path to the installed StarHelmLauncher.exe. */
  launcherPath: string;
  /** Absolute path to the repo-external launcher config JSON. */
  configPath: string;
  /** Optional independent install manifest; defaults to one beside the launcher. */
  manifestPath?: string;
  timeoutMs?: number;
  verifyTimeoutMs?: number;
}

export interface StarHelmConfig {
  repoPath: string;
  dataDir: string;
  worktreesDir: string;
  checks: CheckConfig[];
  limits: LimitsConfig;
  isolation?: RawIsolationAttestation;
  /**
   * 按用途各自的边界证明（Issue #118）。每个用途的启动路径都有独立的
   * enforcementId / evidencePath / measuredAt，因此需要独立的证明记录；
   * 旧的 `isolation` 字段继续作为未指定用途时的兼容回退。
   */
  isolationByPurpose?: Partial<Record<SpawnPurpose, RawIsolationAttestation>>;
  checksLaunchPath?: ChecksLaunchPathConfig;
  /** codex-readonly 用途的独立启动路径（Issue #5）：与 checks 用途互相独立。 */
  codexReadonlyLaunchPath?: ChecksLaunchPathConfig;
  /** Claude Code 只读 Helm（草稿与验收）用途的独立启动路径（Issue #118）。 */
  claudeCodeReadonlyLaunchPath?: ChecksLaunchPathConfig;
  /** Claude Code 受控写入执行用途的独立启动路径（Issue #118）。 */
  claudeCodeWriteLaunchPath?: ChecksLaunchPathConfig;
  configPath?: string;
}

const CHECK_ID = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_CHECKS = 50;

const DEFAULT_LIMITS: LimitsConfig = {
  executorTimeoutMs: 60 * 60 * 1000,
  helmTimeoutMs: 10 * 60 * 1000,
  checkDefaultTimeoutMs: 5 * 60 * 1000,
  cancelGraceMs: 5 * 1000,
};

function configError(message: string, details: Record<string, unknown> = {}): never {
  return fail(ErrorCode.ConfigInvalid, message, details);
}

/** True when `child` is `parent` or lives inside it (case-insensitive on Windows). */
export function isPathInside(parent: string, child: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const p = normalize(parent);
  const c = normalize(child);
  if (p === c) return true;
  const rel = path.relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function requireString(value: unknown, field: string, max = 2000): string {
  if (typeof value !== 'string' || value.trim() === '') {
    configError(`config field "${field}" must be a non-empty string`, { field });
  }
  if (value.length > max) {
    configError(`config field "${field}" is longer than ${max} characters`, { field });
  }
  return value;
}

function optionalString(value: unknown, field: string, max = 4000): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') configError(`config field "${field}" must be a string`, { field });
  if (value.length > max) configError(`config field "${field}" is too long`, { field });
  return value;
}

function resolveDir(value: unknown, field: string, baseDir: string): string {
  const raw = requireString(value, field, 4096);
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    configError(`config field "${field}" is not an existing directory: ${resolved}`, { field });
  }
  return resolved;
}

function parseCheck(raw: unknown, index: number): CheckConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    configError(`checks[${index}] must be an object`, { index });
  }
  const input = raw as Record<string, unknown>;
  const id = requireString(input.id, `checks[${index}].id`, 40);
  if (!CHECK_ID.test(id)) {
    configError(`checks[${index}].id must match ${CHECK_ID}`, { index, id });
  }
  const title = requireString(input.title, `checks[${index}].title`, 200);
  const command = requireString(input.command, `checks[${index}].command`, 4096);

  const argsRaw = input.args ?? [];
  if (!Array.isArray(argsRaw) || argsRaw.some((a) => typeof a !== 'string')) {
    configError(`checks[${index}].args must be an array of strings`, { index });
  }
  const args = (argsRaw as string[]).map((a) => a);
  if (args.length > 64) configError(`checks[${index}].args has too many entries`, { index });

  const cwdRaw = optionalString(input.cwd, `checks[${index}].cwd`, 1024) ?? '.';
  const cwd = path.normalize(cwdRaw);
  if (path.isAbsolute(cwd) || cwd === '..' || cwd.startsWith('..' + path.sep) || cwd.includes(':')) {
    configError(`checks[${index}].cwd must stay inside the task worktree`, { index, cwd: cwdRaw });
  }

  const required = input.required;
  if (typeof required !== 'boolean') {
    configError(`checks[${index}].required must be a boolean`, { index });
  }

  const timeoutRaw = input.timeoutMs ?? DEFAULT_LIMITS.checkDefaultTimeoutMs;
  if (
    typeof timeoutRaw !== 'number' ||
    !Number.isInteger(timeoutRaw) ||
    timeoutRaw < 1000 ||
    timeoutRaw > 60 * 60 * 1000
  ) {
    configError(`checks[${index}].timeoutMs must be an integer between 1000 and 3600000`, {
      index,
    });
  }

  return { id, title, command, args, cwd, required, timeoutMs: timeoutRaw };
}

function parseLimits(raw: unknown): LimitsConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_LIMITS };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    configError('config field "limits" must be an object');
  }
  const input = raw as Record<string, unknown>;
  const limits: LimitsConfig = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof LimitsConfig)[]) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      configError(`limits.${key} must be a non-negative integer`, { key });
    }
    limits[key] = value;
  }
  return limits;
}

function parseIsolation(raw: unknown, field = 'isolation'): RawIsolationAttestation | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    configError(`config field "${field}" must be an object`);
  }
  const input = raw as Record<string, unknown>;
  const mechanism = requireString(input.mechanism, `${field}.mechanism`, 100);
  const verifiedAt = requireString(input.verifiedAt, `${field}.verifiedAt`, 100);
  if (Number.isNaN(Date.parse(verifiedAt))) {
    configError(`${field}.verifiedAt must be an ISO timestamp`, { verifiedAt });
  }
  const verifiedBy = requireString(input.verifiedBy, `${field}.verifiedBy`, 200);
  const evidencePath = requireString(input.evidencePath, `${field}.evidencePath`, 4096);
  if (!path.isAbsolute(evidencePath)) {
    configError(`${field}.evidencePath must be absolute`, { evidencePath });
  }
  const enforcementId = optionalString(input.enforcementId, `${field}.enforcementId`, 100);
  if (enforcementId !== undefined && enforcementId.trim() === '') {
    configError(`${field}.enforcementId must not be empty when provided`);
  }
  const notes = optionalString(input.notes, `${field}.notes`, 2000);
  return {
    mechanism,
    verifiedAt,
    verifiedBy,
    evidencePath,
    ...(enforcementId === undefined ? {} : { enforcementId }),
    ...(notes === undefined ? {} : { notes }),
  };
}

/**
 * Per-purpose attestations. Unknown purpose names are rejected instead of being
 * silently ignored, so a typo can never look like "not configured yet".
 */
function parseIsolationByPurpose(
  raw: unknown,
): Partial<Record<SpawnPurpose, RawIsolationAttestation>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    configError('config field "isolationByPurpose" must be an object');
  }
  const result: Partial<Record<SpawnPurpose, RawIsolationAttestation>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(SPAWN_PURPOSES as readonly string[]).includes(key)) {
      configError(`isolationByPurpose has an unknown purpose "${key}"`, { purpose: key });
    }
    const parsed = parseIsolation(value, `isolationByPurpose.${key}`);
    if (parsed !== undefined) result[key as SpawnPurpose] = parsed;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/** Resolves an existing, absolute file path for a config field. */
function resolveFile(value: unknown, field: string): string {
  const raw = requireString(value, field, 4096);
  if (!path.isAbsolute(raw)) {
    configError(`config field "${field}" must be an absolute path`, { field, path: raw });
  }
  const resolved = path.resolve(raw);
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    configError(`config field "${field}" is not an existing file: ${resolved}`, { field });
  }
  return resolved;
}

function optionalInt(value: unknown, field: string, min: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < min) {
    configError(`config field "${field}" must be an integer of at least ${min}`, { field, value });
  }
  return value as number;
}

/**
 * The checks purpose is confined by the AppContainer mechanism. The codex
 * purposes may additionally use the delegated-sandbox mechanism, where
 * StarHelm confines the process tree and the working copy but the write
 * boundary is carried by the payload's own sandbox.
 */
const CHECKS_LAUNCH_MECHANISMS = ['windows-appcontainer-token'] as const;
const CODEX_LAUNCH_MECHANISMS = [
  'windows-appcontainer-token',
  'windows-job-object-delegated-sandbox',
] as const;
// Claude Code needs the user's model-channel environment and its own file-tool
// confinement (`--restricted`) / permission rules; StarHelm confines the job
// and records the launch receipt, while the payload's tool boundary is delegated.
const CLAUDE_CODE_LAUNCH_MECHANISMS = ['windows-job-object-delegated-sandbox'] as const;

function parseChecksLaunchPath(
  raw: unknown,
  repoPath: string,
  field = 'checksLaunchPath',
  allowed: readonly string[] = CHECKS_LAUNCH_MECHANISMS,
): ChecksLaunchPathConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    configError(`config field "${field}" must be an object`);
  }
  const input = raw as Record<string, unknown>;
  const mechanism = requireString(input.mechanism, `${field}.mechanism`, 100);
  if (!allowed.includes(mechanism)) {
    configError(`${field}.mechanism must be one of ${allowed.join(', ')}`, { mechanism });
  }
  const launcherPath = resolveFile(input.launcherPath, `${field}.launcherPath`);
  const configPath = resolveFile(input.configPath, `${field}.configPath`);
  const manifestPathRaw = optionalString(input.manifestPath, `${field}.manifestPath`, 4096);
  const manifestPath = manifestPathRaw === undefined ? undefined : path.resolve(manifestPathRaw);
  if (manifestPath !== undefined && !path.isAbsolute(manifestPath)) {
    configError(`${field}.manifestPath must be absolute`, { manifestPath });
  }
  // The trusted snapshot must live outside the target repository; a launcher or
  // config inside the repo could be rewritten by the very tasks it confines.
  for (const [label, target] of [
    ['launcherPath', launcherPath],
    ['configPath', configPath],
    ['manifestPath', manifestPath],
  ] as const) {
    if (target !== undefined && isPathInside(repoPath, target)) {
      configError(`${field}.${label} must live outside the target repository`, { path: target });
    }
  }
  const timeoutMs = optionalInt(input.timeoutMs, `${field}.timeoutMs`, 1000);
  const verifyTimeoutMs = optionalInt(input.verifyTimeoutMs, `${field}.verifyTimeoutMs`, 1000);
  return {
    mechanism: mechanism as ChecksLaunchPathConfig['mechanism'],
    launcherPath,
    configPath,
    ...(manifestPath === undefined ? {} : { manifestPath }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(verifyTimeoutMs === undefined ? {} : { verifyTimeoutMs }),
  };
}

/**
 * Validates a parsed JSON config object. `configPath` is used for relative path
 * resolution and for the "config must not live inside the target repo" rule.
 */
export function normalizeConfig(raw: unknown, options: { configPath?: string } = {}): StarHelmConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    configError('config must be a JSON object');
  }
  const input = raw as Record<string, unknown>;
  const baseDir = options.configPath ? path.dirname(path.resolve(options.configPath)) : process.cwd();

  const repoPath = resolveDir(input.repoPath, 'repoPath', baseDir);

  const dataDirRaw = input.dataDir ?? path.join(baseDir, '.starhelm');
  const dataDir = path.isAbsolute(String(dataDirRaw))
    ? path.resolve(String(dataDirRaw))
    : path.resolve(baseDir, String(dataDirRaw));

  const worktreesRaw = input.worktreesDir ?? path.join(dataDir, 'worktrees');
  const worktreesDir = path.isAbsolute(String(worktreesRaw))
    ? path.resolve(String(worktreesRaw))
    : path.resolve(dataDir, String(worktreesRaw));

  if (isPathInside(repoPath, dataDir) || isPathInside(repoPath, worktreesDir)) {
    fail(
      ErrorCode.PathInsideRepo,
      'dataDir and worktreesDir must live outside the target repository',
      { repoPath, dataDir, worktreesDir },
    );
  }
  if (options.configPath && isPathInside(repoPath, path.resolve(options.configPath))) {
    fail(ErrorCode.PathInsideRepo, 'the StarHelm config file must live outside the target repository', {
      repoPath,
      configPath: path.resolve(options.configPath),
    });
  }

  const checksRaw = input.checks ?? [];
  if (!Array.isArray(checksRaw)) configError('config field "checks" must be an array');
  if (checksRaw.length > MAX_CHECKS) configError(`config supports at most ${MAX_CHECKS} checks`);
  const checks = checksRaw.map((c, i) => parseCheck(c, i));
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.id)) configError(`duplicate check id "${check.id}"`, { id: check.id });
    seen.add(check.id);
  }

  const limits = parseLimits(input.limits);
  const isolation = parseIsolation(input.isolation);
  const isolationByPurpose = parseIsolationByPurpose(input.isolationByPurpose);
  const checksLaunchPath = parseChecksLaunchPath(input.checksLaunchPath, repoPath);
  const codexReadonlyLaunchPath = parseChecksLaunchPath(
    input.codexReadonlyLaunchPath, repoPath, 'codexReadonlyLaunchPath', CODEX_LAUNCH_MECHANISMS,
  );
  const claudeCodeReadonlyLaunchPath = parseChecksLaunchPath(
    input.claudeCodeReadonlyLaunchPath, repoPath, 'claudeCodeReadonlyLaunchPath', CLAUDE_CODE_LAUNCH_MECHANISMS,
  );
  const claudeCodeWriteLaunchPath = parseChecksLaunchPath(
    input.claudeCodeWriteLaunchPath, repoPath, 'claudeCodeWriteLaunchPath', CLAUDE_CODE_LAUNCH_MECHANISMS,
  );

  return {
    repoPath,
    dataDir,
    worktreesDir,
    checks,
    limits,
    ...(isolation === undefined ? {} : { isolation }),
    ...(isolationByPurpose === undefined ? {} : { isolationByPurpose }),
    ...(checksLaunchPath === undefined ? {} : { checksLaunchPath }),
    ...(codexReadonlyLaunchPath === undefined ? {} : { codexReadonlyLaunchPath }),
    ...(claudeCodeReadonlyLaunchPath === undefined ? {} : { claudeCodeReadonlyLaunchPath }),
    ...(claudeCodeWriteLaunchPath === undefined ? {} : { claudeCodeWriteLaunchPath }),
    ...(options.configPath ? { configPath: path.resolve(options.configPath) } : {}),
  };
}

export async function loadConfigFile(configPath: string): Promise<StarHelmConfig> {
  const resolved = path.resolve(configPath);
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (error) {
    configError(`cannot read config file: ${resolved}`, { configPath: resolved, cause: String(error) });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    configError(`config file is not valid JSON: ${resolved}`, {
      configPath: resolved,
      cause: String(error),
    });
  }
  return normalizeConfig(parsed, { configPath: resolved });
}

/** Snapshot of the check list as it will be shown to the human at approval time. */
export function checkSnapshot(checks: CheckConfig[]): CheckConfig[] {
  return checks.map((c) => ({ ...c, args: [...c.args] }));
}

export function commandLineOf(check: Pick<CheckConfig, 'command' | 'args'>): string {
  const quote = (value: string): string => (/[\s"']/.test(value) ? JSON.stringify(value) : value);
  return [check.command, ...check.args].map(quote).join(' ');
}
