/**
 * The routes and the navigation of the hub.
 *
 * The hub has one place where the things that wait are shown: the todo
 * centre. The pages that came before it - the centre of the permissions and
 * the centre of the reminders - lead to it instead of showing the same
 * things a second time, so a request that waits is only in one interface.
 */

/** One entry of the navigation. */
export interface HubNavItem {
  /** The route the entry leads to. */
  readonly path: string;
  /** The name of the entry, in the words of the person. */
  readonly label: string;
  /** True when the entry only matches the path itself. */
  readonly end?: boolean;
}

/** The route of the todo centre. */
export const TODO_ROUTE = '/todos';

/** The route of the agent workflow canvas. */
export const WORKFLOW_ROUTE = '/workflows';

/**
 * The navigation of the hub.
 *
 * The todo centre is one entry among the others: the person walks into it
 * the way they walk into the wall of the sessions.
 */
export const NAV_ITEMS: readonly HubNavItem[] = [
  { path: '/', label: '新建会话', end: true },
  { path: WORKFLOW_ROUTE, label: 'Agent 工作流' },
  { path: TODO_ROUTE, label: '待办中心' },
  { path: '/usage', label: '额度与用量' },
];

/**
 * The routes that used to show the things that wait.
 *
 * They lead to the todo centre now. A link that was given out before keeps
 * working, and the things that wait are still only in one place.
 */
export const LEGACY_TODO_ROUTES: readonly string[] = ['/permissions', '/reminders'];

/**
 * The route a path leads to, when it used to show the things that wait.
 *
 * A path that is not one of the old ones leads nowhere: the hub does not
 * guess where a person wanted to go.
 */
export function todoRedirect(path: string): string | null {
  return LEGACY_TODO_ROUTES.includes(path) ? TODO_ROUTE : null;
}

/** True when the path is the todo centre itself. */
export function isTodoRoute(path: string): boolean {
  return path === TODO_ROUTE;
}
