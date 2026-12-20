import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

/**
 * The polling of the controlled task page (#119).
 *
 * The cases load the built application in a real headless browser through a
 * loopback HTTP fixture. The fixture serves the production bundle and
 * controls every API response (delay, status and body), so a poll slower than
 * the 2.5 s interval, an out-of-order answer, or a response from an older
 * token, task or manual action can be reproduced against the real page.
 */

const webRoot = path.resolve(import.meta.dirname, '..', '..', 'web', 'dist');

function findChromium(): string | null {
  const programFiles = process.env.PROGRAMFILES;
  const programFilesX86 = process.env['PROGRAMFILES(X86)'];
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/usr/local/bin/chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/local/bin/google-chrome',
    programFiles ? path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    programFilesX86
      ? path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : undefined,
    programFilesX86
      ? path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      : undefined,
    programFiles
      ? path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) return candidate;
  }
  return null;
}

interface FixtureRequest {
  readonly method: string;
  readonly pathname: string;
  readonly token: string;
  readonly body: unknown;
}

interface FixtureResponse {
  readonly status?: number;
  readonly body?: unknown;
  readonly delayMs?: number;
  readonly label?: string;
}

type FixtureHandler = (request: FixtureRequest) => FixtureResponse | Promise<FixtureResponse>;

interface Fixture {
  readonly url: string;
  readonly started: string[];
  readonly sent: string[];
  close(): Promise<void>;
}

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

async function startFixture(t: TestContext, handler: FixtureHandler): Promise<Fixture> {
  const started: string[] = [];
  const sent: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) {
        let relative = url.pathname === '/' ? '/index.html' : url.pathname;
        if (!path.extname(relative)) relative = '/index.html';
        const file = path.join(webRoot, relative);
        if (!file.startsWith(webRoot) || !existsSync(file)) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
        res.end(readFileSync(file));
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      let body: unknown = null;
      if (raw !== '') {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const authorization = req.headers.authorization;
      const token =
        typeof authorization === 'string' && authorization.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length)
          : '';
      if (token === '') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'HUB_UNAUTHORIZED', message: 'no token', details: {} }));
        return;
      }
      const result = await handler({ method: req.method ?? 'GET', pathname: url.pathname, token, body });
      if (result.label) started.push(result.label);
      if (result.delayMs) await wait(result.delayMs);
      if (closed || res.destroyed || res.writableEnded) return;
      res.writeHead(result.status ?? 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result.body ?? {}));
      if (result.label) sent.push(result.label);
    })().catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'FIXTURE_ERROR', message: String(error), details: {} }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + String(address.port);
  t.after(async () => {
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url, started, sent, close: async () => undefined };
}

interface Page {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, any>>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  waitFor(expression: string, timeoutMs?: number): Promise<boolean>;
  waitText(needle: string, timeoutMs?: number): Promise<string>;
  waitForText(needle: string, timeoutMs?: number): Promise<string>;
  navigate(url: string): Promise<void>;
  consoleErrors: string[];
  readonly started: string[];
  readonly sent: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await sleep(30);
  }
  throw new Error('timed out waiting for fixture condition');
}

async function openTasksPage(t: TestContext, token: string, handler: FixtureHandler): Promise<Page> {
  const fixture = await startFixture(t, handler);
  const binary = findChromium();
  if (!binary) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    throw new Error('skipped');
  }
  const profileDir = mkdtempSync(path.join(tmpdir(), 'starhelm-tasks-polling-'));
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profileDir,
      '--window-size=375,812',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  );
  let ws: WebSocket | null = null;
  t.after(async () => {
    try {
      ws?.close();
    } catch {
      // Best effort.
    }
    try {
      child.kill();
    } catch {
      // Best effort.
    }
    await sleep(100);
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows.
    }
  });
  let devPort: number | null = null;
  for (let i = 0; i < 150; i += 1) {
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    if (existsSync(portFile)) {
      const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      if (lines[0]) {
        devPort = Number(lines[0]);
        break;
      }
    }
    await sleep(100);
  }
  assert.ok(devPort, 'the browser opened a debugging port');
  const target = (await (
    await fetch('http://127.0.0.1:' + String(devPort) + '/json/new?' + encodeURIComponent('about:blank'), {
      method: 'PUT',
    })
  ).json()) as { webSocketDebuggerUrl: string };
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    if (!ws) {
      reject(new Error('no websocket'));
      return;
    }
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('websocket failed'));
  });
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: Record<string, any>) => void; reject: (error: Error) => void }>();
  const consoleErrors: string[] = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Record<string, any>;
    if (typeof message.id === 'number' && pending.has(message.id)) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(String(message.error.message)));
      else entry.resolve(message.result as Record<string, any>);
    } else if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push('exception: ' + JSON.stringify(message.params?.exceptionDetails?.text ?? message.params));
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      consoleErrors.push(
        'console.error: ' +
          (message.params.args as Array<{ value?: unknown; description?: string }>)
            .map((arg) => String(arg.value ?? arg.description ?? ''))
            .join(' '),
      );
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws?.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async <T = unknown>(expression: string): Promise<T> => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(String(result.exceptionDetails.text));
    return result.result?.value as T;
  };
  const waitText = async (needle: string, timeoutMs = 15000): Promise<string> => {
    const start = Date.now();
    let last = '';
    while (Date.now() - start < timeoutMs) {
      last = await evaluate<string>("document.body ? document.body.innerText : ''");
      if (last.includes(needle)) return last;
      await sleep(100);
    }
    throw new Error('timed out waiting for text: ' + needle + ' / last: ' + last.slice(0, 300));
  };
  const waitFor = async (expression: string, timeoutMs = 15000): Promise<boolean> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evaluate<boolean>(expression)) return true;
      await sleep(100);
    }
    throw new Error('timed out waiting for: ' + expression);
  };
  const navigate = async (url: string): Promise<void> => {
    await send('Page.navigate', { url });
  };
  await send('Page.enable');
  await send('Runtime.enable');
  // Disabling the HTTP cache lets the loopback fixture hold same-URL requests
  // open concurrently, so a late old response can be released after a newer
  // one has been applied. The normal-browser slow-poll probe was also run
  // separately without this setting (see the remote receipt).
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
  await navigate(fixture.url + '/');
  await waitText('hub.token');
  await evaluate('localStorage.setItem("starhelm.hub.token", ' + JSON.stringify(token) + ')');
  await navigate(fixture.url + '/tasks');
  await waitText('受控任务');
  t.after(() => {
    assert.deepEqual(consoleErrors, [], 'the page has no uncaught exception or console error');
  });
  return {
    send,
    evaluate,
    waitFor,
    waitText,
    waitForText: waitText,
    navigate,
    consoleErrors,
    started: fixture.started,
    sent: fixture.sent,
  };
}

