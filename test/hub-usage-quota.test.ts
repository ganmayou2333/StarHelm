import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ClaudeCodeAdapter,
  EventBus,
  HubAuth,
  HubStore,
  SessionRuntime,
  createHubServer,
  type AdapterEvent,
} from '../src/hub/index.js';
import { fileURLToPath } from 'node:url';
import { createGitRepository } from './helpers.js';
import { FakeHubAdapter } from './support/fake-hub-adapter.js';

/**
 * The fake bridge the real adapter drives: it speaks the same wire the real
 * one speaks, and it reports the usage of a turn and the quota of the
 * account.
 */
const peer = fileURLToPath(new URL('./support/fake-claude-acp-peer.js', import.meta.url));

/**
 * The board of the usage and the quota (#96).
 *
 * The board shows two lines and never mixes them: the numbers the bridge
 * reported and the numbers Claude Code recorded on the machine. These
 * cases check what the card asks for: the usage of a session is the sum of
 * what its turns reported, the quota is the one the bridge pushed, a number
 * that is not there is "无法获取" and not a zero, and looking at the board
 * changes nothing in a session.
 */

interface Hub {
  readonly url: string;
  readonly token: string;
  readonly store: HubStore;
  readonly adapter: FakeHubAdapter;
  readonly claudeConfigDir: string;
}

interface Report {
  readonly generatedAt: string;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly title: string;
    readonly totals: {
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly cachedReadTokens: number | null;
      readonly cachedWriteTokens: number | null;
      readonly totalTokens: number | null;
      readonly reported: number;
      readonly counted: number;
    };
    readonly series: ReadonlyArray<{
      readonly at: string;
      readonly totalTokens: number | null;
    }>;
    readonly context: { readonly used: number | null; readonly size: number | null } | null;
  }>;
  readonly quota: {
    readonly at: string;
    readonly pools: ReadonlyArray<{
      readonly poolId: string;
      readonly label: string;
      readonly state: string;
      readonly meters: ReadonlyArray<{
        readonly meterId: string;
        readonly usedPercent: number | null;
        readonly window: string | null;
        readonly resetsAt: string | null;
        readonly status: string | null;
      }>;
    }>;
  } | null;
  readonly quotaReason: string;
  readonly local: {
    readonly state: string;
    readonly reason: string;
    readonly configDir: string;
    readonly sessions: ReadonlyArray<{
      readonly sessionId: string;
      readonly cwd: string | null;
      readonly totals: {
        readonly inputTokens: number | null;
        readonly outputTokens: number | null;
        readonly cachedReadTokens: number | null;
        readonly cachedWriteTokens: number | null;
        readonly totalTokens: number | null;
      };
      readonly totalsBasis: string;
      readonly consistent: boolean | null;
      readonly series: ReadonlyArray<{ readonly totalTokens: number | null }>;
    }>;
  };
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-usage-'));
  const claudeConfigDir = path.join(home, 'claude');
  mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const bus = new EventBus(store);
  const adapter = new FakeHubAdapter();
  const runtime = new SessionRuntime({
    store,
    bus,
    adapters: { [adapter.id]: adapter },
  });
  const repo = createGitRepository(t);
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    bus,
    runtime,
    claudeConfigDir,
    workspaces: { root: path.join(home, 'workspaces'), repoPath: repo.repoPath },
  });
  t.after(async () => {
    await handle.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort: a lingering handle must not fail the case.
    }
  });
  return { url: handle.url, token: auth.ensureToken(), store, adapter, claudeConfigDir };
}

function headers(token: string): Record<string, string> {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
}

async function createSession(hub: Hub, title: string): Promise<string> {
  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ title, harness: 'fake-harness' }),
  });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { session: { id: string } };
  return body.session.id;
}

async function readReport(hub: Hub): Promise<Report> {
  const answer = await fetch(hub.url + '/api/usage-quota', { headers: headers(hub.token) });
  assert.equal(answer.status, 200);
  return (await answer.json()) as Report;
}

