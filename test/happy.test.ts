import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeCheckExecutor, FakeHelm } from '../src/index.js';
import { createWorkspace, executorWriting, openInstance, rejectsWith } from './helpers.js';

test('normal delivery: approved task reaches ready_for_review with consistent evidence', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const executor = executorWriting();
  const helm = new FakeHelm();
  const checkExecutor = new FakeCheckExecutor();
  const instance = await openInstance(workspace, { helm, executor, checkExecutor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'add a feature' });
  assert.equal(task.status, 'awaiting_approval');
  assert.ok(task.planHash, 'plan hash is required for approval binding');
  assert.equal(helm.draftCalls.length, 1, 'Helm draft is called once');
  assert.equal(task.checks.length, 1);
  assert.equal(task.checks[0].id, 'unit');
  assert.match(task.checks[0].commandLine, /node/);
  assert.ok(task.worktreeExists, 'dedicated worktree exists');
  assert.ok(
    !task.worktreePath.startsWith(workspace.repoPath + path.sep),
    'worktree must live outside the target repository',
  );
  assert.equal(
    workspace.git(['rev-parse', `starhelm/task-${task.id}`]).trim(),
    workspace.head,
    'task branch starts at the locked HEAD',
  );

  // No approval: execution must not start.
  await rejectsWith(instance.runTask(task.id), 'APPROVAL_REQUIRED');
  assert.equal(executor.starts, 0);

  // Wrong plan hash: refused.
  await rejectsWith(
    instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: '0'.repeat(64) }),
    'APPROVAL_MISMATCH',
  );
  assert.equal(executor.starts, 0);

  const approved = await instance.approveTask(task.id, {
    approvedBy: 'human:tester',
    planHash: task.planHash,
  });
  assert.equal(approved.status, 'approved');

  const finished = await instance.runTask(task.id);
  assert.equal(finished.status, 'ready_for_review');
  assert.equal(finished.outcome, 'passed');
  assert.equal(executor.starts, 1, 'executor ran exactly once');
  assert.equal(checkExecutor.calls.length, 1, 'formal check ran exactly once');
  assert.equal(helm.acceptCalls.length, 1, 'Helm acceptance ran exactly once');
  const acceptRequest = helm.acceptCalls[0];
  assert.match(acceptRequest.changes.diffText, /src\/new-file\.ts/, 'Helm receives the actual diff');
  assert.equal(acceptRequest.changes.diffTruncated, false);
  assert.equal(
    acceptRequest.changes.diffSha256,
    finished.evidence.find((item) => item.stage === 'post_check')?.diffSha256,
    'acceptance reviews the frozen final diff',
  );
  assert.equal(acceptRequest.checks[0].required, true);

  const run = finished.checks[0].latestRun;
  assert.ok(run, 'formal check has a run record');
  assert.equal(run.status, 'passed');
  assert.equal(run.exit_code, 0);
  assert.ok(run.log_sha256, 'check log is hashed');
  assert.ok(run.log_path && existsSync(run.log_path), 'check log exists on disk');

  // New file included in diff and report.
  const diff = readFileSync(path.join(finished.artifactsDir, 'diff.patch'), 'utf8');
  assert.match(diff, /src\/new-file\.ts/);
  assert.match(diff, /new file mode/);

  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'passed');
  assert.equal(report.status, 'ready_for_review');
  const changedFiles = (report.changes.files as Array<{ status: string; path: string }>).map(
    (file) => `${file.status}:${file.path}`,
  );
  assert.ok(changedFiles.includes('M:src/app.ts'), 'modified file recorded');
  assert.ok(changedFiles.includes('A:src/new-file.ts'), 'new file recorded');
  assert.equal(report.checkSummary.allRequiredPassed, true);
  assert.equal(report.checkSummary.evidenceComplete, true);
  assert.equal(report.evidenceChain.baselineClean, true);
  assert.equal(report.evidenceChain.headUnchanged, true);
  assert.equal(report.evidenceChain.diffStable, true);
  assert.equal(report.evidenceChain.acceptanceMatchesDiff, true);
  assert.equal(report.executor.trusted, false, 'self-reported checks are never evidence');
  assert.deepEqual(report.executor.claimedChecks, ['claimed: tests passed (not evidence)']);

  const markdown = workspace.readReportMarkdown(finished);
  assert.match(markdown, /src\/new-file\.ts/);
  assert.match(markdown, /正式检查/);

  // Report index and artifacts are in SQLite.
  const kinds = finished.artifacts.map((artifact) => artifact.kind);
  assert.ok(kinds.includes('report.json'));
  assert.ok(kinds.includes('report.md'));
  assert.ok(kinds.includes('diff.patch'));

  // No commit, no push, no merge; the repository itself is untouched.
  assert.equal(workspace.git(['rev-parse', 'HEAD']).trim(), workspace.head);
  assert.equal(workspace.git(['status', '--porcelain']).trim(), '');
  assert.equal(
    workspace.git(['rev-list', '--count', `${workspace.head}..starhelm/task-${task.id}`]).trim(),
    '0',
    'StarHelm never commits on the task branch',
  );

  // The scene is preserved for human review.
  assert.equal(finished.worktreeExists, true);
  assert.ok(existsSync(path.join(finished.worktreePath, 'src', 'new-file.ts')));

  // A second instance can read history while the first one still exists.
  const reader = await openInstance(workspace, {});
  const history = reader.history();
  assert.equal(history.length, 1);
  assert.equal(history[0].task.status, 'ready_for_review');
  assert.ok(history[0].reports.markdown);
  reader.close();
});

test('executor self-reported passes do not replace StarHelm check evidence', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());

  const checkExecutor = new FakeCheckExecutor({ unit: { status: 'failed', exitCode: 1 } });
  const executor = executorWriting();
  const instance = await openInstance(workspace, { executor, checkExecutor });
  t.after(() => instance.close());

  const task = await instance.createTask({ goal: 'claim success without passing' });
  await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(task.id);

  assert.notEqual(finished.status, 'ready_for_review');
  assert.equal(finished.status, 'failed');
  assert.equal(finished.failure?.code, 'CHECK_FAILED');
  const report = workspace.readReportJson(finished) as any;
  assert.equal(report.outcome, 'failed');
  assert.equal(report.checkSummary.allRequiredPassed, false);
  assert.deepEqual(report.executor.claimedChecks, ['claimed: tests passed (not evidence)']);
});
