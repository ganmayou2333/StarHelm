import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decisionKind,
  decisionText,
  filterPermissionEntries,
  optionsText,
  toPermissionEntry,
  type PermissionRequestEntry,
} from '../web/src/permission-requests.js';
import { toStreamItem } from '../web/src/session-events.js';

/**
 * The mapping of the permission requests onto the centre (#95).
 *
 * The mapping is the part of the ui that decides what a person in front of
 * the screen reads. It is checked here without a browser, because the
 * browser is not always there.
 */

function entry(
  overrides: Partial<PermissionRequestEntry> = {},
): PermissionRequestEntry {
  return {
    seq: 1,
    sessionId: 's1',
    sessionTitle: 'first session',
    harness: 'claude-code',
    kind: 'permission.requested',
    createdAt: '2026-12-12T10:00:00.000Z',
    request: {
      toolCallId: 'call-1',
      toolTitle: 'write the file',
      toolKind: 'execute',
      toolStatus: '',
      detail: '',
      options: [],
      decision: { outcome: '', optionId: '', kind: '', reason: '' },
    },
    ...overrides,
  };
}

test('a request is mapped onto the entry of the centre', () => {
  const mapped = toPermissionEntry(
    entry({
      request: {
        toolCallId: 'call-1',
        toolTitle: 'write the file',
        toolKind: 'execute',
        toolStatus: '',
        detail: 'notes.txt',
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        decision: { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once', reason: '' },
      },
    }),
  );
  assert.equal(mapped.key, 's1#1');
  assert.equal(mapped.sessionTitle, 'first session');
  assert.equal(mapped.tool, 'write the file');
  assert.equal(mapped.detail, 'notes.txt');
  assert.match(mapped.decision, /一次性放行/);
  assert.equal(mapped.decisionKind, 'selected_once');
});

test('the decision of the hub is told in words', () => {
  assert.equal(
    decisionText({ outcome: 'selected', optionId: 'a', kind: 'allow_once', reason: '' }),
    '中枢已按一次性放行。',
  );
  assert.equal(
    decisionText({ outcome: 'selected', optionId: 'b', kind: 'allow_always', reason: '' }),
    '中枢已按持久授权放行。',
  );
  assert.equal(
    decisionText({ outcome: 'cancelled', optionId: '', kind: '', reason: '' }),
    '中枢没有放行这次请求。',
  );
  assert.match(
    decisionText({
      outcome: 'cancelled',
      optionId: '',
      kind: '',
      reason: 'the host does not grant a lasting permission',
    }),
    /没有放行/,
  );
  assert.equal(
    decisionText({ outcome: '', optionId: '', kind: '', reason: '' }),
    '中枢还没有回答这次请求。',
  );
});

test('the kind of a decision says what the hub did', () => {
  assert.equal(
    decisionKind({ outcome: 'selected', optionId: 'a', kind: 'allow_once', reason: '' }),
    'selected_once',
  );
  assert.equal(
    decisionKind({ outcome: 'selected', optionId: 'b', kind: 'allow_always', reason: '' }),
    'selected_always',
  );
  assert.equal(
    decisionKind({ outcome: 'cancelled', optionId: '', kind: '', reason: '' }),
    'cancelled',
  );
  assert.equal(decisionKind({ outcome: '', optionId: '', kind: '', reason: '' }), 'pending');
});

test('the choices of the agent keep their names and kinds', () => {
  const text = optionsText([
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ]);
  assert.match(text, /Allow once/);
  assert.match(text, /allow_once/);
  assert.match(text, /Reject/);
});

test('the list may be filtered by session and by decision', () => {
  const entries = [
    toPermissionEntry(entry({ sessionId: 's1', seq: 1 })),
    toPermissionEntry(entry({ sessionId: 's2', seq: 1 })),
    toPermissionEntry(
      entry({
        sessionId: 's2',
        seq: 2,
        request: {
          toolCallId: 'call-2',
          toolTitle: 'run the command',
          toolKind: 'execute',
          toolStatus: '',
          detail: '',
          options: [],
          decision: { outcome: 'cancelled', optionId: '', kind: '', reason: 'no' },
        },
      }),
    ),
  ];
  assert.equal(filterPermissionEntries(entries, {}).length, 3, 'no filter keeps everything');
  assert.equal(filterPermissionEntries(entries, { sessionId: 's2' }).length, 2);
  assert.equal(filterPermissionEntries(entries, { decision: 'cancelled' }).length, 1);
  assert.equal(
    filterPermissionEntries(entries, { sessionId: 's2', decision: 'cancelled' }).length,
    1,
  );
  assert.equal(
    filterPermissionEntries(entries, { sessionId: 's1', decision: 'cancelled' }).length,
    0,
  );
});

test('the centre and the event stream of the detail page read the same request', () => {
  const payload = {
    sessionId: 'agent-1',
    toolCall: { toolCallId: 'call-1', title: 'write the file' },
    options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    decision: { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
  };
  const mapped = toPermissionEntry(
    entry({
      request: {
        toolCallId: 'call-1',
        toolTitle: 'write the file',
        toolKind: '',
        toolStatus: '',
        detail: '',
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        decision: { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once', reason: '' },
      },
    }),
  );
  const stream = toStreamItem({
    seq: 1,
    sessionId: 's1',
    kind: 'permission.requested',
    payload,
    createdAt: '2026-12-12T10:00:00.000Z',
  });

  assert.match(stream.text, /write the file/, 'the stream names the tool');
  assert.match(stream.text, /Allow once/, 'the stream names the choices');
  assert.match(stream.text, /一次性放行/, 'the stream names the decision');
  assert.equal(mapped.tool, 'write the file', 'the centre names the same tool');
  assert.match(mapped.decision, /一次性放行/, 'the centre names the same decision');
  assert.equal(optionsText(mapped.options), 'Allow once（allow_once）');
});