/** The usage of one turn, as the bridge reported it. */
function usageOf(
  input: number,
  output: number,
  cachedRead: number,
  cachedWrite: number,
): Record<string, number> {
  return {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: cachedWrite,
    totalTokens: input + output + cachedRead + cachedWrite,
  };
}

/** Waits until something is true, or gives up. */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

/** Writes one transcript of Claude Code into the records of the machine. */
function writeTranscript(
  configDir: string,
  project: string,
  file: string,
  lines: ReadonlyArray<Record<string, unknown>>,
): void {
  const dir = path.join(configDir, 'projects', project);
  mkdirSync(dir, { recursive: true });
  const body = lines.map((line) => JSON.stringify(line)).join('\n');
  writeFileSync(path.join(dir, file + '.jsonl'), body + '\n', 'utf8');
}

test('the usage of a session is the sum of what its turns reported', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');

  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn', usage: usageOf(10, 5, 100, 7) },
    '2026-12-12T10:00:00.000Z',
  );
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn', usage: usageOf(3, 2, 20, 1) },
    '2026-12-12T10:05:00.000Z',
  );

  const report = await readReport(hub);
  const session = report.sessions.find((entry) => entry.sessionId === id);
  assert.ok(session, 'the session is listed');
  assert.equal(session.totals.inputTokens, 13);
  assert.equal(session.totals.outputTokens, 7);
  assert.equal(session.totals.cachedReadTokens, 120);
  assert.equal(session.totals.cachedWriteTokens, 8);
  assert.equal(session.totals.totalTokens, 148);
  assert.equal(session.totals.reported, 2, 'both turns reported a usage');
  assert.equal(session.totals.counted, 2);
  assert.equal(session.series.length, 2, 'the usage over time has a point per turn');
  assert.equal(session.series[0]?.totalTokens, 122);
  assert.equal(session.series[1]?.totalTokens, 26);
});

test('a session that reported no usage says that it cannot be fetched', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the quiet session');

  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const report = await readReport(hub);
  const session = report.sessions.find((entry) => entry.sessionId === id);
  assert.ok(session, 'the session is listed');
  assert.equal(session.totals.inputTokens, null, 'an unknown count is not a zero');
  assert.equal(session.totals.outputTokens, null);
  assert.equal(session.totals.cachedReadTokens, null);
  assert.equal(session.totals.cachedWriteTokens, null);
  assert.equal(session.totals.totalTokens, null);
  assert.equal(session.totals.reported, 0);
  assert.equal(session.totals.counted, 1, 'the turn that said nothing is still counted');
});

test('the quota of the account is the one the bridge reported', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the session of the quota');

  hub.store.appendEvent(
    id,
    'quota/status',
    {
      pools: [
        {
          poolId: 'plan',
          label: 'Plan usage',
          state: 'available',
          meters: [
            {
              meterId: 'five_hour',
              label: '5-hour limit',
              usedPercent: 42.5,
              window: 'PT5H',
              resetsAt: '2026-12-12T15:00:00.000Z',
              status: 'ok',
            },
          ],
        },
      ],
    },
    '2026-12-12T10:00:00.000Z',
  );

  const report = await readReport(hub);
  assert.ok(report.quota, 'the quota is shown');
  const pool = report.quota.pools[0];
  assert.equal(pool?.poolId, 'plan');
  assert.equal(pool?.state, 'available');
  const meter = pool?.meters[0];
  assert.equal(meter?.meterId, 'five_hour');
  assert.equal(meter?.usedPercent, 42.5);
  assert.equal(meter?.window, 'PT5H');
  assert.equal(meter?.resetsAt, '2026-12-12T15:00:00.000Z');
  assert.equal(meter?.status, 'ok');
});

test('without a quota the board says that it cannot get one', async (t) => {
  const hub = await startHub(t);
  await createSession(hub, 'the session without a quota');

  const report = await readReport(hub);
  assert.equal(report.quota, null, 'no quota is invented');
  assert.notEqual(report.quotaReason, '', 'the board says why there is none');
});

