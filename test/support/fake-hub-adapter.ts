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

  /** The end of the turn that is held open. */
  private endOfTurn: (() => void) | null = null;
  /** Where the events of the session go. */
  private emitToSession: ((event: AdapterEvent) => void) | undefined;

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
        sessionId: 'agent-session-1',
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
    if (this.failWith) throw this.failWith;
    if (this.startDelayMs > 0) await delay(this.startDelayMs);
    const emit = (event: AdapterEvent): void => {
      options.onEvent?.(event);
    };
    this.emitToSession = emit;
    this.onStart?.(emit);
    return {
      sessionId: 'agent-session-1',
      prompt: async (text: string): Promise<AdapterPromptResult> => {
        this.promptCalls.push(text);
        if (this.holdTurn) {
          // The turn waits until the harness is told to end it.
          await new Promise<void>((resolve) => {
            this.endOfTurn = resolve;
          });
        }
        emit({
          kind: 'session.update',
          payload: {
            sessionId: 'agent-session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '答案：' + text },
            },
          },
        });
        emit({
          kind: 'turn.finished',
          payload: { sessionId: 'agent-session-1', stopReason: 'end_turn' },
        });
        return { stopReason: 'end_turn', raw: { echo: text } };
      },
      cancel: async () => {
        this.cancelCalls += 1;
        if (this.endsOnCancel) this.endTurn();
      },
      stop: async (): Promise<AdapterStopResult> => {
        this.stopCalls += 1;
        this.endTurn();
        const result = this.stopResult;
        if (this.emitExitOnStop) {
          // The harness says goodbye after the stop: the message arrives
          // when the hub has written the exit down already.
          setTimeout(() => {
            emit({
              kind: 'session.exited',
              payload: { sessionId: 'agent-session-1', reason: 'stopped' },
            });
          }, 0);
        }
        return result;
      },
    };
  }
}


/** Waits for the given number of milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
