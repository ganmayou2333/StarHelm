import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HubAuth, HubStore, createHubServer } from '../src/hub/index.js';
import { createGitRepository, runCleanup } from './helpers.js';

interface Hub {
  url: string;
  token: string;
  store: HubStore;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-api-'));
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  // The sessions cut their work trees from a real repository.
  const repo = createGitRepository(t);
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    workspaces: { root: path.join(home, 'workspaces'), repoPath: repo.repoPath },
  });
  t.after(async () => {
    await runCleanup([
      () => handle.close(),
      () => store.close(),
      () => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]);
  });
  return { url: handle.url, token: auth.ensureToken(), store };
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: 'Bearer ' + token, ...extra };
}

test('the session CRUD works over real HTTP', async (t) => {
  const hub = await startHub(t);

  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: authHeaders(hub.token, { 'content-type': 'application/json' }),
    body: JSON.stringify({ title: 'first session', harness: 'claude-code' }),
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as any;
  const id = createdBody.session.id as string;
  assert.ok(id);
  assert.equal(createdBody.session.title, 'first session');
  assert.equal(createdBody.session.harness, 'claude-code');
  assert.equal(createdBody.session.status, 'starting');

  const listed = await fetch(hub.url + '/api/sessions', { headers: authHeaders(hub.token) });
  assert.equal(listed.status, 200);
  assert.equal(((await listed.json()) as any).sessions.length, 1);

  const single = await fetch(hub.url + '/api/sessions/' + id, { headers: authHeaders(hub.token) });
  assert.equal(single.status, 200);
  assert.equal(((await single.json()) as any).session.id, id);

  const removed = await fetch(hub.url + '/api/sessions/' + id, {
    method: 'DELETE',
    headers: authHeaders(hub.token),
  });
  assert.equal(removed.status, 400, 'a delete without a confirmation is refused');

  const confirmed = await fetch(hub.url + '/api/sessions/' + id + '?confirm=true', {
    method: 'DELETE',
    headers: authHeaders(hub.token),
  });
  assert.equal(confirmed.status, 200);
  const confirmedBody = (await confirmed.json()) as any;
  assert.equal(confirmedBody.workspace.outcome, 'kept', 'the worktree is kept by default');

  const gone = await fetch(hub.url + '/api/sessions/' + id, { headers: authHeaders(hub.token) });
  assert.equal(gone.status, 404);
});

test('the event endpoint honours the cursor', async (t) => {
  const hub = await startHub(t);
  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: authHeaders(hub.token),
    body: '{}',
  });
  const id = ((await created.json()) as any).session.id as string;

  hub.store.appendEvent(id, 'session.created', { n: 1 }, '2026-12-07T00:00:01.000Z');
  hub.store.appendEvent(id, 'session.update', { n: 2 }, '2026-12-07T00:00:02.000Z');
  hub.store.appendEvent(id, 'turn.finished', { n: 3 }, '2026-12-07T00:00:03.000Z');

  // The creation of the session is an event of the session as well, so the
  // stream starts with it.
  const all = await fetch(hub.url + '/api/sessions/' + id + '/events', { headers: authHeaders(hub.token) });
  const allEvents = ((await all.json()) as any).events as Array<{ seq: number }>;
  assert.equal(allEvents.length, 4);
  assert.deepEqual(
    allEvents.map((event) => event.seq),
    [1, 2, 3, 4],
    'the numbers of the session are continuous',
  );

  const after = await fetch(hub.url + '/api/sessions/' + id + '/events?cursor=1', {
    headers: authHeaders(hub.token),
  });
  const tail = ((await after.json()) as any).events as Array<{ seq: number }>;
  assert.deepEqual(tail.map((event) => event.seq), [2, 3, 4]);
});

test('the api records the creation of a session even without a given bus', async (t) => {
  const hub = await startHub(t);
  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: authHeaders(hub.token),
    body: '{}',
  });
  assert.equal(created.status, 201);
  const id = ((await created.json()) as any).session.id as string;

  // The host made a bus of its own: the api must still land its events.
  const events = hub.store.replayEvents(id);
  assert.equal(events.length, 1, 'the creation is in the event stream');
  assert.equal(events[0]?.kind, 'session.created');
  assert.equal(events[0]?.seq, 1);
});

test('a request without a token is refused with 401', async (t) => {
  const hub = await startHub(t);
  const response = await fetch(hub.url + '/api/sessions');
  assert.equal(response.status, 401);
  const body = (await response.json()) as any;
  assert.equal(body.code, 'HUB_UNAUTHORIZED');
  assert.ok(typeof body.message === 'string' && body.message !== '');
  assert.equal(typeof body.details, 'object');
});

test('a request from a foreign origin is refused with 403', async (t) => {
  const hub = await startHub(t);
  const response = await fetch(hub.url + '/api/sessions', {
    headers: authHeaders(hub.token, { origin: 'https://evil.example' }),
  });
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as any).code, 'HUB_FORBIDDEN');
});

test('every refusal answers with the same error shape', async (t) => {
  const hub = await startHub(t);

  const notFound = await fetch(hub.url + '/api/sessions/missing', { headers: authHeaders(hub.token) });
  assert.equal(notFound.status, 404);
  assert.equal(((await notFound.json()) as any).code, 'HUB_NOT_FOUND');

  const unknown = await fetch(hub.url + '/api/nothing', { headers: authHeaders(hub.token) });
  assert.equal(unknown.status, 404);

  const wrongMethod = await fetch(hub.url + '/api/sessions', {
    method: 'PUT',
    headers: authHeaders(hub.token),
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(((await wrongMethod.json()) as any).code, 'HUB_METHOD_NOT_ALLOWED');

  const broken = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: authHeaders(hub.token),
    body: '{ not json',
  });
  assert.equal(broken.status, 400);
  assert.equal(((await broken.json()) as any).code, 'INVALID_INPUT');
});

test('the health probe answers without a token', async (t) => {
  const hub = await startHub(t);
  const response = await fetch(hub.url + '/api/health');
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as any).status, 'ok');
});
