import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  ErrorCode,
  FakeCheckExecutor,
  FakeHelm,
  StarHelmError,
  defaultAcceptance,
  writeWorktreeFile,
  type CheckConfig,
} from '../src/index.js';
import {
  baseConfig,
  createWorkspace,
  executorWriting,
  openInstance,
  type Workspace,
} from './helpers.js';

function check(id: string, required: boolean): CheckConfig {
  return {
    id,
    title: `${id} check`,
    command: 'node',
    args: ['-e', '0'],
    cwd: '.',
    required,
    timeoutMs: 15_000,
  };
}

async function setup(
  t: TestContext,
  workspace: Workspace,
  options: {
    checks?: CheckConfig[];
    checkExecutor?: FakeCheckExecutor;
    helm?: FakeHelm;
  } = {},
): Promise<{
  instance: Awaited<ReturnType<typeof openInstance>>;
  helm: FakeHelm;
  checkExecutor: FakeCheckExecutor;
}> {
  const helm = options.helm ?? new FakeHelm();
  const checkExecutor = options.checkExecutor ?? new FakeCheckExecutor();
  const config = baseConfig(workspace, options.checks ? { checks: options.checks } : {});
  const instance = await openInstance(workspace, {
    helm,
    executor: executorWriting(),
    checkExecutor,
    config,
  });
  t.after(() => instance.close());
  return { instance, helm, checkExecutor };
}

async function runApproved(instance: Awaited<ReturnType<typeof openInstance>>, goal: string) {
  const task = await instance.createTask({ goal });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  return instance.runTask(task.id);
}

test('a failing required check fails the task and no acceptance happens', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const checkExecutor = new FakeCheckExecutor({ unit: { status: 'failed', exitCode: 1 } });
  const { instance, helm } = await setup(t, workspace, { checkExecutor });

  const finished = await runApproved(instance, 'failing check');

  assert.equal(finished.status, 'failed');
  assert.equal(finished.outcome, 'failed');
  assert.equal(finished.failure?.code, 'CHECK_FAILED');
  assert.equal(helm.acceptCalls.length, 0, 'Helm does not get to override a failed check');
  const run = finished.checks[0].latestRun;
  assert.equal(run?.status, 'failed');
  assert.equal(run?.exit_code, 1);
  assert.ok(run?.log_sha256, 'failed check log is still evidence');

  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'failed');
  assert.equal(report.checkSummary.allRequiredPassed, false);
  assert.equal(report.checkSummary.requiredFailed, 1);
  assert.ok(report.checks[0].logPath, 'report points at the failing log');
});

test('a failing non-required check does not block review', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const checkExecutor = new FakeCheckExecutor({ unit: {}, lint: { status: 'failed', exitCode: 2 } });
  const { instance } = await setup(t, workspace, {
    checks: [check('unit', true), check('lint', false)],
    checkExecutor,
  });

  const finished = await runApproved(instance, 'non-required failure');

  assert.equal(finished.status, 'ready_for_review');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.checkSummary.requiredPassed, 1);
  assert.equal(report.checkSummary.requiredFailed, 0);
  assert.equal(report.checkSummary.total, 2);
});

test('no required formal check means unverified, not passed and not "check failed"', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const { instance, helm } = await setup(t, workspace, { checks: [check('lint', false)] });

  const finished = await runApproved(instance, 'no required checks');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'NO_REQUIRED_CHECKS');
  assert.equal(helm.acceptCalls.length, 0);
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'unverified');
  assert.equal(report.evidenceChain.requiredChecksPresent, false);
});

test('a required check without persisted log evidence leaves the task unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const checkExecutor = new FakeCheckExecutor({ unit: { status: 'passed', skipLog: true } });
  const { instance } = await setup(t, workspace, { checkExecutor });

  const finished = await runApproved(instance, 'missing log');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.failure?.code, 'CHECK_EVIDENCE_MISSING');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.checkSummary.evidenceComplete, false);
});

test('a required launcher error is not a test failure even when it produced a diagnostic log', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const checkExecutor = new FakeCheckExecutor({ unit: { status: 'error', exitCode: null, logText: 'launcher error' } });
  const { instance, helm } = await setup(t, workspace, { checkExecutor });

  const result = await runApproved(instance, 'launcher could not run the check');
  assert.equal(result.status, 'unverified');
  assert.equal(result.failure?.code, 'CHECK_EVIDENCE_MISSING');
  assert.equal(result.checks[0].latestRun?.status, 'error');
  assert.ok(result.checks[0].latestRun?.log_sha256, 'completed diagnostic log remains available');
  const report = workspace.readReportJson(result) as any;
  assert.equal(report.checkSummary.requiredFailed, 0);
  assert.equal(report.checkSummary.requiredUnverified, 1);
  assert.equal(report.checkSummary.evidenceComplete, false);
  assert.equal(helm.acceptCalls.length, 0);
});

test('contradictory check status and exit code cannot count as passing evidence', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const checkExecutor = new FakeCheckExecutor({ unit: { status: 'passed', exitCode: 42 } });
  const { instance, helm } = await setup(t, workspace, { checkExecutor });

  const result = await runApproved(instance, 'inconsistent check result');
  assert.equal(result.status, 'unverified');
  assert.equal(result.checks[0].latestRun?.status, 'error');
  assert.equal(result.checks[0].latestRun?.exit_code, 42);
  assert.match(result.checks[0].latestRun?.error ?? '', /exit code/);
  assert.equal(helm.acceptCalls.length, 0);
});

