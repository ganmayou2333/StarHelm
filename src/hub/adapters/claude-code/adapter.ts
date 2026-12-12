import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ErrorCode, StarHelmError, fail, messageOf } from '../../../errors.js';
import { normalizeEvent } from '../../event-model.js';
import { HARNESS_EXIT_CONFIRMED } from '../types.js';
import { ACP_PROTOCOL_VERSION, AcpClient, DEFAULT_ENV_ALLOW_LIST } from '../acp/client.js';
import { authMethodIds, loginStateFromAcpStatus, loginStateFromAuthStatus } from './auth.js';
import { redact, redactValue } from './redact.js';
import { TerminalService, type TerminalCommand } from './terminal.js';
import { displayPath, isInside, resolveRealPath } from './workspace.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterLoginState,
  AdapterPromptResult,
  AdapterSession,
  AdapterStartOptions,
  AdapterStopResult,
  AgentAdapter,
} from '../types.js';

/**
 * The Claude Code adapter (M1-3).
 *
 * Claude Code is reached through the `claude-agent-acp` bridge: the bridge
 * speaks ACP on one side and drives the Claude Agent SDK on the other. The
 * adapter owns the bridge, not Claude Code: it starts it, speaks to it, asks
 * it who it is and tears it down again.
 *
 * Three things are probed instead of assumed:
 *
 * - the command that starts the bridge. A local install is preferred over
 *   `npx`, because a session must not wait for a download, and the version of
 *   the bridge is pinned so two machines do not speak different dialects;
 * - the protocol version, which comes out of the handshake;
 * - the login state, which the bridge answers for the identity Claude Code
 *   uses. An identity that is missing is a readable error, never a crash.
 *
 * Everything the harness says is turned into the unified event model of the
 * hub, so a session can be replayed the same way no matter which harness
 * produced it.
 */

/** The harness this adapter speaks to. */
export const CLAUDE_CODE_HARNESS = 'claude-code';

/** The npm package of the ACP bridge for Claude Code. */
export const CLAUDE_CODE_ACP_PACKAGE = '@agentclientprotocol/claude-agent-acp';

/** The version of the bridge this adapter was calibrated against. */
export const CLAUDE_CODE_ACP_VERSION = '0.117.0';

/**
 * The process variables the bridge may see on top of the base allow list.
 *
 * The list names the variables of the Claude Code installation itself, not
 * the secrets of the machine: the bridge needs to find the Claude CLI and the
 * settings of the account, and nothing else.
 */
export const CLAUDE_CODE_ENV_ALLOW_LIST: readonly string[] = [
  'CLAUDE_CODE_EXECUTABLE',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];

/** The command that starts the bridge. */
export interface ClaudeCodeBridge {
  readonly command: string;
  readonly args: readonly string[];
  /** How the command was found. */
  readonly source: 'explicit' | 'local' | 'installed' | 'npx';
  /** The version of the bridge, when it is known without asking. */
  readonly version: string;
}

export interface ClaudeCodeAdapterOptions {
  /** The command that starts the bridge; the default probes the machine. */
  readonly command?: string;
  /** The arguments of that command. */
  readonly args?: readonly string[];
  /** The timeout of one request to the bridge. */
  readonly timeoutMs?: number;
  /**
   * How long the bridge may take to answer about the quota.
   *
   * The answer is a question about the account and not a message to the
   * model, so it is waited for outside of the turn.
   */
  readonly quotaTimeoutMs?: number;
  /** How long the login state is waited for when the bridge does not answer. */
  readonly authProbeTimeoutMs?: number;
  /** Whether the version of the bridge is read before the first session. */
  readonly probeVersion?: boolean;
  /** The timeout of the version probe. */
  readonly versionProbeTimeoutMs?: number;
  /** The variables the bridge may see on top of the built-in list. */
  readonly envAllowList?: readonly string[];
  /**
   * How long the bridge is waited for after it was told to stop.
   *
   * The answer of the stop says whether the exit was confirmed: a bridge
   * that does not report its exit is not a bridge that is gone.
   */
  readonly exitTimeoutMs?: number;
  /** Prints one line about the session. Every line is masked first. */
  readonly logger?: (line: string) => void;
  /**
   * The terminal of the session.
   *
   * The terminal is off unless a host turns it on. A plain session does not
   * run commands, and the permission model of the hub asks for commands to
   * be cut off from the network by default, which this card does not
   * implement. A host that wants the terminal says so and approves every
   * command itself; a command that is not approved never starts.
   */
  readonly terminal?: {
    /** Approves one command of the harness. */
    readonly policy: (command: TerminalCommand) => Promise<boolean>;
  };
  /**
   * Answers the permission requests of the harness.
   *
   * The default lets the harness decide, as a plain session does: the request
   * is recorded as an event and the write inside the workspace is allowed.
   */
  readonly permissionPolicy?: (params: unknown) => Promise<unknown>;
}

