import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLAUDE_CODE_HARNESS,
  ClaudeCodeAdapter,
  EventBus,
  HubStore,
  buildUsageReport,
  samePath,
} from '../src/hub/index.js';

/**
 * The native check of the board of the usage and the quota (#96).
 *
 * This one talks to the real thing: the `claude-agent-acp` bridge and the
 * Claude Code behind it. A model is called and the account of the machine is
 * used, so the check is skipped unless it is asked for:
 *
 *   STARHELM_CLAUDE_CODE_E2E=1 npm test
 *
 * The check is the acceptance of the card in one place: the numbers of the
 * board are the numbers the source reported itself.
 */

const enabled = process.env.STARHELM_CLAUDE_CODE_E2E === '1';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function createRepository(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-usage-e2e-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'starhelm@example.invalid']);
  git(repo, ['config', 'user.name', 'StarHelm Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(repo, 'README.md'), '# fixture repository\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'initial commit']);
  return root;
}

/** The usage of a turn, as the bridge answered it. */
interface BridgeUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly totalTokens?: number;
}

test(
  'the board shows the numbers of a real session as the source reported them',
  { skip: !enabled, timeout: 900_000 },
  async (t) => {
    const root = createRepository();
    const repo = path.join(root, 'repo');
    const home = mkdtempSync(path.join(tmpdir(), 'starhelm-usage-e2e-home-'));
    const store = new HubStore(path.join(home, 'hub.db'));
    const bus = new EventBus(store);
    const sessionId = 'real-session';
    const now = new Date().toISOString();
    store.createSession({
      id: sessionId,
      title: 'a real session',
      harness: CLAUDE_CODE_HARNESS,
      workspace_path: repo,
      workspace_mode: 'directory',
      workspace_repo_path: null,
      workspace_branch: null,
      workspace_base_sha: null,
      profile_id: null,
      provider_id: null,
      status: 'starting',
      created_at: now,
      updated_at: now,
    });

    const adapter = new ClaudeCodeAdapter({
      timeoutMs: 300_000,
      logger: (line) => t.diagnostic(line),
    });
    const session = await adapter.start({
      cwd: repo,
      // The events of the harness go into the stream the way the runtime
      // puts them there.
      onEvent: (event) => bus.append(sessionId, event.kind, event.payload),
    });
    t.after(async () => {
      await session.stop();
      store.close();
      for (const directory of [root, home]) {
        try {
          rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
        } catch {
          // Best effort on Windows: the bridge may still hold a handle.
        }
      }
    });

    const turn = await session.prompt(
      'Create a file named hello.txt in this repository. Its only line must read: hello from claude',
    );
    assert.equal(turn.stopReason, 'end_turn');
    assert.ok(existsSync(path.join(repo, 'hello.txt')), 'the agent wrote the file');

    // The quota is asked for after the turn; it lands in the stream a moment
    // later, so the board is read after it had its chance.
    await new Promise((resolve) => setTimeout(resolve, 8000));

    // The records of the machine are read where Claude Code wrote them:
    // the bridge drives the Claude Code of this machine, so the transcript
    // of the session lands in the real directory of the account.
    const report = buildUsageReport({ store });
    const row = report.sessions.find((entry) => entry.sessionId === sessionId);
    assert.ok(row, 'the session is on the board');

    // The bridge reported the usage of the turn in its answer. The board
    // must show that same number.
    const usage = (turn.raw as { usage?: BridgeUsage }).usage;
    assert.ok(usage, 'the bridge answered with a usage');
    t.diagnostic('the usage of the bridge: ' + JSON.stringify(usage));
    assert.equal(
      row.totals.totalTokens,
      usage.totalTokens,
      'the board shows the total the bridge reported',
    );
    assert.equal(row.totals.inputTokens, usage.inputTokens);
    assert.equal(row.totals.outputTokens, usage.outputTokens);
    assert.equal(row.totals.cachedReadTokens, usage.cachedReadTokens);
    assert.equal(row.totals.cachedWriteTokens, usage.cachedWriteTokens);
    assert.ok((row.totals.totalTokens ?? 0) > 0, 'the usage of a real turn is not zero');

    // The quota of the account: either the bridge read it, or the board says
    // that it cannot get one. It is never a zero.
    if (report.quota === null) {
      assert.notEqual(report.quotaReason, '', 'the board says why there is no quota');
      t.diagnostic('the quota could not be read: ' + report.quotaReason);
    } else {
      t.diagnostic('the quota of the account: ' + JSON.stringify(report.quota.pools));
      assert.ok(report.quota.pools.length > 0, 'a quota has pools');
    }

    // The local record of the same session: the own report of Claude Code
    // about its own session.
    const local = report.local.sessions.find(
      (entry) => entry.cwd !== null && samePath(entry.cwd, repo),
    );
    assert.ok(local, 'the record of the machine is on the board');
    t.diagnostic(
      'the record of the machine: ' +
        JSON.stringify({
          basis: local.totalsBasis,
          totals: local.totals,
          consistent: local.consistent,
        }),
    );
    assert.notEqual(local.totals.totalTokens, null, 'the totals are there');
    assert.ok(
      local.totalsBasis === 'claude-code-cost-state' || local.totalsBasis === 'request-records',
      'the totals come from a known source',
    );
    // The line of the machine counts everything the session did; the line
    // of the bridge counts the main loop of the agent. The line of the
    // machine is therefore never smaller than the one of the bridge.
    assert.ok(
      (local.totals.totalTokens ?? 0) >= (usage.totalTokens ?? 0),
      'the record of the machine counts at least what the bridge counted',
    );
    assert.ok(
      (local.totals.inputTokens ?? 0) >= (usage.inputTokens ?? 0),
      'the record of the machine counts at least the input the bridge counted',
    );
  },
);