async function waitLabel(page: Page, label: string, timeoutMs = 15000): Promise<void> {
  await waitUntil(() => page.sent.includes(label), timeoutMs);
}

function makeTask(id: string, goal: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id,
    goal,
    status: 'awaiting_approval',
    outcome: null,
    failure: null,
    repoPath: 'C:\\repo',
    baseSha: 'a'.repeat(40),
    branch: 'starhelm/' + id,
    worktreePath: 'C:\\wt',
    artifactsDir: 'C:\\art',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    planHash: 'b'.repeat(64),
    plan: {
      objective: goal,
      scope: { allowedPaths: ['src/**'], deniedPaths: [] },
      acceptanceCriteria: [{ id: 'ac-1', description: 'done' }],
      checks: [],
    },
    approval: null,
    rejection: null,
    checks: [],
    executor: null,
    acceptance: null,
    reports: { json: null, markdown: null },
    worktreeExists: true,
  };
  return { ...base, ...overrides };
}

function makeReview(task: Record<string, unknown>, kind: string): Record<string, unknown> {
  return {
    taskId: task.id,
    status: task.status,
    outcome: task.status,
    reviewState: { kind, reasons: [kind + '-reason'] },
    repo: null,
    plan: task.plan ?? null,
    approval: task.approval ?? null,
    rejection: task.rejection ?? null,
    checks: [],
    changes: null,
    acceptance: null,
    drift: null,
  };
}

function sessionsBody(): Record<string, unknown> {
  return { sessions: [], defaults: { repoPath: null }, blockers: [] };
}

async function setInput(page: Page, selector: string, value: string): Promise<void> {
  const ok = await page.evaluate<string>(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!(input instanceof HTMLInputElement)) return 'missing';
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) return 'no setter';
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);
  assert.equal(ok, 'ok', 'the input exists: ' + selector);
}

test('slow list, detail and review responses still update the actual tasks page', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  const state = { goal: '慢任务一', status: 'awaiting_approval', reviewKind: 'review-1' };
  const handler: FixtureHandler = ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    const task = makeTask('task-1', state.goal, { status: state.status });
    if (pathname === '/api/tasks' && method === 'GET') {
      return { delayMs: 3300, body: { tasks: [task] }, label: 'list' };
    }
    if (pathname === '/api/tasks/task-1' && method === 'GET') {
      return { delayMs: 3300, body: { task }, label: 'task' };
    }
    if (pathname === '/api/tasks/task-1/review' && method === 'GET') {
      return { delayMs: 3300, body: { review: makeReview(task, state.reviewKind) }, label: 'review' };
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  };
  const page = await openTasksPage(t, 'probe-token', handler);
  await page.waitForText('慢任务一', 15000);
  await page.waitFor(`document.querySelectorAll('[data-testid="task-card"]').length === 1`);
  const cards = await page.evaluate<number>(`document.querySelectorAll('[data-testid="task-card"]').length`);
  assert.equal(cards, 1);
  await page.evaluate<boolean>(`(() => { document.querySelector('[data-testid="task-card"]')?.click(); return true; })()`);
  await page.waitForText('review-1', 15000);
  await page.waitFor(`document.querySelector('[data-testid="task-detail"] h2')?.textContent === '慢任务一'`);
  state.goal = '慢任务更新';
  state.status = 'approved';
  state.reviewKind = 'review-2';
  await page.waitForText('慢任务更新', 18000);
  await page.waitFor(
    `document.querySelector('[data-testid="task-status"]')?.textContent === '已批准，待运行' && document.body.innerText.includes('review-2')`,
    18000,
  );
  assert.ok(page.started.filter((label) => label === 'list').length >= 3, 'the slow list poll ran repeatedly');
  assert.ok(page.started.filter((label) => label === 'task').length >= 2, 'the slow detail poll ran repeatedly');
  assert.ok(page.started.filter((label) => label === 'review').length >= 2, 'the slow review poll ran repeatedly');
  const layout = await page.evaluate<{ width: number; scrollWidth: number }>(
    '({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth })',
  );
  assert.equal(layout.width, 375);
  assert.ok(layout.scrollWidth <= layout.width, 'no horizontal overflow at 375 px');
});

