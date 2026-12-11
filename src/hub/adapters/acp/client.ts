import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ErrorCode, StarHelmError } from '../../../errors.js';

/**
 * The ACP client (M1-1).
 *
 * ACP is JSON-RPC 2.0 over stdio with one JSON message per line: the client
 * writes to the agent's stdin and reads from its stdout. The agent's stderr
 * is diagnostics only and is never parsed as protocol.
 *
 * The agent is the untrusted side of the wire. It may not touch the
 * workspace or the terminal itself; it asks the client to do it, and every
 * request the agent sends back is answered by the host handlers. That
 * asymmetry is the point of the protocol, so the client refuses to guess:
 * a request it cannot serve is answered with "method not found" instead of
 * being silently dropped.
 */

/** The protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/**
 * The process variables that may reach the agent.
 *
 * The whole environment is never forwarded: the agent runs user code, and
 * the host's environment holds tokens, paths and keys that have no business
 * crossing the boundary.
 */
export const DEFAULT_ENV_ALLOW_LIST: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'APPDATA',
  'LOCALAPPDATA',
];

/** What the client answers the requests the agent sends back with. */
export interface AcpHandlers {
  /** fs/read_text_file */
  readTextFile?: (params: unknown) => Promise<unknown>;
  /** fs/write_text_file */
  writeTextFile?: (params: unknown) => Promise<unknown>;
  /** terminal/create, terminal/output, terminal/wait_for_exit, terminal/kill, terminal/release */
  terminal?: (method: string, params: unknown) => Promise<unknown>;
  /**
   * session/request_permission: the agent asks the human through the host.
   * The handler answers with the outcome the host decided on.
   */
  requestPermission?: (params: unknown) => Promise<unknown>;
}

export interface AcpClientOptions {
  /** The bridge executable, for example npx or an absolute path. */
  command: string;
  args?: readonly string[];
  cwd?: string;
  /** Extra environment for the agent, on top of the allow list. */
  env?: Readonly<Record<string, string>>;
  /** Overrides the names of the process variables that are forwarded. */
  envAllowList?: readonly string[];
  /** The timeout of one request. */
  timeoutMs?: number;
  /** What the client answers the agent's requests with. */
  handlers?: AcpHandlers;
  /**
   * What the host answers the harness with.
   *
   * The handshake declares it, so the harness knows before it asks. The
   * default declares no terminal: the host does not promise what it does
   * not serve.
   */
  clientCapabilities?: {
    fs?: {
      readTextFile?: boolean;
      writeTextFile?: boolean;
    };
    terminal?: boolean;
  };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities: unknown;
  authMethods: unknown;
}

/**
 * What can be said about the exit of the agent.
 *
 * The exit of a process is a fact that has to be seen, not assumed: a
 * harness that does not go away keeps working in the workspace of a
 * session that is over. The two answers are kept apart on purpose - the
 * agent process and the tree around it are two different things.
 */
export interface AcpExitConfirmation {
  /** True when the exit of the agent process itself was seen. */
  readonly exited: boolean;
  /**
   * True when the platform tool said that it took the whole tree down
   * and the agent process was seen to be gone.
   */
  readonly treeConfirmed: boolean;
  /** The exit code of the process, when it exited on its own. */
  readonly exitCode: number | null;
  /** The signal that ended the process, when there was one. */
  readonly signal: string | null;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

const STDERR_LIMIT = 16 * 1024;

/** Builds the environment the agent is started with. */
function buildEnv(options: AcpClientOptions): Record<string, string> {
  const env: Record<string, string> = {};
  const allow = options.envAllowList ?? DEFAULT_ENV_ALLOW_LIST;
  for (const name of allow) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(options.env ?? {})) env[name] = value;
  return env;
}

