/**
 * The mapping of the permission requests of the hub onto the entries of the
 * permission centre (#95).
 *
 * The module is free of react and of the browser on purpose: the mapping is
 * the part of the ui that can be checked without a browser, and the tests of
 * the hub run it in node.
 *
 * The content of a request comes from the hub as it was written down: the
 * front end does not put the pieces of a request together itself. The hub
 * read the body of the event once, so the centre of the permissions and the
 * event stream of the detail page show the same facts.
 */

/** One choice the agent offered for its request. */
export interface PermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
}

/** What the hub answered to the request. */
export interface PermissionDecision {
  readonly outcome: string;
  readonly optionId: string;
  readonly kind: string;
  readonly reason: string;
}

/** One permission request, as the hub hands it out. */
export interface PermissionRequest {
  readonly toolCallId: string;
  readonly toolTitle: string;
  readonly toolKind: string;
  readonly toolStatus: string;
  readonly detail: string;
  readonly options: readonly PermissionOption[];
  readonly decision: PermissionDecision;
}

/** One request of the list, with the session it belongs to. */
export interface PermissionRequestEntry {
  readonly seq: number;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly harness: string | null;
  readonly kind: string;
  readonly createdAt: string;
  readonly request: PermissionRequest;
}

/** One entry of the centre, as it is rendered. */
export interface PermissionEntry {
  /** The key of the entry: the session and the number of the event. */
  readonly key: string;
  /** The session the request belongs to. */
  readonly sessionId: string;
  /** The title of that session. */
  readonly sessionTitle: string;
  /** The harness of that session. */
  readonly harness: string | null;
  /** When the request was made. */
  readonly at: string;
  /** The tool the request is about, in the words of the agent. */
  readonly tool: string;
  /** What the request is about: the command, the path. */
  readonly detail: string;
  /** The choices the agent offered. */
  readonly options: readonly PermissionOption[];
  /** What the hub answered, in words. */
  readonly decision: string;
  /** The kind of the decision: what may be filtered by. */
  readonly decisionKind: string;
}

/**
 * The decisions the hub may have made, in the words of the person in front
 * of the screen.
 *
 * The names of the options are the ones of the agent and are not
 * translated; the decision of the hub is the hub's own, so it is.
 */
const DECISION_TEXT: Readonly<Record<string, string>> = {
  selected_once: '中枢已按一次性放行。',
  selected_always: '中枢已按持久授权放行。',
  cancelled: '中枢没有放行这次请求。',
  pending: '中枢还没有回答这次请求。',
};

/**
 * The kind of a decision, as it may be filtered by.
 *
 * The kind says what the hub did, not how the agent named its options: a
 * filter on the decision of the hub has to mean the same thing whatever the
 * agent called its choices.
 */
export function decisionKind(decision: PermissionDecision): string {
  if (decision.outcome === 'selected') {
    return decision.kind === 'allow_always' ? 'selected_always' : 'selected_once';
  }
  if (decision.outcome === 'cancelled') return 'cancelled';
  return 'pending';
}

/** The decision of the hub, in words. */
export function decisionText(decision: PermissionDecision): string {
  const kind = decisionKind(decision);
  const text = DECISION_TEXT[kind] ?? '中枢还没有回答这次请求。';
  if (kind === 'cancelled' && decision.reason !== '') {
    return '中枢没有放行这次请求（' + decision.reason + '）。';
  }
  return text;
}

/** The name of the tool the request is about. */
export function toolTitle(request: PermissionRequest): string {
  if (request.toolTitle !== '') return request.toolTitle;
  if (request.toolKind !== '') return request.toolKind;
  return '未命名的工具';
}

/**
 * The choices of the agent, in one line.
 *
 * The names are the ones of the agent; the kinds are kept, because a
 * one-time allowance and a lasting one are different things.
 */
export function optionsText(options: readonly PermissionOption[]): string {
  return options
    .map((option) => {
      const name = option.name !== '' ? option.name : option.optionId;
      if (name === '') return '';
      return option.kind === '' ? name : name + '（' + option.kind + '）';
    })
    .filter((entry) => entry !== '')
    .join('、');
}

/**
 * Maps one request of the list onto the entry of the centre.
 *
 * The key is the session and the number of the event: a request belongs to
 * one session and has one number there, so the key is unique and a request
 * is never shown twice.
 */
export function toPermissionEntry(entry: PermissionRequestEntry): PermissionEntry {
  return {
    key: entry.sessionId + '#' + String(entry.seq),
    sessionId: entry.sessionId,
    sessionTitle: entry.sessionTitle,
    harness: entry.harness,
    at: entry.createdAt,
    tool: toolTitle(entry.request),
    detail: entry.request.detail,
    options: entry.request.options,
    decision: decisionText(entry.request.decision),
    decisionKind: decisionKind(entry.request.decision),
  };
}

/**
 * Filters the requests of the list.
 *
 * An empty filter keeps everything: a filter that is not chosen is not a
 * filter that hides anything.
 */
export function filterPermissionEntries(
  entries: readonly PermissionEntry[],
  filter: { readonly sessionId?: string; readonly decision?: string },
): PermissionEntry[] {
  return entries.filter((entry) => {
    if (filter.sessionId !== undefined && filter.sessionId !== '') {
      if (entry.sessionId !== filter.sessionId) return false;
    }
    if (filter.decision !== undefined && filter.decision !== '') {
      if (entry.decisionKind !== filter.decision) return false;
    }
    return true;
  });
}
