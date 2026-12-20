import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/db.js';
import { canonicalPath } from '../src/git.js';
import {
  FakeCheckExecutor,
  FakeExecutor,
  FakeHelm,
  StarHelm,
} from '../src/index.js';
import {
  HubAuth,
  HubStore,
  HubTasks,
  createHubServer,
} from '../src/hub/index.js';
import type { TaskReviewView } from '../src/review.js';
import {
  baseConfig,
  createWorkspace,
  executorWriting,
  openInstance,
} from './helpers.js';

/**
 * The controlled task entry of the hub (#119).
 *
 * The cases go through the real HTTP api of the hub, the real persistence of
 * the task core (StarHelm) and a temporary Git repository. The execution and
 * check agents are the test doubles of the core; they are never presented as
 * a real isolation boundary (the real controlled Claude Code executor is #118).
 */

interface HubFixture {
  readonly url: string;
  readonly token: string;
  readonly helm: StarHelm;
  readonly executor: FakeExecutor;
  readonly checkExecutor: FakeCheckExecutor;
  readonly hubStore: HubStore;
  readonly workspace: ReturnType<typeof createWorkspace>;
}

const TERMINAL = ['ready_for_review', 'rejected', 'failed', 'unverified', 'cancelled', 'interrupted'];

async function startHub(t: TestContext, options: {
  helm?: FakeHelm;
  executor?: FakeExecutor;
  checkExecutor?: FakeCheckExecutor;
  instance?: StarHelm;
  home?: string;
  launchReceiptDirs?: string[];
} = {}): Promise<HubFixture> {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const helm = options.helm ?? new FakeHelm();
  const executor = options.executor ?? executorWriting();
  const checkExecutor = options.checkExecutor ?? new FakeCheckExecutor();
  const instance = options.instance ?? await openInstance(workspace, {
    helm,
    executor,
    checkExecutor,
    ...(options.launchReceiptDirs ? { launchReceiptDirs: options.launchReceiptDirs } : {}),
  });
  t.after(() => {
    try {
      instance.close();
    } catch {
      // A running task in a failed case must not hide the assertion error.
    }
  });
  const home = options.home ?? mkdtempSync(path.join(tmpdir(), 'starhelm-hub-tasks-'));
  const hubStore = new HubStore(path.join(home, 'hub.db'));
  const auth = new HubAuth({ home, protectTokenFile: () => {} });
  const tasks = new HubTasks({ store: hubStore, helm: instance });
  const handle = await createHubServer({ store: hubStore, auth, port: 0, tasks });
  t.after(async () => {
    await handle.close();
    hubStore.close();
    if (options.home === undefined) {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // Best effort on Windows.
      }
    }
  });
  return {
    url: handle.url,
    token: auth.ensureToken(),
    helm: instance,
    executor,
    checkExecutor,
    hubStore,
    workspace,
  };
}

