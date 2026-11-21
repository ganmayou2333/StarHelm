import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RawIsolationAttestation } from './config.js';
import { ErrorCode, fail } from './errors.js';

/**
 * Permission posture for the two places where StarHelm would run third-party
 * code: the real Codex CLI adapters and the formal check runner.
 *
 * A worktree is NOT a sandbox. Until the Windows permission boundary has been
 * measured and recorded on this machine, those adapters refuse to run. There is
 * deliberately no "force" flag and no fell-back-to-a-plain-child-process path:
 * silently downgrading isolation would turn an unverified boundary into a false
 * claim of safety.
 */
export const ALLOWED_ISOLATION_MECHANISMS = [
  'windows-job-object-restricted-token',
  'windows-appcontainer-token',
  'windows-sandbox-api',
] as const;

export type IsolationMechanism = (typeof ALLOWED_ISOLATION_MECHANISMS)[number];

export type SpawnPurpose = 'codex-readonly' | 'codex-write' | 'checks';

export const PURPOSE_LABEL: Record<SpawnPurpose, string> = {
  'codex-readonly': 'read-only Codex call (Helm)',
  'codex-write': 'write-capable Codex execution agent',
  checks: 'formal check',
};

export interface IsolationStatus {
  verified: boolean;
  reason: string;
  mechanism?: string;
  verifiedAt?: string;
  verifiedBy?: string;
  evidencePath?: string;
  missing: string[];
}

export class PermissionGate {
  private readonly attestation: RawIsolationAttestation | undefined;
  private readonly now: () => Date;

  constructor(attestation?: RawIsolationAttestation, options: { now?: () => Date } = {}) {
    this.attestation = attestation;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Re-validates the attestation on every call. The record is only trusted when
   * its mechanism is one this build knows, the evidence file exists and is
   * non-trivial, and the evidence mentions the mechanism it claims to prove.
   */
  status(): IsolationStatus {
    if (!this.attestation) {
      return {
        verified: false,
        reason:
          'no isolation attestation is configured; real Codex adapters and formal checks refuse to run',
        missing: ['isolation'],
      };
    }
    const a = this.attestation;
    const missing: string[] = [];

    if (!(ALLOWED_ISOLATION_MECHANISMS as readonly string[]).includes(a.mechanism)) {
      missing.push(`mechanism:${a.mechanism}`);
    }
    const verifiedAtMs = Date.parse(a.verifiedAt);
    if (Number.isNaN(verifiedAtMs)) missing.push('verifiedAt');
    if (!a.verifiedBy.trim()) missing.push('verifiedBy');
    if (!path.isAbsolute(a.evidencePath)) missing.push('evidencePath:absolute');

    let evidenceText = '';
    if (!existsSync(a.evidencePath) || !statSync(a.evidencePath).isFile()) {
      missing.push('evidencePath:exists');
    } else {
      try {
        evidenceText = readFileSync(a.evidencePath, 'utf8');
      } catch {
        missing.push('evidencePath:readable');
      }
      if (evidenceText.trim().length < 50) missing.push('evidencePath:substantive');
      else if (!evidenceText.includes(a.mechanism)) missing.push('evidencePath:mentionsMechanism');
    }

    if (missing.length > 0) {
      return {
        verified: false,
        reason: 'isolation attestation is incomplete or cannot be verified',
        missing,
        mechanism: a.mechanism,
        verifiedAt: a.verifiedAt,
        verifiedBy: a.verifiedBy,
        evidencePath: a.evidencePath,
      };
    }

    return {
      verified: true,
      reason: 'isolation attestation verified',
      mechanism: a.mechanism,
      verifiedAt: a.verifiedAt,
      verifiedBy: a.verifiedBy,
      evidencePath: a.evidencePath,
      missing: [],
    };
  }

  /** Throws PERMISSION_UNVERIFIED unless the boundary has been proven. */
  assert(purpose: SpawnPurpose): void {
    const status = this.status();
    if (status.verified) return;
    fail(
      ErrorCode.PermissionUnverified,
      `refusing to start ${PURPOSE_LABEL[purpose]}: the Windows permission boundary is not verified on this machine`,
      { purpose, ...status },
    );
  }
}
