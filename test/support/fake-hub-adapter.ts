import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterPromptResult,
  AdapterSession,
  AdapterStartOptions,
  AgentAdapter,
} from '../../src/hub/index.js';

/**
 * A fake harness for the tests of the session runtime (M1-5).
 *
 * It behaves like an adapter and does nothing else: no bridge is started,
 * no account is touched, no model is asked. The tests can see how often it
 * was started and stopped, and they can push events into the stream of a
 * session.
 */
export class FakeHubAdapter implements AgentAdapter {
  readonly id = 'fake-harness';

  /** How often a session was started. */
  startCalls = 0;
  /** How often a session was stopped. */
  stopCalls = 0;
  /** The prompts the harness received. */
  promptCalls: string[] = [];
  /** The failure the harness answers a start with. */
  failWith: Error | undefined;
  /** The events the harness sends when a session starts. */
  onStart: ((emit: (event: AdapterEvent) => void) => void) | undefined;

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
    const emit = (event: AdapterEvent): void => {
      options.onEvent?.(event);
    };
    this.onStart?.(emit);
    return {
      sessionId: 'agent-session-1',
      prompt: async (text: string): Promise<AdapterPromptResult> => {
        this.promptCalls.push(text);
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
      cancel: async () => {},
      stop: async () => {
        this.stopCalls += 1;
      },
    };
  }
}
