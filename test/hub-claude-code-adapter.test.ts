import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_CODE_ACP_PACKAGE,
  CLAUDE_CODE_ACP_VERSION,
  ClaudeCodeAdapter,
  normalizeEvent,
  probeBridgeVersion,
  isSecretName,
  redact,
  redactValue,
  resolveClaudeCodeBridge,
  type AdapterEvent,
} from '../src/hub/index.js';

/**
 * The Claude Code adapter (M1-3).
 *
 * The bridge is a fake that speaks the same wire the real one speaks: no
 * model is called and no real account is used. The real bridge is exercised
 * by the native fixture of the same card.
 */

const peer = fileURLToPath(new URL('./support/fake-claude-acp-peer.js', import.meta.url));

interface Harness {
  adapter: ClaudeCodeAdapter;
  workspace: string;
  events: AdapterEvent[];
  logs: string[];
  envDump: string;
}

interface Options {
  mode?: string;
  command?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  probeVersion?: boolean;
  permissionPolicy?: (params: unknown) => Promise<unknown>;
  terminal?: { policy: (command: { command: string; args: readonly string[] }) => Promise<boolean> };
  authProbeTimeoutMs?: number;
}

function harness(t: { after(fn: () => void | Promise<void>): void }, options: Options = {}): Harness {
  const workspace = mkdtempSync(path.join(tmpdir(), 'starhelm-claude-'));
  const envDump = path.join(workspace, 'env-dump.json');
  const logs: string[] = [];
  const events: AdapterEvent[] = [];
  const adapter = new ClaudeCodeAdapter({
    command: options.command ?? process.execPath,
    args: options.args ?? [peer],
    probeVersion: options.probeVersion ?? false,
    timeoutMs: 15_000,
    logger: (line) => logs.push(line),
    ...(options.permissionPolicy ? { permissionPolicy: options.permissionPolicy } : {}),
    ...(options.terminal ? { terminal: options.terminal } : {}),
    ...(options.authProbeTimeoutMs !== undefined
      ? { authProbeTimeoutMs: options.authProbeTimeoutMs }
      : {}),
  });
  t.after(() => {
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      // Best effort on Windows: a lingering process can hold a handle.
    }
  });
  return { adapter, workspace, events, logs, envDump };
}

/** Starts a session of the fake bridge and returns it with the events. */
async function startSession(
  h: Harness,
  options: { mode?: string; env?: Record<string, string> } = {},
): Promise<{ session: Awaited<ReturnType<ClaudeCodeAdapter['start']>>; events: AdapterEvent[] }> {
  const events: AdapterEvent[] = [];
  const session = await h.adapter.start({
    cwd: h.workspace,
    onEvent: (event) => {
      events.push(event);
      h.events.push(event);
    },
    env: {
      FAKE_CLAUDE_MODE: options.mode ?? 'authenticated',
      FAKE_CLAUDE_ENV_DUMP: h.envDump,
      ...(options.env ?? {}),
    },
  });
  return { session, events };
}

test('the capability declaration names the harness, the transport and the bridge', () => {
  const adapter = new ClaudeCodeAdapter({
    command: process.execPath,
    args: [peer],
    probeVersion: false,
  });

  const capabilities = adapter.capabilities();

  assert.equal(capabilities.harness, 'claude-code');
  assert.equal(capabilities.transport, 'acp');
  assert.equal(capabilities.protocolVersion, 1);
  assert.deepEqual(capabilities.command, { command: process.execPath, args: [peer] });
  assert.equal(capabilities.loginState.state, 'unknown');
});