test('a worktree change after the checks leaves the task unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const checkExecutor = new FakeCheckExecutor({
    unit: {
      after: (context) => {
        writeWorktreeFile(context.worktreePath, 'src/after-check.ts', 'export const late = true;\n');
      },
    },
  });
  const { instance, helm } = await setup(t, workspace, { checkExecutor });

  const finished = await runApproved(instance, 'drift after checks');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'EVIDENCE_DRIFT');
  assert.match(finished.failure?.reason ?? '', /changed after execution/);
  assert.equal(helm.acceptCalls.length, 0, 'stale evidence never reaches acceptance');
  assert.ok(finished.worktreeExists, 'scene preserved for inspection');

  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'unverified');
  assert.equal(report.evidenceChain.diffStable, false);
  assert.notEqual(report.changes.diffSha256, report.changes.postCheckDiffSha256);
  assert.ok(report.unverifiedReason, 'report states why the task is unverified');
  assert.ok(workspace.readReportMarkdown(finished).includes('未验证原因'));
});

test('acceptance that reviewed a different diff leaves the task unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  helm.setAccept((request) => ({
    ...defaultAcceptance(request),
    reviewedDiffSha256: '0'.repeat(64),
  }));
  const { instance } = await setup(t, workspace, { helm });

  const finished = await runApproved(instance, 'stale acceptance');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'EVIDENCE_DRIFT');
  assert.match(finished.failure?.reason ?? '', /different diff/);
  assert.equal(finished.acceptance?.approved, true, 'the raw approval is retained as evidence');
  assert.ok(finished.worktreeExists, 'scene preserved for inspection');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'unverified');
  assert.equal(report.evidenceChain.acceptanceMatchesDiff, false);
  assert.equal(report.acceptance.reviewedDiffSha256, '0'.repeat(64));
});

test('malformed acceptance output leaves the task unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  helm.setAccept(() => ({ approved: true }));
  const { instance } = await setup(t, workspace, { helm });

  const finished = await runApproved(instance, 'malformed acceptance');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'HELM_INVALID_ACCEPTANCE');
  assert.ok(finished.worktreeExists, 'scene preserved for inspection');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'unverified');
  assert.ok(report.unverifiedReason, 'report states the invalid acceptance reason');
});

test('acceptance missing a criterion assessment leaves the task unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  helm.setAccept((request) => {
    const base = defaultAcceptance(request);
    return { ...base, criteria: base.criteria.slice(0, 1) };
  });
  const { instance } = await setup(t, workspace, { helm });

  const finished = await runApproved(instance, 'partial assessment');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'HELM_INVALID_ACCEPTANCE');
  assert.match(finished.failure?.reason ?? '', /missing assessment/);
  assert.ok(finished.worktreeExists, 'scene preserved for inspection');
});

test('Helm may refuse even when every check passed', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  helm.setAccept((request) => ({
    approved: false,
    reasons: ['the diff does not implement the goal'],
    reviewedDiffSha256: request.changes.diffSha256,
    criteria: request.draft.acceptanceCriteria.map((criterion) => ({
      id: criterion.id,
      satisfied: false,
      note: 'not implemented',
    })),
  }));
  const { instance } = await setup(t, workspace, { helm });

  const finished = await runApproved(instance, 'Helm rejects');

  assert.equal(finished.status, 'failed');
  assert.equal(finished.failure?.code, 'HELM_REJECTED');
  assert.ok(finished.worktreeExists, 'scene preserved');
  assert.ok(
    path.isAbsolute(finished.artifactsDir) && workspace.readReportMarkdown(finished).length > 0,
    'report written on rejection',
  );
});

test('an acceptance call without a structured answer leaves the task unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  helm.setAccept(() => {
    // The real Codex CLI shape when the answer is missing: a JSONL stream with
    // no parseable structured answer. The adapter raises HELM_CALL_FAILED.
    throw new StarHelmError(ErrorCode.HelmCallFailed, 'Codex output did not contain a structured answer', {
      preview: '{"type":"thread.started","thread_id":"t"}\n{"type":"turn.completed"}',
    });
  });
  const { instance } = await setup(t, workspace, { helm });

  const finished = await runApproved(instance, 'real CLI shape without a structured answer');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'HELM_CALL_FAILED');
  assert.match(finished.failure?.reason ?? '', /structured answer/u);
  assert.ok(finished.worktreeExists, 'scene preserved for inspection');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'unverified');
  assert.ok(report.unverifiedReason, 'report states the missing-answer reason');
});

test('a truncated diff is never sent for acceptance and stays unverified', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = new FakeHelm();
  const instance = await openInstance(workspace, {
    helm,
    executor: executorWriting({ 'src/big.ts': 'x'.repeat(200_000) }),
    checkExecutor: new FakeCheckExecutor(),
  });
  t.after(() => instance.close());

  const finished = await runApproved(instance, 'diff larger than the acceptance payload');

  assert.equal(finished.status, 'unverified');
  assert.equal(finished.outcome, 'unverified');
  assert.equal(finished.failure?.code, 'HELM_INVALID_ACCEPTANCE');
  assert.match(finished.failure?.reason ?? '', /truncated diff/u);
  assert.equal(helm.acceptCalls.length, 0, 'a truncated patch must not be submitted for approval');
  assert.ok(finished.worktreeExists, 'scene preserved for inspection');
});
