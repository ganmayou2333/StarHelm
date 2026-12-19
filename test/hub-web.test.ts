import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  HubAuth,
  HubStore,
  StaticHost,
  createHubServer,
  defaultWebRoot,
} from '../src/hub/index.js';

/**
 * The M0-4 render check: the hub opens on the empty session wall and a deep
 * link renders the same application.
 *
 * The render check needs a browser. When none is installed the case is
 * skipped and reported as such, the way the native Windows fixtures are.
 */

const run = promisify(execFile);

/** Finds a chromium binary; the check is skipped when there is none. */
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
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) return candidate;
  }
  return null;
}

async function dumpDom(binary: string, url: string, profileDir: string): Promise<string> {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    // A private profile: the check must not touch the browser of the user.
    '--user-data-dir=' + profileDir,
    '--virtual-time-budget=8000',
    '--dump-dom',
    url,
  ];
  // Only a root user needs the sandbox turned off.
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.splice(1, 0, '--no-sandbox');
  const { stdout } = await run(binary, args, { timeout: 90000, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-web-'));
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    staticHost: new StaticHost({ rootDir: defaultWebRoot() }),
  });
  t.after(async () => {
    await handle.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return handle.url;
}

test('the built application and its assets are served by the hub', async (t) => {
  const root = defaultWebRoot();
  if (!existsSync(path.join(root, 'index.html'))) {
    t.skip('the web application is not built; run "npm run build:web"');
    return;
  }
  const url = await startHub(t);

  const index = await fetch(url + '/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /text\/html/);
  const html = await index.text();

  const script = /src="(\/assets\/[^"]+)"/.exec(html);
  assert.ok(script, 'the document points at its script');
  const asset = await fetch(url + script[1]);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type') ?? '', /javascript/);

  const style = /href="(\/assets\/[^"]+\.css)"/.exec(html);
  assert.ok(style, 'the document points at its style');
  const css = await fetch(url + style[1]);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') ?? '', /text\/css/);
});

test('the built application marks the workspace mode of a session', () => {
  const root = defaultWebRoot();
  if (!existsSync(path.join(root, 'index.html'))) {
    return;
  }
  const assets = path.join(root, 'assets');
  const files = existsSync(assets) ? readdirSync(assets).filter((name) => name.endsWith('.js')) : [];
  const text = files.map((name) => readFileSync(path.join(assets, name), 'utf8')).join('\n');
  assert.match(text, /工作树/, 'the built application names the worktree mode');
  assert.match(text, /普通目录/, 'the built application names the plain directory mode');
});

test('the built application carries the actions of the session detail page', () => {
  const root = defaultWebRoot();
  if (!existsSync(path.join(root, 'index.html'))) {
    return;
  }
  const assets = path.join(root, 'assets');
  const files = existsSync(assets) ? readdirSync(assets).filter((name) => name.endsWith('.js')) : [];
  const text = files.map((name) => readFileSync(path.join(assets, name), 'utf8')).join('\n');
  assert.match(text, /事件流/, 'the detail page names the event stream');
  assert.match(text, /打开工作区/, 'the detail page can open the workspace of a session');
  assert.match(text, /切换工作区/, 'the detail page can point a session at another workspace');
});

test('the built application carries the wall instruction entry, its state copy and the offline notice', () => {
  const root = defaultWebRoot();
  if (!existsSync(path.join(root, 'index.html'))) {
    return;
  }
  const assets = path.join(root, 'assets');
  const files = existsSync(assets) ? readdirSync(assets).filter((name) => name.endsWith('.js')) : [];
  const text = files.map((name) => readFileSync(path.join(assets, name), 'utf8')).join('\n');
  assert.match(text, /wall-instruction/, 'the wall has the instruction entry');
  assert.match(text, /发指令/, 'the wall entry is named in words');
  assert.match(text, /这个会话没有在运行：先启动它，再发指令。/, 'a stopped session says to start it first');
  assert.match(text, /hub-offline/, 'the offline notice is rendered in the main column');
  assert.match(text, /中枢没有响应：它可能没有启动，或者网络断了。/, 'the offline notice is in words of the person');
  assert.match(text, /正在读取会话，读完后才能选择会话。/, 'the instruction entry says it is reading the sessions');
  assert.match(text, /无法读取会话：中枢可能没有启动，或者网络断了。/, 'an unreadable list is not called empty');
  assert.match(text, /中枢未连接：下面是上一次读到的会话；连接恢复后再发送。/, 'the retained list is marked as not current');
});

test('the hub opens on the empty session wall and a deep link opens the detail page', { timeout: 180000 }, async (t) => {
  const binary = findChromium();
  if (!binary) {
    t.skip('no chromium binary was found; set CHROMIUM_PATH to run the render check');
    return;
  }
  const root = defaultWebRoot();
  if (!existsSync(path.join(root, 'index.html'))) {
    t.skip('the web application is not built; run "npm run build:web"');
    return;
  }
  const url = await startHub(t);
  const profileDir = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-chrome-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));

  const dom = await dumpDom(binary, url + '/', profileDir);
  assert.match(dom, /data-testid="empty-session-wall"/, 'the empty session wall is rendered');
  assert.match(dom, /连接后查看会话/);
  assert.match(dom, />Agent 会话</);
  assert.match(dom, /最近会话/);
  // The new session button is there; since M1-4 it opens the form that
  // creates a session with its own workspace.
  assert.match(dom, /新建会话/);
  assert.match(dom, /创建会话/);
  assert.match(dom, /disabled/);
  // The workspace mode of a session is marked on the wall.
  assert.match(dom, /工作树/);
  assert.match(dom, /普通目录/);
  // The token prompt is shown because the API refused the request.
  assert.match(dom, /hub\.token/);

  // Since M1-5 a deep link opens the detail page of a session instead of
  // the wall: the wall is the way in, the detail page is where a session
  // is read.
  const deep = await dumpDom(binary, url + '/sessions/abc', profileDir);
  assert.match(deep, /data-testid="session-detail"/, 'a deep link opens the session detail page');
  assert.match(deep, /事件流/, 'the detail page shows the event stream');
  assert.match(deep, /对话/, 'the detail page opens on the conversation');
});
