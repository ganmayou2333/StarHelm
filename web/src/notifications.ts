/**
 * The desktop notifications of the hub (#97).
 *
 * A desktop notification is only shown when the browser is allowed to show
 * it, and the browser only allows it after the person said yes. The hub
 * cannot ask for that permission by itself: the browser wants a click of
 * the person.
 *
 * This module holds the two rules that decide what happens:
 *
 * - the permission of the browser is read, never assumed. A browser that
 *   does not know notifications at all is a browser without them, not a
 *   browser that may show them;
 * - a fact is announced once. When the desktop notification was shown, the
 *   hub is told about it, so the same fact is never announced twice. When
 *   it could not be shown, the fact stays waiting in the hub: the person
 *   may still allow the notifications later, and then the fact is
 *   announced then.
 */

/** What the browser says about the notifications of the page. */
export type NotificationPermission = 'granted' | 'denied' | 'default' | 'unsupported';

/** The part of the browser this module needs. */
export interface NotificationSource {
  readonly Notification?: {
    readonly permission: string;
    requestPermission?(): Promise<string>;
  };
}

/** One thing that can be announced. */
export interface DeliveryCandidate {
  /** The key of the fact: the fact it comes from, and nothing else. */
  readonly key: string;
}

/** The state the announcements of the reminders are in. */
export interface DeliveryState {
  /** The facts that were announced on the desktop already. */
  readonly notified: ReadonlySet<string>;
  /** The facts that were shown as a card in the page already. */
  readonly carded: ReadonlySet<string>;
}

/** What to show now. */
export interface DeliveryPlan<T> {
  /** The reminders to show as a desktop notification. */
  readonly notify: readonly T[];
  /** The reminders to show as a card in the corner of the page. */
  readonly card: readonly T[];
}

/**
 * How the two switches of a reminder belong together.
 *
 * The switch of the hub says whether the hub raises a reminder at all, and
 * the permission of the browser says whether the desktop shows it. Both
 * have to be on for a desktop notification to appear, and a person who
 * sees only one of them off has to be told which one it is.
 */
export const NOTIFICATION_SWITCH_HINT =
  '中枢的总开关管「要不要发提醒」，浏览器的通知权限管「要不要弹到桌面」；两个都开着，才会有桌面通知。';

/** What the page tells the person about the notifications. */
export interface NotificationHint {
  /** The permission the browser reports. */
  readonly permission: NotificationPermission;
  /** True when the desktop shows a notification right now. */
  readonly canNotify: boolean;
  /** True when the person can still ask the browser for the permission. */
  readonly canAsk: boolean;
  /** The headline of the hint. */
  readonly title: string;
  /** The body of the hint. */
  readonly body: string;
}

/**
 * The permission of the browser, as it is.
 *
 * A browser that does not know notifications at all is a browser without
 * them: the permission is 'unsupported', not 'granted'. A permission the
 * browser names in a way this module does not know is the permission of a
 * browser that did not say yes yet.
 */
export function notificationPermissionOf(source: NotificationSource): NotificationPermission {
  const api = source.Notification;
  if (api === undefined || api === null) return 'unsupported';
  const permission = api.permission;
  if (permission === 'granted' || permission === 'denied' || permission === 'default') {
    return permission;
  }
  return 'default';
}

/**
 * What the page tells the person about the notifications.
 *
 * The three states of the browser are told apart: the permission may still
 * be asked for, the browser has refused it, or the notifications are on.
 * A browser that may show them is not troubled with a hint.
 */
export function notificationHint(permission: NotificationPermission): NotificationHint {
  switch (permission) {
    case 'granted':
      return {
        permission,
        canNotify: true,
        canAsk: false,
        title: '桌面通知已开启',
        body: '会话跑完、失败或者退出没有确认时，通知会弹到桌面上。',
      };
    case 'denied':
      return {
        permission,
        canNotify: false,
        canAsk: false,
        title: '浏览器拒绝了桌面通知',
        body: '在这个页面的站点设置里把「通知」放开，再刷新这一页，桌面通知就会回来。',
      };
    case 'unsupported':
      return {
        permission,
        canNotify: false,
        canAsk: false,
        title: '这个浏览器没有桌面通知',
        body: '待办中心的列表与页面里的卡片照样会告诉你等着你的事。',
      };
    default:
      return {
        permission: 'default',
        canNotify: false,
        canAsk: true,
        title: '还没开启桌面通知',
        body: '点下面的按钮向浏览器要一次通知权限；浏览器会问一次，允许之后提醒才会弹到桌面上。',
      };
  }
}

/**
 * Asks the browser for the permission of the notifications.
 *
 * The browser only answers a request that came from a click of the
 * person, so this is called from a click and nowhere else. A browser that
 * refuses to answer keeps the permission it has.
 */
export async function requestNotificationPermission(
  source: NotificationSource,
): Promise<NotificationPermission> {
  const api = source.Notification;
  if (api === undefined || api === null) return 'unsupported';
  if (typeof api.requestPermission !== 'function') {
    return notificationPermissionOf(source);
  }
  try {
    const answer = await api.requestPermission();
    return notificationPermissionOf({
      Notification: {
        permission: answer,
        requestPermission: api.requestPermission.bind(api),
      },
    });
  } catch {
    return notificationPermissionOf(source);
  }
}

/**
 * What to announce now.
 *
 * A fact that was announced on the desktop is never announced again, not
 * in this tab and not in another one: the hub is told about it as soon as
 * the notification was shown. A fact that could not be announced stays
 * waiting in the hub, so the person may still allow the notifications
 * later and the fact is announced then. The card in the corner of the page
 * is the way to the fact in the meantime, and it is shown once.
 */
export function planDelivery<T extends DeliveryCandidate>(
  candidates: readonly T[],
  state: DeliveryState,
  permission: NotificationPermission,
): DeliveryPlan<T> {
  const notify: T[] = [];
  const card: T[] = [];
  for (const candidate of candidates) {
    if (state.notified.has(candidate.key)) continue;
    if (permission === 'granted') notify.push(candidate);
    if (!state.carded.has(candidate.key)) card.push(candidate);
  }
  return { notify, card };
}
