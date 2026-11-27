import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApprovedTask, createWorkspace, openInstance, executorWriting, git } from './helpers.js';
import { FakeCheckExecutor, FakeHelm } from '../src/index.js';

test('the review view shows baseline, branch, worktree, diff, logs and acceptance in one read-only snapshot', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting(),
    checkExecutor: new FakeCheckExecutor(),
  });
  t.after(() => instance.close());

  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'ready_for_review');

  const porcelainBefore = workspace.git(['status', '--porcelain']);
  const worktreePorcelainBefore = git(approved.worktreePath, ['status', '--porcelain']);

  const view = await instance.getTaskReview(approved.id);

  // 查看不改变仓库或 worktree 的 Git 状态。
  assert.deepEqual(workspace.git(['status', '--porcelain']), porcelainBefore);
  assert.deepEqual(git(approved.worktreePath, ['status', '--porcelain']), worktreePorcelainBefore);

  assert.equal(view.schemaVersion, 1);
  assert.equal(view.taskId, approved.id);
  assert.equal(view.repo.baseSha, workspace.head);
  assert.equal(view.repo.branch, approved.branch);
  assert.equal(view.repo.worktreeExists, true);
  assert.equal(view.reviewState.kind, 'ready_for_review');
  assert.ok(view.reviewState.reasons.some((reason) => /ready_for_review/u.test(reason)));

  // 任务单与人工确认在案。
  assert.ok(view.plan, 'the plan (任务单) is part of the view');
  assert.equal(view.approval?.approvedBy, 'human:tester');
  assert.equal(view.approval?.planHash, approved.planHash);

  // 受检快照：文件列表 + 逐行 diff + 哈希一致。
  assert.ok(view.changes, 'the change evidence is part of the view');
  assert.equal(view.changes.snapshotAvailable, true);
  assert.equal(view.changes.snapshotShaMatch, true);
  const changedPaths = view.changes.files.map((file) => file.path);
  assert.ok(changedPaths.includes('src/app.ts'));
  assert.ok(changedPaths.includes('src/new-file.ts'));
  assert.match(view.changes.patch ?? '', /\+export const value = 2;/u, 'the line diff is visible');

  // 检查日志可读且哈希一致。
  assert.ok(view.checks.length >= 1);
  const unit = view.checks.find((check) => check.id === 'unit');
  assert.ok(unit, 'the configured check appears in the view');
  assert.equal(unit.status, 'passed');
  assert.equal(unit.logAvailable, true);
  assert.equal(unit.logShaMatch, true);
  assert.match(unit.logExcerpt ?? '', /fake check unit/u);

  // Helm 验收意见与漂移结论。
  assert.ok(view.acceptance?.approved);
  assert.equal(view.acceptance.reviewedDiffSha256, view.changes.diffSha256);
  assert.equal(view.drift.matchesCaptured, true, 'the live worktree still matches the snapshot');
  assert.match(view.drift.note, /一致/u);
});

test('the review view reports drift between the captured snapshot and the current worktree', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting(),
    checkExecutor: new FakeCheckExecutor(),
  });
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  await instance.runTask(approved.id);

  writeFileSync(path.join(approved.worktreePath, 'src', 'app.ts'), 'export const value = 999;\n', 'utf8');
  const view = await instance.getTaskReview(approved.id);
  assert.equal(view.drift.matchesCaptured, false);
  assert.match(view.drift.note, /漂移/u);
  assert.notEqual(view.drift.liveDiffSha256, view.changes?.diffSha256);
});

test('missing evidence is marked unavailable instead of silently passing the review', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting(),
    checkExecutor: new FakeCheckExecutor(),
  });
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  await instance.runTask(approved.id);

  rmSync(path.join(approved.artifactsDir, 'diff.patch'));
  const unitLog = view_logPath(approved.artifactsDir, 'unit');
  if (unitLog) rmSync(unitLog);

  const view = await instance.getTaskReview(approved.id);
  assert.equal(view.changes?.snapshotAvailable, false);
  // The recorded fingerprint is still comparable with the live worktree even
  // though the diff file itself is gone.
  assert.equal(view.drift.matchesCaptured, true);
  assert.match(view.drift.note, /受检 diff 文件不可用/u);
  assert.match(view.drift.note, /一致/u);
  const unit = view.checks.find((check) => check.id === 'unit');
  assert.equal(unit?.logAvailable, false);
  assert.equal(unit?.logShaMatch, null);
});

test('an awaiting task reads as awaiting_approval and unverified reasons are visible', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting({ 'src/app.ts': 'export const value = 2;\n' }),
    checkExecutor: new FakeCheckExecutor({ unit: { skipLog: true } }),
  });
  t.after(() => instance.close());
  const task = await instance.createTask({ goal: 'not approved yet' });
  const view = await instance.getTaskReview(task.id);
  assert.equal(view.reviewState.kind, 'awaiting_approval');
  assert.ok(view.reviewState.reasons.some((reason) => /人工确认/u.test(reason)));

  const approved = await instance.approveTask(task.id, { approvedBy: 'human:tester', planHash: task.planHash! });
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'unverified');
  const finishedView = await instance.getTaskReview(task.id);
  assert.equal(finishedView.reviewState.kind, 'unverified');
  assert.ok(finishedView.reviewState.reasons.length >= 1);
});

function view_logPath(artifactsDir: string, checkId: string): string | null {
  const logsDir = path.join(artifactsDir, 'checks');
  if (!existsSync(logsDir)) return null;
  const match = `${checkId}-a1.log`;
  const candidate = path.join(logsDir, match);
  return existsSync(candidate) ? candidate : null;
}
