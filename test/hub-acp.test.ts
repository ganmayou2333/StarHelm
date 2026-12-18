import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AcpHandlers } from '../src/hub/index.js';
import { AcpClient } from '../src/hub/index.js';
import { runCleanup } from './helpers.js';

/**
 * The M1-1 ACP client.
 *
 * The agent is a fake bridge that speaks the same wire: newline delimited
 * JSON-RPC 2.0 over stdio. No model is called and no real account is used.
 */

const fakePeer = fileURLToPath(new URL('./support/fake-acp-peer.js', import.meta.url));

interface Options {
  mode?: string;
  timeoutMs?: number;
  handlers?: AcpHandlers;
}

function startClient(t: { after(fn: () => void | Promise<void>): void }, options: Options = {}): AcpClient {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-acp-'));
  const client = AcpClient.start({
    command: process.execPath,
    args: [fakePeer],
    cwd: home,
    timeoutMs: options.timeoutMs ?? 5000,
    env: { FAKE_ACP_MODE: options.mode ?? 'normal' },
    ...(options.handlers ? { handlers: options.handlers } : {}),
  });
  t.after(async () => {
    await runCleanup([
      async () => {
        client.stop();
        const confirmation = await client.confirmExit(10_000);
        if (!confirmation.exited) {
          throw new Error('the fake ACP peer did not exit before its temporary directory is removed');
        }
      },
      () => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]);
  });
  return client;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('the handshake answers with the protocol version and the capabilities', async (t) => {
  const client = startClient(t);

  const result = await client.initialize();

  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.agentCapabilities, { loadSession: true });
  assert.deepEqual(result.authMethods, []);
});

test('a turn streams its updates and ends with a stop reason', async (t) => {
  const client = startClient(t);
  await client.initialize();

  const updates: any[] = [];
  client.onNotification((method, params) => {
    if (method === 'session/update') updates.push(params);
  });

  const sessionId = await client.newSession({ cwd: '/tmp' });
  assert.equal(sessionId, 'sess-fixture-1');

  const turn = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'hi' }] });

  assert.equal(turn.stopReason, 'end_turn');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.sessionUpdate, 'agent_message_chunk');
});

test('the permission request is handed to the host and the answer goes back', async (t) => {
  const seen: any[] = [];
  const client = startClient(t, {
    handlers: {
      requestPermission: async (params) => {
        seen.push(params);
        return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
      },
    },
  });
  await client.initialize();
  const sessionId = await client.newSession({ cwd: '/tmp' });

  const turn = await client.prompt({ sessionId, prompt: [] });

  assert.equal(seen.length, 1, 'the host was asked');
  assert.equal(seen[0].toolCall.toolCallId, 'call-1');
  const raw = turn.raw as any;
  assert.deepEqual(raw.echo.permission, {
    result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  });
});

test('the agent side file request is answered by the host', async (t) => {
  const client = startClient(t, {
    handlers: {
      readTextFile: async (params) => ({ content: 'read:' + (params as any).path }),
    },
  });
  await client.initialize();
  const sessionId = await client.newSession({ cwd: '/tmp' });

  const turn = await client.prompt({ sessionId, prompt: [] });

  assert.deepEqual((turn.raw as any).echo.file, { result: { content: 'read:notes.txt' } });
});

test('a request the client cannot serve is answered with method not found', async (t) => {
  const client = startClient(t);
  await client.initialize();
  const sessionId = await client.newSession({ cwd: '/tmp' });

  const turn = await client.prompt({ sessionId, prompt: [] });

  const raw = turn.raw as any;
  assert.equal(raw.echo.file.error.code, -32601);
  assert.match(raw.echo.file.error.message, /fs\/read_text_file/);
});

test('a newer protocol version is refused', async (t) => {
  const client = startClient(t, { mode: 'badversion' });

  await assert.rejects(
    () => client.initialize(),
    (error: any) => {
      assert.equal(error.code, 'ACP_PROTOCOL');
      assert.match(error.message, /protocol version 99/);
      return true;
    },
  );
});

test('a remote error is classified', async (t) => {
  const client = startClient(t, { mode: 'remoteerror' });
  await client.initialize();
  const sessionId = await client.newSession({ cwd: '/tmp' });

  await assert.rejects(
    () => client.prompt({ sessionId, prompt: [] }),
    (error: any) => {
      assert.equal(error.code, 'ACP_REMOTE_ERROR');
      assert.match(error.message, /refuses this turn/);
      return true;
    },
  );
});

test('a line that is not JSON is a protocol error', async (t) => {
  const client = startClient(t, { mode: 'badjson' });

  await assert.rejects(
    () => client.initialize(),
    (error: any) => {
      assert.equal(error.code, 'ACP_PROTOCOL');
      return true;
    },
  );
});

test('a request that is never answered times out', async (t) => {
  const client = startClient(t, { mode: 'hang', timeoutMs: 300 });
  await client.initialize();
  const sessionId = await client.newSession({ cwd: '/tmp' });

  await assert.rejects(
    () => client.prompt({ sessionId, prompt: [] }),
    (error: any) => {
      assert.equal(error.code, 'ACP_TIMEOUT');
      assert.match(error.message, /in time/);
      return true;
    },
  );
});

test('an agent that leaves is a transport error', async (t) => {
  const client = startClient(t, { mode: 'exit' });

  await assert.rejects(
    () => client.initialize(),
    (error: any) => {
      assert.equal(error.code, 'ACP_TRANSPORT');
      assert.match(error.message, /exited/);
      return true;
    },
  );
});

test('the stderr of the agent is captured and never read as protocol', async (t) => {
  const client = startClient(t);

  await client.initialize();

  assert.match(client.stderr, /fake acp agent ready/);
});

test('cancel interrupts the running turn', async (t) => {
  const client = startClient(t);
  await client.initialize();

  const updates: any[] = [];
  client.onNotification((method, params) => {
    if (method === 'session/update') updates.push(params);
  });

  client.cancel({ sessionId: 'sess-fixture-1' });
  await wait(200);

  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.sessionUpdate, 'cancelled');
});

test('a process that reported its exit is not killed again', async (t) => {
  // The agent leaves right away: its number may belong to another
  // process by the time the hub stops the session.
  const client = AcpClient.start({
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    timeoutMs: 5000,
  });
  t.after(async () => {
    client.stop();
    await client.confirmExit(10_000);
  });
  await wait(500);
  assert.notEqual(client.exit, null, 'the exit of the process was seen');

  client.stop();

  assert.equal(client.treeKillAsked, false, 'the number of a process that is gone is not used again');
  const confirmation = await client.confirmExit(1000);
  assert.equal(confirmation.exited, true);
  assert.equal(
    confirmation.treeConfirmed,
    false,
    'a tree that was not taken down is not confirmed',
  );
});

test('the exit of the tree is confirmed only when the platform tool says so', async (t) => {
  const client = AcpClient.start({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60000)'],
    timeoutMs: 5000,
  });
  t.after(async () => {
    client.stop();
    await client.confirmExit(10_000);
  });

  client.stop();
  assert.equal(
    client.treeKilled,
    false,
    'the tree is not confirmed before the platform tool answered',
  );
  const confirmation = await client.confirmExit(10_000);

  assert.equal(confirmation.exited, true, 'the exit of the agent was seen');
  assert.equal(client.treeKillAsked, true, 'the tree was asked to go down');
  assert.equal(
    confirmation.treeConfirmed,
    true,
    'the platform tool confirmed that it took the tree down',
  );
});
