/**
 * The permission requests of the sessions, read the way the bridge gave them
 * (#95).
 *
 * A permission request is not a row of its own: it is the
 * `permission.requested` event of a session, and the body of that event is
 * what the bridge sent plus the decision the hub made. The module reads that
 * body once, so the centre of the permissions and the event stream of the
 * detail page talk about the same facts.
 *
 * The body is read as it was written down. The masking of the hub happened
 * when the event was written, so what is read here is already masked: the
 * centre of the permissions cannot show more than the detail page shows.
 */

/** One choice the agent offered for its request. */
export interface PermissionOptionView {
  /** The id of the option. */
  readonly optionId: string;
  /** The name of the option, in the words of the agent. */
  readonly name: string;
  /** The kind of the option: `allow_once`, `allow_always`, `reject_once`. */
  readonly kind: string;
}

/** What the hub answered to the request. */
export interface PermissionDecisionView {
  /** The outcome that went back to the harness. */
  readonly outcome: string;
  /** The option that was picked, when one was picked. */
  readonly optionId: string;
  /** The kind of the option that was picked. */
  readonly kind: string;
  /** Why the request was refused, when it was refused. */
  readonly reason: string;
}

/**
 * One permission request, as the centre of the permissions shows it.
 *
 * Every field is read out of the body of the event. A field the bridge did
 * not send stays empty: the centre never makes up a fact about a request.
 */
export interface PermissionRequestView {
  /** The id of the tool call the request is about. */
  readonly toolCallId: string;
  /** The title of the tool call, in the words of the agent. */
  readonly toolTitle: string;
  /** The kind of the tool call, when the agent named one. */
  readonly toolKind: string;
  /** The state of the tool call, when the agent named one. */
  readonly toolStatus: string;
  /**
   * What the request is about: the command, the path, whatever the bridge
   * gave with the tool call.
   */
  readonly detail: string;
  /** The choices the agent offered. */
  readonly options: readonly PermissionOptionView[];
  /** What the hub answered. */
  readonly decision: PermissionDecisionView;
}

/** How much of the detail of a request is kept. */
const DETAIL_LIMIT = 400;

/**
 * Reads one permission request out of the body of its event.
 *
 * A body that is not an object carries no fields to read: the empty request
 * is what such a body means here. It is shown as it is - a request without
 * a tool call is still a request that happened.
 */
export function permissionRequestView(payload: unknown): PermissionRequestView {
  const body = asRecord(payload);
  const toolCall = asRecord(body.toolCall);
  return {
    toolCallId: textOf(toolCall.toolCallId),
    toolTitle: textOf(toolCall.title),
    toolKind: textOf(toolCall.kind),
    toolStatus: textOf(toolCall.status),
    detail: requestDetail(toolCall),
    options: permissionOptions(body.options),
    decision: permissionDecision(body.decision),
  };
}

/**
 * The choices the agent offered.
 *
 * The names are the ones of the agent: they are what the agent would call
 * its own choices, so they are not translated here.
 */
export function permissionOptions(raw: unknown): PermissionOptionView[] {
  if (!Array.isArray(raw)) return [];
  const options: PermissionOptionView[] = [];
  for (const entry of raw) {
    const option = asRecord(entry);
    options.push({
      optionId: textOf(option.optionId),
      name: textOf(option.name),
      kind: textOf(option.kind),
    });
  }
  return options;
}

/**
 * What the hub answered to the request.
 *
 * A request without a decision is a request nobody answered yet: the empty
 * decision says so instead of pretending the hub refused it.
 */
export function permissionDecision(raw: unknown): PermissionDecisionView {
  const decision = asRecord(raw);
  return {
    outcome: textOf(decision.outcome),
    optionId: textOf(decision.optionId),
    kind: textOf(decision.kind),
    reason: textOf(decision.reason),
  };
}

/**
 * What the request is about: the command, the path, whatever the bridge
 * gave with the tool call.
 *
 * The bridge is free to say more than the hub knows about: the detail is
 * what it sent, kept as it was and cut short when it is endless.
 */
function requestDetail(toolCall: Record<string, unknown>): string {
  const parts: string[] = [];
  const input = toolCall.rawInput;
  if (typeof input === 'string' && input.trim() !== '') {
    parts.push(input.trim());
  } else if (input !== undefined && input !== null) {
    const text = compactJson(input);
    if (text !== '') parts.push(text);
  }
  const locations = toolCall.locations;
  if (Array.isArray(locations)) {
    const paths = locations
      .map((location) => textOf(asRecord(location).path))
      .filter((path) => path !== '');
    if (paths.length > 0) parts.push(paths.join('、'));
  }
  const detail = parts.join(' · ');
  return detail.length > DETAIL_LIMIT ? detail.slice(0, DETAIL_LIMIT) + '…' : detail;
}

/** A body as an object; a body that is not an object carries no fields. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A value as text, or an empty string. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A value as one line of text. */
function compactJson(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
