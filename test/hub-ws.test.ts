import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventBus, HubAuth, HubStore, createHubServer } from '../src/hub/index.js';
import { createGitRepository, runCleanup } from './helpers.js';

/** A minimal WebSocket client: enough to speak the hub protocol. */
class TestClient {
  private socket!: Socket;
  private head = '';
  private upgraded = false;
  private buffer: Buffer = Buffer.alloc(0);
  readonly messages: Array<Record<string, any>> = [];
  status = 0;

  static async open(port: number, token: string | null, origin?: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      const client = new TestClient();
      client.socket = socket;
      socket.on('error', reject);
      socket.once('connect', () => {
        const key = randomBytes(16).toString('base64');
        const lines = [
          'GET /ws' + (token === null ? '' : '?token=' + encodeURIComponent(token)) + ' HTTP/1.1',
          'Host: 127.0.0.1:' + port,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: ' + key,
          'Sec-WebSocket-Version: 13',
        ];
        if (origin !== undefined) lines.push('Origin: ' + origin);
        socket.write(lines.join('\r\n') + '\r\n\r\n');
      });
      socket.on('data', (chunk: Buffer) => client.onData(chunk, resolve, reject));
    });
  }

  private onData(
    chunk: Buffer,
    resolve: (client: TestClient) => void,
    reject: (error: Error) => void,
  ): void {
    if (!this.upgraded) {
      this.head += chunk.toString('latin1');
      const end = this.head.indexOf('\r\n\r\n');
      if (end === -1) return;
      const header = this.head.slice(0, end);
      const rest = this.head.slice(end + 4);
      this.upgraded = true;
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(header)?.[1] ?? 0);
      this.status = status;
      if (status !== 101) {
        reject(new Error('the websocket upgrade was refused with ' + status));
        this.socket.destroy();
        return;
      }
      if (rest) {
        this.buffer = Buffer.from(rest, 'latin1');
        this.drain();
      }
      resolve(this);
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  private drain(): void {
    for (;;) {
      if (this.buffer.length < 2) return;
      const opcode = this.buffer[0] & 0x0f;
      let length = this.buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buffer.length < offset + length) return;
      const payload = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 0x1) this.messages.push(JSON.parse(payload.toString('utf8')));
    }
  }

  send(text: string): void {
    const payload = Buffer.from(text, 'utf8');
    const mask = randomBytes(4);
    const masked = Buffer.from(payload);
    for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4];
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | payload.length;
    } else {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    }
    header[0] = 0x81;
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  async waitFor(count: number): Promise<void> {
    const deadline = Date.now() + 5000;
    while (this.messages.length < count) {
      if (Date.now() > deadline) {
        throw new Error('timed out waiting for ' + count + ' messages, got ' + this.messages.length);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

interface Hub {
  url: string;
  port: number;
  token: string;
  bus: EventBus;
  store: HubStore;
  track(client: TestClient): TestClient;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-ws-'));
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const bus = new EventBus(store);
  const handle = await createHubServer({
    store,
    auth,
    bus,
    port: 0,
    // The sessions cut their work trees from a real repository.
    workspaces: { root: path.join(home, 'workspaces'), repoPath: createGitRepository(t).repoPath },
  });
  const clients: TestClient[] = [];
  t.after(async () => {
    await runCleanup([
      () => {
        for (const client of clients.splice(0).reverse()) client.close();
      },
      () => handle.close(),
      () => store.close(),
      () => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]);
  });
  return {
    url: handle.url,
    port: handle.port,
    token: auth.ensureToken(),
    bus,
    store,
    track(client: TestClient): TestClient {
      clients.push(client);
      return client;
    },
  };
}

function newSession(hub: Hub): string {
  const id = 'session-' + randomBytes(4).toString('hex');
  const now = new Date().toISOString();
  hub.store.createSession({
    id,
    title: 'ws session',
    harness: null,
    workspace_path: null,
    workspace_mode: null,
    workspace_repo_path: null,
    workspace_branch: null,
    workspace_base_sha: null,
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: now,
    updated_at: now,
  });
  return id;
}

test('a websocket client receives the live events of its session', async (t) => {
  const hub = await startHub(t);
  const sessionId = newSession(hub);
  const client = hub.track(await TestClient.open(hub.port, hub.token, 'http://127.0.0.1:' + hub.port));

  client.send(JSON.stringify({ type: 'subscribe', sessionId }));
  await client.waitFor(1);
  assert.equal(client.messages[0].type, 'subscribed');

  hub.bus.append(sessionId, 'session.update', { text: 'hello' }, new Date().toISOString());
  await client.waitFor(2);
  const event = client.messages[1];
  assert.equal(event.type, 'event');
  assert.equal(event.kind, 'session.update');
  assert.deepEqual(event.payload, { text: 'hello' });
  assert.ok(event.seq > 0);
});

test('a reconnecting client neither misses nor repeats an event', async (t) => {
  const hub = await startHub(t);
  const sessionId = newSession(hub);

  const first = hub.track(await TestClient.open(hub.port, hub.token, 'http://127.0.0.1:' + hub.port));
  first.send(JSON.stringify({ type: 'subscribe', sessionId }));
  await first.waitFor(1);
  hub.bus.append(sessionId, 'session.update', { n: 1 }, new Date().toISOString());
  await first.waitFor(2);
  const delivered = first.messages.filter((message) => message.type === 'event');
  assert.equal(delivered.length, 1);
  const cursor = delivered[0].seq as number;
  first.close();

  hub.bus.append(sessionId, 'session.update', { n: 2 }, new Date().toISOString());
  hub.bus.append(sessionId, 'turn.finished', { n: 3 }, new Date().toISOString());

  const second = hub.track(await TestClient.open(hub.port, hub.token, 'http://127.0.0.1:' + hub.port));
  second.send(JSON.stringify({ type: 'subscribe', sessionId, cursor }));
  await second.waitFor(3);

  const replayed = second.messages.filter((message) => message.type === 'event');
  assert.equal(replayed.length, 2, 'the events of the gap are replayed');
  assert.deepEqual(replayed.map((message) => message.payload.n), [2, 3]);
  assert.ok(replayed[0].seq > cursor, 'the replay starts after the cursor');
  assert.deepEqual(
    replayed.map((message) => message.seq),
    [...new Set(replayed.map((message) => message.seq))],
    'no event is delivered twice',
  );
});

test('the http api and the websocket share one stream of a session', async (t) => {
  const hub = await startHub(t);

  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + hub.token },
    body: '{}',
  });
  assert.equal(created.status, 201);
  const sessionId = ((await created.json()) as any).session.id as string;

  const client = hub.track(await TestClient.open(hub.port, hub.token, 'http://127.0.0.1:' + hub.port));
  client.send(JSON.stringify({ type: 'subscribe', sessionId }));
  await client.waitFor(2);

  const replayed = client.messages.filter((message) => message.type === 'event');
  assert.equal(replayed.length, 1, 'the event of the api is in the stream of the websocket');
  assert.equal(replayed[0].kind, 'session.created');
});

test('a websocket without a token or with a foreign origin is refused', async (t) => {
  const hub = await startHub(t);
  await assert.rejects(() => TestClient.open(hub.port, null), /refused with 401/);
  await assert.rejects(
    () => TestClient.open(hub.port, hub.token, 'https://evil.example'),
    /refused with 403/,
  );
});
