import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

/**
 * A fake Claude Code ACP bridge, used by hub-claude-code-adapter.test.ts.
 *
 * It speaks the same wire the real bridge speaks: newline delimited JSON-RPC
 * 2.0 over stdio, with the login state that the real bridge reports. It
 * never calls a model and never touches a real account, so the adapter can
 * be exercised end to end without real quota.
 *
 * The behaviour is chosen with FAKE_CLAUDE_MODE:
 *   authenticated   the bridge answers auth/status with an identity
 *   unauthenticated the bridge answers auth/status without an identity
 *   unknown        the bridge answers auth/status with "unknown"
 *   lastingpermission the bridge only offers a lasting permission
 *   noauth         the bridge does not know auth/status at all
 *   noanswer       the bridge never answers auth/status
 *   pushonly       the bridge only pushes _auth/status_update
 *   pushacp        the bridge only pushes auth/status_update
 *   minimal        the bridge announces only { loadSession: false }
 *   secret         the bridge streams a secret into the event stream
 *   terminal       the bridge asks for a terminal
 *   remoteerror    the bridge answers session/prompt with a secret in it
 *   usage          the bridge reports the usage of the turn and the quota
 *   crash          the bridge leaves right after the handshake
 *   crashjson      the bridge writes a JSON credential to stderr and leaves
 *
 * FAKE_CLAUDE_ENV_DUMP names a file the environment of the bridge is written
 * to, so a test can see what the bridge was allowed to see.
 */

const mode = process.env.FAKE_CLAUDE_MODE ?? 'authenticated';

if (process.argv.includes('--version')) {
  process.stdout.write('0.117.0\n');
  process.exit(0);
}

const dump = process.env.FAKE_CLAUDE_ENV_DUMP;
if (dump) {
  writeFileSync(dump, JSON.stringify(process.env), 'utf8');
}

let nextId = 200;
const pending = new Map<number, (value: unknown) => void>();

function send(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function respond(id: unknown, result: unknown): void {
  send({ jsonrpc: '2.0', id, result });
}

function respondError(id: unknown, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

/** Asks the client something and waits for its answer. */
function ask(method: string, params: unknown): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function runPrompt(id: unknown, params: any): Promise<void> {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: params?.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text:
            mode === 'secret'
              ? 'the key is sk-live-abcdef0123456789 and GITHUB_TOKEN=ghp_abcdefghijklmnopqrst'
              : 'working on it',
        },
      },
    },
  });
  const write = await ask('fs/write_text_file', {
    sessionId: params?.sessionId,
    path: process.env.FAKE_CLAUDE_WRITE_PATH ?? 'notes.txt',
    content: 'written by the agent',
  });
  const outside = await ask('fs/write_text_file', {
    sessionId: params?.sessionId,
    path: '../escaped.txt',
    content: 'must not be written',
  });
  const permission = await ask('session/request_permission', {
    sessionId: params?.sessionId,
    toolCall: { toolCallId: 'call-1', title: 'write the file' },
    options:
      mode === 'lastingpermission'
        ? [
            { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ]
        : [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
  });
  const terminal =
    mode === 'terminal'
      ? await ask('terminal/create', {
          sessionId: params?.sessionId,
          command: process.execPath,
          args: ['-e', 'console.log("from the terminal")'],
        })
      : undefined;
  respond(id, {
    stopReason: 'end_turn',
    // The usage of the turn, in the shape of the protocol. The board reads
    // it out of the event of the turn.
    ...(mode === 'usage'
      ? {
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cachedReadTokens: 100,
            cachedWriteTokens: 7,
            totalTokens: 122,
          },
        }
      : {}),
    echo: {
      write,
      outside,
      permission,
      terminal,
      ...(mode === 'secret' ? { secret: 'sk-live-abcdef0123456789' } : {}),
    },
  });
}

