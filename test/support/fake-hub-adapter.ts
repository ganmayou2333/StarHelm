import { StarHelmError } from '../../src/errors.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterPromptResult,
  AdapterSession,
  AdapterStartOptions,
  AdapterStopResult,
  AgentAdapter,
} from '../../src/hub/index.js';

/**
 * A fake harness for the tests of the session runtime (M1-5, M1-6).
 *
 * It behaves like an adapter and does nothing else: no bridge is started,
 * no account is touched, no model is asked. The tests can see how often it
 * was started and stopped, they can push events into the stream of a
 * session, and they can hold a turn open to see what a stop does to it.
 *
 * Two things of the fake are there because the hub has to survive them:
 *
 * - a turn that is refused when the harness is stopped. A real bridge
 *   answers a request that is on its way with an error when its client
 *   is stopped, and the hub must not take a rejected promise for an
 *   answer nobody waits for;
 * - a start that fails while the harness is up. The hub has to know that
 *   the exit of the process was not confirmed.
 */
export class FakeHubAdapter implements AgentAdapter {
  readonly id = 'fake-harness';

  /** How often a session was started. */
  startCalls = 0;
  /** How often a session was stopped. */
  stopCalls = 0;
  /** How often a session was cancelled. */
  cancelCalls = 0;
  /** The prompts the harness received. */
  promptCalls: string[] = [];
  /** The failure the harness answers a start with. */
  failWith: Error | undefined;
  /**
   * True when the harness leaves a process behind when the start fails.
   *
   * The exit of that process is not confirmed, and the hub has to raise
   * the gate for it.
   */
  failLeavesHarnessAlive = false;
  /** The events the harness sends when a session starts. */
  onStart: ((emit: (event: AdapterEvent) => void) => void) | undefined;
  /** True while the harness holds the running turn open. */
  holdTurn = false;
  /** True when the harness ends the turn when it is cancelled. */
  endsOnCancel = true;
  /** What the stop of the harness answers. */
  stopResult: AdapterStopResult = {
    exited: true,
    scope: 'harness-process-tree',
    exitCode: 0,
    signal: null,
  };
  /** How long the harness takes to come up. */
  startDelayMs = 0;
  /**
   * True when the harness says goodbye after it was stopped.
   *
   * A real harness does: the bridge reports the exit of its process when
   * the process is gone, and that message arrives after the hub has
   * written the exit down.
   */
  emitExitOnStop = true;
  /**
   * True when the events of a session are sent to every session.
   *
   * A broken adapter does that; the hub has to keep the streams apart
   * even then.
   */
  broadcast = false;

  /** The end of the turn that is held open. */
  private endOfTurn: (() => void) | null = null;
  /** The refusal of the turn that is held open. */
  private refuseOfTurn: ((error: Error) => void) | null = null;
  /** Where the events of the session go. */
  private emitToSession: ((event: AdapterEvent) => void) | undefined;
  /** The emitters of the sessions that are running. */
  private readonly emitters = new Map<string, (event: AdapterEvent) => void>();
  /** How many sessions were started; every session gets its own name. */
  private sessionCounter = 0;

  /**
   * Makes the harness fall over.
   *
   * A bridge that dies on its own says so: the hub writes the evidence of
   * the exit down and blocks the new sessions until the person says it is
   * handled.
   */
  crash(exitCode: number | null = 1, signal: string | null = null): void {
    this.emitToSession?.({
      kind: 'session.exited',
      payload: {
        sessionId: this.currentSessionId(),
        reason: 'crashed',
        exitCode,
        signal,
      },
    });
  }

  /** Ends the turn that is held open, if there is one. */
  endTurn(): void {
    const done = this.endOfTurn;
    this.endOfTurn = null;
    this.refuseOfTurn = null;
    done?.();
  }

  capabilities(): AdapterCapabilities {
    return {
      harness: this.id,
      transport: 'acp',
      protocolVersion: 1,
      features: {},
      serves: {},
      authMethods: [],
      loginState: { state: 'unknown' },
      command: { command: 'fake-harness', args: [] },
      version: 'test',
    };
  }

  async start(options: AdapterStartOptions): Promise<AdapterSession> {
    this.startCalls += 1;
    if (this.failWith) {
      if (this.failLeavesHarnessAlive && this.failWith instanceof StarHelmError) {
        throw new StarHelmError(this.failWith.code, this.failWith.message, {
          ...this.failWith.details,
          harnessExitConfirmed: false,
        });
      }
      throw this.failWith;
    }
    if (this.startDelayMs > 0) await delay(this.startDelayMs);
    const sessionId = 'agent-session-' + String(++this.sessionCounter);
    const emit = (event: AdapterEvent): void => {
      // A real bridge says which session an event is about; the fake
      // does the same, so the hub can keep the streams apart.
      const payload =
        event.payload !== null &&
        typeof event.payload === 'object' &&
        !Array.isArray(event.payload) &&
        (event.payload as { sessionId?: unknown }).sessionId === undefined
          ? { ...(event.payload as Record<string, unknown>), sessionId }
          : event.payload;
      const withSession: AdapterEvent = { kind: event.kind, payload };
      if (this.broadcast) {
        // A broken adapter sends the events of every session to every
        // session; the hub has to keep the streams apart anyway.
        for (const send of this.emitters.values()) send(withSession);
        return;
      }
      options.onEvent?.(withSession);
    };
    // The emitter of the session hands the events to its own listener;
    // the map holds the listeners, so a broken adapter that sends the
    // events of every session to every session does not call itself.
    this.emitters.set(sessionId, (event) => options.onEvent?.(event));
    this.emitToSession = emit;
    this.onStart?.(emit);
    return {
      sessionId,
      prompt: async (text: string): Promise<AdapterPromptResult> => {
        this.promptCalls.push(text);
        if (this.holdTurn) {
          // The turn waits until the harness is told to end it - or until
          // it is refused, which is what a stopped bridge does.
          await new Promise<void>((resolve, reject) => {
            this.endOfTurn = resolve;
            this.refuseOfTurn = reject;
          });
        }
        emit({
          kind: 'session.update',
          payload: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '答案：' + text },
            },
          },
        });
        emit({
          kind: 'turn.finished',
          payload: { sessionId, stopReason: 'end_turn' },
        });
        return { stopReason: 'end_turn', raw: { echo: text } };
      },
      cancel: async () => {
        this.cancelCalls += 1;
        if (this.endsOnCancel) this.endTurn();
      },
      stop: async (): Promise<AdapterStopResult> => {
        this.stopCalls += 1;
        // The request that was on its way is refused: a bridge whose
        // client was stopped does not answer it.
        const refuse = this.refuseOfTurn;
        this.refuseOfTurn = null;
        this.endOfTurn = null;
        refuse?.(new Error('the client was stopped'));
        const result = this.stopResult;
        if (this.emitExitOnStop) {
          // The harness says goodbye after the stop: the message arrives
          // when the hub has written the exit down already.
          setTimeout(() => {
            emit({
              kind: 'session.exited',
              payload: { sessionId, reason: 'stopped' },
            });
          }, 0);
        }
        return result;
      },
    };
  }

  /** The name of the session that runs right now. */
  private currentSessionId(): string {
    return 'agent-session-' + String(this.sessionCounter);
  }
}

/** Waits for the given number of milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
