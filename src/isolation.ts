import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

export const SPAWN_PURPOSES = ['checks', 'codex-readonly', 'codex-write', 'claude-code-readonly', 'claude-code-write'] as const;
export type SpawnPurpose = (typeof SPAWN_PURPOSES)[number];

/**
 * Isolation is a launch-path property, not a configuration property.
 *
 * An attestation file records that someone measured a boundary. It cannot apply
 * any restriction by itself, so it must never authorise a spawn. Spawning is
 * only possible through an `IsolationEnforcement`, which carries the actual
 * OS-level launcher. The brand symbol below is module-private and plain objects
 * cannot impersonate one.
 *
 * A purpose's launch path ships only through `shipLaunchPath`, which the
 * verified launcher chain calls after the binary, config and ACLs have all
 * checked out. An unshipped purpose refuses by construction.
 */
export const ALLOWED_ISOLATION_MECHANISMS = [
  'windows-job-object-restricted-token',
  'windows-appcontainer-token',
  'windows-sandbox-api',
  /**
   * Job-only: the launch path confines the process tree and the working copy,
   * but the payload carries its own sandbox. StarHelm imposes no filesystem
   * restriction here, so anything that reports on this mechanism must say that
   * the write boundary is delegated, not enforced by StarHelm.
   */
  'windows-job-object-delegated-sandbox',
] as const;

export type IsolationMechanism = (typeof ALLOWED_ISOLATION_MECHANISMS)[number];

export type EnforcedStdio = ['ignore', 'pipe', 'pipe'];

export interface EnforcedSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  stdio: EnforcedStdio;
  shell?: false;
  detached?: boolean;
}

export type EnforcedSpawn = (
  command: string,
  args: readonly string[],
  options: EnforcedSpawnOptions,
) => ChildProcess;

const ENFORCEMENT_BRAND: unique symbol = Symbol('starhelm.isolation.enforcement');

/**
 * A launch path that actually applies permission restrictions. Instances can
 * only be minted inside this module graph once a real launcher exists; the
 * private symbol keeps plain objects and configuration from impersonating one.
 */
export interface IsolationEnforcement {
  readonly [ENFORCEMENT_BRAND]: true;
  readonly id: string;
  readonly purpose: SpawnPurpose;
  readonly mechanism: IsolationMechanism;
  /** When the enforcement itself was measured, not when a file was written. */
  readonly measuredAt: string;
  readonly evidencePath: string;
  /**
   * Directory where this enforcement writes durable launch records and exit
   * receipts. StarHelm reads recovery evidence from here; an enforcement that
   * cannot prove process-tree exit must leave this unset.
   */
  readonly auditDir?: string;
  /** The only spawn function real adapters may use. */
  readonly spawn: EnforcedSpawn;
}

export function isIsolationEnforcement(value: unknown): value is IsolationEnforcement {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<IsolationEnforcement> & Record<PropertyKey, unknown>;
  return (
    candidate[ENFORCEMENT_BRAND] === true &&
    typeof candidate.spawn === 'function' &&
    SPAWN_PURPOSES.some((purpose) => purpose === candidate.purpose) &&
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.mechanism === 'string' &&
    (ALLOWED_ISOLATION_MECHANISMS as readonly string[]).includes(candidate.mechanism) &&
    (candidate.auditDir === undefined ||
      (typeof candidate.auditDir === 'string' && path.isAbsolute(candidate.auditDir)))
  );
}

/**
 * Mints a branded enforcement. Only code that has verified an actual OS-level
 * launcher may call this; configuration files and plain objects cannot create
 * an enforcement because they cannot supply the branded object returned here.
 */
export function createIsolationEnforcement(input: {
  id: string;
  purpose: SpawnPurpose;
  mechanism: IsolationMechanism;
  measuredAt: string;
  evidencePath: string;
  auditDir?: string;
  spawn: EnforcedSpawn;
}): IsolationEnforcement {
  if (!input.id.trim()) throw new Error('enforcement id is required');
  if (!SPAWN_PURPOSES.includes(input.purpose)) throw new Error('invalid enforcement purpose');
  if (!(ALLOWED_ISOLATION_MECHANISMS as readonly string[]).includes(input.mechanism)) {
    throw new Error('invalid enforcement mechanism');
  }
  if (!input.measuredAt.trim()) throw new Error('enforcement measurement time is required');
  if (!input.evidencePath.trim()) throw new Error('enforcement evidence path is required');
  if (input.auditDir !== undefined && !path.isAbsolute(input.auditDir)) {
    throw new Error('enforcement audit directory must be absolute');
  }
  if (typeof input.spawn !== 'function') throw new Error('enforcement spawn function is required');
  return Object.freeze({
    [ENFORCEMENT_BRAND]: true as const,
    id: input.id,
    purpose: input.purpose,
    mechanism: input.mechanism,
    measuredAt: input.measuredAt,
    evidencePath: input.evidencePath,
    ...(input.auditDir === undefined ? {} : { auditDir: input.auditDir }),
    spawn: input.spawn,
  });
}

export interface LaunchPathStatus {
  implemented: boolean;
  reason: string;
}

function unshipped(): Readonly<LaunchPathStatus> {
  return Object.freeze({
    implemented: false,
    reason: 'no enforcing launch path is integrated for this purpose; an attestation cannot apply restrictions',
  });
}

// A purpose ships only when a real launcher has verified itself for it (Issue
// #4 wires `checks`; the two Codex entries stay refused until their own issues
// land). `shipLaunchPath` is reachable only through the verified launcher
// chain, never from configuration or plain objects.
const launchPaths: { -readonly [K in SpawnPurpose]: LaunchPathStatus } = {
  checks: unshipped(),
  'codex-readonly': unshipped(),
  'codex-write': unshipped(),
  'claude-code-readonly': unshipped(),
  'claude-code-write': unshipped(),
};

export function shipLaunchPath(purpose: SpawnPurpose): void {
  launchPaths[purpose] = Object.freeze({
    implemented: true,
    reason: 'an enforcing launch path for this purpose is integrated in this build',
  });
}

/** Compatibility summary: implemented only when every real path is implemented. */
export const LAUNCH_PATH_STATUS: Readonly<LaunchPathStatus> = Object.freeze({
  implemented: SPAWN_PURPOSES.every((purpose) => launchPaths[purpose].implemented),
  reason: 'see the per-purpose launch path status',
});

export function describeLaunchPath(purpose?: SpawnPurpose): LaunchPathStatus {
  return { ...(purpose === undefined ? LAUNCH_PATH_STATUS : launchPaths[purpose]) };
}
