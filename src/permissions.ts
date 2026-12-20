import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RawIsolationAttestation } from './config.js';
import { ErrorCode, fail } from './errors.js';
import {
  ALLOWED_ISOLATION_MECHANISMS,
  SPAWN_PURPOSES,
  describeLaunchPath,
  isIsolationEnforcement,
  type IsolationEnforcement,
  type IsolationMechanism,
  type SpawnPurpose,
} from './isolation.js';

export { ALLOWED_ISOLATION_MECHANISMS };
export type { IsolationMechanism, SpawnPurpose };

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
export const PURPOSE_LABEL: Record<SpawnPurpose, string> = {
  'codex-readonly': 'read-only Codex call (Helm)',
  'codex-write': 'write-capable Codex execution agent',
  checks: 'formal check',
  'claude-code-readonly': 'read-only Claude Code call (Helm)',
  'claude-code-write': 'write-capable Claude Code execution agent',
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

export interface PurposeIsolationStatus {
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

/** Aggregate fields summarize all purposes; only a specific purpose can authorize a launch. */
export interface IsolationStatus extends PurposeIsolationStatus {
  byPurpose: Record<SpawnPurpose, PurposeIsolationStatus>;
}

export class PermissionGate {
  /** Legacy single attestation; only a fallback for purposes without their own record. */
  private readonly attestation: RawIsolationAttestation | undefined;
  /** Purpose-bound attestations; each purpose is measured against its own record. */
  private readonly attestations: ReadonlyMap<SpawnPurpose, RawIsolationAttestation>;
  /** Purpose-bound enforcements; each purpose can only ever use its own. */
  private readonly enforcements: ReadonlyMap<SpawnPurpose, IsolationEnforcement>;
  private readonly now: () => Date;

  constructor(
    attestation?: RawIsolationAttestation,
    options: {
      now?: () => Date;
      enforcement?: IsolationEnforcement | null;
      /** Purpose-keyed enforcements; duplicates for one purpose are rejected. */
      enforcements?: readonly IsolationEnforcement[];
      /**
       * Purpose-keyed attestations (Issue #118). Each purpose's launch path has
       * its own enforcement id, evidence file and measurement time, so one
       * shared record cannot bind several purposes at once.
       */
      attestations?: Partial<Record<SpawnPurpose, RawIsolationAttestation>>;
    } = {},
  ) {
    this.attestation = attestation;
    this.now = options.now ?? (() => new Date());
    const attestationMap = new Map<SpawnPurpose, RawIsolationAttestation>();
    for (const [purpose, record] of Object.entries(options.attestations ?? {})) {
      if (!(SPAWN_PURPOSES as readonly string[]).includes(purpose)) {
        fail(ErrorCode.ConfigInvalid, `attestation bound for unknown purpose ${purpose}`, { purpose });
      }
      if (!record || typeof record !== 'object') {
        fail(ErrorCode.ConfigInvalid, `attestation for purpose ${purpose} must be an object`, { purpose });
      }
      attestationMap.set(purpose as SpawnPurpose, record);
    }
    this.attestations = attestationMap;
    const map = new Map<SpawnPurpose, IsolationEnforcement>();
    if (options.enforcement && isIsolationEnforcement(options.enforcement)) {
      map.set(options.enforcement.purpose, options.enforcement);
    }
    for (const item of options.enforcements ?? []) {
      if (!isIsolationEnforcement(item)) continue;
      if (map.has(item.purpose)) {
        fail(ErrorCode.ConfigInvalid, `multiple enforcements bound for purpose ${item.purpose}`, { purpose: item.purpose });
      }
      map.set(item.purpose, item);
    }
    this.enforcements = map;
  }

  /**
   * Re-validates everything on every call: the recorded attestation and the
   * launch path that would actually enforce the restriction.
   */
  status(): IsolationStatus {
    const byPurpose = {
      checks: this.inspectPurpose('checks'),
      'codex-readonly': this.inspectPurpose('codex-readonly'),
      'codex-write': this.inspectPurpose('codex-write'),
      'claude-code-readonly': this.inspectPurpose('claude-code-readonly'),
      'claude-code-write': this.inspectPurpose('claude-code-write'),
    };
    const all = SPAWN_PURPOSES.map((purpose) => byPurpose[purpose]);
    const verified = all.every((status) => status.verified);
    const reason = verified
      ? 'all real launch paths are verified'
      : `real launch paths not authorized: ${SPAWN_PURPOSES.filter((purpose) => !byPurpose[purpose].verified).join(', ')}`;
    // The legacy top-level attestation record stays the raw inspection of the
    // shared `isolation` entry; without one it mirrors the checks purpose.
    const attestation = this.attestation
      ? this.inspectAttestation(this.attestation)
      : byPurpose.checks.attestation;
    return {
      ...byPurpose.checks,
      verified,
      reason,
      attestation,
      missing: [...new Set(all.flatMap((status) => status.missing))],
      enforcement: {
        required: true,
        bound: all.every((status) => status.enforcement.bound),
        launchPathImplemented: all.every((status) => status.enforcement.launchPathImplemented),
        reason,
      },
      byPurpose,
    };
  }

  /** The record that speaks for this purpose: its own, else the legacy shared one. */
  private attestationFor(purpose: SpawnPurpose): RawIsolationAttestation | undefined {
    return this.attestations.get(purpose) ?? this.attestation;
  }

  private inspectPurpose(purpose: SpawnPurpose): PurposeIsolationStatus {
    const launch = describeLaunchPath(purpose);
    const enforcement = this.enforcements.get(purpose) ?? null;
    const record = this.inspectAttestation(this.attestationFor(purpose));
    const issues = [...record.issues];
    if (record.present && enforcement) {
      if (!record.enforcementId) issues.push('enforcementId:missing');
      else if (record.enforcementId !== enforcement.id) issues.push('enforcementId:mismatch');
      if (record.mechanism !== enforcement.mechanism) issues.push('mechanism:mismatch');
      if (record.evidencePath !== enforcement.evidencePath) issues.push('evidencePath:mismatch');
      if (record.verifiedAt !== enforcement.measuredAt) issues.push('verifiedAt:mismatch');
    }
    const attestation = { ...record, issues, accepted: record.present && issues.length === 0 };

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

  private inspectAttestation(a: RawIsolationAttestation | undefined): AttestationInspection {
    if (!a) {
      return { present: false, accepted: false, issues: ['missing'] };
    }
    const issues: string[] = [];
    if (!(ALLOWED_ISOLATION_MECHANISMS as readonly string[]).includes(a.mechanism)) {
      issues.push(`mechanism:${a.mechanism}`);
    }
    const verifiedTime = Date.parse(a.verifiedAt);
    if (Number.isNaN(verifiedTime)) issues.push('verifiedAt:invalid');
    else if (verifiedTime > this.now().getTime()) issues.push('verifiedAt:future');
    if (!a.verifiedBy.trim()) issues.push('verifiedBy:empty');
    if (!path.isAbsolute(a.evidencePath)) issues.push('evidencePath:absolute');

    if (path.isAbsolute(a.evidencePath)) {
      try {
        const stat = statSync(a.evidencePath, { throwIfNoEntry: false });
        if (!stat?.isFile()) issues.push('evidencePath:exists');
        else if (stat.size > 1024 * 1024) issues.push('evidencePath:tooLarge');
        else {
          const evidenceText = readFileSync(a.evidencePath, 'utf8');
          if (evidenceText.trim().length < 50) issues.push('evidencePath:substantive');
          else if (!evidenceText.includes(a.mechanism)) issues.push('evidencePath:mentionsMechanism');
        }
      } catch {
        issues.push('evidencePath:readable');
      }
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
    const status = this.inspectPurpose(purpose);
    const bound = this.enforcements.get(purpose);
    if (status.verified && bound) return bound;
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
