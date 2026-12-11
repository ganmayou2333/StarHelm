import { ErrorCode, fail, isStarHelmError, messageOf } from '../errors.js';
import { CLAUDE_CODE_HARNESS } from './adapters/claude-code/adapter.js';
import { harnessExitConfirmed } from './adapters/types.js';
import type {
  AdapterEvent,
  AdapterSession,
  AdapterStopResult,
  AgentAdapter,
} from './adapters/types.js';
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
  /**
   * The harness did not end the turn in time and had to be taken down.
   *
   * This is the difference between a stop that was heard and a stop that
   * had to be enforced: the first one is a normal stop, the second one is
   * a termination.
   */
  Terminated: 'TERMINATED',
  /**
   * The harness fell over.
   *
   * The bridge of the harness died on its own: nobody asked it to stop,
   * and the session ends with it.
   */
  Crashed: 'CRASHED',
  /** The hub does not know why the session ended. */
  Unknown: 'UNKNOWN',
} as const;

/** One of the reason codes. */
export type SessionReasonCode = (typeof SessionReason)[keyof typeof SessionReason];

/** Who asked for a session to stop. */
export type SessionStopInitiator = 'user' | 'host';

/**
 * How a session ended.
 *
 * "graceful" means the harness ended the turn by itself, after the cancel.
 * "terminated" means the hub had to take the process down, because the
 * harness did not listen in time.
 */
export type SessionStopMode = 'graceful' | 'terminated' | 'crashed' | 'failed';

/**
 * The evidence of the exit of a session (M1-6).
 *
 * The evidence is a record of facts: who asked, why, how long it took and
 * whether the exit of the process was confirmed. An exit that was not
 * confirmed is a barrier: the harness may still be working in the
 * workspace of a session that is over.
 */
