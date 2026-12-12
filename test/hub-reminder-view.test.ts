import assert from 'node:assert/strict';
import test from 'node:test';
import {
  notificationText,
  reminderKindText,
  reminderSessionTitle,
  remindersToRaise,
  toReminderEntries,
  type ReminderList,
  type ReminderView,
} from '../web/src/reminders.js';

/**
 * The mapping of the reminders onto the centre (#97).
 *
 * The mapping is the part of the ui that decides what a person in front of
 * the screen reads. It is checked here without a browser, because the
 * browser is not always there.
 */

function reminder(overrides: Partial<ReminderView> = {}): ReminderView {
  return {
    key: 'finished:s1#3',
    kind: 'finished',
    sessionId: 's1',
    sessionTitle: 'the first session',
    harness: 'fake-harness',
    reason: '',
    occurredAt: '2026-12-12T10:00:00.000Z',
    title: '会话跑完了',
    body: '「the first session」这一轮跑完了，等你下一步。',
    target: '/sessions/s1',
    targetKind: 'session',
    notifiedAt: null,
    ...overrides,
  };
}

function list(overrides: Partial<ReminderList> = {}): ReminderList {
  return {
    enabled: true,
    pending: [reminder()],
    raised: [],
    ...overrides,
  };
}

test('a reminder is mapped onto the entry of the centre', () => {
  const mapped = toReminderEntries(list()).pending[0];
  assert.ok(mapped);
  assert.equal(mapped.key, 'finished:s1#3');
  assert.equal(mapped.kind, 'finished');
  assert.equal(mapped.sessionTitle, 'the first session');
  assert.equal(mapped.occurredAt, '2026-12-12T10:00:00.000Z');
  assert.equal(mapped.target, '/sessions/s1');
  assert.equal(mapped.targetKind, 'session');
  assert.equal(mapped.raised, false);
});

test('a session without a title is named by its id', () => {
  assert.equal(
    reminderSessionTitle(reminder({ sessionTitle: '', sessionId: 's7' })),
    's7',
  );
  assert.equal(
    reminderSessionTitle(reminder({ sessionTitle: '   ', sessionId: 's7' })),
    's7',
  );
});

test('the kind of a reminder says what waits', () => {
  assert.equal(reminderKindText('finished'), '跑完');
  assert.equal(reminderKindText('failed'), '失败');
  assert.equal(reminderKindText('gate'), '闸门');
});

test('the reminders that wait are raised once and only once', () => {
  const raised = new Set<string>();
  const first = remindersToRaise(list(), raised);
  assert.equal(first.length, 1, 'the reminder waits');
  raised.add(first[0]!.key);
  assert.equal(remindersToRaise(list(), raised).length, 0, 'it does not wait a second time');
});

test('nothing is raised while the reminders are off', () => {
  assert.equal(remindersToRaise(list({ enabled: false }), new Set()).length, 0);
});

test('the text of the notification is the text of the hub', () => {
  const text = notificationText(reminder());
  assert.equal(text.title, '会话跑完了');
  assert.equal(text.body, '「the first session」这一轮跑完了，等你下一步。');
});

test('the raised reminders are told apart from the ones that wait', () => {
  const entries = toReminderEntries(
    list({
      raised: [reminder({ key: 'failed:s2#5', kind: 'failed', notifiedAt: '2026-12-12T11:00:00.000Z' })],
    }),
  );
  assert.equal(entries.pending.length, 1);
  assert.equal(entries.pending[0]?.raised, false);
  assert.equal(entries.raised.length, 1);
  assert.equal(entries.raised[0]?.raised, true);
  assert.equal(entries.raised[0]?.notifiedAt, '2026-12-12T11:00:00.000Z');
});