test('a quota without a pool is not a quota', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the session with an empty quota');

  hub.store.appendEvent(id, 'quota/status', { pools: [] }, '2026-12-12T10:00:00.000Z');

  const report = await readReport(hub);
  assert.equal(report.quota, null, 'an empty snapshot is not a quota');
  assert.notEqual(report.quotaReason, '');
});

test('the context window of a session is the one the bridge reported', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the session with a window');

  hub.store.appendEvent(
    id,
    'session/update',
    {
      sessionId: id,
      update: { sessionUpdate: 'usage_update', used: 4321, size: 200000 },
    },
    '2026-12-12T10:00:00.000Z',
  );

  const report = await readReport(hub);
  const session = report.sessions.find((entry) => entry.sessionId === id);
  assert.ok(session?.context, 'the window is shown');
  assert.equal(session?.context?.used, 4321);
  assert.equal(session?.context?.size, 200000);
});

test('the usage of a session is not mixed with the usage of another one', async (t) => {
  const hub = await startHub(t);
  const first = await createSession(hub, 'the first session');
  const second = await createSession(hub, 'the second session');

  hub.store.appendEvent(
    first,
    'turn.finished',
    { sessionId: first, stopReason: 'end_turn', usage: usageOf(10, 5, 100, 7) },
    '2026-12-12T10:00:00.000Z',
  );

  const report = await readReport(hub);
  const firstRow = report.sessions.find((entry) => entry.sessionId === first);
  const secondRow = report.sessions.find((entry) => entry.sessionId === second);
  assert.equal(firstRow?.totals.inputTokens, 10);
  assert.equal(secondRow?.totals.inputTokens, null, 'the other session has its own numbers');
});

test('reading the board changes nothing in a session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the watched session');

  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn', usage: usageOf(10, 5, 100, 7) },
    '2026-12-12T10:00:00.000Z',
  );

  const before = hub.store.replayEvents(id);
  await readReport(hub);
  await readReport(hub);
  const after = hub.store.replayEvents(id);

  assert.deepEqual(after, before, 'the stream of the session is the same');
  assert.equal(hub.adapter.promptCalls.length, 0, 'nothing was sent to the agent');
  assert.equal(hub.adapter.startCalls, 0, 'no session was started for the board');
});

test('the usage and the quota of the bridge reach the board', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the session of the bridge');
  const workspace = mkdtempSync(path.join(tmpdir(), 'starhelm-usage-adapter-'));
  t.after(() => {
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort: a lingering handle must not fail the case.
    }
  });

  // The real adapter drives the fake bridge: the usage of the turn and the
  // quota of the account travel the whole way, from the wire to the board.
  const events: AdapterEvent[] = [];
  const adapter = new ClaudeCodeAdapter({
    command: process.execPath,
    args: [peer],
    probeVersion: false,
    timeoutMs: 15_000,
  });
  const session = await adapter.start({
    cwd: workspace,
    onEvent: (event) => {
      events.push(event);
    },
    env: { FAKE_CLAUDE_MODE: 'usage' },
  });
  t.after(async () => session.stop());

  await session.prompt('write the file');
  assert.ok(
    await waitFor(() => events.some((event) => event.kind === 'quota.update'), 15_000),
    'the quota of the account is asked for after the turn',
  );

  // The events of the harness go into the stream of the session, the way
  // the runtime puts them there.
  const now = new Date().toISOString();
  for (const event of events) {
    hub.store.appendEvent(id, event.kind, event.payload, now);
  }

  const report = await readReport(hub);
  const row = report.sessions.find((entry) => entry.sessionId === id);
  assert.ok(row, 'the session is on the board');
  assert.equal(row.totals.inputTokens, 10, 'the usage of the bridge is on the board');
  assert.equal(row.totals.outputTokens, 5);
  assert.equal(row.totals.cachedReadTokens, 100);
  assert.equal(row.totals.cachedWriteTokens, 7);
  assert.equal(row.totals.totalTokens, 122);
  assert.equal(row.totals.reported, 1);

  assert.ok(report.quota, 'the quota of the account is on the board');
  const meter = report.quota.pools[0]?.meters[0];
  assert.equal(meter?.meterId, 'five_hour');
  assert.equal(meter?.usedPercent, 42.5);
  assert.equal(meter?.window, 'PT5H');
  assert.equal(meter?.resetsAt, '2026-12-12T15:00:00.000Z');
});

