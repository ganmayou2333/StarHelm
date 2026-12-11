import { createInterface } from 'node:readline';

/**
 * A fake ACP agent used by hub-acp.test.ts.
 *
 * It speaks the same wire the real bridge speaks: newline delimited JSON-RPC
 * 2.0 over stdio. It never calls a model and never touches a real account,
 * so the client can be exercised end to end without real quota.
 *
 * The behaviour is chosen with FAKE_ACP_MODE:
 *   normal        the whole conversation
 *   hang          never answers session/prompt
 *   badversion    answers initialize with a newer protocol version
 *   remoteerror   answers session/prompt with a JSON-RPC error
 *   methodmissing answers session/prompt with "method not found"
 *   badjson       writes a line that is not JSON
 *   exit          leaves immediately
 */

const mode = process.env.FAKE_ACP_MODE ?? 'normal';
let nextId = 100;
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
  if (mode === 'hang') return;
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: params?.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello from the fixture' },
      },
    },
  });
  const file = await ask('fs/read_text_file', { sessionId: params?.sessionId, path: 'notes.txt' });
  const permission = await ask('session/request_permission', {
    sessionId: params?.sessionId,
    toolCall: { toolCallId: 'call-1', title: 'write the file' },
  });
  respond(id, { stopReason: 'end_turn', echo: { file, permission } });
}

async function handle(message: any): Promise<void> {
  const id = message?.id;
  const method = message?.method;
  if (method === undefined) {
    // The answer to one of our own requests.
    const resolve = pending.get(id);
    if (resolve) {
      pending.delete(id);
      resolve(message.error ? { error: message.error } : { result: message.result });
    }
    return;
  }
  switch (method) {
    case 'initialize':
      if (mode === 'badversion') {
        respond(id, { protocolVersion: 99, agentCapabilities: {}, authMethods: [] });
        return;
      }
      respond(id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
      return;
    case 'session/new':
      respond(id, { sessionId: 'sess-fixture-1' });
      return;
    case 'session/prompt':
      if (mode === 'remoteerror') {
        respondError(id, -32000, 'the fixture refuses this turn');
        return;
      }
      if (mode === 'methodmissing') {
        respondError(id, -32601, 'no such method');
        return;
      }
      await runPrompt(id, message.params);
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

process.stderr.write('fake acp agent ready\n');

if (mode === 'exit') {
  process.exit(0);
}
if (mode === 'badjson') {
  process.stdout.write('this is not json\n');
}

const reader = createInterface({ input: process.stdin });
reader.on('line', (line) => {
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