test('late old success, failure and 401 responses cannot overwrite a newer task list', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let resolveOldSuccess: (response: FixtureResponse) => void = () => {};
  let resolveOldFailure: (response: FixtureResponse) => void = () => {};
  let resolveOld401: (response: FixtureResponse) => void = () => {};
  const oldSuccess = new Promise<FixtureResponse>((resolve) => { resolveOldSuccess = resolve; });
  const oldFailure = new Promise<FixtureResponse>((resolve) => { resolveOldFailure = resolve; });
  const old401 = new Promise<FixtureResponse>((resolve) => { resolveOld401 = resolve; });
  let oldSuccessArrived = false;
  let oldFailureArrived = false;
  let old401Arrived = false;
  let listCalls = 0;
  const t0 = Date.now();
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') {
      listCalls += 1;
      const taskFor = (goal: string): Record<string, unknown> => makeTask('task-1', goal);
      switch (listCalls) {
        case 1:
          return { body: { tasks: [taskFor('当前任务')] }, label: 'c1' };
        case 2:
          oldSuccessArrived = true;
          return oldSuccess;
        case 3:
          return { body: { tasks: [taskFor('当前任务二')] }, label: 'newer-2' };
        case 4:
          oldFailureArrived = true;
          return oldFailure;
        case 5:
          return { body: { tasks: [taskFor('当前任务三')] }, label: 'newer-3' };
        case 6:
          old401Arrived = true;
          return old401;
        case 7:
          return { body: { tasks: [taskFor('当前任务四')] }, label: 'newer-4' };
        default:
          return { body: { tasks: [taskFor('当前任务四')] }, label: 'later' };
      }
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitForText('当前任务', 8000);
  await waitUntil(() => oldSuccessArrived, 6000);
  await page.waitForText('当前任务二', 6000);
  resolveOldSuccess({ body: { tasks: [makeTask('task-1', '旧成功任务')] }, label: 'old-success' });
  await waitLabel(page, 'old-success', 3000);
  await sleep(150);
  let text = await page.evaluate<string>('document.body.innerText');
  assert.ok(text.includes('当前任务二'), 'the newer slow response is shown');
  assert.equal(text.includes('旧成功任务'), false, 'the older success arriving late is discarded');

  await waitUntil(() => oldFailureArrived, 6000);
  await page.waitForText('当前任务三', 6000);
  resolveOldFailure({
    status: 500,
    body: { code: 'HUB_ERROR', message: '旧轮询失败', details: {} },
    label: 'old-failure',
  });
  await waitLabel(page, 'old-failure', 3000);
  await sleep(150);
  text = await page.evaluate<string>('document.body.innerText');
  assert.ok(text.includes('当前任务三'), 'the success after the old failure is shown');
  assert.equal(text.includes('旧轮询失败'), false, 'the old polling failure is discarded');
  assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-testid="tasks-notice"]') === null`), true);

  await waitUntil(() => old401Arrived, 6000);
  await page.waitForText('当前任务四', 6000);
  resolveOld401({
    status: 401,
    body: { code: 'HUB_UNAUTHORIZED', message: '旧401', details: {} },
    label: 'old-401',
  });
  await waitLabel(page, 'old-401', 3000);
  await sleep(150);
  text = await page.evaluate<string>('document.body.innerText');
  assert.ok(text.includes('当前任务四'), 'the success after the old 401 is shown');
  assert.equal(text.includes('旧401'), false, 'the old 401 is discarded');
  assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-testid="tasks-notice"]') === null`), true);
});