test('the records of the machine are read from the directory of Claude Code', async (t) => {
  const hub = await startHub(t);

  // One request of the API is written down as several blocks of one
  // assistant message: they are one request and are counted once.
  writeTranscript(hub.claudeConfigDir, 'C--repo', 'local-1', [
    {
      type: 'user',
      sessionId: 'local-1',
      cwd: 'C:\\repo',
      timestamp: '2026-12-12T10:00:00.000Z',
    },
    {
      type: 'assistant',
      sessionId: 'local-1',
      cwd: 'C:\\repo',
      timestamp: '2026-12-12T10:00:01.000Z',
      requestRef: 'request-1',
      uuid: 'block-1',
      message: {
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 7,
        },
      },
    },
    {
      type: 'assistant',
      sessionId: 'local-1',
      cwd: 'C:\\repo',
      timestamp: '2026-12-12T10:00:01.500Z',
      requestRef: 'request-1',
      uuid: 'block-2',
      message: {
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 7,
        },
      },
    },
    {
      type: 'cost-state',
      sessionId: 'local-1',
      totalCostUSD: 0.25,
      modelUsage: {
        'claude-sonnet-5-5': {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadInputTokens: 100,
          cacheCreationInputTokens: 7,
        },
      },
    },
  ]);

  const report = await readReport(hub);
  assert.equal(report.local.state, 'ok');
  const local = report.local.sessions.find((entry) => entry.sessionId === 'local-1');
  assert.ok(local, 'the record of the machine is listed');
  assert.equal(local.totals.inputTokens, 10, 'the request is counted once');
  assert.equal(local.totals.outputTokens, 5);
  assert.equal(local.totals.cachedReadTokens, 100);
  assert.equal(local.totals.cachedWriteTokens, 7);
  assert.equal(local.totals.totalTokens, 122);
  assert.equal(local.totalsBasis, 'claude-code-cost-state', 'the own report of Claude Code');
  assert.equal(local.consistent, true, 'the requests add up to what Claude Code reported');
  assert.equal(local.series.length, 1, 'one request is one point');
  assert.equal(local.cwd, 'C:\\repo');
});

test('a record without the own report of Claude Code is summed up by itself', async (t) => {
  const hub = await startHub(t);

  writeTranscript(hub.claudeConfigDir, 'C--other', 'local-2', [
    {
      type: 'assistant',
      sessionId: 'local-2',
      cwd: 'C:\\other',
      timestamp: '2026-12-12T10:00:01.000Z',
      requestRef: 'request-1',
      uuid: 'block-1',
      message: {
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 4,
          output_tokens: 6,
          cache_read_input_tokens: 8,
          cache_creation_input_tokens: 2,
        },
      },
    },
  ]);

  const report = await readReport(hub);
  const local = report.local.sessions.find((entry) => entry.sessionId === 'local-2');
  assert.ok(local, 'the record of the machine is listed');
  assert.equal(local.totalsBasis, 'request-records');
  assert.equal(local.consistent, null, 'there is nothing to compare the requests with');
  assert.equal(local.totals.inputTokens, 4);
  assert.equal(local.totals.totalTokens, 20);
});

test('the board does not read the records of the machine when there are none', async (t) => {
  const hub = await startHub(t);

  const answer = await fetch(hub.url + '/api/usage-quota', { headers: headers(hub.token) });
  const report = (await answer.json()) as Report;
  assert.equal(report.local.state, 'ok');
  assert.equal(report.local.sessions.length, 0);
  assert.equal(report.local.configDir, hub.claudeConfigDir);
});