/**
 * A client for one agent process.
 *
 * The client owns the process: it spawns it, speaks the protocol with it and
 * tears it down again.
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: AcpClientOptions;
  private readonly pending = new Map<number, Pending>();
  private readonly notificationHandlers: ((method: string, params: unknown) => void)[] = [];
  private buffer = '';
  private stderrText = '';
  private nextId = 1;
  private failure: StarHelmError | null = null;
  /** The exit of the agent process, when it was seen. */
  private exitInfo: { code: number | null; signal: string | null } | null = null;
  /** The waiters that are told when the agent process is gone. */
  private exitWaiters: Array<() => void> = [];
  /**
   * True when the platform tool confirmed that it took the tree down.
   *
   * The tool is asked first and answers afterwards: an exit code of zero
   * is the answer of the tool that the tree is gone. Nothing else counts
   * as a confirmation.
   */
  private treeKillConfirmed = false;
  /** True when the tree of the agent was asked to go down. */
  private treeKillRequested = false;
  /** True when the platform tool answered about the tree. */
  private treeKillSettled = false;
  /** The waiters that are told what the platform tool said. */
  private treeKillWaiters: Array<(confirmed: boolean) => void> = [];
  /** The listeners that are told when the agent process is gone. */
  private exitListeners: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  /** True when the agent process was really started. */
  private started = false;

  private constructor(child: ChildProcessWithoutNullStreams, options: AcpClientOptions) {
    this.child = child;
    this.options = options;
  }

  /** Starts the agent process. The handshake is a separate step. */
  static start(options: AcpClientOptions): AcpClient {
    const child = spawn(options.command, [...(options.args ?? [])], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: buildEnv(options),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // The agent leads its own process group, so the whole tree of the agent
      // can be taken down at once when the session ends.
      detached: process.platform !== 'win32',
    });
    const client = new AcpClient(child, options);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => client.onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      client.stderrText = (client.stderrText + chunk).slice(-STDERR_LIMIT);
    });
    child.on('spawn', () => {
      client.started = true;
    });
    child.on('exit', (code, signal) => client.onExit(code, signal));
    child.on('error', (error) => client.onError(error));
    return client;
  }

  /** The agent's stderr. Diagnostics only; it is never protocol. */
  get stderr(): string {
    return this.stderrText;
  }

  /** Registers a handler for the notifications the agent sends. */
  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notificationHandlers.push(handler);
    return () => {
      const index = this.notificationHandlers.indexOf(handler);
      if (index >= 0) this.notificationHandlers.splice(index, 1);
    };
  }

  /**
   * The handshake: the client states the protocol version and what it can
   * serve, the agent answers with its own version and capabilities.
   */
  async initialize(): Promise<AcpInitializeResult> {
    const capabilities = this.options.clientCapabilities ?? {};
    const result = (await this.send('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: {
          readTextFile: capabilities.fs?.readTextFile ?? true,
          writeTextFile: capabilities.fs?.writeTextFile ?? true,
        },
        terminal: capabilities.terminal ?? false,
      },
    })) as Record<string, unknown> | null;
    const version = result?.protocolVersion;
    if (typeof version !== 'number') {
      throw new StarHelmError(ErrorCode.AcpProtocol, 'the agent did not answer with a protocol version', {
        result: result ?? null,
      });
    }
    if (version > ACP_PROTOCOL_VERSION) {
      throw new StarHelmError(
        ErrorCode.AcpProtocol,
        'the agent speaks protocol version ' + version + '; this client speaks ' + ACP_PROTOCOL_VERSION,
        { version, supported: ACP_PROTOCOL_VERSION },
      );
    }
    return {
      protocolVersion: version,
      agentCapabilities: result?.agentCapabilities ?? {},
      authMethods: result?.authMethods ?? [],
    };
  }

  /** Starts a session and returns its id. */
  async newSession(params: { cwd: string; mcpServers?: readonly unknown[] }): Promise<string> {
    const result = (await this.send('session/new', {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    })) as Record<string, unknown> | null;
    const sessionId = result?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new StarHelmError(ErrorCode.AcpProtocol, 'the agent did not answer with a session id', {
        result: result ?? null,
      });
    }
    return sessionId;
  }

  /** Submits one turn and waits for its stop reason. */
  async prompt(params: { sessionId: string; prompt: readonly unknown[] }): Promise<{ stopReason: string; raw: unknown }> {
    const result = (await this.send('session/prompt', {
      sessionId: params.sessionId,
      prompt: params.prompt,
    })) as Record<string, unknown> | null;
    const stopReason = result?.stopReason;
    if (typeof stopReason !== 'string') {
      throw new StarHelmError(ErrorCode.AcpProtocol, 'the agent did not answer with a stop reason', {
        result: result ?? null,
      });
    }
    // The whole answer is kept: what the agent said beyond the stop reason
    // belongs to the event model, not to this client.
    return { stopReason, raw: result };
  }

  /** Interrupts the running turn. ACP models the cancel as a notification. */
  cancel(params: { sessionId: string }): void {
    this.notify('session/cancel', { sessionId: params.sessionId });
  }

  /**
   * Stops the client and the agent process.
   *
   * The whole tree of the agent goes down, not only the process the hub
   * started: an agent that leaves children behind would keep working in the
   * workspace of a session that is over.
   */
  stop(): void {
    this.rejectAll(new StarHelmError(ErrorCode.AcpTransport, 'the client was stopped', {}));
    this.killTree();
  }

  /**
   * Waits for the agent process to be gone.
   *
   * The answer is true only when the exit of the process was seen. A
   * process that did not report its exit is not a process that is gone.
   */
  async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exitInfo !== null) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((waiter) => waiter !== notify);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      const notify = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this.exitWaiters.push(notify);
    });
  }

  /**
   * Waits for the exit of the agent and for the answer of the platform
   * tool about its tree.
   *
   * The answer says what may be claimed and what may not: the agent
   * process is one thing, the tree around it is another. A tree that was
   * only asked to go down is not a tree that is gone.
   */
  async confirmExit(timeoutMs: number): Promise<AcpExitConfirmation> {
    const exited = await this.waitForExit(timeoutMs);
    const treeConfirmed = exited ? await this.waitForTreeKill(timeoutMs) : false;
    return {
      exited,
      treeConfirmed,
      exitCode: this.exitInfo?.code ?? null,
      signal: this.exitInfo?.signal ?? null,
    };
  }

  /**
   * Registers a listener for the exit of the agent process.
   *
   * A bridge that dies on its own has to be reported: the session would
   * otherwise stay alive in the wall of the hub while nothing works in it
   * any more.
   */
  onProcessExit(listener: (info: { code: number | null; signal: string | null }) => void): () => void {
    this.exitListeners.push(listener);
    return () => {
      const index = this.exitListeners.indexOf(listener);
      if (index >= 0) this.exitListeners.splice(index, 1);
    };
  }

  /** Waits for the answer of the platform tool about the tree. */
  private waitForTreeKill(timeoutMs: number): Promise<boolean> {
    if (this.treeKillSettled) return Promise.resolve(this.treeKillConfirmed);
    if (!this.treeKillRequested) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.treeKillWaiters = this.treeKillWaiters.filter((waiter) => waiter !== notify);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      const notify = (confirmed: boolean): void => {
        clearTimeout(timer);
        resolve(confirmed);
      };
      this.treeKillWaiters.push(notify);
    });
  }

  /** The exit of the agent process, when it was seen. */
  get exit(): { code: number | null; signal: string | null } | null {
    return this.exitInfo;
  }

  /**
   * True when the whole tree of the agent was taken down, not only it.
   *
   * The answer comes from the platform tool: a tree that was only asked
   * to go down is not a tree that is gone.
   */
  get treeKilled(): boolean {
    return this.treeKillConfirmed;
  }

  /**
   * True when the agent process was really started.
   *
   * A process that could not be started is not a process that can stay
   * behind: there is nothing to confirm and nothing to wait for.
   */
  get processStarted(): boolean {
    return this.started;
  }

  /**
   * True when the tree of the agent was asked to go down.
   *
   * The answer is a fact about what the hub did, not about what happened:
   * a process that reported its exit is not asked again, because its
   * number may belong to another process by now.
   */
  get treeKillAsked(): boolean {
    return this.treeKillRequested;
  }

  /**
   * Takes the tree of the agent down.
   *
   * On Windows the platform tool does it, because it knows the children of
   * the process; on the other systems the agent leads its own process group
   * and the group is killed at once.
   *
   * Two rules hold here. The tool is asked first and answers afterwards:
   * the confirmation comes from its exit code, not from the fact that it
   * was started. And a process that is already gone is not touched again:
   * its number may belong to another process by now, and the platform
   * tool would take that one down.
   */
  private killTree(): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    // The process reported its exit already: the number may be used by
    // another process now, and that one must not be killed.
    if (this.exitInfo !== null) return;
    if (this.treeKillRequested) return;
    this.treeKillRequested = true;
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          try {
            this.child.kill('SIGKILL');
          } catch {
            // The process is already gone.
          }
          this.settleTreeKill(false);
        });
        killer.on('exit', (code) => {
          // The tool says what it did: an exit code of zero means that
          // the tree was taken down.
          this.settleTreeKill(code === 0);
        });
        killer.unref();
        return;
      } catch {
        // The platform tool is not there; the process itself is killed.
      }
    }
    try {
      if (process.platform !== 'win32') {
        // A negative pid is the process group of the agent.
        process.kill(-pid, 'SIGKILL');
        this.settleTreeKill(true);
        return;
      }
      this.child.kill('SIGKILL');
      this.settleTreeKill(false);
    } catch {
      // The process is already gone.
      this.settleTreeKill(false);
    }
  }

  /**
   * Remembers what the platform tool said about the tree.
   *
   * The first answer counts: a tool that could not be started answers
   * nothing, and a tool that failed answers that it failed.
   */
  private settleTreeKill(confirmed: boolean): void {
    if (this.treeKillSettled) return;
    this.treeKillSettled = true;
    this.treeKillConfirmed = confirmed;
    const waiters = this.treeKillWaiters;
    this.treeKillWaiters = [];
    for (const waiter of waiters) waiter(confirmed);
  }

  /**
   * Sends one request of its own and returns the raw answer.
   *
   * The four methods the hub needs itself are spoken by the methods above.
   * A harness that offers more (the login state of the bridge, for example)
   * is reached through this door. A method the agent does not know is
   * refused with "method not found", so the caller can tell "no" from
   * "broken".
   *
   * A request may carry its own timeout: a probe that must not hold up a
   * session does not wait as long as a turn does.
   */
  async request(method: string, params: unknown = {}, timeoutMs?: number): Promise<unknown> {
    return this.send(method, params, timeoutMs);
  }

  private send(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.options.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new StarHelmError(ErrorCode.AcpTimeout, 'the agent did not answer ' + method + ' in time', {
          method,
          timeoutMs: timeout,
        }));
      }, timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(message) + '\n');
    } catch (error) {
      throw new StarHelmError(ErrorCode.AcpTransport, 'the agent process is not reachable', {
        cause: String(error),
      });
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line !== '') this.onLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.fail(new StarHelmError(ErrorCode.AcpProtocol, 'the agent sent a line that is not JSON', {
        line: line.slice(0, 200),
      }));
      return;
    }
    if (message === null || typeof message !== 'object') {
      this.fail(new StarHelmError(ErrorCode.AcpProtocol, 'the agent sent a message that is not an object', {
        line: line.slice(0, 200),
      }));
      return;
    }
    const record = message as Record<string, unknown>;
    const id = record.id;
    const method = record.method;
    if (id !== undefined && typeof method === 'string') {
      void this.answer(id, method, record.params);
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id as number);
      if (!pending) return;
      this.pending.delete(id as number);
      clearTimeout(pending.timer);
      const error = record.error as { code?: number; message?: string } | undefined;
      if (error) {
        const code = error.code === -32601 ? ErrorCode.AcpMethodNotFound : ErrorCode.AcpRemote;
        pending.reject(new StarHelmError(code, 'the agent answered ' + pending.method + ' with an error: ' + (error.message ?? ''), {
          method: pending.method,
          error,
        }));
        return;
      }
      pending.resolve(record.result);
      return;
    }
    if (typeof method === 'string') {
      for (const handler of this.notificationHandlers) handler(method, record.params);
      return;
    }
    this.fail(new StarHelmError(ErrorCode.AcpProtocol, 'the agent sent a message that is neither a request, an answer nor a notification', {
      line: line.slice(0, 200),
    }));
  }

  private async answer(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.callHandler(method, params);
      this.write({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
    } catch (error) {
      const missing = error instanceof AcpMethodMissing;
      this.write({
        jsonrpc: '2.0',
        id,
        error: {
          code: missing ? -32601 : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async callHandler(method: string, params: unknown): Promise<unknown> {
    const handlers = this.options.handlers ?? {};
    if (method === 'fs/read_text_file') {
      if (!handlers.readTextFile) throw new AcpMethodMissing('the client does not serve fs/read_text_file');
      return handlers.readTextFile(params);
    }
    if (method === 'fs/write_text_file') {
      if (!handlers.writeTextFile) throw new AcpMethodMissing('the client does not serve fs/write_text_file');
      return handlers.writeTextFile(params);
    }
    if (method === 'session/request_permission') {
      if (!handlers.requestPermission) throw new AcpMethodMissing('the client does not serve session/request_permission');
      return handlers.requestPermission(params);
    }
    if (method.startsWith('terminal/')) {
      if (!handlers.terminal) throw new AcpMethodMissing('the client does not serve ' + method);
      return handlers.terminal(method, params);
    }
    throw new AcpMethodMissing('unknown agent request: ' + method);
  }

  private onExit(code: number | null, signal: string | null): void {
    this.exitInfo = { code, signal };
    const waiters = this.exitWaiters;
    this.exitWaiters = [];
    for (const waiter of waiters) waiter();
    // The listeners hear about the exit as well: a bridge that dies on
    // its own has to be reported to the hub.
    const listeners = this.exitListeners;
    this.exitListeners = [];
    for (const listener of listeners) listener({ code, signal });
    this.fail(new StarHelmError(ErrorCode.AcpTransport, 'the agent process exited', {
      code,
      signal,
      stderr: this.stderrText.slice(-2000),
    }));
  }

  /**
   * The agent process could not be started, or could not be killed.
   *
   * This is not an exit: the process never reported one, so its exit
   * cannot be confirmed.
   */
  private onError(error: Error): void {
    this.fail(new StarHelmError(ErrorCode.AcpTransport, 'the agent process exited', {
      code: null,
      signal: String(error),
      stderr: this.stderrText.slice(-2000),
    }));
  }

  private fail(error: StarHelmError): void {
    if (this.failure) return;
    this.failure = error;
    this.rejectAll(error);
  }

  private rejectAll(error: unknown): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/** A request the client cannot serve; the agent is told "method not found". */
class AcpMethodMissing extends Error {}
