import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RawIsolationAttestation } from './config.js';
import { ErrorCode, fail } from './errors.js';
import {
  ALLOWED_ISOLATION_MECHANISMS,
  LAUNCH_PATH_STATUS,
  isIsolationEnforcement,
  type IsolationEnforcement,
  type IsolationMechanism,
} from './isolation.js';

export { ALLOWED_ISOLATION_MECHANISMS };
export type { IsolationMechanism };

/**
 * Permission posture for the two places where StarHelm would run third-party
 * code: the real Codex CLI adapters and the formal check runner.
 *
 * A worktree is NOT a sandbox. There is deliberately no force flag and no
 * fallback to a plain child process. An attestation file is only a record of a
 * measurement: it is never sufficient on its own, and this build ships no
 * enforcing launcher, so real execution is refused even when the attestation is
 * complete and its evidence file exists.
 */
export type SpawnPurpose = 'codex-readonly' | 'codex-write' | 'checks';

export const PURPOSE_LABEL: Record<SpawnPurpose, string> = {
  'codex-readonly': 'read-only Codex call (Helm)',
  'codex-write': 'write-capable Codex execution agent',
  checks: 'formal check',
};

export interface AttestationInspection {
  present: boolean;
  /** True when the record is internally consistent and its evidence exists. */
  accepted: boolean;
  mechanism?: string;
  enforcementId?: string;
  verifiedAt?: string;
  verifiedBy?: string;
  evidencePath?: string;
  issues: string[];
}

export interface EnforcementInspection {
  required: true;
  bound: boolean;
  id?: string;
  mechanism?: string;
  launchPathImplemented: boolean;
  reason: string;
}

export interface IsolationStatus {
  verified: boolean;
  reason: string;
  missing: string[];
  attestation: AttestationInspection;
  enforcement: EnforcementInspection;
  // Convenience mirrors for reports.
  mechanism?: string;
  verifiedAt?: string;
  verifiedBy?: string;
  evidencePath?: string;
}

export class PermissionGate {
  private readonly attestation: RawIsolationAttestation | undefined;
  private readonly enforcement: IsolationEnforcement | null;
  private readonly now: () => Date;

  constructor(
    attestation?: RawIsolationAttestation,
    options: { now?: () => Date; enforcement?: IsolationEnforcement | null } = {},
  ) {
    this.attestation = attestation;
    this.now = options.now ?? (() => new Date());
    this.enforcement = options.enforcement && isIsolationEnforcement(options.enforcement)
      ? options.enforcement
      : null;
  }

  /**
   * Re-validates everything on every call: the recorded attestation and the
   * launch path that would actually enforce the restriction.
   */
  status(): IsolationStatus {
    const launch = LAUNCH_PATH_STATUS;
    const enforcement = this.enforcement;
    const attestation = this.inspectAttestation(enforcement);

    const enforcementInspection: EnforcementInspection = {
      required: true,
      bound: enforcement !== null,
      launchPathImplemented: launch.implemented,
      reason: enforcement
        ? launch.implemented
          ? 'an enforcing launch path is bound'
          : launch.reason
        : launch.reason,
      ...(enforcement === null
        ? {}
        : { id: enforcement.id, mechanism: enforcement.mechanism }),
    };

    const missing: string[] = [];
    if (enforcement === null) missing.push('enforcement:bound');
    if (!launch.implemented) missing.push('enforcement:implemented');
    if (!attestation.present) missing.push('attestation:missing');
    missing.push(...attestation.issues.map((issue) => `attestation:${issue}`));

    const verified = enforcement !== null && launch.implemented && attestation.accepted;
    let reason: string;
    if (!launch.implemented) {
      reason =
        'real execution is hard-refused: no enforcing launch path is integrated in this build, and an attestation file cannot apply permission restrictions';
    } else if (enforcement === null) {
      reason = 'real execution is refused: no isolation enforcement is bound to the launch path';
    } else if (!attestation.accepted) {
      reason = `real execution is refused: isolation attestation is missing or invalid (${attestation.issues.join(', ')})`;
    } else {
      reason = 'isolation enforcement is bound and attested';
    }

    return {
      verified,
      reason,
      missing,
      attestation,
      enforcement: enforcementInspection,
      ...(attestation.mechanism === undefined ? {} : { mechanism: attestation.mechanism }),
      ...(attestation.verifiedAt === undefined ? {} : { verifiedAt: attestation.verifiedAt }),
      ...(attestation.verifiedBy === undefined ? {} : { verifiedBy: attestation.verifiedBy }),
      ...(attestation.evidencePath === undefined ? {} : { evidencePath: attestation.evidencePath }),
    };
  }

  private inspectAttestation(enforcement: IsolationEnforcement | null): AttestationInspection {
    const a = this.attestation;
    if (!a) {
      return { present: false, accepted: false, issues: ['missing'] };
    }
    const issues: string[] = [];
    if (!(ALLOWED_ISOLATION_MECHANISMS as readonly string[]).includes(a.mechanism)) {
      issues.push(`mechanism:${a.mechanism}`);
    }
    if (Number.isNaN(Date.parse(a.verifiedAt))) issues.push('verifiedAt:invalid');
    if (!a.verifiedBy.trim()) issues.push('verifiedBy:empty');
    if (!path.isAbsolute(a.evidencePath)) issues.push('evidencePath:absolute');
    if (enforcement) {
      if (!a.enforcementId) issues.push('enforcementId:missing');
      else if (a.enforcementId !== enforcement.id) issues.push('enforcementId:mismatch');
    }

    let evidenceText = '';
    if (!existsSync(a.evidencePath) || !statSync(a.evidencePath).isFile()) {
      issues.push('evidencePath:exists');
    } else {
      try {
        evidenceText = readFileSync(a.evidencePath, 'utf8');
      } catch {
        issues.push('evidencePath:readable');
      }
      if (evidenceText.trim().length < 50) issues.push('evidencePath:substantive');
      else if (!evidenceText.includes(a.mechanism)) issues.push('evidencePath:mentionsMechanism');
    }

    return {
      present: true,
      accepted: issues.length === 0,
      mechanism: a.mechanism,
      ...(a.enforcementId === undefined ? {} : { enforcementId: a.enforcementId }),
      verifiedAt: a.verifiedAt,
      verifiedBy: a.verifiedBy,
      evidencePath: a.evidencePath,
      issues,
    };
  }

  /**
   * Returns the enforcement a real adapter must spawn through, or throws.
   * This build never returns: no enforcing launcher is implemented.
   */
  requireEnforcement(purpose: SpawnPurpose): IsolationEnforcement {
    const status = this.status();
    if (status.verified && this.enforcement) return this.enforcement;
    fail(
      ErrorCode.PermissionUnverified,
      `refusing to start ${PURPOSE_LABEL[purpose]}: ${status.reason}`,
      { purpose, ...status },
    );
  }

  /** Throws PERMISSION_UNVERIFIED unless a real enforcing path is verified. */
  assert(purpose: SpawnPurpose): void {
    this.requireEnforcement(purpose);
  }
}
