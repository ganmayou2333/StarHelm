import { isStarHelmError } from '../../errors.js';

/**
 * The adapter contract of the hub (M1-3).
 *
 * A harness is reached through an adapter. The hub knows the interface
 * (start / prompt / cancel / stop) and what the adapter can do
 * (capabilities); it does not know the harness's own vocabulary. That is the
 * point of the boundary: a second harness later is another adapter, not
 * another branch inside the hub.
 *
 * The capability declaration has two halves. What the adapter promises is
 * declared here; what the harness announced is probed at runtime and folded
 * into the same declaration. Neither half is a guess: the probed half comes
 * from the handshake of the bridge.
 */

/** The harness an adapter speaks to. */
export type AdapterHarness = string;

/** The transport the harness is reached over. */
export type AdapterTransport = 'acp';

/**
 * Whether the harness has a usable identity.
 *
 * The third state matters: "unknown" is not "logged out". A harness that
 * cannot tell the hub who it is may still work, so the hub must not refuse a
 * session because it could not read the state.
 */
export interface AdapterLoginState {
  readonly state: 'authenticated' | 'unauthenticated' | 'unknown';
  /** A short name of the identity, e.g. "Anthropic API key". */
  readonly label?: string;
  /** The specifics of the identity, e.g. where the key comes from. */
  readonly detail?: string;
  /** The account the harness acts for, when it names one. */
  readonly account?: {
    readonly email?: string;
    readonly organization?: string;
  };
}

/** What the adapter can do, and what the harness announced. */
export interface AdapterCapabilities {
  /** The harness this adapter speaks to. */
  readonly harness: AdapterHarness;
  /** The transport the harness is reached over. */
  readonly transport: AdapterTransport;
  /** The protocol version the adapter speaks. */
  readonly protocolVersion: number;
  /**
   * What the harness announced, and what was observed of it.
   *
   * A capability is here when the harness said it has it, or when the
   * adapter has seen it work. A capability the adapter has but the harness
   * never announced is not one of them: it belongs to `serves`.
   */
  readonly features: Readonly<Record<string, boolean>>;
  /**
   * What the host answers the harness with when it asks.
   *
   * The other half of the declaration: the harness may ask for a file or for
   * a command, and the host is the one who says yes or no.
   */
  readonly serves: Readonly<Record<string, boolean>>;
  /** The login methods the harness offers. */
  readonly authMethods: readonly string[];
  /** The identity the harness acts with. */
  readonly loginState: AdapterLoginState;
  /** The command the harness is started with. */
  readonly command: {
    readonly command: string;
    readonly args: readonly string[];
  };
  /** The version of the harness, when it could be read. */
  readonly version: string;
}

/** One event the adapter reports, already in the unified vocabulary. */
export interface AdapterEvent {
  /** The unified kind, or "raw" for an event the hub does not know. */
  readonly kind: string;
  /** The body of the event. */
  readonly payload: unknown;
}

/** What a session is started with. */
export interface AdapterStartOptions {
  /** The working directory of the session. */
  readonly cwd: string;
  /** Environment for the harness, on top of the allow list. */
  readonly env?: Readonly<Record<string, string>>;
  /** Where the events of the session are reported. */
  readonly onEvent?: (event: AdapterEvent) => void;
}

/** The answer of one turn. */
export interface AdapterPromptResult {
  /** Why the turn ended, in the harness's own words. */
  readonly stopReason: string;
  /**
   * The whole answer of the harness, masked.
   *
   * The answer is not the place where a secret may stay: the caller carries
   * it into the event stream, so it is masked before it is handed over.
   */
  readonly raw: unknown;
}

/**
 * What the harness reported when it was stopped.
 *
 * The exit of the process is a fact that has to be confirmed, not assumed:
 * a harness that does not go away keeps working in the workspace of a
 * session that is over.
 */
export interface AdapterStopResult {
  /** True when the exit of the harness process is confirmed. */
  readonly exited: boolean;
  /** What was confirmed; "none" when nothing could be confirmed. */
  readonly scope: 'harness-process-tree' | 'harness-process' | 'none';
  /** The exit code of the process, when it exited on its own. */
  readonly exitCode: number | null;
  /** The signal that ended the process, when there was one. */
  readonly signal: string | null;
}

/**
 * The key in the details of an error that says whether the harness
 * process is really gone.
 *
 * A start that fails after the harness was up may leave a process behind
 * that still works in the workspace of the session. The hub has to know:
 * an exit that was not confirmed is a barrier, and a barrier is not
 * lifted by guessing.
 *
 * An adapter that starts no process at all has nothing to confirm, and
 * says so by leaving the key out.
 */
export const HARNESS_EXIT_CONFIRMED = 'harnessExitConfirmed';

/**
 * True when nothing of the harness is running any more.
 *
 * An adapter that starts a process has to say whether the exit of that
 * process was confirmed. An adapter that starts no process has nothing
 * to confirm, and the answer is yes.
 */
export function harnessExitConfirmed(error: unknown): boolean {
  if (!isStarHelmError(error)) return true;
  return error.details[HARNESS_EXIT_CONFIRMED] !== false;
}

/** One open session of a harness. */
export interface AdapterSession {
  /** The id the harness gave the session. */
  readonly sessionId: string;
  /** Submits one turn and waits for its stop reason. */
  prompt(text: string): Promise<AdapterPromptResult>;
  /** Interrupts the running turn. */
  cancel(): Promise<void>;
  /**
   * Stops the session and the harness process.
   *
   * The answer says whether the exit of the process is confirmed, so the
   * caller can write it down instead of assuming it.
   */
  stop(): Promise<AdapterStopResult>;
}

/** The adapter the hub talks to. */
export interface AgentAdapter {
  /** The id of the adapter. */
  readonly id: string;
  /** The capability declaration, before and after the handshake. */
  capabilities(): AdapterCapabilities;
  /** Starts the harness and opens one session in the given working directory. */
  start(options: AdapterStartOptions): Promise<AdapterSession>;
}