test('the handshake probes the login state, the features and the login methods', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h);
  t.after(async () => session.stop());

  const capabilities = h.adapter.capabilities();

  assert.equal(capabilities.loginState.state, 'authenticated');
  assert.equal(capabilities.loginState.label, 'Anthropic API key');
  assert.equal(capabilities.loginState.detail, 'ANTHROPIC_API_KEY');
  assert.equal(capabilities.loginState.account?.email, 'probe@example.invalid');
  assert.equal(capabilities.features['auth.status'], true, 'the bridge answered auth/status');
  assert.equal(capabilities.features['auth.push'], true, 'the bridge announced the auth push');
  assert.equal(capabilities.serves['permission.request'], true);
  assert.equal(capabilities.serves['terminal'], false);
  assert.deepEqual(capabilities.authMethods, ['claude-ai-login', 'console-login']);
});

test('the session runs in the working directory it was given', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h);
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  assert.equal(turn.stopReason, 'end_turn');
  const created = h.events.find((event) => event.kind === 'session.created');
  assert.ok(created, 'the session was reported');
  assert.equal((created.payload as { cwd: string }).cwd, path.resolve(h.workspace));
});

test('the write of the agent lands inside the workspace', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h);
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as { echo: { write: { result?: unknown; error?: unknown } } }).echo;
  assert.equal(echo.write.error, undefined, 'the write was served');
  assert.match(readFileSync(path.join(h.workspace, 'notes.txt'), 'utf8'), /written by the agent/);
});

test('a path outside the workspace is refused', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h);
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as { echo: { outside: { error?: { message?: string } } } }).echo;
  assert.ok(echo.outside.error, 'the write outside was refused');
  assert.match(echo.outside.error?.message ?? '', /工作目录之外/);
  assert.equal(existsSync(path.join(path.dirname(h.workspace), 'escaped.txt')), false);
});

test('the permission request is recorded and answered with the offered allowance', async (t) => {
  const h = harness(t);
  const { session, events } = await startSession(h);
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const requested = events.find((event) => event.kind === 'permission.requested');
  assert.ok(requested, 'the permission request was reported');
  const echo = (turn.raw as { echo: { permission: { result: { outcome: { optionId: string } } } } }).echo;
  assert.equal(echo.permission.result.outcome.optionId, 'allow-once');
});

test('the environment of the machine does not reach the bridge', async (t) => {
  const h = harness(t);
  process.env.STARHELM_TEST_SECRET_TOKEN = 'sk-host-secret-value';
  t.after(() => {
    delete process.env.STARHELM_TEST_SECRET_TOKEN;
  });

  const { session } = await startSession(h);
  t.after(async () => session.stop());

  const seen = JSON.parse(readFileSync(h.envDump, 'utf8')) as Record<string, string>;
  assert.equal(seen.STARHELM_TEST_SECRET_TOKEN, undefined, 'the secret of the machine stayed out');
  assert.ok(seen.PATH, 'the path of the machine is needed to find the programs');
});

test('the environment of the session reaches the bridge', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { env: { STARHELM_SESSION_MARKER: 'on' } });
  t.after(async () => session.stop());

  const seen = JSON.parse(readFileSync(h.envDump, 'utf8')) as Record<string, string>;
  assert.equal(seen.STARHELM_SESSION_MARKER, 'on');
  assert.equal(seen.CLAUDE_AGENT_ACP_PROTOCOL, 'v1', 'the protocol is pinned');
});

test('the diagnostics of the bridge are masked before they are written down', async (t) => {
  const h = harness(t);

  await assert.rejects(
    () => startSession(h, { mode: 'crash' }),
    (error: any) => {
      assert.equal(error.code, 'ADAPTER_LAUNCH_FAILED');
      return true;
    },
  );

  const written = h.logs.join('\n');
  assert.doesNotMatch(written, /sk-fixture-secret-value/);
  assert.match(written, /\[redacted\]/);
});

test('a bridge without a login is a readable error, not a crash', async (t) => {
  const h = harness(t);

  await assert.rejects(
    () => startSession(h, { mode: 'unauthenticated' }),
    (error: any) => {
      assert.equal(error.code, 'ADAPTER_AUTH_REQUIRED');
      assert.match(error.message, /未登录/);
      assert.match(error.message, /claude \/login/);
      assert.deepEqual(error.details.authMethods, ['claude-ai-login', 'console-login']);
      return true;
    },
  );
});