test('switching tasks does not let the old detail or review overwrite the selected task', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') {
      return { body: { tasks: [makeTask('task-a', '任务甲'), makeTask('task-b', '任务乙')] } };
    }
    const taskA = makeTask('task-a', '任务甲详情');
    const taskB = makeTask('task-b', '任务乙详情', { status: 'approved' });
    if (pathname === '/api/tasks/task-a') return { delayMs: 1200, body: { task: taskA }, label: 'a-task' };
    if (pathname === '/api/tasks/task-a/review') return { delayMs: 1200, body: { review: makeReview(taskA, 'review-A') }, label: 'a-review' };
    if (pathname === '/api/tasks/task-b') return { delayMs: 80, body: { task: taskB }, label: 'b-task' };
    if (pathname === '/api/tasks/task-b/review') return { delayMs: 80, body: { review: makeReview(taskB, 'review-B') }, label: 'b-review' };
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitFor(`document.querySelectorAll('[data-testid="task-card"]').length === 2`);
  await page.evaluate<boolean>(`(() => { const card = [...document.querySelectorAll('[data-testid="task-card"]')].find((b) => b.innerText.includes('任务甲')); card?.click(); return true; })()`);
  await waitUntil(() => page.started.includes('a-task') && page.started.includes('a-review'), 4000);
  await page.evaluate<boolean>(`(() => { const card = [...document.querySelectorAll('[data-testid="task-card"]')].find((b) => b.innerText.includes('任务乙')); card?.click(); return true; })()`);
  await page.waitForText('任务乙详情', 5000);
  await page.waitForText('review-B', 5000);
  await waitLabel(page, 'a-task', 5000);
  await waitLabel(page, 'a-review', 5000);
  await sleep(200);
  const detailHeading = await page.evaluate<string>(`document.querySelector('[data-testid="task-detail"] h2')?.textContent ?? ''`);
  const bodyText = await page.evaluate<string>('document.body.innerText');
  assert.equal(detailHeading, '任务乙详情');
  assert.ok(bodyText.includes('review-B'));
  assert.equal(bodyText.includes('review-A'), false, 'the old review cannot overwrite the selected task');
  assert.equal(bodyText.includes('任务甲详情'), false, 'the old detail cannot overwrite the selected task');
});

test('switching tokens prevents a late response of the old token from updating the view', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let resolveOldA: (response: FixtureResponse) => void = () => {};
  const oldA = new Promise<FixtureResponse>((resolve) => { resolveOldA = resolve; });
  let oldAArrived = false;
  let expireA = false;
  let taskACalls = 0;
  const page = await openTasksPage(t, 'token-a', ({ method, pathname, token }) => {
    if (pathname === '/api/sessions') {
      if (token === 'token-a' && expireA) {
        return { status: 401, body: { code: 'HUB_UNAUTHORIZED', message: 'old token expired', details: {} } };
      }
      return { body: sessionsBody() };
    }
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') {
      if (token === 'token-a') {
        taskACalls += 1;
        if (taskACalls === 1) return { body: { tasks: [makeTask('task-a', '令牌A当前')] }, label: 'a-current' };
        oldAArrived = true;
        return oldA;
      }
      if (token === 'token-b') {
        return { delayMs: 80, body: { tasks: [makeTask('task-b', '令牌B当前')] }, label: 'b-current' };
      }
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitForText('令牌A当前', 5000);
  await waitUntil(() => oldAArrived, 8000);
  expireA = true;
  await page.waitFor(`document.querySelector('.token-panel input[type="password"]') !== null`, 10000);
  // Connect the new token while the old token's request is still pending.
  await setInput(page, '.token-panel input[type="password"]', 'token-b');
  await page.evaluate<boolean>(`(() => { document.querySelector('.token-panel button[type="submit"]')?.click(); return true; })()`);
  await page.waitForText('令牌B当前', 8000);
  await waitLabel(page, 'b-current', 5000);
  await sleep(200);
  // Release the old token's response after the new token view has been applied.
  resolveOldA({ body: { tasks: [makeTask('task-a', '旧令牌A晚到')] }, label: 'old-token-a' });
  await waitLabel(page, 'old-token-a', 5000);
  await sleep(200);
  const text = await page.evaluate<string>('document.body.innerText');
  assert.ok(text.includes('令牌B当前'), 'the new token view stays');
  assert.equal(text.includes('令牌A当前'), false, 'the old token task is replaced by the new token list');
  assert.equal(text.includes('旧令牌A晚到'), false, 'the old token response does not overwrite the new token view');
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.token-panel') === null`), true, 'connected with the new token');
});

test('a manual reject result is not overwritten by old list or task polls', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let listCalls = 0;
  let taskCalls = 0;
  let reviewCalls = 0;
  const oldStarted = { list: false, task: false, review: false };
  let current = makeTask('task-1', '待审任务');
  let reviewKind = 'review-1';
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname, body }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') {
      listCalls += 1;
      if (listCalls === 1) return { body: { tasks: [current] }, label: 'list-1' };
      if (listCalls === 2) {
        oldStarted.list = true;
        return { delayMs: 3200, body: { tasks: [makeTask('task-1', '待审任务')] }, label: 'old-list' };
      }
      return { body: { tasks: [current] }, label: 'list-current' };
    }
    if (pathname === '/api/tasks/task-1' && method === 'GET') {
      taskCalls += 1;
      if (taskCalls === 1) return { body: { task: current }, label: 'task-1' };
      if (taskCalls === 2) {
        oldStarted.task = true;
        return { delayMs: 3200, body: { task: makeTask('task-1', '待审任务') }, label: 'old-task' };
      }
      return { body: { task: current }, label: 'task-current' };
    }
    if (pathname === '/api/tasks/task-1/review' && method === 'GET') {
      reviewCalls += 1;
      if (reviewCalls === 1) return { body: { review: makeReview(current, reviewKind) }, label: 'review-1' };
      if (reviewCalls === 2) {
        oldStarted.review = true;
        return {
          delayMs: 3200,
          body: { review: makeReview(makeTask('task-1', '待审任务'), 'review-old') },
          label: 'old-review',
        };
      }
      return { body: { review: makeReview(current, reviewKind) }, label: 'review-current' };
    }
    if (pathname === '/api/tasks/task-1/reject' && method === 'POST') {
      const request = body as { rejectedBy?: string; reason?: string };
      current = makeTask('task-1', '待审任务', {
        status: 'rejected',
        rejection: {
          rejectedBy: request.rejectedBy ?? 'human:hub',
          reason: request.reason ?? '',
          at: '2026-12-20T00:01:00.000Z',
        },
      });
      reviewKind = 'review-2';
      return { body: { task: current, replayed: false }, label: 'reject-ok' };
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitForText('待审任务', 5000);
  await page.evaluate<boolean>(`(() => { document.querySelector('[data-testid="task-card"]')?.click(); return true; })()`);
  await page.waitForText('review-1', 5000);
  await waitUntil(() => oldStarted.list && oldStarted.task && oldStarted.review, 8000);
  await setInput(page, '[data-testid="reject-reason"]', '范围不对');
  await page.evaluate<boolean>(`(() => { document.querySelector('[data-testid="reject-button"]')?.click(); return true; })()`);
  await page.waitForText('已拒绝', 5000);
  await page.waitForText('范围不对', 5000);
  await page.waitForText('review-2', 5000);
  await waitLabel(page, 'old-list', 6000);
  await waitLabel(page, 'old-task', 6000);
  await waitLabel(page, 'old-review', 6000);
  await sleep(200);
  const text = await page.evaluate<string>('document.body.innerText');
  const detailStatus = await page.evaluate<string>(`document.querySelector('[data-testid="task-status"]')?.textContent ?? ''`);
  const cardText = await page.evaluate<string>(`document.querySelector('[data-testid="task-card"]')?.innerText ?? ''`);
  assert.equal(detailStatus, '已拒绝');
  assert.ok(cardText.includes('已拒绝'), 'the rejected task result stays in the list');
  assert.ok(text.includes('范围不对'));
  assert.ok(text.includes('review-2'));
  assert.equal(text.includes('review-old'), false, 'the old review poll cannot overwrite the action result');
  assert.equal(cardText.includes('等待人工确认'), false, 'the old list poll cannot revert the rejected status');
});

