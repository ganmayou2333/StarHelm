import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NOTIFICATION_SWITCH_HINT,
  notificationHint,
  notificationPermissionOf,
  planDelivery,
  requestNotificationPermission,
  type NotificationSource,
} from '../web/src/notifications.js';

/**
 * The desktop notification of the reminders (#97).
 *
 * The notification of the desktop is only shown when the browser is
 * allowed to show it, and the browser only allows it after the person said
 * yes. These cases check the three states of the browser: nothing is
 * announced before the permission is given, the page says what to do when
 * the browser refused, and a fact is announced once when the permission is
 * there.
 */

interface Fake {
  readonly browser: NotificationSource;
  /** How often the browser was asked for the permission. */
  readonly asked: () => number;
}

/** A browser that reports one permission and answers one way. */
function fakeBrowser(permission: string, answer?: string): Fake {
  let asked = 0;
  const browser: NotificationSource = {
    Notification: {
      permission,
      requestPermission: async () => {
        asked += 1;
        return answer ?? permission;
      },
    },
  };
  return { browser, asked: () => asked };
}

/** A browser that refuses to answer at all. */
function silentBrowser(permission: string): NotificationSource {
  return {
    Notification: {
      permission,
      requestPermission: async () => {
        throw new Error('the browser does not answer');
      },
    },
  };
}

function candidate(key = 'finished:s1#3'): { readonly key: string } {
  return { key };
}

const empty = new Set<string>();

test('a browser that does not know notifications has none', () => {
  assert.equal(notificationPermissionOf({}), 'unsupported');
  const hint = notificationHint('unsupported');
  assert.equal(hint.canNotify, false, 'nothing is shown on the desktop');
  assert.equal(hint.canAsk, false, 'there is nothing to ask for');
  assert.match(hint.body, /列表/, 'the page says where the facts are still shown');
});

test('the permission of the browser is read as it is', () => {
  assert.equal(notificationPermissionOf(fakeBrowser('default').browser), 'default');
  assert.equal(notificationPermissionOf(fakeBrowser('denied').browser), 'denied');
  assert.equal(notificationPermissionOf(fakeBrowser('granted').browser), 'granted');
  assert.equal(
    notificationPermissionOf(fakeBrowser('something-new').browser),
    'default',
    'a permission the hub does not know is a permission that was not given yet',
  );
});

test('nothing is announced before the person gave the permission', () => {
  const plan = planDelivery([candidate()], { notified: empty, carded: empty }, 'default');
  assert.equal(plan.notify.length, 0, 'no desktop notification without the permission');
  assert.equal(plan.card.length, 1, 'the card in the page shows the fact');
});

test('the same fact is not shown as a card twice', () => {
  const first = planDelivery([candidate()], { notified: empty, carded: empty }, 'default');
  assert.equal(first.card.length, 1);
  const second = planDelivery(
    [candidate()],
    { notified: empty, carded: new Set(['finished:s1#3']) },
    'default',
  );
  assert.equal(second.card.length, 0, 'the card is shown once');
  assert.equal(second.notify.length, 0);
});

test('a fact that was not announced stays waiting', () => {
  const plan = planDelivery([candidate()], { notified: empty, carded: empty }, 'default');
  assert.equal(plan.notify.length, 0);
  const later = planDelivery(
    [candidate()],
    { notified: empty, carded: new Set(['finished:s1#3']) },
    'granted',
  );
  assert.equal(later.notify.length, 1, 'the fact is announced once the permission is there');
});

test('a browser that refused asks the person to open the site settings', () => {
  const hint = notificationHint('denied');
  assert.equal(hint.canNotify, false);
  assert.equal(hint.canAsk, false, 'the browser does not answer a second time');
  assert.match(hint.title, /拒绝/);
  assert.match(hint.body, /站点设置/, 'the page says where the permission is given back');
});

test('the page offers to ask the browser while the permission may still be given', () => {
  const hint = notificationHint('default');
  assert.equal(hint.canNotify, false);
  assert.equal(hint.canAsk, true, 'the browser still answers a click of the person');
  assert.match(hint.title, /桌面通知/);
});

test('a browser that shows the notifications is not troubled with a hint', () => {
  const hint = notificationHint('granted');
  assert.equal(hint.canNotify, true);
  assert.equal(hint.canAsk, false);
});

test('a fact is announced once when the browser shows the notifications', () => {
  const first = planDelivery([candidate()], { notified: empty, carded: empty }, 'granted');
  assert.equal(first.notify.length, 1, 'the notification is shown');
  const second = planDelivery(
    [candidate()],
    { notified: new Set(['finished:s1#3']), carded: new Set(['finished:s1#3']) },
    'granted',
  );
  assert.equal(second.notify.length, 0, 'the same fact is never announced twice');
  assert.equal(second.card.length, 0);
});

test('the person asks the browser for the permission', async () => {
  const fake = fakeBrowser('default', 'granted');
  const answer = await requestNotificationPermission(fake.browser);
  assert.equal(answer, 'granted', 'the browser answered');
  assert.equal(fake.asked(), 1, 'the browser was asked once');
});

test('a browser that does not answer keeps the permission it has', async () => {
  const answer = await requestNotificationPermission(silentBrowser('default'));
  assert.equal(answer, 'default', 'the permission did not change');
});

test('the two switches are told apart', () => {
  assert.match(NOTIFICATION_SWITCH_HINT, /总开关/, 'the switch of the hub is named');
  assert.match(NOTIFICATION_SWITCH_HINT, /通知权限/, 'the permission of the browser is named');
});