test('a bridge that cannot be asked for its identity leaves the state unknown', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'noauth' });
  t.after(async () => session.stop());

  assert.equal(h.adapter.capabilities().loginState.state, 'unknown');
});

test('the identity the bridge pushes is used when the request is not answered', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'pushonly' });
  t.after(async () => session.stop());

  const login = h.adapter.capabilities().loginState;
  assert.equal(login.state, 'authenticated');
  assert.equal(login.label, 'Claude subscription');
  assert.equal(login.account?.email, 'push@example.invalid');
});

test('the identity the bridge pushes in the ACP shape is used too', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'pushacp' });
  t.after(async () => session.stop());

  const login = h.adapter.capabilities().loginState;
  assert.equal(login.state, 'authenticated');
  assert.equal(login.label, 'Claude subscription');
  assert.equal(login.account?.email, 'push@example.invalid');
  assert.equal(
    h.events.some((event) => event.kind === 'raw'),
    false,
    'the identity is not an event of the session',
  );
});

test('a bridge that cannot be started is a readable error', async (t) => {
  const h = harness(t, { command: 'starhelm-no-such-bridge', args: [] });

  await assert.rejects(
    () => startSession(h),
    (error: any) => {
      assert.equal(error.code, 'ADAPTER_LAUNCH_FAILED');
      assert.match(error.message, /桥接进程不可用/);
      return true;
    },
  );
});

test('the turn of the session ends with a stop reason and the events of the hub', async (t) => {
  const h = harness(t);
  const { session, events } = await startSession(h);
  t.after(async () => session.stop());

  await session.prompt('write the file');

  const kinds = events.map((event) => event.kind);
  assert.deepEqual(kinds, ['session.created', 'session.update', 'permission.requested', 'turn.finished']);
});

test('an event the hub does not know is kept instead of dropped', () => {
  const normalized = normalizeEvent({ kind: 'something/new', payload: { a: 1 } });

  assert.equal(normalized.kind, 'raw');
  assert.deepEqual(normalized.payload, { rawKind: 'something/new', data: { a: 1 } });
});

test('the version of the bridge is probed', async () => {
  const version = await probeBridgeVersion(
    { command: process.execPath, args: [peer], source: 'explicit', version: 'unknown' },
    15_000,
  );

  assert.equal(version, '0.117.0');
});

test('the bridge is started with a pinned version when nothing is installed', () => {
  const bridge = resolveClaudeCodeBridge();

  if (bridge.source === 'npx') {
    assert.equal(bridge.command, 'npx');
    assert.deepEqual(bridge.args, ['-y', CLAUDE_CODE_ACP_PACKAGE + '@' + CLAUDE_CODE_ACP_VERSION]);
    assert.equal(bridge.version, CLAUDE_CODE_ACP_VERSION);
  } else if (bridge.source === 'installed') {
    assert.equal(bridge.command, process.execPath, 'an installed bridge is run with node');
    assert.ok(path.isAbsolute(bridge.args[0] ?? ''), 'the entry of the bridge is an absolute path');
    assert.notEqual(bridge.version, 'unknown');
  } else {
    assert.equal(bridge.source, 'local');
    assert.ok(path.isAbsolute(bridge.command), 'a local install is an absolute path');
  }
});

test('an explicit bridge command is used as it is', () => {
  const bridge = resolveClaudeCodeBridge({ command: 'my-bridge', args: ['--flag'] });

  assert.equal(bridge.source, 'explicit');
  assert.deepEqual(bridge, {
    command: 'my-bridge',
    args: ['--flag'],
    source: 'explicit',
    version: 'unknown',
  });
});

test('the secrets of a text are masked', () => {
  const masked = redact(
    'ANTHROPIC_AUTH_TOKEN=sk-abcdefghijklmnop ' +
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature ' +
      'url https://user:hunter2@example.com/path',
  );

  assert.doesNotMatch(masked, /sk-abcdefghijklmnop/);
  assert.doesNotMatch(masked, /hunter2/);
  assert.doesNotMatch(masked, /eyJhbGciOiJIUzI1NiJ9/);
  assert.match(masked, /\[redacted\]/);
  assert.ok(masked.includes('https://user:[redacted]@example.com'), masked);
});

