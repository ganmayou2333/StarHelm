import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LEGACY_TODO_ROUTES,
  NAV_ITEMS,
  TODO_ROUTE,
  isTodoRoute,
  todoRedirect,
} from '../web/src/routes.js';
import {
  todoCategoryText,
  todoSessionTitle,
  toTodoEntries,
  waitingEntries,
  type TodoList,
  type TodoView,
} from '../web/src/todos.js';

/**
 * The todo centre of the hub (#97).
 *
 * The centre is the one interface where the things that wait are shown.
 * These cases check the mapping of the list onto the three sections, that
 * the same fact never shows up twice, and that the navigation of the hub
 * has one way into the centre: the pages that came before it lead to it
 * instead of showing the same things a second time.
 */

function todo(overrides: Partial<TodoView> = {}): TodoView {
  return {
    key: 'finished:s1#3',
    category: 'input',
    sessionId: 's1',
    sessionTitle: 'the first session',
    harness: 'claude-code',
    reason: 'WAITING_INPUT',
    occurredAt: '2026-12-12T10:00:00.000Z',
    title: '会话跑完了',
    body: '「the first session」这一轮跑完了，等你下一步。',
    target: '/sessions/s1',
    targetKind: 'session',
    waiting: true,
    request: null,
    ...overrides,
  };
}

function list(overrides: Partial<TodoList> = {}): TodoList {
  return {
    enabled: true,
    todos: [todo()],
    ...overrides,
  };
}

test('the three kinds of waiting are in three sections', () => {
  const entries = toTodoEntries(
    list({
      todos: [
        todo({ key: 'finished:s1#3', category: 'input' }),
        todo({ key: 'approval:s2#1', category: 'approval', sessionId: 's2' }),
        todo({ key: 'failed:s3#2', category: 'failure', sessionId: 's3' }),
      ],
    }),
  );
  assert.equal(entries.input.length, 1);
  assert.equal(entries.approval.length, 1);
  assert.equal(entries.failure.length, 1);
  assert.equal(entries.input[0]?.sessionId, 's1');
  assert.equal(entries.approval[0]?.sessionId, 's2');
  assert.equal(entries.failure[0]?.sessionId, 's3');
});

test('the same thing is in one section only', () => {
  const entries = toTodoEntries(
    list({
      todos: [
        todo({ key: 'finished:s1#3' }),
        todo({ key: 'finished:s1#3' }),
      ],
    }),
  );
  assert.equal(entries.input.length, 1, 'the same fact is shown once');
  assert.equal(entries.approval.length, 0);
  assert.equal(entries.failure.length, 0);
});

test('the name of the kind says what waits', () => {
  assert.equal(todoCategoryText('input'), '等待输入');
  assert.equal(todoCategoryText('approval'), '等待批准');
  assert.equal(todoCategoryText('failure'), '失败或退出未确认');
});

test('a session without a title is named by its id', () => {
  assert.equal(todoSessionTitle(todo({ sessionTitle: '', sessionId: 's7' })), 's7');
  assert.equal(todoSessionTitle(todo({ sessionTitle: '   ', sessionId: 's7' })), 's7');
  assert.equal(todoSessionTitle(todo({ sessionTitle: 'the session' })), 'the session');
});

test('the entries that wait are told apart from the ones that were answered', () => {
  const entries = toTodoEntries(
    list({
      todos: [
        todo({ key: 'approval:s1#1', category: 'approval', waiting: true }),
        todo({
          key: 'approval:s2#1',
          category: 'approval',
          sessionId: 's2',
          waiting: false,
        }),
      ],
    }),
  );
  const waiting = waitingEntries(entries.approval);
  assert.equal(waiting.length, 1, 'only the request nobody answered waits');
  assert.equal(waiting[0]?.sessionId, 's1');
});

test('the centre is the one way into the things that wait', () => {
  const todoEntries = NAV_ITEMS.filter((item) => isTodoRoute(item.path));
  assert.equal(todoEntries.length, 1, 'the navigation has one way into the centre');
  assert.equal(todoEntries[0]?.path, TODO_ROUTE);
  assert.ok(
    NAV_ITEMS.some((item) => item.path === '/usage'),
    'the other pages of the hub are still there',
  );
});

test('the pages that came before the centre lead to it', () => {
  assert.deepEqual([...LEGACY_TODO_ROUTES], ['/permissions', '/reminders']);
  for (const path of LEGACY_TODO_ROUTES) {
    assert.equal(todoRedirect(path), TODO_ROUTE, 'the old page leads to the centre');
  }
  assert.equal(todoRedirect('/usage'), null, 'another page leads nowhere else');
});