/** The versions that were already read, keyed by the bridge command. */
const versionCache = new Map<string, string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Finds an executable on the PATH.
 *
 * The Windows spellings are tried as well: an npm install writes a `.cmd`
 * shim next to the real program.
 */
function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const directories = (env.PATH ?? '').split(path.delimiter).filter((entry) => entry !== '');
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((entry) => entry !== '')
      : [''];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, name + extension);
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // A directory that cannot be read is simply not on the path.
      }
    }
  }
  return undefined;
}

/**
 * Finds the bridge in the packages next to the hub.
 *
 * A bridge that is installed with the hub is started with node, so the
 * session does not depend on a shim of the command interpreter and the
 * version is known without asking.
 */
function findInstalledBridge(): { entry: string; version: string } | undefined {
  try {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve(CLAUDE_CODE_ACP_PACKAGE + '/package.json');
    const root = path.dirname(manifest);
    const entry = path.join(root, 'dist', 'index.js');
    if (!existsSync(entry)) return undefined;
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown };
    return {
      entry,
      version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
    };
  } catch {
    // The bridge is not installed with the hub; another way to start it.
    return undefined;
  }
}

/**
 * Decides how the bridge is started.
 *
 * An explicit command wins. A local install comes next: it starts in a
 * moment, while `npx` may have to fetch the package first. A bridge that is
 * installed with the hub comes after that, because it needs no network at
 * all. The pinned `npx` call is the last resort, so a machine without the
 * bridge still runs the same version as everyone else.
 */
export function resolveClaudeCodeBridge(
  options: { command?: string; args?: readonly string[] } = {},
): ClaudeCodeBridge {
  if (options.command !== undefined && options.command !== '') {
    return {
      command: options.command,
      args: options.args ?? [],
      source: 'explicit',
      version: 'unknown',
    };
  }
  const local = findOnPath('claude-agent-acp');
  if (local) return { command: local, args: [], source: 'local', version: 'unknown' };
  const installed = findInstalledBridge();
  if (installed) {
    return {
      command: process.execPath,
      args: [installed.entry],
      source: 'installed',
      version: installed.version,
    };
  }
  return {
    command: 'npx',
    args: ['-y', CLAUDE_CODE_ACP_PACKAGE + '@' + CLAUDE_CODE_ACP_VERSION],
    source: 'npx',
    version: CLAUDE_CODE_ACP_VERSION,
  };
}

/**
 * Turns the command into something that can be spawned.
 *
 * On Windows a `.cmd` shim cannot be spawned directly; it is run through the
 * command interpreter of the system instead.
 */