test('the credentials of the common shapes are masked, whatever their case', () => {
  const masked = redact(
    [
      'NPM_TOKEN=npm_abcdefghijklmnopqrstuvwx',
      'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz',
      'apiKey: "sk-live-abcdef0123456789"',
      'x-api-key: abcdef0123456789abcdef',
      'github_token=ghp_0123456789abcdefghijklmnop',
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'DATABASE_PASSWORD=hunter2',
      'ANTHROPIC_AUTH_TOKEN=sk-ant-abcdefghijklmnop',
    ].join('\n'),
  );

  assert.doesNotMatch(masked, /npm_abcdefghijklmnopqrstuvwx/);
  assert.doesNotMatch(masked, /ghp_abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(masked, /sk-live-abcdef0123456789/);
  assert.doesNotMatch(masked, /abcdef0123456789abcdef/);
  assert.doesNotMatch(masked, /ghp_0123456789abcdefghijklmnop/);
  assert.doesNotMatch(masked, /wJalrXUtnFEMI/);
  assert.doesNotMatch(masked, /hunter2/);
  assert.doesNotMatch(masked, /sk-ant-abcdefghijklmnop/);
});

test('a secret that reaches the event stream is masked there', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'secret' });
  t.after(async () => session.stop());

  await session.prompt('write the file');

  const streamed = JSON.stringify(h.events);
  assert.doesNotMatch(streamed, /sk-live-abcdef0123456789/);
  assert.doesNotMatch(streamed, /ghp_abcdefghijklmnopqrst/);
  assert.match(streamed, /\[redacted\]/);
});

test('an error that carries a secret is masked before it is thrown', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'remoteerror' });
  t.after(async () => session.stop());

  await assert.rejects(
    () => session.prompt('write the file'),
    (error: any) => {
      assert.equal(error.code, 'ACP_REMOTE_ERROR');
      assert.doesNotMatch(error.message, /ghp_abcdefghijklmnopqrstuvwx/);
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );
});

test('a link out of the workspace is refused', async (t) => {
  const h = harness(t);
  const outside = mkdtempSync(path.join(tmpdir(), 'starhelm-claude-outside-'));
  t.after(() => {
    try {
      rmSync(outside, { recursive: true, force: true });
    } catch {
      // Best effort on Windows.
    }
  });
  const link = path.join(h.workspace, 'out');
  try {
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip('the system does not allow a link here: ' + String(error));
    return;
  }

  const { session } = await startSession(h, {
    mode: 'authenticated',
    env: { FAKE_CLAUDE_WRITE_PATH: 'out/escaped.txt' },
  });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as { echo: { write: { error?: { message?: string } } } }).echo;
  assert.ok(echo.write.error, 'the write through the link was refused');
  assert.equal(existsSync(path.join(outside, 'escaped.txt')), false);
});

test('the terminal is off unless the host turns it on', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'terminal' });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as { echo: { terminal: { error?: { code?: number } } } }).echo;
  assert.equal(echo.terminal.error?.code, -32601, 'the harness was told there is no terminal');
  assert.equal(h.adapter.capabilities().serves['terminal'], false);
});

test('the terminal runs a command only when the host approves it', async (t) => {
  const approved: string[] = [];
  const h = harness(t, {
    terminal: {
      policy: async (command) => {
        approved.push(command.command);
        return true;
      },
    },
  });
  const { session } = await startSession(h, { mode: 'terminal' });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as { echo: { terminal: { error?: { code?: number } } } }).echo;
  assert.equal(echo.terminal.error, undefined, 'the command ran');
  assert.equal(approved.length, 1, 'the host was asked');
  assert.equal(h.adapter.capabilities().serves['terminal'], true);
});