export interface SessionExitEvidence {
  /** The session the evidence belongs to. */
  sessionId: string;
  /** Who asked for the stop. */
  initiator: SessionStopInitiator;
  /** Why the session ended. */
  reason: SessionReasonCode;
  /** How the session ended. */
  mode: SessionStopMode;
  /** How long the stop took. */
  durationMs: number;
  /** True when the exit of the process was confirmed. */
  processTreeConfirmed: boolean;
  /** What was confirmed; "none" when nothing could be confirmed. */
  confirmedScope: 'harness-process-tree' | 'harness-process' | 'none';
  /** The exit code of the process, when it exited on its own. */
  exitCode: number | null;
  /** The signal that ended the process, when there was one. */
  signal: string | null;
  /** When the evidence was written. */
  recordedAt: string;
  /** True when the person says the exit is handled. */
  acknowledged: boolean;
}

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
  /** The turn that is running right now, if there is one. */
  turn: Promise<void> | null;
  /**
   * The harness of the session, as soon as it is up.
   *
   * The promise is resolved with the session of the harness when the
   * handshake is over, and with null when the harness did not come up. A
   * stop that comes during the startup waits for it: a session that is
   * stopped before its harness is up still ends, instead of keeping a
   * harness that works in a workspace that belongs to nobody.
   */
  ready: Promise<AdapterSession | null>;
  /** Resolves the promise of the readiness. */
  resolveReady: (session: AdapterSession | null) => void;
  /**
   * True when a stop was asked for before the harness was up.
   *
   * The startup must not bring the session back to life after it was
   * stopped.
   */
  stopRequested: boolean;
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
  /**
   * How long the harness may take to end the turn after the cancel.
   *
   * When the time is up, the hub stops waiting and takes the process down.
   */
  cancelTimeoutMs?: number;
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
  private readonly cancelTimeoutMs: number;
  private readonly running = new Map<string, RunningSession>();
  /**
   * The sessions whose exit was already reported.
   *
   * The harness, the stop of a person and the failure of a start all say
   * that a session is over. Only the first of them is the truth: the later
   * ones are dropped, so the stream of a session holds one exit and the
   * state of a session is not overwritten by a late event.
   */
  private readonly exits = new Set<string>();

  constructor(options: SessionRuntimeOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.adapters = options.adapters ?? {};
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? (() => {});
    this.cancelTimeoutMs = Math.max(0, options.cancelTimeoutMs ?? 5000);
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
    const entry: RunningSession = {
      adapterSession: null,
      state: 'running',
      turn: null,
      ready: Promise.resolve(null),
      resolveReady: () => {},
      stopRequested: false,
    };
    // The promise of the readiness is made before the harness is started:
    // a stop that comes right now has to be able to wait for it.
    entry.ready = new Promise<AdapterSession | null>((resolve) => {
      entry.resolveReady = resolve;
    });
    this.running.set(sessionId, entry);
    try {
      entry.adapterSession = await adapter.start({
        cwd,
        onEvent: (event) => this.onAdapterEvent(sessionId, event),
      });
      entry.resolveReady(entry.adapterSession);
    } catch (error) {
      // The harness did not come up: the waiters of the readiness are told
      // that there is nothing to stop.
      entry.resolveReady(null);
      this.running.delete(sessionId);
      // A harness that does not come up is a session that failed, with a
      // code that says why. The record stays in the event stream.
      const reason = reasonOf(error);
      this.setStatus(sessionId, 'failed');
      this.bus.append(sessionId, 'error', {
        code: reason,
        message: messageOf(error),
      });
      // A harness that was up and whose exit could not be confirmed may
      // still be working in the workspace of the session. The evidence
      // of the exit is written down, and the new sessions wait for the
      // person - the same way a harness that fell over is handled.
      const evidence = harnessExitConfirmed(error)
        ? null
        : this.failedExitEvidence(sessionId, reason);
      if (evidence) this.recordEvidence(evidence);
      this.reportExit(sessionId, {
        reason: 'failed',
        code: reason,
        ...(evidence ? { exit: evidence } : {}),
      });
      this.logger('会话 ' + sessionId + ' 启动失败：' + reason + '。');
      if (evidence) {
        this.logger('会话 ' + sessionId + ' 的执行代理没有确认退出，新会话被阻止。');
      }
      throw error;
    }

    // A stop that came while the harness was starting is carried out by
    // the stop itself: the session must not come back to life after it was
    // stopped.
    if (entry.stopRequested) {
      this.logger('会话 ' + sessionId + ' 在启动期间被停止。');
      return;
    }

    // The harness may have fallen over while it was coming up: the exit
    // was written down already, and the session does not come to life.
    if (this.exits.has(sessionId)) {
      this.logger('会话 ' + sessionId + ' 在启动期间结束了。');
      return;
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
    // The turn is remembered: a stop that comes while it runs asks the
    // harness to end it first.
    entry.turn = turn;
    // The failure of a turn is written into the event stream by the
    // adapter; it must not become an unhandled rejection. A rejected
    // promise that nobody waits for takes the hub down with it, and the
    // exit evidence that comes after it would never be written down.
    // The promise that is handed on never rejects: the answer of the
    // caller is about the handover, the outcome of the turn is in the
    // stream.
    const settled = turn.catch(() => {});
    settled.finally(() => {
      if (entry.turn === turn) entry.turn = null;
    });
    return settled;
  }

  /**
   * Stops a running session and writes the evidence of its exit down.
   *
   * The stop has two phases. First the harness is asked to end the turn
   * (the graceful phase); when it does not do that in time, the hub takes
   * the process down (the escalation). A normal stop and a termination are
   * told apart by the mode of the evidence.
   *
   * The hub counts the session as stopped before the harness is asked to
   * stop, so a second stop is refused instead of reaching the harness a
   * second time.
   */
  async stop(
    sessionId: string,
    options: { initiator?: SessionStopInitiator } = {},
  ): Promise<SessionExitEvidence> {
    const entry = this.running.get(sessionId);
    if (!entry) {
      fail(ErrorCode.TaskWrongState, 'the session is not running', { sessionId });
    }
    if (entry.state === 'stopping') {
      fail(ErrorCode.TaskWrongState, 'the session is already stopping', { sessionId });
    }
    entry.state = 'stopping';
    // The stop is remembered: the startup must not bring the session back
    // to life after it was stopped.
    entry.stopRequested = true;
    this.setStatus(sessionId, 'stopped');
    const startedAt = Date.now();
    const initiator = options.initiator ?? 'user';

    // The harness may still be starting: the stop waits for it and takes
    // it down as soon as it is up. A session that is stopped during its
    // startup is not a session that keeps a harness nobody can reach.
    const adapterSession = entry.adapterSession ?? (await entry.ready);
    if (!adapterSession) {
      // The harness never came up: the failure of the start already wrote
      // the exit down. There is nothing to stop and nothing to confirm.
      this.running.delete(sessionId);
      return {
        sessionId,
        initiator,
        reason: SessionReason.LaunchFailed,
        mode: 'graceful',
        durationMs: Date.now() - startedAt,
        processTreeConfirmed: false,
        confirmedScope: 'none',
        exitCode: null,
        signal: null,
        recordedAt: this.now().toISOString(),
        acknowledged: false,
      };
    }

    // The graceful phase: the harness is asked to end the turn that runs.
    let mode: SessionStopMode = 'graceful';
    let reason: SessionReasonCode = SessionReason.Stopped;
    if (entry.turn) {
      try {
        await adapterSession.cancel();
      } catch (error) {
        this.logger('会话 ' + sessionId + ' 没有接受取消：' + messageOf(error));
      }
      const settled = await settlesWithin(entry.turn, this.cancelTimeoutMs);
      if (!settled) {
        // The harness did not end the turn in time: the hub stops waiting
        // and takes the process down.
        mode = 'terminated';
        reason = SessionReason.Terminated;
      }
    }

    // The escalation: the process of the harness goes down, and the answer
    // says whether its exit was confirmed.
    let result: AdapterStopResult = {
      exited: false,
      scope: 'none',
      exitCode: null,
      signal: null,
    };
    try {
      result = (await adapterSession.stop()) ?? result;
    } catch (error) {
      // The harness did not go down as it was told. The session is stopped
      // for the hub, and the failure is written down so it is not silent.
      this.bus.append(sessionId, 'error', {
        code: SessionReason.TransportFailed,
        message: messageOf(error),
      });
      this.logger('会话 ' + sessionId + ' 停止时出错：' + messageOf(error));
    }

    const evidence: SessionExitEvidence = {
      sessionId,
      initiator,
      reason,
      mode,
      durationMs: Date.now() - startedAt,
      // Only the whole tree can be called confirmed: the exit of the
      // harness process alone says nothing about the processes it left
      // behind.
      processTreeConfirmed: result.scope === 'harness-process-tree',
      confirmedScope: result.exited ? result.scope : 'none',
      exitCode: result.exitCode,
      signal: result.signal,
      recordedAt: this.now().toISOString(),
      acknowledged: false,
    };
    this.running.delete(sessionId);
    this.recordEvidence(evidence);
    this.reportExit(sessionId, {
      reason: 'stopped',
      code: reason,
      exit: evidence,
    });
    if (!evidence.processTreeConfirmed) {
      // The exit was not confirmed: the harness may still be working in
      // the workspace, so the hub does not start a new session until the
      // person says it is handled.
      this.logger(
        '会话 ' + sessionId + ' 的退出没有确认（' + evidence.mode + '），新会话被阻止。',
      );
    }
    return evidence;
  }

  /**
   * The evidence of a harness that did not come up.
   *
   * The harness was there and is not confirmed gone: the tree of its
   * processes may still be working in the workspace of the session. The
   * evidence says so, and the barrier it raises is the same one a harness
   * that fell over raises.
   */
  private failedExitEvidence(
    sessionId: string,
    reason: SessionReasonCode,
  ): SessionExitEvidence {
    return {
      sessionId,
      initiator: 'host',
      reason,
      mode: 'failed',
      durationMs: 0,
      processTreeConfirmed: false,
      confirmedScope: 'none',
      exitCode: null,
      signal: null,
      recordedAt: this.now().toISOString(),
      acknowledged: false,
    };
  }

  /**
   * Writes the evidence of an exit down.
   *
   * The evidence is kept in the database as well: it outlives the process
   * of the hub, and the barriers are read from there.
   */
  private recordEvidence(evidence: SessionExitEvidence): void {
    try {
      this.store.recordExitEvidence({
        session_id: evidence.sessionId,
        initiator: evidence.initiator,
        reason: evidence.reason,
        mode: evidence.mode,
        duration_ms: evidence.durationMs,
        process_tree_confirmed: evidence.processTreeConfirmed ? 1 : 0,
        confirmed_scope: evidence.confirmedScope,
        exit_code: evidence.exitCode,
        signal: evidence.signal,
        recorded_at: evidence.recordedAt,
        acknowledged: evidence.acknowledged ? 1 : 0,
      });
    } catch (error) {
      // The evidence that cannot be written down must not stop the session
      // from ending; the event stream still carries it.
      this.logger('退出证据没有写入数据库：' + messageOf(error));
    }
  }

  /** Stops every session that is still running; used when the host stops. */
  async stopAll(): Promise<void> {
    for (const sessionId of [...this.running.keys()]) {
      try {
        await this.stop(sessionId, { initiator: 'host' });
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
    // An event belongs to the session of the harness that sent it. The
    // adapter of the hub is shared by every session, so an event of
    // another session must not land in this one: it would show the work
    // of somebody else and change the state of a session that the event
    // is not about.
    const harnessSessionId = entry?.adapterSession?.sessionId;
    const eventSessionId = sessionIdOf(event.payload);
    if (
      harnessSessionId !== undefined &&
      eventSessionId !== undefined &&
      eventSessionId !== harnessSessionId
    ) {
      return;
    }
    if (event.kind === 'session.exited') {
      // The exit of a session is reported once. A late event of the
      // harness - the one that arrives after the stop is over - finds the
      // exit already written down and is dropped: a session that was
      // stopped stays stopped, and its stream holds one exit.
      if (this.exits.has(sessionId)) return;
      if (!entry) return;
      if (entry.state === 'stopping') return;
      const payload = asRecord(event.payload);
      if (payload.reason === 'crashed') {
        this.finishCrashed(sessionId, payload);
        return;
      }
      this.finish(sessionId, SessionReason.Exited);
      return;
    }
    if (event.kind === 'permission.requested') {
      if (entry) entry.state = 'waiting_approval';
      this.setStatus(sessionId, 'waiting_approval');
    }
    if (event.kind === 'turn.finished') {
      // A turn that ends while the session is stopping does not make it
      // run again: the stop is on its way and the state of the session
      // stays what the stop says it is.
      if (entry && entry.state !== 'stopping') {
        entry.state = 'running';
        this.setStatus(sessionId, 'running');
      }
    }
    this.bus.append(sessionId, event.kind, event.payload);
  }

  /** Ends a session that the harness ended by itself. */
  private finish(sessionId: string, reason: SessionReasonCode): void {
    this.running.delete(sessionId);
    this.setStatus(sessionId, 'exited');
    this.reportExit(sessionId, { reason: 'exited', code: reason });
  }

  /**
   * Ends a session whose harness fell over.
   *
   * The bridge of the harness died on its own: nobody asked it to stop,
   * and the session ends with it. The evidence of the exit is written
   * down like the evidence of a stop, because the same question follows:
   * is the harness really gone? The bridge process is - that is how the
   * hub knows it fell - but its children are unknown, so the exit of the
   * tree is not confirmed and the new sessions wait for the person.
   */
  private finishCrashed(sessionId: string, payload: Record<string, unknown>): void {
    const evidence: SessionExitEvidence = {
      sessionId,
      initiator: 'host',
      reason: SessionReason.Crashed,
      mode: 'crashed',
      durationMs: 0,
      processTreeConfirmed: false,
      confirmedScope: 'harness-process',
      exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : null,
      signal: typeof payload.signal === 'string' ? payload.signal : null,
      recordedAt: this.now().toISOString(),
      acknowledged: false,
    };
    this.running.delete(sessionId);
    this.setStatus(sessionId, 'failed');
    this.recordEvidence(evidence);
    this.reportExit(sessionId, {
      reason: 'crashed',
      code: SessionReason.Crashed,
      exit: evidence,
    });
    this.logger('会话 ' + sessionId + ' 的执行代理崩溃了，新会话被阻止。');
  }

  /**
   * Writes the exit of a session down - once.
   *
   * The harness, the stop of a person and the failure of a start all say
   * that a session is over, and they say it in different words. Only the
   * first of them is the truth: the later ones are dropped, so the stream
   * of a session holds one exit.
   *
   * The answer says whether this call is the one that wrote it down.
   */
  private reportExit(sessionId: string, payload: Record<string, unknown>): boolean {
    if (this.exits.has(sessionId)) return false;
    this.exits.add(sessionId);
    this.bus.append(sessionId, 'session.exited', payload);
    return true;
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
 * Waits for a promise to settle, but not longer than the time given.
 *
 * The answer says whether it settled in time: a promise that is still
 * running when the time is up was not heard.
 */
async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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

/**
 * The body of an event, as an object.
 *
 * A body that is not an object carries no fields to read: an empty object
 * is what such a body means here.
 */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The session of the harness that an event belongs to.
 *
 * The events of the harness carry the session they are about. An event
 * without one belongs to no session in particular.
 */
function sessionIdOf(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const value = (payload as { sessionId?: unknown }).sessionId;
  return typeof value === 'string' && value !== '' ? value : undefined;
}
