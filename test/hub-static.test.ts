import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  HubAuth,
  HubStore,
  StaticHost,
  createHubServer,
  resolveStaticPath,
} from '../src/hub/index.js';

/**
 * The M0-4 static host: the built web application is served from disk, the
 * front end router owns every unknown path, and the API keeps its own
 * answers.
 */

interface Hub {
  url: string;
  token: string;
  webRoot: string;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }, webRoot?: string): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-static-'));
  const root = webRoot ?? path.join(home, 'web');
  if (!webRoot) {
    mkdirSync(path.join(root, 'assets'), { recursive: true });
    writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>星枢</title><div id="root"></div>');
    writeFileSync(path.join(root, 'assets', 'app-abc12345.js'), 'console.log("hub")');
  }
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    staticHost: new StaticHost({ rootDir: root }),
  });
  // The host is stopped before the directory is removed, and both happen in
  // one hook: node:test runs the hooks in the order they were registered.
  t.after(async () => {
    await handle.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { url: handle.url, token: auth.ensureToken(), webRoot: root };
}

/** Sends a request target verbatim, without the URL parser normalising it. */
function rawGet(url: string, rawPath: string): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(target.port), target.hostname, () => {
      socket.write(
        'GET ' + rawPath + ' HTTP/1.1\r\nHost: ' + target.host + '\r\nConnection: close\r\n\r\n',
      );
    });
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.on('end', () => {
      resolve({ status: Number(text.split(' ')[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) });
    });
    socket.on('error', reject);
  });
}

test('the static host serves the application document and its assets', async (t) => {
  const hub = await startHub(t);

  const index = await fetch(hub.url + '/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  assert.match(await index.text(), /星枢/);

  const asset = await fetch(hub.url + '/assets/app-abc12345.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type') ?? '', /javascript/);
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/);
  assert.match(await asset.text(), /console/);
});

test('an unknown path falls back to the application document', async (t) => {
  const hub = await startHub(t);

  const deep = await fetch(hub.url + '/sessions/abc');
  assert.equal(deep.status, 200);
  assert.match(deep.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await deep.text(), /星枢/);
});

test('the API keeps its own answers next to the static host', async (t) => {
  const hub = await startHub(t);

  const unknown = await fetch(hub.url + '/api/unknown', {
    headers: { authorization: 'Bearer ' + hub.token },
  });
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(((await unknown.json()) as any).code, 'HUB_NOT_FOUND');

  const health = await fetch(hub.url + '/api/health');
  assert.equal(health.status, 200);
});

test('a path that leaves the static root is refused', async (t) => {
  const hub = await startHub(t);

  const raw = await rawGet(hub.url, '/%2e%2e/%2e%2e/etc/passwd');
  assert.equal(raw.status, 400);
  assert.match(raw.body, /INVALID_INPUT/);

  assert.throws(
    () => resolveStaticPath(hub.webRoot, '../../outside.txt'),
    (error: any) => error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => resolveStaticPath(hub.webRoot, '/a/../../b'),
    (error: any) => error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => resolveStaticPath(hub.webRoot, '/assets\\..\\..\\b'),
    (error: any) => error.code === 'INVALID_INPUT',
  );
  assert.throws(
    () => resolveStaticPath(hub.webRoot, '/C:/Windows/system32'),
    (error: any) => error.code === 'INVALID_INPUT',
  );
});

test('a missing web application is reported instead of an empty page', async (t) => {
  const missing = path.join(tmpdir(), 'starhelm-hub-missing-' + process.pid);
  const hub = await startHub(t, missing);

  const response = await fetch(hub.url + '/');
  assert.equal(response.status, 503);
  const body = (await response.json()) as any;
  assert.equal(body.code, 'HUB_STATIC_UNAVAILABLE');
  assert.match(body.details.hint, /build:web/);
});