test('a manual action notice is not overwritten by a late poll failure or stale detail', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let listCalls = 0;
  let taskCalls = 0;
  const oldStarted = { list: false, task: false };
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    const current = makeTask('task-1', '提示任务');
    if (pathname === '/api/tasks' && method === 'GET') {
      listCalls += 1;
      if (listCalls === 1) return { body: { tasks: [current] }, label: 'list-1' };
      if (listCalls === 2) {
        oldStarted.list = true;
        return { delayMs: 3000, status: 500, body: { code: 'HUB_ERROR', message: '旧轮询失败', details: {} }, label: 'old-list-error' };
      }
      return { body: { tasks: [current] }, label: 'list-current' };
    }
    if (pathname === '/api/tasks/task-1' && method === 'GET') {
      taskCalls += 1;
      if (taskCalls === 1) return { body: { task: current }, label: 'task-1' };
      if (taskCalls === 2) {
        oldStarted.task = true;
        return { delayMs: 3000, body: { task: makeTask('task-1', '旧详情任务') }, label: 'old-task' };
      }
      return { body: { task: current }, label: 'task-current' };
    }
    if (pathname === '/api/tasks/task-1/review') {
      return { body: { review: makeReview(current, 'review-1') }, label: 'review-current' };
    }
    if (pathname === '/api/tasks/task-1/reject' && method === 'POST') {
      return { status: 409, body: { code: 'INVALID_INPUT', message: '人工操作失败：请填写拒绝理由', details: {} }, label: 'action-error' };
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitForText('提示任务', 5000);
  await page.evaluate<boolean>(`(() => { document.querySelector('[data-testid="task-card"]')?.click(); return true; })()`);
  await page.waitForText('review-1', 5000);
  await waitUntil(() => oldStarted.list && oldStarted.task, 8000);
  await page.evaluate<boolean>(`(() => { document.querySelector('[data-testid="reject-button"]')?.click(); return true; })()`);
  await page.waitForText('人工操作失败：请填写拒绝理由', 5000);
  await waitLabel(page, 'old-list-error', 6000);
  await waitLabel(page, 'old-task', 6000);
  await sleep(200);
  const text = await page.evaluate<string>('document.body.innerText');
  const notice = await page.evaluate<string>(`document.querySelector('[data-testid="tasks-notice"]')?.textContent ?? ''`);
  const heading = await page.evaluate<string>(`document.querySelector('[data-testid="task-detail"] h2')?.textContent ?? ''`);
  assert.equal(notice, '人工操作失败：请填写拒绝理由', 'the manual action error stays visible');
  assert.equal(text.includes('旧轮询失败'), false, 'the late old poll failure does not replace the action notice');
  assert.equal(heading, '提示任务', 'the old detail poll does not overwrite the current detail');
  assert.equal(text.includes('旧详情任务'), false);
});

