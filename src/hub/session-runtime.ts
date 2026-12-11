import { ErrorCode, fail, isStarHelmError, messageOf } from '../errors.js';
import { CLAUDE_CODE_HARNESS } from './adapters/claude-code/adapter.js';
import type { AdapterEvent, AdapterSession, AgentAdapter } from './adapters/types.js';
import type { EventBus } from './events.js';
import type { HubStore } from './store.js';

/**
 * The session runtime of the hub (M1-5).
 *
 * The hub knows a session as a row in the database and a stream of events.
 * Until now nothing connected the two to a harness: a session was created,
 * it got a work tree, and it waited. This module is the missing half - it
 * starts the harness of a session, hands the events of the harness to the
 * bus, keeps the state of the session honest, and stops the harness when
 * the person in front of the screen says so.
 *
 * Three rules hold here:
 *
 * - the harness never writes to the event stream directly. Everything goes
 *   through the bus, so the stream of a session is the same stream the
 *   websocket clients and the http replay read;
 * - the hub owns the exit record. The adapter says that a session is over,
 *   the hub says why, with a code that can be shown and asserted;
 * - a stop happens once. A session that is stopping refuses a second stop
 *   instead of reaching the harness again.
 */

/**
 * Why a session is not running any more.
 *
 * The code is what the ui shows and what a test asserts; the text next to
 * it belongs to the person in front of the screen. A session that ends
 * without a code has an unknown cause, and that is said as such.
 */
export const SessionReason = {
  /** The person in front of the screen stopped the session. */
  Stopped: 'STOPPED',
  /** The harness ended the session on its own. */
  Exited: 'EXITED',
  /** The harness could not be started. */
  LaunchFailed: 'LAUNCH_FAILED',
  /** The harness has no identity to act with. */
  AuthRequired: 'AUTH_REQUIRED',
  /** The bridge of the harness could not be reached. */
  TransportFailed: 'TRANSPORT_FAILED',
  /** A turn of the session failed. */
  TurnFailed: 'TURN_FAILED',
  /** The hub does not know why the session ended. */
  Unknown: 'UNKNOWN',
} as const;

/** One of the reason codes. */
export type SessionReasonCode = (typeof SessionReason)[keyof typeof SessionReason];

/** The state of a session as the runtime knows it. */
export type SessionRuntimeState = 'idle' | 'running' | 'waiting_approval' | 'stopping';

/** One running session of the runtime. */
interface RunningSession {
  /**
   * The session of the harness.
   *
   * It is not there while the harness is still starting: the events of the
   * handshake arrive before the harness is up.
   */
  adapterSession: AdapterSession | null;
  /** Where the session is right now. */
  state: Exclude<SessionRuntimeState, 'idle'>;
}

export interface SessionRuntimeOptions {
  /** Where the sessions are kept. */
  store: HubStore;
  /** The bus every event of a session goes through. */
  bus: EventBus;
  /** The adapters the hub knows, keyed by the harness they speak to. */
  adapters?: Readonly<Record<string, AgentAdapter>>;
  /** The clock, for the default created_at of an event. */
  now?: () => Date;
  /** Prints one line about a session. */
  logger?: (line: string) => void;
}

/**
 * The runtime of the sessions.
 *
 * It owns the sessions that are running right now. Everything else - the
 * rows in the database, the events of the past - belongs to the store and
 * the bus.
 */
export class SessionRuntime {
  private readonly store: HubStore;
  private readonly bus: EventBus;
  private readonly adapters: Readonly<Record<string, AgentAdapter>>;
  private readonly now: () => Date;
  private readonly logger: (line: string) => void;
  private readonly running = new Map<string, RunningSession>();

  constructor(options: SessionRuntimeOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.adapters = options.adapters ?? {};
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? (() => {});
  }

  /** The state of a session, as the ui shows it. */
  state(sessionId: string): SessionRuntimeState {
    return this.running.get(sessionId)?.state ?? 'idle';
  }

