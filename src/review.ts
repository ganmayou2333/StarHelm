import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { collectChangeSet, computeDiffSha } from './git.js';
import type { ReportModel, ReportChangeFile, ReportPlan } from './report.js';
import type { TaskStatus } from './state.js';

const MAX_PATCH_CHARS = 150_000;
const MAX_LOG_CHARS = 20_000;

export interface ReviewCheckView {
  id: string;
  title: string;
  commandLine: string;
  required: boolean;
  status: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number | null;
  logPath: string | null;
  logSha256: string | null;
  /** The persisted log file exists and is readable. */
  logAvailable: boolean;
  /** Null when there is no persisted hash to compare against. */
  logShaMatch: boolean | null;
  /** The persisted log content (truncated with a marker when large). */
  logExcerpt: string | null;
  logTruncated: boolean;
}

export interface TaskReviewView {
  schemaVersion: 1;
  taskId: string;
  generatedAt: string;
  goal: string;
  status: TaskStatus;
  outcome: string;
  /** 人工确认 / 待人工确认 / 可供人工审阅 / 失败 / 未验证 — 术语见 GLOSSARY。 */
  reviewState: { kind: string; reasons: string[] };
  repo: {
    path: string;
    baseSha: string;
    branch: string;
    worktreePath: string;
    artifactsDir: string;
    worktreeExists: boolean;
  };
  plan: ReportPlan | null;
  approval: { approvedBy: string; at: string; planHash: string } | null;
  rejection: { rejectedBy: string; reason: string; at: string } | null;
  checks: ReviewCheckView[];
  changes: {
    diffPath: string | null;
    diffSha256: string | null;
    postCheckDiffSha256: string | null;
    files: ReportChangeFile[];
    shortStat: string;
    capturedAt: string | null;
    /** 受检快照（diff.patch）存在且字节哈希与登记一致。 */
    snapshotAvailable: boolean;
    snapshotShaMatch: boolean | null;
    /** 受检快照的逐行 diff（与登记的 sha256 对应的那份文件）。 */
    patch: string | null;
    patchTruncated: boolean;
  } | null;
  acceptance: ReportModel['acceptance'];
  evidenceChain: ReportModel['evidenceChain'];
  /** 受检快照与当前 worktree 的漂移检测。 */
  drift: {
    /** 当前 worktree 相对基线的 diff 指纹；只读临时索引计算，不改变 Git 状态。 */
    liveDiffSha256: string | null;
    matchesCaptured: boolean | null;
    note: string;
  };
  unverifiedReason?: string;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function reviewKindOf(model: ReportModel): { kind: string; reasons: string[] } {
  const status = model.status;
  if (status === 'awaiting_approval') {
    return { kind: 'awaiting_approval', reasons: ['任务单待人工确认；确认发生在执行前，不是对最终改动的批准'] };
  }
  if (status === 'rejected') {
    return { kind: 'rejected', reasons: model.rejection ? [model.rejection.reason] : ['任务单已被拒绝'] };
  }
  if (status === 'ready_for_review') {
    return { kind: 'ready_for_review', reasons: ['可供人工审阅（ready_for_review）；这不表示交付已被接受，也不表示改动已提交或合并'] };
  }
  if (status === 'failed') {
    return { kind: 'failed', reasons: model.failure ? [`${model.failure.code}: ${model.failure.reason}`] : model.outcomeReasons };
  }
  if (status === 'unverified') {
    return {
      kind: 'unverified',
      reasons: [...(model.unverifiedReason ? [model.unverifiedReason] : []), ...model.outcomeReasons],
    };
  }
  if (status === 'cancelled') return { kind: 'cancelled', reasons: ['任务已取消；现场与证据保留'] };
  if (status === 'interrupted') return { kind: 'interrupted', reasons: ['任务在执行中被中断；未自动续跑或重派'] };
  return { kind: status, reasons: model.outcomeReasons };
}

function truncate(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

function reviewChecks(model: ReportModel): ReviewCheckView[] {
  return model.checks.map((check) => {
    const available = check.logPath !== null && existsSync(check.logPath);
    let shaMatch: boolean | null = null;
    let excerpt: string | null = null;
    let truncated = false;
    if (available && check.logPath) {
      if (check.logSha256 !== null) shaMatch = sha256File(check.logPath) === check.logSha256;
      const content = readFileSync(check.logPath, 'utf8');
      const cut = truncate(content, MAX_LOG_CHARS);
      excerpt = cut.text;
      truncated = cut.truncated;
    }
    return {
      id: check.id,
      title: check.title,
      commandLine: check.commandLine,
      required: check.required,
      status: check.status,
      exitCode: check.exitCode,
      timedOut: check.timedOut,
      durationMs: check.durationMs,
      logPath: check.logPath,
      logSha256: check.logSha256,
      logAvailable: available,
      logShaMatch: shaMatch,
      logExcerpt: excerpt,
      logTruncated: truncated,
    };
  });
}

function reviewChanges(model: ReportModel): TaskReviewView['changes'] {
  const changes = model.changes;
  if (!changes) return null;
  const snapshotAvailable = changes.diffPath !== null && existsSync(changes.diffPath);
  let snapshotShaMatch: boolean | null = null;
  let patch: string | null = null;
  let patchTruncated = false;
  if (snapshotAvailable && changes.diffPath) {
    const content = readFileSync(changes.diffPath, 'utf8');
    // The recorded fingerprint covers the file list plus the patch text; the
    // artifact file must still reproduce it byte for byte.
    if (changes.diffSha256 !== null) {
      snapshotShaMatch = computeDiffSha(content, changes.files) === changes.diffSha256;
    }
    const cut = truncate(content, MAX_PATCH_CHARS);
    patch = cut.text;
    patchTruncated = cut.truncated;
  }
  return {
    diffPath: changes.diffPath,
    diffSha256: changes.diffSha256,
    postCheckDiffSha256: changes.postCheckDiffSha256,
    files: changes.files,
    shortStat: changes.shortStat,
    capturedAt: changes.capturedAt,
    snapshotAvailable,
    snapshotShaMatch,
    patch,
    patchTruncated,
  };
}

/**
 * Builds the read-only review view (Issue #9) from a persisted report model.
 * The only filesystem writes are a throwaway Git index in the OS temp dir,
 * used to fingerprint the live worktree; the repository, the worktree and Git
 * state are never modified, and there is no commit/push/merge entry point.
 */
export async function buildReviewView(
  model: ReportModel,
  options: { now: () => Date },
): Promise<TaskReviewView> {
  const changes = reviewChanges(model);
  const worktreeExists = model.preserved.worktreeExists && existsSync(model.repo.worktreePath);

  let liveDiffSha256: string | null = null;
  let matchesCaptured: boolean | null = null;
  let driftNote: string;
  if (!worktreeExists) {
    driftNote = 'worktree 不存在（可能已清理或证据不可用），无法比较当前状态';
  } else {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'starhelm-review-'));
    try {
      const changeSet = await collectChangeSet({
        worktreePath: model.repo.worktreePath,
        baseSha: model.repo.baseSha,
        tempIndexPath: path.join(tempDir, `index-${randomUUID()}`),
      });
      liveDiffSha256 = computeDiffSha(changeSet.patch, changeSet.files);
      const captured = changes?.diffSha256 ?? null;
      if (captured === null) {
        driftNote = '受检快照不可用，无法比较当前 worktree 与受检版本';
      } else {
        matchesCaptured = liveDiffSha256 === captured;
        const snapshotSuffix = changes?.snapshotAvailable ? '' : '（受检 diff 文件不可用，但指纹仍在案）';
        driftNote = (matchesCaptured
          ? '当前 worktree 与受检快照一致'
          : '注意：当前 worktree 与受检快照发生漂移，受检 diff 不再代表现场') + snapshotSuffix;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  return {
    schemaVersion: 1,
    taskId: model.taskId,
    generatedAt: options.now().toISOString(),
    goal: model.goal,
    status: model.status,
    outcome: model.outcome,
    reviewState: reviewKindOf(model),
    repo: {
      path: model.repo.path,
      baseSha: model.repo.baseSha,
      branch: model.repo.branch,
      worktreePath: model.repo.worktreePath,
      artifactsDir: model.repo.artifactsDir,
      worktreeExists,
    },
    plan: model.plan,
    approval: model.approval,
    rejection: model.rejection,
    checks: reviewChecks(model),
    changes,
    acceptance: model.acceptance,
    evidenceChain: model.evidenceChain,
    drift: { liveDiffSha256, matchesCaptured, note: driftNote },
    ...(model.unverifiedReason === undefined ? {} : { unverifiedReason: model.unverifiedReason }),
  };
}