function evidenceReview(
  task: Record<string, unknown>,
  kind: string,
  file: string,
  patchLine: string,
  checkTitle: string,
  logLine: string,
): Record<string, unknown> {
  return {
    ...makeReview(task, kind),
    checks: [
      {
        id: checkTitle.toLowerCase(),
        title: checkTitle,
        commandLine: 'node --test',
        required: true,
        status: 'passed',
        exitCode: 0,
        logAvailable: true,
        logShaMatch: true,
        logExcerpt: logLine,
        logTruncated: false,
      },
    ],
    changes: {
      diffSha256: 'd'.repeat(64),
      postCheckDiffSha256: 'd'.repeat(64),
      files: [{ path: file, status: 'M' }],
      shortStat: '1 file changed',
      patch: patchLine,
      patchTruncated: false,
    },
    acceptance: { approved: true, reasons: ['ok'] },
    drift: { liveDiffSha256: 'd'.repeat(64), matchesCaptured: true, note: '一致' },
  };
}

test('switching tasks hides A review, diff and check evidence until B answers', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let resolveBTask: (response: FixtureResponse) => void = () => {};
  let resolveBReview: (response: FixtureResponse) => void = () => {};
  const bTask = new Promise<FixtureResponse>((resolve) => { resolveBTask = resolve; });
  const bReview = new Promise<FixtureResponse>((resolve) => { resolveBReview = resolve; });
  let bTaskArrived = false;
  let bReviewArrived = false;
  const alpha = makeTask('task-a', 'TASK_ALPHA', { status: 'ready_for_review' });
  const bravo = makeTask('task-b', 'TASK_BRAVO', { status: 'ready_for_review' });
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') {
      return { body: { tasks: [alpha, bravo] } };
    }
    if (pathname === '/api/tasks/task-a' && method === 'GET') {
      return { body: { task: alpha }, label: 'a-task' };
    }
    if (pathname === '/api/tasks/task-a/review' && method === 'GET') {
      return {
        body: { review: evidenceReview(alpha, 'AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE') },
        label: 'a-review',
      };
    }
    if (pathname === '/api/tasks/task-b' && method === 'GET') {
      bTaskArrived = true;
      return bTask;
    }
    if (pathname === '/api/tasks/task-b/review' && method === 'GET') {
      bReviewArrived = true;
      return bReview;
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitFor(`document.querySelectorAll('[data-testid="task-card"]').length === 2`);
  await page.evaluate<boolean>(`(() => { const card = [...document.querySelectorAll('[data-testid="task-card"]')].find((b) => b.innerText.includes('TASK_ALPHA')); card?.click(); return true; })()`);
  await page.waitForText('AUDIT_REVIEW_ALPHA', 5000);
  await page.waitForText('ALPHA_DIFF_LINE', 5000);
  await page.waitForText('ALPHA_LOG_LINE', 5000);
  await page.waitFor(`document.querySelector('[data-testid="task-detail"] h2')?.textContent === 'TASK_ALPHA'`);
  await page.evaluate<boolean>(`(() => { const card = [...document.querySelectorAll('[data-testid="task-card"]')].find((b) => b.innerText.includes('TASK_BRAVO')); card?.click(); return true; })()`);
  await page.waitFor(`document.querySelector('[data-testid="task-detail"] h2')?.textContent === 'TASK_BRAVO'`, 5000);
  const immediate = await page.evaluate<string>('document.body.innerText');
  for (const evidence of ['AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE']) {
    assert.equal(immediate.includes(evidence), false, 'A evidence is hidden immediately after switching to B before B responses arrive: ' + evidence);
  }
  assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-testid="task-review"]') === null`), true);
  await waitUntil(() => bTaskArrived && bReviewArrived, 4000);
  await page.waitFor(`document.querySelector('[data-testid="task-detail"] h2')?.textContent === 'TASK_BRAVO'`, 5000);
  const pending = await page.evaluate<string>('document.body.innerText');
  const pendingHeading = await page.evaluate<string>(`document.querySelector('[data-testid="task-detail"] h2')?.textContent ?? ''`);
  assert.equal(pendingHeading, 'TASK_BRAVO');
  for (const evidence of ['AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE']) {
    assert.equal(pending.includes(evidence), false, 'A evidence is hidden immediately after switching to B: ' + evidence);
  }
  assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-testid="task-review"]') === null`), true);
  resolveBTask({ body: { task: bravo }, label: 'b-task' });
  resolveBReview({
    body: { review: evidenceReview(bravo, 'AUDIT_REVIEW_BRAVO', 'src/bravo.ts', 'BRAVO_DIFF_LINE', 'BRAVO_CHECK', 'BRAVO_LOG_LINE') },
    label: 'b-review',
  });
  await waitLabel(page, 'b-task', 5000);
  await waitLabel(page, 'b-review', 5000);
  await page.waitForText('AUDIT_REVIEW_BRAVO', 5000);
  await page.waitForText('src/bravo.ts', 5000);
  await page.waitForText('BRAVO_DIFF_LINE', 5000);
  await page.waitForText('BRAVO_LOG_LINE', 5000);
  const after = await page.evaluate<string>('document.body.innerText');
  const afterHeading = await page.evaluate<string>(`document.querySelector('[data-testid="task-detail"] h2')?.textContent ?? ''`);
  assert.equal(afterHeading, 'TASK_BRAVO');
  for (const evidence of ['AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE']) {
    assert.equal(after.includes(evidence), false, 'only B evidence is shown after B answers: ' + evidence);
  }
  for (const evidence of ['AUDIT_REVIEW_BRAVO', 'src/bravo.ts', 'BRAVO_DIFF_LINE', 'BRAVO_CHECK', 'BRAVO_LOG_LINE']) {
    assert.ok(after.includes(evidence), 'B evidence is shown: ' + evidence);
  }
});