  /** True when the session has a harness behind it right now. */
  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /**
   * Starts the harness of a session.
   *
   * The workspace of the session is the working directory of the harness: a
   * session without a workspace has nothing to work in and says so. A
   * session that is already running is refused - two harnesses in one
   * workspace would fight over the same files.
   */
  async start(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      fail(ErrorCode.HubNotFound, 'the session does not exist', { sessionId });
    }
    if (this.running.has(sessionId)) {
      fail(ErrorCode.TaskWrongState, 'the session is already running', {
        sessionId,
        status: session.status,
      });
    }
    const harness = session.harness ?? CLAUDE_CODE_HARNESS;
    const adapter = this.adapters[harness];
    if (!adapter) {
      fail(ErrorCode.InvalidInput, 'the hub has no adapter for this harness', {
        sessionId,
        harness,
        available: Object.keys(this.adapters),
      });
    }
    const cwd = session.workspace_path;
    if (!cwd) {
      fail(ErrorCode.InvalidInput, 'the session has no workspace to work in', { sessionId });
    }

    // The entry is there before the harness is started: the events of the
    // handshake must not find the session unknown.
    const entry: RunningSession = { adapterSession: null, state: 'running' };
    this.running.set(sessionId, entry);
    try {
      entry.adapterSession = await adapter.start({
        cwd,
        onEvent: (event) => this.onAdapterEvent(sessionId, event),
      });
    } catch (error) {
      this.running.delete(sessionId);
      // A harness that does not come up is a session that failed, with a
      // code that says why. The record stays in the event stream.
      const reason = reasonOf(error);
      this.setStatus(sessionId, 'failed');
      this.bus.append(sessionId, 'error', {
        code: reason,
        message: messageOf(error),
      });
      this.bus.append(sessionId, 'session.exited', { reason: 'failed', code: reason });
      this.logger('会话 ' + sessionId + ' 启动失败：' + reason + '。');
      throw error;
    }

