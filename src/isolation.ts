import type { ChildProcess } from 'node:child_process';

export const SPAWN_PURPOSES = ['checks', 'codex-readonly', 'codex-write'] as const;
export type SpawnPurpose = (typeof SPAWN_PURPOSES)[number];

/**
 * Isolation is a launch-path property, not a configuration property.
 *
 * An attestation file records that someone measured a boundary. It cannot apply
 * any restriction by itself, so it must never authorise a spawn. Spawning is
 * only possible through an `IsolationEnforcement`, which carries the actual
 * OS-level launcher. The brand symbol below is module-private and this build
 * ships no factory for it: there is no enforcing launcher to bind yet, so every
 * real path refuses by construction.
 *
 * Adding a real implementation requires:
 *   1. a launcher that really applies the restriction (Job Object + restricted
 *      token, AppContainer, ...),
 *   2. measurement evidence produced by attempts to escape it,
 *   3. enabling only the separately measured purpose.
 */
export const ALLOWED_ISOLATION_MECHANISMS = [
  'windows-job-object-restricted-token',
  'windows-appcontainer-token',
  'windows-sandbox-api',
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
    (ALLOWED_ISOLATION_MECHANISMS as readonly string[]).includes(candidate.mechanism)
  );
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

// A successful check implementation must not change the two Codex entries.
const launchPaths = Object.freeze({
  checks: unshipped(),
  'codex-readonly': unshipped(),
  'codex-write': unshipped(),
});

/** Compatibility summary: implemented only when every real path is implemented. */
export const LAUNCH_PATH_STATUS: Readonly<LaunchPathStatus> = Object.freeze({
  implemented: SPAWN_PURPOSES.every((purpose) => launchPaths[purpose].implemented),
  reason: 'see the per-purpose launch path status',
});

export function describeLaunchPath(purpose?: SpawnPurpose): LaunchPathStatus {
  return { ...(purpose === undefined ? LAUNCH_PATH_STATUS : launchPaths[purpose]) };
}