test('a failed B detail or review does not reuse A review evidence after switching', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let resolveBTask: (response: FixtureResponse) => void = () => {};
  let resolveBReview: (response: FixtureResponse) => void = () => {};
  const bTask = new Promise<FixtureResponse>((resolve) => { resolveBTask = resolve; });
  const bReview = new Promise<FixtureResponse>((resolve) => { resolveBReview = resolve; });
  let bTaskArrived = false;
  let bReviewArrived = false;
  const alpha = makeTask('task-a', 'TASK_ALPHA', { status: 'ready_for_review' });
  const bravo = makeTask('task-b', 'TASK_BRAVO', { status: 'ready_for_review' });
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') {
      return { body: { tasks: [alpha, bravo] } };
    }
    if (pathname === '/api/tasks/task-a' && method === 'GET') {
      return { body: { task: alpha }, label: 'a-task' };
    }
    if (pathname === '/api/tasks/task-a/review' && method === 'GET') {
      return {
        body: { review: evidenceReview(alpha, 'AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE') },
        label: 'a-review',
      };
    }
    if (pathname === '/api/tasks/task-b' && method === 'GET') {
      bTaskArrived = true;
      return bTask;
    }
    if (pathname === '/api/tasks/task-b/review' && method === 'GET') {
      bReviewArrived = true;
      return bReview;
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitFor(`document.querySelectorAll('[data-testid="task-card"]').length === 2`);
  await page.evaluate<boolean>(`(() => { const card = [...document.querySelectorAll('[data-testid="task-card"]')].find((b) => b.innerText.includes('TASK_ALPHA')); card?.click(); return true; })()`);
  await page.waitForText('AUDIT_REVIEW_ALPHA', 5000);
  await page.waitForText('ALPHA_DIFF_LINE', 5000);
  await page.waitForText('ALPHA_LOG_LINE', 5000);
  await page.evaluate<boolean>(`(() => { const card = [...document.querySelectorAll('[data-testid="task-card"]')].find((b) => b.innerText.includes('TASK_BRAVO')); card?.click(); return true; })()`);
  await page.waitFor(`document.querySelector('[data-testid="task-detail"] h2')?.textContent === 'TASK_BRAVO'`, 5000);
  const immediate = await page.evaluate<string>('document.body.innerText');
  for (const evidence of ['AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE']) {
    assert.equal(immediate.includes(evidence), false, 'A evidence is hidden immediately after switching to B before B responses arrive: ' + evidence);
  }
  assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-testid="task-review"]') === null`), true);
  await waitUntil(() => bTaskArrived && bReviewArrived, 4000);
  await page.waitFor(`document.querySelector('[data-testid="task-detail"] h2')?.textContent === 'TASK_BRAVO'`, 5000);
  const pending = await page.evaluate<string>('document.body.innerText');
  for (const evidence of ['AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE']) {
    assert.equal(pending.includes(evidence), false, 'A evidence is hidden immediately after switching to B: ' + evidence);
  }
  resolveBTask({ body: { task: bravo }, label: 'b-task' });
  resolveBReview({
    status: 500,
    body: { code: 'HUB_ERROR', message: 'B 审阅读取失败', details: {} },
    label: 'b-review-error',
  });
  await waitLabel(page, 'b-task', 5000);
  await waitLabel(page, 'b-review-error', 5000);
  await page.waitForText('B 审阅读取失败', 5000);
  await sleep(200);
  const after = await page.evaluate<string>('document.body.innerText');
  const heading = await page.evaluate<string>(`document.querySelector('[data-testid="task-detail"] h2')?.textContent ?? ''`);
  const notice = await page.evaluate<string>(`document.querySelector('[data-testid="tasks-notice"]')?.textContent ?? ''`);
  assert.equal(heading, 'TASK_BRAVO');
  assert.match(notice, /B 审阅读取失败/);
  for (const evidence of ['AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE']) {
    assert.equal(after.includes(evidence), false, 'a failed B response does not reuse A evidence: ' + evidence);
  }
  assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-testid="task-review"]') === null`), true);
});
test('a B review response carrying another taskId is not shown for B', { timeout: 180000 }, async (t) => {
  if (!findChromium()) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the polling render check');
    return;
  }
  let resolveBTask: (response: FixtureResponse) => void = () => {};
  let resolveBReview: (response: FixtureResponse) => void = () => {};
  const bTask = new Promise<FixtureResponse>((resolve) => { resolveBTask = resolve; });
  const bReview = new Promise<FixtureResponse>((resolve) => { resolveBReview = resolve; });
  let bTaskArrived = false;
  let bReviewArrived = false;
  const alpha = makeTask('task-a', 'TASK_ALPHA', { status: 'ready_for_review' });
  const bravo = makeTask('task-b', 'TASK_BRAVO', { status: 'ready_for_review' });
  const page = await openTasksPage(t, 'probe-token', ({ method, pathname }) => {
    if (pathname === '/api/sessions') return { body: sessionsBody() };
    if (pathname === '/api/reminders') return { body: { reminders: [] } };
    if (pathname === '/api/tasks' && method === 'GET') return { body: { tasks: [alpha, bravo] } };
    if (pathname === '/api/tasks/task-a' && method === 'GET') return { body: { task: alpha }, label: 'a-task' };
    if (pathname === '/api/tasks/task-a/review' && method === 'GET') {
      return {
        body: { review: evidenceReview(alpha, 'AUDIT_REVIEW_ALPHA', 'src/alpha.ts', 'ALPHA_DIFF_LINE', 'ALPHA_CHECK', 'ALPHA_LOG_LINE') },
        label: 'a-review',
      };
    }
    if (pathname === '/api/tasks/task-b' && method === 'GET') {
      bTaskArrived = true;
      return bTask;
    }
    if (pathname === '/api/tasks/task-b/review' && method === 'GET') {
      bReviewArrived = true;
      return bReview;
    }
    return { status: 404, body: { code: 'HUB_NOT_FOUND', message: 'not found', details: {} } };
  });
  await page.waitFor("document.querySelectorAll('[data-testid=task-card]').length === 2");
  await page.evaluate<boolean>("(() => { const card = [...document.querySelectorAll('[data-testid=task-card]')].find((b) => b.innerText.includes('TASK_ALPHA')); card?.click(); return true; })()");
  await page.waitForText('AUDIT_REVIEW_ALPHA', 5000);
  await page.waitForText('ALPHA_DIFF_LINE', 5000);
  await page.waitForText('ALPHA_LOG_LINE', 5000);
  await page.evaluate<boolean>("(() => { const card = [...document.querySelectorAll('[data-testid=task-card]')].find((b) => b.innerText.includes('TASK_BRAVO')); card?.click(); return true; })()");
  await page.waitFor("document.querySelector('[data-testid=task-detail] h2')?.textContent === 'TASK_BRAVO'", 5000);
  await waitUntil(() => bTaskArrived && bReviewArrived, 4000);
  const wrongReview = {
    ...evidenceReview(bravo, 'AUDIT_REVIEW_BRAVO', 'src/bravo.ts', 'BRAVO_DIFF_LINE', 'BRAVO_CHECK', 'BRAVO_LOG_LINE'),
    taskId: 'task-a',
  };
  resolveBTask({ body: { task: bravo }, label: 'b-task' });
  resolveBReview({ body: { review: wrongReview }, label: 'b-review-wrong-task' });
  await waitLabel(page, 'b-task', 5000);
  await waitLabel(page, 'b-review-wrong-task', 5000);
  await sleep(200);
  const after = await page.evaluate<string>('document.body.innerText');
  assert.ok(after.includes('TASK_BRAVO'));
  for (const evidence of [
    'AUDIT_REVIEW_ALPHA',
    'src/alpha.ts',
    'ALPHA_DIFF_LINE',
    'ALPHA_CHECK',
    'ALPHA_LOG_LINE',
    'AUDIT_REVIEW_BRAVO',
    'src/bravo.ts',
    'BRAVO_DIFF_LINE',
    'BRAVO_CHECK',
    'BRAVO_LOG_LINE',
  ]) {
    assert.equal(after.includes(evidence), false, 'a review with another taskId is not shown: ' + evidence);
  }
  assert.equal(await page.evaluate<boolean>("document.querySelector('[data-testid=task-review]') === null"), true);
});