async function call<T = any>(
  fixture: { url: string; token: string },
  method: string,
  pathname: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(fixture.url + pathname, {
    method,
    headers: {
      authorization: 'Bearer ' + fixture.token,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

async function createTask(
  fixture: { url: string; token: string },
  goal: string,
  key?: string,
): Promise<{ status: number; body: any }> {
  return call(fixture, 'POST', '/api/tasks', { goal }, key === undefined ? {} : { 'idempotency-key': key });
}

async function approveTask(fixture: HubFixture, taskId: string, planHash: string): Promise<any> {
  const answer = await call(fixture, 'POST', '/api/tasks/' + taskId + '/approve', {
    approvedBy: 'human:hub',
    planHash,
  });
  assert.equal(answer.status, 200, 'the approval is accepted');
  return answer.body;
}

async function waitTerminal(
  fixture: HubFixture,
  taskId: string,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await call(fixture, 'GET', '/api/tasks/' + taskId);
    assert.equal(answer.status, 200);
    if (TERMINAL.includes(answer.body.task.status)) return answer.body.task;
    if (Date.now() >= deadline) {
      throw new Error('task did not reach a terminal state: ' + answer.body.task.status);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

test('creates a task with its plan snapshot, replays idempotent requests and binds approval to planHash', async (t) => {
  const fixture = await startHub(t);

  const created = await createTask(fixture, '修改 README 并给出说明', 'key-1');
  assert.equal(created.status, 201);
  const task = created.body.task;
  assert.equal(created.body.replayed, false);
  assert.equal(task.status, 'awaiting_approval');
  assert.match(task.id, /^sh-/);
  assert.equal(task.goal, '修改 README 并给出说明');
  assert.equal(task.repoPath, canonicalPath(fixture.workspace.repoPath));
  assert.equal(task.baseSha, fixture.workspace.head);
  assert.match(task.branch, /^starhelm\/task-/);
  assert.ok(task.worktreePath !== '' && existsSync(task.worktreePath), 'the worktree exists');
  assert.match(task.planHash, /^[0-9a-f]{64}$/);
  assert.equal(task.plan.objective, '修改 README 并给出说明');
  assert.deepEqual(task.plan.scope.allowedPaths, ['**']);
  assert.ok(task.plan.acceptanceCriteria.length >= 1, 'the acceptance criteria are shown');
  assert.ok(task.plan.checks.some((check: any) => check.id === 'unit' && check.required === true));
  assert.equal(task.checks[0].id, 'unit');
  assert.equal(task.checks[0].required, true);
  assert.equal(task.approval, null);
  assert.equal(task.rejection, null);
  assert.equal(fixture.executor.starts, 0, 'creating a task starts no execution');

  const repeated = await createTask(fixture, '修改 README 并给出说明', 'key-1');
  assert.equal(repeated.status, 200, 'the same idempotency key returns the existing task');
  assert.equal(repeated.body.replayed, true);
  assert.equal(repeated.body.task.id, task.id);
  const list = await call(fixture, 'GET', '/api/tasks');
  assert.equal(list.status, 200);
  assert.equal(list.body.tasks.length, 1, 'the retry created no second task');

  const conflicting = await createTask(fixture, '另一个目标', 'key-1');
  assert.equal(conflicting.status, 400);
  assert.equal(conflicting.body.code, 'INVALID_INPUT');

  const wrongHash = await call(fixture, 'POST', '/api/tasks/' + task.id + '/approve', {
    approvedBy: 'human:hub',
    planHash: '0'.repeat(64),
  });
  assert.equal(wrongHash.status, 409);
  assert.equal(wrongHash.body.code, 'APPROVAL_MISMATCH');
  const stillWaiting = await call(fixture, 'GET', '/api/tasks/' + task.id);
  assert.equal(stillWaiting.body.task.status, 'awaiting_approval');
  assert.equal(stillWaiting.body.task.approval, null);
  assert.equal(fixture.executor.starts, 0, 'a mismatched approval starts no write');

  const truncated = await call(fixture, 'POST', '/api/tasks/' + task.id + '/approve', {
    approvedBy: 'human:hub',
    planHash: 'abc',
  });
  assert.equal(truncated.status, 409);
  assert.equal(truncated.body.code, 'APPROVAL_MISMATCH');

  const approved = await call(fixture, 'POST', '/api/tasks/' + task.id + '/approve', {
    approvedBy: 'human:hub',
    planHash: task.planHash.toUpperCase(),
  });
  assert.equal(approved.status, 200, 'an upper-case hex plan hash is canonicalised');
  assert.equal(approved.body.replayed, false);
  assert.equal(approved.body.task.status, 'approved');
  assert.equal(approved.body.task.approval.approvedBy, 'human:hub');
  assert.equal(approved.body.task.approval.planHash, task.planHash);

  const approvedAgain = await approveTask(fixture, task.id, task.planHash);
  assert.equal(approvedAgain.replayed, true);
  assert.equal(approvedAgain.task.status, 'approved');
  assert.equal(fixture.executor.starts, 0, 'approval alone never starts a write');
});

test('concurrent create requests with the same idempotency key create one task', async (t) => {
  const fixture = await startHub(t);
  const [first, second] = await Promise.all([
    createTask(fixture, '并发创建同一个任务', 'same-key'),
    createTask(fixture, '并发创建同一个任务', 'same-key'),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 201]);
  assert.equal(first.body.task.id, second.body.task.id, 'both requests name the same task');
  const list = await call(fixture, 'GET', '/api/tasks');
  assert.equal(list.body.tasks.length, 1, 'only one task exists');
});

test('recovering on a live hub refuses to interrupt an approved or running task', async (t) => {
  const fixture = await startHub(t);
  const task = (await createTask(fixture, '批准后在线 recover 不得打断')).body.task;
  await approveTask(fixture, task.id, task.planHash);
  const recover = await call(fixture, 'POST', '/api/tasks/recover');
  assert.equal(recover.status, 409, 'a live hub refuses recovery while a task is active');
  assert.equal(recover.body.code, 'TASK_WRONG_STATE');
  const after = await call(fixture, 'GET', '/api/tasks/' + task.id);
  assert.equal(after.body.task.status, 'approved', 'the approved task is left untouched');
  assert.equal(after.body.task.failure, null);
});

test('a preflight refusal of run is returned instead of a false 202', async (t) => {
  const auditDir = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-tasks-audit-'));
  t.after(() => {
    try {
      rmSync(auditDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort.
    }
  });
  const fixture = await startHub(t, { launchReceiptDirs: [auditDir] });
  const task = (await createTask(fixture, '运行前有未确认启动')).body.task;
  await approveTask(fixture, task.id, task.planHash);
  writeFileSync(
    path.join(auditDir, 'host-launch-run-block.json'),
    JSON.stringify({ schemaVersion: 1, launchId: 'launch-run-block', taskId: task.id }),
    'utf8',
  );
  const run = await call(fixture, 'POST', '/api/tasks/' + task.id + '/run');
  assert.equal(run.status, 409, 'the preflight refusal is not hidden behind 202');
  assert.equal(run.body.code, 'PROCESS_UNCONFIRMED');
  assert.equal(fixture.executor.starts, 0);
  const after = await call(fixture, 'GET', '/api/tasks/' + task.id);
  assert.equal(after.body.task.status, 'approved');
});

test('a dirty entry repository is a 409, not an internal error', async (t) => {
  const fixture = await startHub(t);
  writeFileSync(path.join(fixture.workspace.repoPath, 'README.md'), '# dirty\n', 'utf8');
  const created = await createTask(fixture, '脏仓库不能创建任务');
  assert.equal(created.status, 409);
  assert.equal(created.body.code, 'REPO_DIRTY');
});

test('rejects a task without starting a write and retries the same decision stably', async (t) => {
  const fixture = await startHub(t);
  const created = await createTask(fixture, '拒绝这条任务');
  const task = created.body.task;

  const withoutReason = await call(fixture, 'POST', '/api/tasks/' + task.id + '/reject', {
    rejectedBy: 'human:hub',
    reason: '   ',
  });
  assert.equal(withoutReason.status, 400);
  assert.equal(withoutReason.body.code, 'INVALID_INPUT');

  const rejected = await call(fixture, 'POST', '/api/tasks/' + task.id + '/reject', {
    rejectedBy: 'human:hub',
    reason: '范围不对，先说清楚',
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.replayed, false);
  assert.equal(rejected.body.task.status, 'rejected');
  assert.equal(rejected.body.task.rejection.rejectedBy, 'human:hub');
  assert.equal(rejected.body.task.rejection.reason, '范围不对，先说清楚');
  assert.equal(rejected.body.task.approval, null, 'a rejected task was never approved');
  assert.equal(fixture.executor.starts, 0, 'rejecting starts no write');

  const rejectedAgain = await call(fixture, 'POST', '/api/tasks/' + task.id + '/reject', {
    rejectedBy: 'human:hub',
    reason: '范围不对，先说清楚',
  });
  assert.equal(rejectedAgain.status, 200);
  assert.equal(rejectedAgain.body.replayed, true);
  assert.equal(rejectedAgain.body.task.id, task.id);

  const run = await call(fixture, 'POST', '/api/tasks/' + task.id + '/run');
  assert.equal(run.status, 409);
  assert.equal(run.body.code, 'TASK_WRONG_STATE');
  assert.equal(fixture.executor.starts, 0);
  assert.equal(existsSync(task.worktreePath), true, 'the worktree stays for inspection');
  assert.equal(fixture.workspace.git(['status', '--porcelain']).trim(), '', 'the main repository is clean');
});

test('runs an approved task to review and serves the review and report', async (t) => {
  const fixture = await startHub(t);
  const task = (await createTask(fixture, '写一个受控修改')).body.task;
  await approveTask(fixture, task.id, task.planHash);

  const run = await call(fixture, 'POST', '/api/tasks/' + task.id + '/run');
  assert.equal(run.status, 202);
  const finished = await waitTerminal(fixture, task.id);
  assert.equal(finished.status, 'ready_for_review');
  assert.equal(finished.outcome, 'passed');
  assert.equal(finished.failure, null);
  assert.equal(fixture.executor.starts, 1, 'the approved executor ran once');
  assert.deepEqual(fixture.checkExecutor.calls.map((entry) => entry.checkId), ['unit']);
  assert.equal(finished.acceptance.approved, true);
  assert.equal(finished.checks[0].latestRun.status, 'passed');

  const reviewAnswer = await call<{ review: TaskReviewView }>(
    fixture,
    'GET',
    '/api/tasks/' + task.id + '/review',
  );
  assert.equal(reviewAnswer.status, 200);
  const review = reviewAnswer.body.review;
  assert.equal(review.status, 'ready_for_review');
  assert.equal(review.reviewState.kind, 'ready_for_review');
  assert.equal(review.repo?.worktreeExists, true);
  assert.ok(review.plan?.objective, 'the review keeps the plan objective');
  assert.ok(review.changes, 'the review has the captured changes');
  assert.ok(review.changes?.files.length > 0, 'the changed files are listed');
  assert.match(review.changes?.patch ?? '', /src\/app\.ts/, 'the diff is shown');
  assert.equal(review.checks[0].logAvailable, true);
  assert.equal(review.checks[0].logShaMatch, true);
  assert.match(review.checks[0].logExcerpt ?? '', /fake check unit/);
  assert.equal(review.acceptance?.approved, true);
  assert.equal(review.drift?.matchesCaptured, true);

  const report = await call(fixture, 'GET', '/api/tasks/' + task.id + '/report');
  assert.equal(report.status, 200);
  assert.ok(report.body.report.markdown);
  assert.match(report.body.report.markdown, /ready_for_review|可供人工审阅|受控修改/u);

  const dirtyCleanup = await call(fixture, 'POST', '/api/tasks/' + task.id + '/cleanup', {
    confirm: true,
  });
  assert.equal(dirtyCleanup.status, 409, 'a dirty worktree is never removed');
  assert.equal(dirtyCleanup.body.code, 'WORKTREE_DIRTY');
  assert.equal(existsSync(task.worktreePath), true, 'the scene stays for review');
});

test('a failing required check ends failed with CHECK_FAILED and its log in the review', async (t) => {
  const fixture = await startHub(t, {
    checkExecutor: new FakeCheckExecutor({
      unit: { status: 'failed', exitCode: 1, logText: '# failed unit log\n' },
    }),
  });
  const task = (await createTask(fixture, '让必需检查失败')).body.task;
  await approveTask(fixture, task.id, task.planHash);
  const run = await call(fixture, 'POST', '/api/tasks/' + task.id + '/run');
  assert.equal(run.status, 202);

  const finished = await waitTerminal(fixture, task.id);
  assert.equal(finished.status, 'failed');
  assert.equal(finished.failure.code, 'CHECK_FAILED');
  assert.equal(fixture.executor.starts, 1);

  const reviewAnswer = await call<{ review: TaskReviewView }>(
    fixture,
    'GET',
    '/api/tasks/' + task.id + '/review',
  );
  assert.equal(reviewAnswer.status, 200);
  assert.equal(reviewAnswer.body.review.checks[0].status, 'failed');
  assert.equal(reviewAnswer.body.review.checks[0].exitCode, 1);
  assert.match(reviewAnswer.body.review.checks[0].logExcerpt ?? '', /failed unit log/);
  assert.equal(existsSync(task.worktreePath), true, 'the failed scene is preserved');
});

test('a worktree change after checks ends unverified EVIDENCE_DRIFT', async (t) => {
  const fixture = await startHub(t, {
    checkExecutor: new FakeCheckExecutor({
      unit: {
        after: (context) => {
          mkdirSync(path.join(context.worktreePath, 'src'), { recursive: true });
          writeFileSync(
            path.join(context.worktreePath, 'src', 'after-check.ts'),
            'export const late = true;\n',
            'utf8',
          );
        },
      },
    }),
  });
  const task = (await createTask(fixture, '检查后改动工作树')).body.task;
  await approveTask(fixture, task.id, task.planHash);
  const run = await call(fixture, 'POST', '/api/tasks/' + task.id + '/run');
  assert.equal(run.status, 202);

  const finished = await waitTerminal(fixture, task.id);
  assert.equal(finished.status, 'unverified');
  assert.equal(finished.failure.code, 'EVIDENCE_DRIFT');
  assert.equal(finished.worktreeExists, true);

  const reviewAnswer = await call<{ review: TaskReviewView }>(
    fixture,
    'GET',
    '/api/tasks/' + task.id + '/review',
  );
  const review = reviewAnswer.body.review;
  assert.equal(review.status, 'unverified');
  assert.match(review.unverifiedReason ?? '', /changed after|未验证|drift/iu);
  assert.notEqual(review.changes?.diffSha256, review.changes?.postCheckDiffSha256);
});

test('a host interruption is visible after restart, keeps the worktree and blocks new tasks and cleanup', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const firstHome = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-tasks-first-'));
  const secondHome = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-tasks-second-'));
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const firstExecutor = executorWriting();
  const first = await openInstance(workspace, { executor: firstExecutor });
  const firstStore = new HubStore(path.join(firstHome, 'hub.db'));
  const firstAuth = new HubAuth({ home: firstHome, protectTokenFile: () => {} });
  const firstHandle = await createHubServer({
    store: firstStore,
    auth: firstAuth,
    port: 0,
    tasks: new HubTasks({ store: firstStore, helm: first }),
  });
  const firstFixture = { url: firstHandle.url, token: firstAuth.ensureToken() };
  const created = await createTask(firstFixture, '宿主中断前批准的任务');
  const task = created.body.task;
  await approveTask({ ...firstFixture } as HubFixture, task.id, task.planHash);

  // Simulate a host that died while the task was running: the row is still
  // running in SQLite and the instance lock exists on disk.
  const db = new Store(path.join(workspace.dataDir, 'starhelm.db'));
  db.updateTask(task.id, { status: 'running', outcome: 'running', updated_at: new Date().toISOString() });
  db.close();

  await firstHandle.close();
  firstStore.close();
  first.close();

  // An unconfirmed launcher record for this task: a host record without a
  // receipt or a host-observed launcher exit leaves the barrier in place.
  const launchId = 'launch-119-block';
  writeFileSync(
    path.join(auditDir, 'host-' + launchId + '.json'),
    JSON.stringify({ schemaVersion: 1, launchId, taskId: task.id }),
    'utf8',
  );

  const secondExecutor = executorWriting();
  const second = await openInstance(workspace, {
    executor: secondExecutor,
    launchReceiptDirs: [auditDir],
  });
  t.after(() => {
    try {
      second.close();
    } catch {
      // ignore in cleanup
    }
  });
  const secondStore = new HubStore(path.join(secondHome, 'hub.db'));
  const secondAuth = new HubAuth({ home: secondHome, protectTokenFile: () => {} });
  const secondHandle = await createHubServer({
    store: secondStore,
    auth: secondAuth,
    port: 0,
    tasks: new HubTasks({ store: secondStore, helm: second }),
  });
  t.after(async () => {
    await secondHandle.close();
    secondStore.close();
    try {
      rmSync(firstHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      rmSync(secondHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort.
    }
  });
  const secondFixture: HubFixture = {
    url: secondHandle.url,
    token: secondAuth.ensureToken(),
    helm: second,
    executor: secondExecutor,
    checkExecutor: new FakeCheckExecutor(),
    hubStore: secondStore,
    workspace,
  };

  const recovered = await call(secondFixture, 'GET', '/api/tasks/' + task.id);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.task.status, 'interrupted');
  assert.equal(recovered.body.task.failure.code, 'INTERRUPTED');
  assert.match(recovered.body.task.failure.reason, /中断|未自动续跑/u);
  assert.equal(recovered.body.task.worktreeExists, true, 'the interrupted worktree is preserved');
  assert.equal(secondExecutor.starts, 0, 'recovery never restarts the task');

  const review = await call(secondFixture, 'GET', '/api/tasks/' + task.id + '/review');
  assert.equal(review.status, 200);
  assert.equal(review.body.review.status, 'interrupted');

  const blockedCreate = await createTask(secondFixture, '中断未确认时的新任务');
  assert.equal(blockedCreate.status, 409, 'an unconfirmed exit blocks new tasks');
  assert.equal(blockedCreate.body.code, 'PROCESS_UNCONFIRMED');

  const blockedCleanup = await call(secondFixture, 'POST', '/api/tasks/' + task.id + '/cleanup', {
    confirm: true,
  });
  assert.equal(blockedCleanup.status, 409, 'an unconfirmed exit blocks cleanup');
  assert.equal(blockedCleanup.body.code, 'PROCESS_UNCONFIRMED');
  assert.equal(existsSync(task.worktreePath), true, 'the scene is still there');

  const run = await call(secondFixture, 'POST', '/api/tasks/' + task.id + '/run');
  assert.equal(run.status, 409);
  assert.equal(run.body.code, 'TASK_WRONG_STATE');
});

test('task routes refuse when no task service is configured and require a bearer token', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-tasks-none-'));
  const store = new HubStore(path.join(home, 'hub.db'));
  const auth = new HubAuth({ home, protectTokenFile: () => {} });
  const handle = await createHubServer({ store, auth, port: 0 });
  t.after(async () => {
    await handle.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort.
    }
  });
  const fixture = { url: handle.url, token: auth.ensureToken() };
  const anonymous = await fetch(fixture.url + '/api/tasks');
  assert.equal(anonymous.status, 401);
  const unconfigured = await call(fixture, 'GET', '/api/tasks');
  assert.equal(unconfigured.status, 400);
  assert.equal(unconfigured.body.code, 'INVALID_INPUT');
  assert.match(unconfigured.body.message, /no task service/);
  const malformed = await call(fixture, 'GET', '/api/tasks/%ZZ');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'INVALID_INPUT');
});
