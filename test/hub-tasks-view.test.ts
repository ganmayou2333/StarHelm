import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { NAV_ITEMS, todoRedirect } from '../web/src/routes.js';
import {
  RefreshOrder,
  taskStatusIsTerminal,
  taskStatusText,
  toHubTask,
  toHubTaskList,
  toHubTaskReview,
} from '../web/src/tasks.js';

test('the navigation has the controlled tasks page and the status labels are explicit', () => {
  assert.ok(
    NAV_ITEMS.some((item) => item.path === '/tasks' && item.label === '受控任务'),
    'the task page is in the navigation',
  );
  assert.equal(todoRedirect('/tasks'), null);
  for (const status of ['preparing', 'awaiting_approval', 'approved', 'running', 'checking', 'verifying', 'ready_for_review', 'rejected', 'failed', 'unverified', 'cancelled', 'interrupted']) {
    assert.notEqual(taskStatusText(status), status, 'every task status has a readable label: ' + status);
  }
  assert.equal(taskStatusIsTerminal('ready_for_review'), true);
  assert.equal(taskStatusIsTerminal('awaiting_approval'), false);
});

test('the task response readers keep plan, approval and review fields', () => {
  const list = toHubTaskList({
    tasks: [
      {
        id: 'task-1',
        goal: '旧目标',
        status: 'awaiting_approval',
        repoPath: 'C:\\repo',
        baseSha: 'a'.repeat(40),
        branch: 'starhelm/task-1',
        worktreePath: 'C:\\wt',
        artifactsDir: 'C:\\art',
        createdAt: '2026-12-19T10:00:00.000Z',
        updatedAt: '2026-12-19T10:00:00.000Z',
        planHash: 'b'.repeat(64),
        plan: {
          objective: '旧目标',
          scope: { allowedPaths: ['src/**'], deniedPaths: ['secret/**'] },
          acceptanceCriteria: [{ id: 'ac-1', description: 'done' }],
          checks: [{ id: 'unit', title: 'unit tests', commandLine: 'node --test', required: true }],
        },
        approval: null,
        rejection: null,
        checks: [{ id: 'unit', title: 'unit tests', commandLine: 'node --test', required: true, latestRun: null }],
        executor: null,
        acceptance: null,
        reports: { json: null, markdown: null },
        worktreeExists: true,
      },
    ],
  });
  assert.equal(list.length, 1);
  assert.equal(list[0]?.id, 'task-1');
  assert.equal(list[0]?.plan?.scope.deniedPaths[0], 'secret/**');
  assert.equal(list[0]?.plan?.checks[0]?.required, true);
  assert.equal(list[0]?.checks[0]?.latestRun, null);

  const one = toHubTask({ id: 'task-2', status: 'approved', failure: { code: 'X', reason: 'why' } });
  assert.equal(one.status, 'approved');
  assert.equal(one.failure?.code, 'X');

  const review = toHubTaskReview({
    taskId: 'task-1',
    status: 'ready_for_review',
    outcome: 'ready_for_review',
    reviewState: { kind: 'ready_for_review', reasons: ['ok'] },
    repo: { path: 'C:\\repo', baseSha: 'a', branch: 'b', worktreePath: 'w', artifactsDir: 'd', worktreeExists: true },
    plan: { objective: '旧目标', scope: { allowedPaths: ['**'], deniedPaths: [] }, acceptanceCriteria: [], checks: [] },
    approval: { approvedBy: 'human:hub', at: 'now', planHash: 'c'.repeat(64) },
    rejection: null,
    checks: [{ id: 'unit', title: 'unit tests', commandLine: 'node --test', required: true, status: 'passed', exitCode: 0, logAvailable: true, logShaMatch: true, logExcerpt: '# log', logTruncated: false }],
    changes: { diffSha256: 'd', postCheckDiffSha256: 'd', files: [{ path: 'src/app.ts', status: 'M' }], shortStat: '1 file', patch: 'diff --git', patchTruncated: false },
    acceptance: { approved: true, reasons: ['ok'] },
    drift: { liveDiffSha256: 'd', matchesCaptured: true, note: '一致' },
  });
  assert.equal(review.reviewState.kind, 'ready_for_review');
  assert.equal(review.changes?.files[0]?.path, 'src/app.ts');
  assert.equal(review.checks[0]?.logShaMatch, true);
  assert.equal(review.drift?.matchesCaptured, true);

  const empty = toHubTask({});
  assert.equal(empty.id, '');
  assert.equal(empty.plan, null);
  assert.equal(empty.approval, null);
});

test('slow successive responses still apply while late old ones are refused', () => {
  const order = new RefreshOrder('token-a', '');
  const first = order.begin();
  const second = order.begin();
  assert.equal(order.accept(first), true, 'a response slower than the poll interval still advances the view');
  assert.equal(order.accept(second), true, 'the next slow response advances the view again');
  assert.equal(order.accept(first), false, 'a late response older than the applied one is refused');

  const lateSuccess = order.begin();
  const newer = order.begin();
  assert.equal(order.accept(newer), true);
  assert.equal(order.accept(lateSuccess), false, 'a late success cannot overwrite a newer applied result');
  // A failure or 401 follows the same gate because acceptance happens before
  // the outcome is written.
});

test('token, task scope and manual action changes invalidate pending responses', () => {
  const order = new RefreshOrder('token-a', '');
  const first = order.begin();
  order.sync('token-b', '');
  assert.equal(order.accept(first), false, 'a response from the previous token is refused');
  order.sync('token-a', '');
  assert.equal(order.accept(first), false, 'returning to the old token does not revive its old response');
  const current = order.begin();
  assert.equal(order.accept(current), true);

  const taskOrder = new RefreshOrder('token-a', 'task-1');
  const oldTask = taskOrder.begin();
  taskOrder.sync('token-a', 'task-2');
  assert.equal(taskOrder.accept(oldTask), false, 'a response of another selected task is refused');
  taskOrder.sync('token-a', 'task-1');
  assert.equal(taskOrder.accept(oldTask), false, 'switching back does not revive the old task response');
  const switched = taskOrder.begin();
  assert.equal(taskOrder.accept(switched), true);

  const beforeAction = order.begin();
  order.invalidate();
  assert.equal(order.accept(beforeAction), false, 'a poll started before a manual action cannot apply');
  const afterAction = order.begin();
  assert.equal(order.accept(afterAction), true);
});

test('the built application carries the controlled task page', () => {
  const root = path.resolve(import.meta.dirname, '..', 'web', 'dist');
  if (!existsSync(path.join(root, 'index.html'))) return;
  const assets = path.join(root, 'assets');
  const files = existsSync(assets) ? readdirSync(assets).filter((name) => name.endsWith('.js')) : [];
  const text = files.map((name) => readFileSync(path.join(assets, name), 'utf8')).join('\n');
  assert.match(text, /受控任务/, 'the navigation names the task page');
  assert.match(text, /创建任务单/, 'the page creates a task from a goal');
  assert.match(text, /批准执行/, 'the page shows the approval form');
  assert.match(text, /计划指纹/, 'the page shows the plan fingerprint');
});