    // A handshake that asked for a permission keeps that state: the
    // session waits for the answer instead of running on.
    if (entry.state !== 'waiting_approval') entry.state = 'running';
    this.setStatus(sessionId, entry.state);
    this.logger('会话 ' + sessionId + ' 已启动（' + harness + '）。');
  }

  /**
   * Sends a prompt to a running session and waits for the turn.
   *
   * The prompt is written down before it is sent: the event stream shows
   * what was asked, even when the turn fails right away.
   */
  async prompt(sessionId: string, text: string): Promise<void> {
    await this.submitPrompt(sessionId, text);
  }

  /**
   * Sends a prompt and returns at once; the turn runs on.
   *
   * A turn of a real harness takes minutes, so the request that asks for it
   * must not wait for the answer. The turn itself is written into the event
   * stream, and a failure of the turn lands there as well.
   */
  submitPrompt(sessionId: string, text: string): Promise<void> {
    const entry = this.running.get(sessionId);
    if (!entry) {
      fail(ErrorCode.TaskWrongState, 'the session is not running', { sessionId });
    }
    if (entry.state === 'stopping') {
      fail(ErrorCode.TaskWrongState, 'the session is stopping', { sessionId });
    }
    const trimmed = text.trim();
    if (trimmed === '') {
      fail(ErrorCode.InvalidInput, 'the prompt is empty', { sessionId });
    }
    this.bus.append(sessionId, 'session.update', {
      message: { role: 'user', text: trimmed },
    });
    const turn = this.runTurn(sessionId, entry, trimmed);
    // The failure of a turn is written into the event stream by the
    // adapter; it must not become an unhandled rejection here.
    turn.catch(() => {});
    return turn;
  }

  /**
   * Stops a running session.
   *
   * The hub counts the session as stopped before the harness is asked to
   * stop, so a second stop is refused instead of reaching the harness a
   * second time.
   */
  async stop(sessionId: string): Promise<SessionReasonCode> {
    const entry = this.running.get(sessionId);
    if (!entry) {
      fail(ErrorCode.TaskWrongState, 'the session is not running', { sessionId });
    }
    if (entry.state === 'stopping') {
      fail(ErrorCode.TaskWrongState, 'the session is already stopping', { sessionId });
    }
    entry.state = 'stopping';
    this.setStatus(sessionId, 'stopped');
    try {
      // A session that is still starting has no harness to stop yet.
      await entry.adapterSession?.stop();
    } catch (error) {
      // The harness did not go down as it was told. The session is stopped
      // for the hub, and the failure is written down so it is not silent.
      this.bus.append(sessionId, 'error', {
        code: SessionReason.TransportFailed,
        message: messageOf(error),
      });
      this.logger('会话 ' + sessionId + ' 停止时出错：' + messageOf(error));
    }
    this.running.delete(sessionId);
    this.bus.append(sessionId, 'session.exited', {
      reason: 'stopped',
      code: SessionReason.Stopped,
    });
    return SessionReason.Stopped;
  }

  /** Stops every session that is still running; used when the host stops. */
  async stopAll(): Promise<void> {
    for (const sessionId of [...this.running.keys()]) {
      try {
        await this.stop(sessionId);
      } catch {
        // A session that cannot be stopped must not keep the host from
        // stopping; the harness is torn down with the process anyway.
      }
    }
  }

  /** Runs one turn of a session. */
  private async runTurn(
    sessionId: string,
    entry: RunningSession,
    text: string,
  ): Promise<void> {
    const adapterSession = entry.adapterSession;
    if (!adapterSession) {
      fail(ErrorCode.TaskWrongState, 'the session is not running', { sessionId });
    }
    try {
      await adapterSession.prompt(text);
    } catch (error) {
      // The adapter already reported the failure as an event of the
      // session. A turn that failed does not kill the session: the harness
      // may well answer the next one.
      this.logger('会话 ' + sessionId + ' 的一轮失败：' + messageOf(error));
      throw error;
    }
  }

  /**
   * Takes one event of the harness and puts it into the stream.
   *
   * The exit record belongs to the hub: the adapter says that a session is
   * over, the hub says why, with a code.
   */
  private onAdapterEvent(sessionId: string, event: AdapterEvent): void {
    const entry = this.running.get(sessionId);
    if (event.kind === 'session.exited') {
      if (entry && entry.state === 'stopping') return;
      this.finish(sessionId, SessionReason.Exited);
      return;
    }
    if (event.kind === 'permission.requested') {
      if (entry) entry.state = 'waiting_approval';
      this.setStatus(sessionId, 'waiting_approval');
    }
    if (event.kind === 'turn.finished') {
      if (entry && entry.state !== 'stopping') entry.state = 'running';
      this.setStatus(sessionId, 'running');
    }
    this.bus.append(sessionId, event.kind, event.payload);
  }

  /** Ends a session that the harness ended by itself. */
  private finish(sessionId: string, reason: SessionReasonCode): void {
    this.running.delete(sessionId);
    this.setStatus(sessionId, 'exited');
    this.bus.append(sessionId, 'session.exited', { reason: 'exited', code: reason });
  }

  /**
   * Writes the state of a session down and says so in the stream.
   *
   * A state that did not change is not written down: the stream is a
   * record, and a record that repeats itself is noise.
   */
  private setStatus(sessionId: string, status: 'starting' | 'running' | 'waiting_approval' | 'stopped' | 'failed' | 'exited'): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    const now = this.now().toISOString();
    if (session.status !== status) {
      this.store.updateSession(sessionId, { status, updated_at: now });
      this.bus.append(sessionId, 'session.update', { status }, now);
      return;
    }
    this.store.updateSession(sessionId, { updated_at: now });
  }
}

/**
 * The reason code of a failure.
 *
 * The codes of the adapter say what went wrong; the codes of the hub say
 * what kind of failure it was for the session.
 */
function reasonOf(error: unknown): SessionReasonCode {
  if (isStarHelmError(error)) {
    if (error.code === ErrorCode.AdapterAuthRequired) return SessionReason.AuthRequired;
    if (error.code === ErrorCode.AdapterLaunchFailed) return SessionReason.LaunchFailed;
    if (error.code === ErrorCode.AcpTransport) return SessionReason.TransportFailed;
    if (error.code === ErrorCode.AcpTimeout) return SessionReason.TransportFailed;
  }
  return SessionReason.Unknown;
}
