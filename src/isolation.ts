import type { ChildProcess } from 'node:child_process';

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
 *   3. flipping `LAUNCH_PATH_STATUS.implemented` only after that measurement.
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

/**
 * Hard-coded to false until an enforcing launcher is integrated AND measured on
 * this platform. Flipping this without the launcher would turn an attestation
 * file back into a permission bypass.
 */
export const LAUNCH_PATH_STATUS: LaunchPathStatus = Object.freeze({
  implemented: false,
  reason:
    'this build ships no enforcing launch path; a measurement file cannot apply permission restrictions by itself',
});

export function describeLaunchPath(): LaunchPathStatus {
  return { ...LAUNCH_PATH_STATUS };
}