export function spawnTarget(command: string, args: readonly string[]): { command: string; args: string[] } {
  if (process.platform !== 'win32') {
    return { command, args: [...args] };
  }
  // On Windows a program is often a shim of the command interpreter: npm
  // writes npx.cmd and claude-agent-acp.cmd. Such a shim cannot be spawned
  // directly, so the interpreter runs it instead.
  const resolved = /[\\/]/.test(command) ? command : findOnPath(command) ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved)) {
    return { command: resolved, args: [...args] };
  }
  const comspec = process.env.ComSpec ?? 'cmd.exe';
  const line = [resolved, ...args]
    .map((entry) => (/[\s"&|<>^]/.test(entry) ? '"' + entry.replace(/"/g, '""') + '"' : entry))
    .join(' ');
  return { command: comspec, args: ['/d', '/c', line] };
}

/**
 * Reads the version of the bridge.
 *
 * The bridge answers `--version` and exits. A bridge that cannot be asked is
 * not a reason to refuse a session: the version stays unknown and the
 * session starts anyway.
 */
export async function probeBridgeVersion(
  bridge: ClaudeCodeBridge,
  timeoutMs: number,
): Promise<string> {
  const key = bridge.command + ' ' + bridge.args.join(' ');
  const cached = versionCache.get(key);
  if (cached !== undefined) return cached;
  const target = spawnTarget(bridge.command, bridge.args);
  const version = await new Promise<string>((resolve) => {
    let output = '';
    let settled = false;
    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      versionCache.set(key, value);
      resolve(value);
    };
    let child: ChildProcess;
    try {
      child = spawn(target.command, [...target.args, '--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      finish('unknown');
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The probe is best effort.
      }
      finish('unknown');
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += chunk.toString();
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish('unknown');
    });
    child.on('exit', () => {
      clearTimeout(timer);
      const match = output.match(/\d+\.\d+\.\d+[A-Za-z0-9.\-+]*/);
      finish(match ? match[0] : 'unknown');
    });
  });
  return version;
}

/**
 * Reads what the host answers the harness with.
 *
 * The other half of the declaration: the harness asks, the host decides.
 */
function readServes(terminal: boolean): Record<string, boolean> {
  return {
    'fs.readTextFile': true,
    'fs.writeTextFile': true,
    'terminal': terminal,
    'permission.request': true,
  };
}

/** The handlers the ACP client calls. */
interface AcpHandlersShape {
  readTextFile?: (params: unknown) => Promise<unknown>;
  writeTextFile?: (params: unknown) => Promise<unknown>;
  terminal?: (method: string, params: unknown) => Promise<unknown>;
  requestPermission?: (params: unknown) => Promise<unknown>;
}

/**
 * What the host decided about a permission request.
 *
 * The decision is part of the stream: what was answered to the harness
 * is a fact the person in front of the screen has to be able to see.
 */
export interface PermissionDecision {
  /** The outcome that went back to the harness. */
  readonly outcome: 'selected' | 'cancelled';
  /** The option that was picked, when one was picked. */
  readonly optionId?: string;
  /** The kind of the option that was picked. */
  readonly kind?: string;
  /** Why the request was refused, when it was refused. */
  readonly reason?: string;
}

/** The Claude Code adapter. */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = CLAUDE_CODE_HARNESS;
  private readonly options: ClaudeCodeAdapterOptions;
  private readonly bridge: ClaudeCodeBridge;
  private readonly logger: (line: string) => void;
  private protocolVersion = ACP_PROTOCOL_VERSION;
  private agentCapabilities: Record<string, unknown> = {};
  private features: Record<string, boolean> = {};
  private readonly observed = new Set<string>();
  private methods: string[] = [];
  private login: AdapterLoginState = { state: 'unknown' };
  private version = 'unknown';
  private pushedLogin: AdapterLoginState | undefined;
  private authWaiter: ((state: AdapterLoginState) => void) | undefined;
  private readonly listeners: Array<(event: AdapterEvent) => void> = [];

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.options = options;
    this.bridge = resolveClaudeCodeBridge({
      ...(options.command !== undefined ? { command: options.command } : {}),
      ...(options.args !== undefined ? { args: options.args } : {}),
    });
    this.logger = options.logger ?? (() => {});
    // A bridge that is installed with the hub, or a pinned npx call, knows its
    // own version; only the other ways have to ask.
    this.version = this.bridge.version;
  }

  /** The capability declaration of this adapter. */
  capabilities(): AdapterCapabilities {
    return {
      harness: CLAUDE_CODE_HARNESS,
      transport: 'acp',
      protocolVersion: this.protocolVersion,
      features: this.readFeatures(),
      serves: readServes(this.options.terminal !== undefined),
      authMethods: [...this.methods],
      loginState: this.login,
      command: { command: this.bridge.command, args: [...this.bridge.args] },
      version: this.version,
    };
  }

  /**
   * The features of the harness.
   *
   * A feature is here when the harness announced it, or when the adapter has
   * seen it work. Nothing is written down because it is expected: the
   * methods of the protocol version that the handshake confirmed are the
   * one exception, and they are named as the protocol itself.
   */
  private readFeatures(): Record<string, boolean> {
    const meta = isRecord(this.agentCapabilities._meta) ? this.agentCapabilities._meta : {};
    const auth = isRecord(this.agentCapabilities.auth) ? this.agentCapabilities.auth : {};
    return {
      'protocol.v1': this.protocolVersion >= 1,
      'session.new': this.observed.has('session.new'),
      'session.prompt': this.observed.has('session.prompt'),
      'session.cancel': this.observed.has('session.cancel'),
      'session.load': this.agentCapabilities.loadSession === true,
      'auth.status': auth.status === true || this.observed.has('auth.status'),
      'auth.push': meta.authStatus !== undefined || this.observed.has('auth.push'),
    };
  }

  /**
   * Reads what can be read without a session: the version of the bridge.
   *
   * The login state is read when a session starts, because only a running
   * bridge can answer for the identity of Claude Code.
   */
  async probe(): Promise<AdapterCapabilities> {
    if (this.version === 'unknown' && this.options.probeVersion !== false) {
      this.version = await probeBridgeVersion(
        this.bridge,
        this.options.versionProbeTimeoutMs ?? 30_000,
      );
    }
    return this.capabilities();
  }

  /**
   * Starts the bridge and opens one session in the given working directory.
   */
  async start(options: AdapterStartOptions): Promise<AdapterSession> {
    const cwd = path.resolve(options.cwd);
    if (!existsSync(cwd)) {
      fail(ErrorCode.AdapterLaunchFailed, '工作目录不存在：' + cwd, { cwd });
    }
    if (this.version === 'unknown' && this.options.probeVersion !== false) {
      await this.probe();
    }

    const target = spawnTarget(this.bridge.command, this.bridge.args);
    // The workspace is resolved before it is used: a junction inside it may
    // point somewhere else, and the session may only touch what really lies
    // inside the workspace.
    const workspace = resolveRealPath(cwd);
    const terminal = this.options.terminal
      ? new TerminalService({
          cwd: workspace,
          policy: this.options.terminal.policy,
          ...(options.env ? { env: options.env } : {}),
        })
      : undefined;
    // The emitter of this session. The handlers of the client are built
    // before the session has a name, so the emitter is filled in after
    // the client is there.
    let emit: (kind: string, payload: unknown) => void = () => {};
    const client = AcpClient.start({
      command: target.command,
      args: target.args,
      cwd,
      env: this.buildEnv(options.env),
      envAllowList: [
        ...DEFAULT_ENV_ALLOW_LIST,
        ...(this.options.envAllowList ?? CLAUDE_CODE_ENV_ALLOW_LIST),
      ],
      timeoutMs: this.options.timeoutMs ?? 120_000,
      // The handshake declares what the host really answers: a session
      // without a terminal must not promise one.
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: terminal !== undefined,
      },
      handlers: this.buildHandlers(workspace, terminal, (kind, payload) => emit(kind, payload)),
    });

    // The events of this session go to the caller of start, and to the
    // listeners of the adapter itself. They belong to this session only:
    // the adapter is shared by every session of the hub, and an event of
    // one session must not show up in the stream of another one.
    emit = (kind: string, payload: unknown): void => {
      this.emitTo(options.onEvent, kind, payload);
    };
    const unsubscribe = client.onNotification((method, params) => {
      this.onNotification(method, params, emit);
    });
    // Whether the session is on its way out. A bridge that is taken down
    // on purpose is not a bridge that crashed.
    let stopping = false;
    // The session of the harness, as soon as the handshake gave it a name.
    let crashSessionId = '';
    // A bridge that dies on its own is reported: the session ends with
    // it, and the hub writes the evidence of the exit down.
    const unsubscribeExit = client.onProcessExit((info) => {
      if (stopping) return;
      stopping = true;
      emit('session.exited', {
        sessionId: crashSessionId,
        reason: 'crashed',
        exitCode: info.code,
        signal: info.signal,
      });
    });

    try {
      const init = await client.initialize();
      this.protocolVersion = init.protocolVersion;
      this.agentCapabilities = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
      this.methods = authMethodIds(init.authMethods);
      this.login = await this.probeLogin(client);
      this.log(
        '桥接握手完成：协议版本 ' +
          this.protocolVersion +
          '，桥接 ' +
          this.bridge.source +
          '（' +
          this.bridge.command +
          '），登录状态 ' +
          this.login.state +
          '。',
      );

      if (this.login.state === 'unauthenticated') {
        throw new StarHelmError(
          ErrorCode.AdapterAuthRequired,
          'Claude Code 未登录：桥接进程没有可用的身份。请先运行 claude /login 完成登录，' +
            '或设置 ANTHROPIC_API_KEY 后重试。',
          {
            harness: CLAUDE_CODE_HARNESS,
            authMethods: this.methods,
            command: this.bridge.command,
          },
        );
      }

      const sessionId = await client.newSession({ cwd });
      this.observed.add('session.new');
      emit('session.created', { sessionId, cwd, harness: CLAUDE_CODE_HARNESS });
      this.log('会话已建立：' + sessionId + '（工作目录 ' + cwd + '）。');
      // The crash of the bridge is reported with the session it belongs
      // to: the session that is left behind in the wall is the one that
      // has to end.
      crashSessionId = sessionId;

      return {
        sessionId,
        prompt: (text: string) => this.prompt(client, sessionId, text, emit),
        cancel: async () => {
          client.cancel({ sessionId });
          this.observed.add('session.cancel');
        },
        stop: async (): Promise<AdapterStopResult> => {
          stopping = true;
          unsubscribe();
          unsubscribeExit();
          terminal?.close();
          // The tree of the bridge goes down first, then the exit of the
          // bridge itself is waited for: the answer says what may be
          // claimed - the process, or the whole tree, or nothing.
          client.stop();
          const confirmation = await client.confirmExit(this.options.exitTimeoutMs ?? 5000);
          emit('session.exited', { sessionId, reason: 'stopped' });
          return {
            exited: confirmation.exited,
            scope: confirmation.exited
              ? confirmation.treeConfirmed
                ? 'harness-process-tree'
                : 'harness-process'
              : 'none',
            exitCode: confirmation.exitCode,
            signal: confirmation.signal,
          };
        },
      };
    } catch (error) {
      stopping = true;
      unsubscribe();
      unsubscribeExit();
      terminal?.close();
      client.stop();
      // The exit of the bridge is waited for: a bridge that was up and
      // whose tree is not confirmed gone may still be working in the
      // workspace of the session, and the hub has to know that.
      const confirmation = client.processStarted
        ? await client.confirmExit(this.options.exitTimeoutMs ?? 5000)
        : null;
      // The diagnostics of the bridge are kept for the operator, but masked:
      // a bridge that prints its own environment must not print a key.
      if (client.stderr !== '') this.log('桥接诊断：' + client.stderr);
      throw this.toReadableError(error, {
        [HARNESS_EXIT_CONFIRMED]:
          confirmation === null
            ? true
            : confirmation.exited && confirmation.treeConfirmed,
      });
    }
  }

  /**
   * Submits one turn.
   */
  private async prompt(
    client: AcpClient,
    sessionId: string,
    text: string,
    emit: (kind: string, payload: unknown) => void,
  ): Promise<AdapterPromptResult> {
    try {
      const turn = await client.prompt({
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      this.observed.add('session.prompt');
      // The usage of the turn is what the bridge reported about the tokens
      // it used. It is written into the stream, so the board reads the
      // numbers of the bridge instead of counting them itself.
      const usage = turnUsageOf(turn.raw);
      emit('turn.finished', {
        sessionId,
        stopReason: turn.stopReason,
        ...(usage === undefined ? {} : { usage }),
      });
      // The quota of the account is read after the turn: the bridge is the
      // only one that can read it, with the login it has.
      this.noteQuota(client, sessionId, emit);
      // The answer of the harness is masked like everything else: it is
      // carried into the event stream by the caller.
      return { stopReason: turn.stopReason, raw: redactValue(turn.raw) };
    } catch (error) {
      emit('error', {
        sessionId,
        message: redact(messageOf(error)),
        code: error instanceof StarHelmError ? error.code : ErrorCode.Internal,
      });
      throw this.toReadableError(error);
    }
  }

  /**
   * Asks the bridge for the quota of the account and writes it down.
   *
   * The bridge reads the quota with the login it has, and the board shows
   * what it answered. The request is a question about the account and not a
   * message to the model: the conversation of the session does not change
   * because of it, and the answer is written into the stream of the
   * session - so opening the board sends nothing to the agent at all.
   *
   * A bridge that does not answer leaves the quota unknown. That is not a
   * failure of the turn and not an error of the session.
   */
  private noteQuota(
    client: AcpClient,
    sessionId: string,
    emit: (kind: string, payload: unknown) => void,
  ): void {
    void (async () => {
      try {
        const answer = await client.request(
          'quota/status',
          {},
          this.options.quotaTimeoutMs ?? 8000,
        );
        this.observed.add('quota.status');
        emit('quota/status', { sessionId, ...(isRecord(answer) ? answer : {}) });
      } catch (error) {
        this.log('额度读取失败：' + redact(messageOf(error)));
      }
    })();
  }

  /**
   * Asks the bridge who it is.
   *
   * The request comes first; the push is the second way in, for a bridge that
   * does not answer the request. A bridge that says nothing leaves the state
   * unknown, which is not a refusal.
   */
  private async probeLogin(client: AcpClient): Promise<AdapterLoginState> {
    const timeoutMs = this.options.authProbeTimeoutMs ?? 2000;
    // The push is waited for while the request is on its way: the probe has
    // one budget, not one for the request and one for the push.
    const pushed = this.waitForAuthPush(timeoutMs);
    try {
      // The probe carries its own timeout: a bridge that does not answer
      // must not hold the session up for the timeout of a whole turn.
      const raw = await client.request('auth/status', {}, timeoutMs);
      const state = loginStateFromAcpStatus(raw);
      if (state.state !== 'unknown') {
        this.observed.add('auth.status');
        return state;
      }
    } catch (error) {
      if (!(error instanceof StarHelmError) || error.code !== ErrorCode.AcpMethodNotFound) {
        this.log('登录状态探测未得到回答：' + redact(messageOf(error)));
      }
    }
    const state = await pushed;
    return state ?? { state: 'unknown' };
  }

  /** Waits for the identity the bridge pushes. */
  private waitForAuthPush(timeoutMs: number): Promise<AdapterLoginState | undefined> {
    if (this.pushedLogin !== undefined) return Promise.resolve(this.pushedLogin);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.authWaiter = undefined;
        resolve(this.pushedLogin);
      }, timeoutMs);
      timer.unref?.();
      this.authWaiter = (state: AdapterLoginState) => {
        clearTimeout(timer);
        this.authWaiter = undefined;
        resolve(state);
      };
    });
  }

  /** One notification of the agent. */
  private onNotification(
    method: string,
    params: unknown,
    emit: (kind: string, payload: unknown) => void,
  ): void {
    // The identity of the harness comes in two spellings: the extension of
    // the bridge names the kind of the account, the ACP request answers with
    // the state and the accounts. Both are read, and neither is an event of
    // the session.
    if (method === '_auth/status_update') {
      this.observed.add('auth.push');
      this.takeLoginState(loginStateFromAuthStatus(params));
      return;
    }
    if (method === 'auth/status_update') {
      this.observed.add('auth.push');
      this.takeLoginState(loginStateFromAcpStatus(params));
      return;
    }
    emit(method, params);
  }

  /** Takes the identity the harness reported. */
  private takeLoginState(state: AdapterLoginState): void {
    this.pushedLogin = state;
    this.login = state;
    this.authWaiter?.(state);
  }

  /**
   * Reports one event of the session.
   *
   * The body of the event is masked on the way out: the harness writes what
   * it did into the event stream, and that includes the contents of a file
   * and the output of a command.
   */
  /**
   * Reports one event of one session.
   *
   * The listener of the session hears the event; the listeners of the
   * adapter hear it as well, because they watch the whole adapter. The
   * listener of another session does not: an event of one session must
   * not show up in the stream of another one.
   */
  private emitTo(
    listener: ((event: AdapterEvent) => void) | undefined,
    kind: string,
    payload: unknown,
  ): void {
    const normalized = normalizeEvent({ kind, payload: redactValue(payload) });
    const event: AdapterEvent = { kind: normalized.kind, payload: normalized.payload };
    listener?.(event);
    for (const entry of this.listeners) entry(event);
  }

  /** Where the events of the session are reported. */
  onEvent(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** The handlers the agent may ask for. */
  private buildHandlers(
    workspace: string,
    terminal: TerminalService | undefined,
    emit: (kind: string, payload: unknown) => void,
  ): AcpHandlersShape {
    return {
      readTextFile: async (params: unknown) => {
        const request = (params ?? {}) as { path?: string; line?: number; limit?: number };
        const file = this.resolveInWorkspace(workspace, request.path);
        const content = await readFileText(file);
        if (request.line === undefined) return { content };
        const lines = content.split('\n');
        const start = Math.max(0, request.line - 1);
        const end = request.limit === undefined ? lines.length : start + request.limit;
        return { content: lines.slice(start, end).join('\n') };
      },
      writeTextFile: async (params: unknown) => {
        const request = (params ?? {}) as { path?: string; content?: string };
        const file = this.resolveInWorkspace(workspace, request.path);
        await writeFileText(file, request.content ?? '');
        return {};
      },
      // The terminal is only answered when the host turned it on. Without
      // it the client answers "method not found", and the harness knows it
      // has no terminal.
      ...(terminal
        ? {
            terminal: async (method: string, params: unknown) => terminal.handle(method, params),
          }
        : {}),
      requestPermission: async (params: unknown) => {
        const decision = decidePermission(params);
        // The decision goes into the stream: what was answered to the
        // harness is a fact the person in front of the screen can see.
        emit('permission.requested', withDecision(params, decision));
        if (this.options.permissionPolicy) return this.options.permissionPolicy(params);
        return {
          outcome: {
            outcome: decision.outcome,
            ...(decision.optionId ? { optionId: decision.optionId } : {}),
          },
        };
      },
    };
  }

  /**
   * Resolves a path of the agent inside the workspace of the session.
   *
   * The agent may not leave the workspace, and the check is made on the real
   * paths: a junction or a symlink inside the workspace that points out of
   * it is followed before the comparison, so the path that leaves is seen
   * as one that leaves.
   */
  private resolveInWorkspace(workspace: string, requested: string | undefined): string {
    if (requested === undefined || requested === '') {
      fail(ErrorCode.InvalidInput, '文件请求没有路径', {});
    }
    const root = resolveRealPath(workspace);
    const target = path.resolve(root, requested);
    const real = resolveRealPath(target);
    if (!isInside(root, real)) {
      fail(ErrorCode.InvalidInput, '文件请求指向工作目录之外：' + requested, {
        path: requested,
        cwd: displayPath(root),
      });
    }
    return real;
  }

  /** The environment the bridge is started with. */
  private buildEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
    return {
      // The hub speaks ACP v1; the bridge is told so, so the negotiation does
      // not depend on the default of the bridge.
      CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
      ...(extra ?? {}),
    };
  }

  /**
   * Turns a failure into one the user can read.
   *
   * Every error that leaves the adapter is masked, whatever it is about: the
   * message of the agent may carry the very secret the session was about.
   */
  private toReadableError(
    error: unknown,
    extra: Record<string, unknown> = {},
  ): unknown {
    if (!(error instanceof StarHelmError)) {
      if (error instanceof Error) {
        return new StarHelmError(ErrorCode.Internal, redact(error.message), {
          cause: redact(String(error.stack ?? error.message)),
          ...extra,
        });
      }
      return error;
    }
    const details = {
      ...(redactValue(error.details) as Record<string, unknown>),
      ...extra,
    };
    if (error.code === ErrorCode.AcpTransport) {
      return new StarHelmError(
        ErrorCode.AdapterLaunchFailed,
        'Claude Code 桥接进程不可用（' +
          this.bridge.command +
          '）：' +
          redact(error.message) +
          '。请确认已安装 ' +
          CLAUDE_CODE_ACP_PACKAGE +
          '，且网络可用。',
        details,
      );
    }
    return new StarHelmError(error.code, redact(error.message), details);
  }

  /** Prints one line, masked. */
  private log(line: string): void {
    this.logger(redact(line));
  }
}