async function handle(message: any): Promise<void> {
  const id = message?.id;
  const method = message?.method;
  if (method === undefined) {
    const resolve = pending.get(id);
    if (resolve) {
      pending.delete(id);
      resolve(message.error ? { error: message.error } : { result: message.result });
    }
    return;
  }
  switch (method) {
    case 'initialize': {
      // What the client announced in the handshake is written down, so a
      // test can see what the harness was told.
      const initDump = process.env.FAKE_CLAUDE_INIT_DUMP;
      if (initDump) {
        writeFileSync(initDump, JSON.stringify(message.params ?? {}), 'utf8');
      }
      respond(id, {
        protocolVersion: 1,
        agentCapabilities:
          mode === 'minimal'
            ? { loadSession: false }
            : { loadSession: true, _meta: { authStatus: {} } },
        authMethods: [
          {
            id: 'claude-ai-login',
            name: 'Claude Subscription',
            type: 'terminal',
            args: ['--cli', 'auth', 'login', '--claudeai'],
          },
          {
            id: 'console-login',
            name: 'Anthropic Console Login',
            type: 'terminal',
            args: ['--cli', 'auth', 'login', '--console'],
          },
        ],
      });
      return;
    }
    case 'auth/status':
      if (mode === 'noauth' || mode === 'pushonly' || mode === 'pushacp') {
        respondError(id, -32601, 'unknown method auth/status');
        return;
      }
      if (mode === 'noanswer') {
        return;
      }
      if (mode === 'unauthenticated') {
        respond(id, { state: 'unauthenticated' });
        return;
      }
      if (mode === 'unknown') {
        respond(id, { state: 'unknown' });
        return;
      }
      respond(id, {
        state: 'authenticated',
        accounts: [
          {
            label: 'Anthropic API key',
            active: true,
            description: 'ANTHROPIC_API_KEY',
            email: 'probe@example.invalid',
          },
        ],
      });
      return;
    case 'session/new':
      respond(id, { sessionId: 'sess-fake-claude-1', cwd: message.params?.cwd });
      return;
    case 'session/prompt':
      if (mode === 'remoteerror') {
        respondError(
          id,
          -32000,
          'the turn failed with GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwx',
        );
        return;
      }
      await runPrompt(id, message.params);
      return;
    case 'quota/status':
      // The quota of the account. A bridge that does not know the method
      // refuses it, and the turn still ends.
      if (mode !== 'usage') {
        respondError(id, -32601, 'unknown method quota/status');
        return;
      }
      respond(id, {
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
      });
      return;
    case 'session/cancel':
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: message.params?.sessionId, update: { sessionUpdate: 'cancelled' } },
      });
      return;
    default:
      if (id !== undefined) respondError(id, -32601, 'unknown method ' + method);
  }
}

// The bridge prints a diagnostic line that holds a secret: the hub must never
// write such a line down as it is.
process.stderr.write('fake claude bridge ready ANTHROPIC_AUTH_TOKEN=sk-fixture-secret-value\n');

if (mode === 'pushacp') {
  send({
    jsonrpc: '2.0',
    method: 'auth/status_update',
    params: {
      state: 'authenticated',
      accounts: [
        {
          label: 'Claude subscription',
          active: true,
          description: 'OAuth token',
          email: 'push@example.invalid',
        },
      ],
    },
  });
}

if (mode === 'pushonly') {
  send({
    jsonrpc: '2.0',
    method: '_auth/status_update',
    params: {
      authStatus: {
        kind: 'account',
        label: 'Claude subscription',
        detail: 'OAuth token',
        account: { email: 'push@example.invalid' },
      },
    },
  });
}

if (mode === 'crashjson') {
  // The bridge writes JSON with a quoted key to its error output: the hub
  // must not carry that credential into the log or into the error details.
  process.stderr.write('{"GITHUB_TOKEN":"ghp_crjsonsecretvalue"}\n');
  process.exit(4);
}

if (mode === 'crash') {
  process.exit(3);
}

const reader = createInterface({ input: process.stdin });
reader.on('line', (line: string) => {
  const text = line.trim();
  if (text === '') return;
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  void handle(message);
});