test('a command the host refuses never starts', async (t) => {
  const h = harness(t, {
    terminal: {
      policy: async () => false,
    },
  });
  const { session } = await startSession(h, { mode: 'terminal' });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as { echo: { terminal: { error?: { message?: string } } } }).echo;
  assert.ok(echo.terminal.error, 'the command was refused');
  assert.match(echo.terminal.error?.message ?? '', /not approved/);
});

test('a bridge that does not answer the login state does not hold the session up', async (t) => {
  const h = harness(t, { authProbeTimeoutMs: 300 });
  const started = Date.now();

  const { session } = await startSession(h, { mode: 'noanswer' });
  t.after(async () => session.stop());

  assert.ok(Date.now() - started < 10_000, 'the session started without waiting for the answer');
  assert.equal(h.adapter.capabilities().loginState.state, 'unknown');
});

test('the capability declaration is what the bridge announced', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'minimal' });
  t.after(async () => session.stop());

  const capabilities = h.adapter.capabilities();

  assert.equal(capabilities.features['session.load'], false, 'the bridge announced no session.load');
  assert.equal(capabilities.serves['terminal'], false);
  assert.equal(capabilities.serves['fs.readTextFile'], true);
});

test('a feature is only there when the harness announced it or it was seen', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'noauth' });
  t.after(async () => session.stop());

  const before = h.adapter.capabilities();
  assert.equal(before.features['session.load'], true, 'the bridge announced session.load');
  assert.equal(before.features['auth.status'], false, 'the bridge never answered auth/status');
  assert.equal(before.features['auth.push'], true, 'the bridge announced the auth push');
  assert.equal(before.features['session.new'], true, 'the session was created');
  assert.equal(before.features['session.prompt'], false, 'no turn was run yet');

  await session.prompt('write the file');

  const after = h.adapter.capabilities();
  assert.equal(after.features['session.prompt'], true, 'the turn was seen');
});

test('the handshake declares the terminal only when it is on', async (t) => {
  const h = harness(t);
  const initDump = path.join(h.workspace, 'initialize.json');
  const { session } = await startSession(h, { env: { FAKE_CLAUDE_INIT_DUMP: initDump } });
  t.after(async () => session.stop());

  const announced = JSON.parse(readFileSync(initDump, 'utf8')) as {
    clientCapabilities: { terminal: boolean };
  };

  assert.equal(announced.clientCapabilities.terminal, false, 'the harness was told there is no terminal');
});

test('the handshake declares the terminal when the host turned it on', async (t) => {
  const h = harness(t, { terminal: { policy: async () => true } });
  const initDump = path.join(h.workspace, 'initialize.json');
  const { session } = await startSession(h, { env: { FAKE_CLAUDE_INIT_DUMP: initDump } });
  t.after(async () => session.stop());

  const announced = JSON.parse(readFileSync(initDump, 'utf8')) as {
    clientCapabilities: { terminal: boolean };
  };

  assert.equal(announced.clientCapabilities.terminal, true);
});

test('the login probe waits about one timeout, not two', async (t) => {
  const h = harness(t, { authProbeTimeoutMs: 1000 });
  const started = Date.now();

  const { session } = await startSession(h, { mode: 'noanswer' });
  const elapsed = Date.now() - started;
  t.after(async () => session.stop());

  assert.ok(elapsed < 2500, 'the probe waited about one timeout, not two: ' + elapsed + 'ms');
  assert.equal(h.adapter.capabilities().loginState.state, 'unknown');
});

test('a credential in a structured field is masked', () => {
  const masked = redactValue({
    env: {
      GITHUB_TOKEN: 'ghp_abcdefghijklmnop',
      NPM_TOKEN: 'npm_abcdefghijklmnop',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI',
      DATABASE_PASSWORD: 'hunter2',
      PATH: 'C:\\Windows',
    },
  }) as { env: Record<string, string> };

  assert.equal(masked.env.GITHUB_TOKEN, '[redacted]');
  assert.equal(masked.env.NPM_TOKEN, '[redacted]');
  assert.equal(masked.env.AWS_SECRET_ACCESS_KEY, '[redacted]');
  assert.equal(masked.env.DATABASE_PASSWORD, '[redacted]');
  assert.equal(masked.env.PATH, 'C:\\Windows', 'an ordinary name is left alone');
});