/**
 * The usage of a turn, as the bridge reported it.
 *
 * The bridge counts the tokens of one turn and answers with the shape of
 * the protocol. A turn that carried no usage says nothing: it is not a
 * turn that used no tokens.
 */
function turnUsageOf(raw: unknown): Record<string, number> | undefined {
  const body = isRecord(raw) ? raw : {};
  const usage = isRecord(body.usage) ? body.usage : {};
  const counts: Record<string, number> = {};
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cachedReadTokens',
    'cachedWriteTokens',
    'totalTokens',
  ]) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value)) counts[key] = value;
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
}

/**
 * Answers a permission request with the one time allowance the agent
 * offered.
 *
 * The host does not hand out a lasting permission on its own. A request
 * that offers "always" and nothing else is refused: answering it with the
 * lasting option would give the harness more than the person in front of
 * the screen agreed to. The refusal is reported in the stream, so the
 * decision is visible instead of silent.
 *
 * A session that wants to ask the person passes a policy of its own; then
 * the policy answers and the host does not decide anything.
 */
function decidePermission(params: unknown): PermissionDecision {
  const options = (params ?? {}) as { options?: Array<{ optionId?: string; kind?: string }> };
  const offered = Array.isArray(options.options) ? options.options : [];
  const once = offered.find((entry) => entry.kind === 'allow_once' && entry.optionId);
  if (once?.optionId) {
    return { outcome: 'selected', optionId: once.optionId, kind: 'allow_once' };
  }
  const lasting = offered.some((entry) => entry.kind === 'allow_always' && entry.optionId);
  return {
    outcome: 'cancelled',
    reason: lasting
      ? 'the harness only offered a lasting permission; the host does not grant one by itself'
      : 'the harness offered no one time permission',
  };
}

/** The request of the harness with the decision of the host in it. */
function withDecision(params: unknown, decision: PermissionDecision): Record<string, unknown> {
  const body = isRecord(params) ? { ...params } : {};
  return { ...body, decision };
}

/** Reads a file of the workspace. */
async function readFileText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    fail(ErrorCode.InvalidInput, '文件读取失败：' + file, { file, cause: String(error) });
  }
}

/** Writes a file of the workspace. */
async function writeFileText(file: string, content: string): Promise<void> {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
  } catch (error) {
    fail(ErrorCode.InvalidInput, '文件写入失败：' + file, { file, cause: String(error) });
  }
}
