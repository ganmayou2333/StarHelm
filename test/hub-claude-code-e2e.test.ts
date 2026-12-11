import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter, type AdapterEvent } from '../src/hub/index.js';

/**
 * The native fixture of the Claude Code adapter (M1-3).
 *
 * This one talks to the real thing: the `claude-agent-acp` bridge and the
 * Claude Code behind it. A model is called and the account of the machine is
 * used, so the fixture is skipped unless it is asked for:
 *
 *   STARHELM_CLAUDE_CODE_E2E=1 npm test
 *
 * The bridge is started by the adapter itself: the fixture does not mock the
 * wire, it does not fake a login and it does not fake a file. A machine that
 * keeps the bridge somewhere else may name it:
 *
 *   STARHELM_CLAUDE_CODE_BRIDGE=<path to dist/index.js>
 */

const enabled = process.env.STARHELM_CLAUDE_CODE_E2E === '1';
const bridgeEntry = process.env.STARHELM_CLAUDE_CODE_BRIDGE;

/** The adapter of the fixture: the bridge of the machine, or the named one. */
function createAdapter(): ClaudeCodeAdapter {
  const log = (line: string): void => {
    process.stderr.write('[claude-code] ' + line + '\n');
  };
  if (bridgeEntry) {
    return new ClaudeCodeAdapter({
      command: process.execPath,
      args: [bridgeEntry],
      timeoutMs: 300_000,
      logger: log,
    });
  }
  return new ClaudeCodeAdapter({
    timeoutMs: 300_000,
    logger: log,
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function createRepository(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-claude-e2e-'));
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

test(
  'a real Claude Code session changes a file in a temporary repository',
  { skip: !enabled, timeout: 900_000 },
  async (t) => {
    const root = createRepository();
    const repo = path.join(root, 'repo');
    t.after(() => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Best effort on Windows: the bridge may still hold a handle.
      }
    });

    const events: AdapterEvent[] = [];
    const adapter = createAdapter();
    const capabilities = await adapter.probe();
    t.diagnostic('bridge: ' + capabilities.command.command + ' ' + capabilities.command.args.join(' '));
    t.diagnostic('bridge version: ' + capabilities.version);

    const session = await adapter.start({
      cwd: repo,
      onEvent: (event) => events.push(event),
    });
    t.after(async () => {
      await session.stop();
    });

    const turn = await session.prompt(
      'Create a file named hello.txt in this repository. Its only line must read: hello from claude',
    );
    t.diagnostic('stop reason: ' + turn.stopReason);
    t.diagnostic('events: ' + events.map((event) => event.kind).join(', '));
    for (const event of events) {
      if (event.kind === 'raw') t.diagnostic('raw event: ' + JSON.stringify(event.payload));
    }

    assert.equal(turn.stopReason, 'end_turn');
    const target = path.join(repo, 'hello.txt');
    assert.ok(existsSync(target), 'the agent wrote the file');
    assert.match(readFileSync(target, 'utf8'), /hello from claude/);
    assert.ok(
      events.some((event) => event.kind === 'session.update'),
      'the session streamed its updates',
    );
    assert.ok(
      events.some((event) => event.kind === 'turn.finished'),
      'the turn was reported',
    );
  },
);

test(
  'the real bridge without an account is a readable error, not a crash',
  { skip: !enabled, timeout: 600_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'starhelm-claude-e2e-nologin-'));
    t.after(() => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Best effort on Windows.
      }
    });

    const adapter = createAdapter();

    await assert.rejects(
      () =>
        adapter.start({
          cwd: root,
          // An account that does not exist: the bridge must find no identity.
          env: { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root },
        }),
      (error: any) => {
        assert.equal(error.code, 'ADAPTER_AUTH_REQUIRED');
        assert.match(error.message, /未登录/);
        return true;
      },
    );
  },
);