test('a credential in a nested object is masked', () => {
  const masked = redactValue({
    session: { settings: { inner: { apiKey: 'sk-live-abcdef0123456789' } } },
  }) as { session: { settings: { inner: { apiKey: string } } } };

  assert.equal(masked.session.settings.inner.apiKey, '[redacted]');
});

test('a field that is named after a secret is masked as a whole', () => {
  const masked = redactValue({
    session: { settings: { credentials: { user: 'someone' } } },
  }) as { session: { settings: { credentials: unknown } } };

  assert.equal(masked.session.settings.credentials, '[redacted]');
});

test('a credential in a JSON text is masked', () => {
  const masked = redact('{"env":{"GITHUB_TOKEN":"ghp_abcdefghijklmnop"},"mode":"normal"}');

  assert.doesNotMatch(masked, /ghp_abcdefghijklmnop/);
  assert.match(masked, /GITHUB_TOKEN/);
});

test('the redaction does not change the text twice', () => {
  const once = redact('apiKey=x GITHUB_TOKEN=ghp_abcdefghijklmnop {"npm":"npm_abcdefghijklmnop"}');

  assert.equal(redact(once), once);
});

test('an ordinary name is not a secret', () => {
  const text = 'monkey: 1 public_key: abcdef tokens: 3 passwordless: true';

  assert.equal(redact(text), text);
});

test('a quoted JSON key in the text is masked', () => {
  const masked = redact('{"env":{"GITHUB_TOKEN":"ordinary-value"},"mode":"normal"}');

  assert.doesNotMatch(masked, /ordinary-value/);
  assert.match(masked, /"GITHUB_TOKEN":"\[redacted\]"/);
});

test('an escaped JSON key in the text is masked', () => {
  const masked = redact('{\\"GITHUB_TOKEN\\":\\"ordinary-value\\"}');

  assert.doesNotMatch(masked, /ordinary-value/);
});

test('a key whose letters are escaped is masked', () => {
  const masked = redact('{"\\u0047ITHUB_TOKEN":"ordinary-value"}');

  assert.doesNotMatch(masked, /ordinary-value/);
});

test('a name with trailing noise is still a secret', () => {
  assert.equal(isSecretName('auth[token]'), true);
  assert.equal(isSecretName('token '), true);
  assert.equal(isSecretName('GITHUB_TOKEN]'), true);

  const masked = redactValue({
    'auth[token]': 'ordinary',
    'token ': 'ordinary',
    'GITHUB_TOKEN]': 'ordinary',
  }) as Record<string, string>;

  assert.equal(masked['auth[token]'], '[redacted]');
  assert.equal(masked['token '], '[redacted]');
  assert.equal(masked['GITHUB_TOKEN]'], '[redacted]');
});

test('a value that is too deep is not handed over as it is', () => {
  let deep: Record<string, unknown> = { secret: 'ordinary-value-at-the-bottom' };
  for (let index = 0; index < 40; index += 1) deep = { level: deep };

  const masked = JSON.stringify(redactValue(deep));

  assert.doesNotMatch(masked, /ordinary-value-at-the-bottom/);
  assert.match(masked, /\[truncated\]/);
});

test('the answer of a turn is masked', async (t) => {
  const h = harness(t);
  const { session } = await startSession(h, { mode: 'secret' });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  assert.doesNotMatch(JSON.stringify(turn.raw), /sk-live-abcdef0123456789/);
});

test('a JSON credential of the bridge output reaches neither the log nor the error', async (t) => {
  const h = harness(t);

  await assert.rejects(
    () => startSession(h, { mode: 'crashjson' }),
    (error: any) => {
      assert.equal(error.code, 'ADAPTER_LAUNCH_FAILED');
      assert.doesNotMatch(JSON.stringify(error.details), /ghp_crjsonsecretvalue/);
      return true;
    },
  );

  const written = h.logs.join('\n');
  assert.doesNotMatch(written, /ghp_crjsonsecretvalue/);
  assert.match(written, /\[redacted\]/);
});

test('a request that only offers a lasting permission is refused', async (t) => {
  const h = harness(t);
  const { session, events } = await startSession(h, { mode: 'lastingpermission' });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');

  const echo = (turn.raw as {
    echo: { permission: { result: { outcome: { outcome: string } } } };
  }).echo;
  assert.equal(
    echo.permission.result.outcome.outcome,
    'cancelled',
    'the host does not hand out a lasting permission',
  );
  const requested = events.find((event) => event.kind === 'permission.requested');
  assert.ok(requested, 'the permission request was reported');
  const decision = (requested.payload as { decision?: { outcome?: string; reason?: string } })
    .decision;
  assert.equal(decision?.outcome, 'cancelled', 'the decision is in the stream');
  assert.ok(
    (decision?.reason ?? '').length > 0,
    'the refusal says why it refused',
  );
});

test('a credential in an array of a structured value is masked', () => {
  const masked = redactValue({
    env: ['GITHUB_TOKEN', 'ordinary-value'],
    mode: 'normal',
  }) as { env: unknown };

  assert.deepEqual(masked.env, ['GITHUB_TOKEN', '[redacted]']);
});

test('a credential in an array of a text is masked', () => {
  const masked = redact('{"env":["GITHUB_TOKEN","ordinary-value"],"mode":"normal"}');

  assert.match(masked, /"GITHUB_TOKEN","\[redacted\]"/);
  assert.doesNotMatch(masked, /ordinary-value/);
});

test('a credential in an array of a log line is masked', () => {
  const masked = redact('the env is ["GITHUB_TOKEN", "ordinary-value"] here');

  assert.match(masked, /\[redacted\]/);
  assert.doesNotMatch(masked, /ordinary-value/);
});

test('two sessions of one adapter do not see the events of each other', async (t) => {
  const h = harness(t);
  const first = mkdtempSync(path.join(tmpdir(), 'starhelm-claude-first-'));
  const second = mkdtempSync(path.join(tmpdir(), 'starhelm-claude-second-'));
  const eventsFirst: AdapterEvent[] = [];
  const eventsSecond: AdapterEvent[] = [];

  const sessionFirst = await h.adapter.start({
    cwd: first,
    onEvent: (event) => eventsFirst.push(event),
  });
  const sessionSecond = await h.adapter.start({
    cwd: second,
    onEvent: (event) => eventsSecond.push(event),
  });
  t.after(async () => {
    await sessionFirst.stop();
    await sessionSecond.stop();
  });

  await sessionFirst.prompt('write the file');

  assert.equal(
    eventsFirst.filter((event) => event.kind === 'session.created').length,
    1,
    'the first session hears its own creation',
  );
  assert.equal(
    eventsSecond.filter((event) => event.kind === 'session.created').length,
    1,
    'the second session hears its own creation',
  );
  assert.ok(
    eventsFirst.some((event) => event.kind === 'session.update'),
    'the first session hears its own updates',
  );
  assert.equal(
    eventsSecond.filter((event) => event.kind === 'session.update').length,
    0,
    'the updates of the first session do not land in the second one',
  );
});

test('a bridge that refuses the start says that its exit was confirmed', async (t) => {
  const h = harness(t);

  await assert.rejects(
    () => startSession(h, { mode: 'unauthenticated' }),
    (error: any) => {
      assert.equal(error.code, 'ADAPTER_AUTH_REQUIRED');
      assert.equal(
        error.details.harnessExitConfirmed,
        true,
        'the bridge was taken down and its exit was seen',
      );
      return true;
    },
  );
});
