import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canSwitchWorkspace,
  workspaceFormValues,
} from '../web/src/workspace-form.js';
import {
  describeBlockerSession,
  describeExitConfirmation,
  describeExitMode,
  describeReason,
  describeUnconfirmedExit,
  exitDetail,
  isAliveStatus,
  mergeStreamItems,
  parseEventRow,
  statusAfterEvent,
  statusText,
  toStreamItem,
  type SessionEvent,
} from '../web/src/session-events.js';

/**
 * The mapping of the event stream onto the entries of the session detail
 * page (M1-5).
 *
 * The mapping is the part of the ui that decides what a person in front of
 * the screen reads. It is checked here without a browser, because the
 * browser is not always there.
 */

function event(kind: string, payload: unknown, seq = 1): SessionEvent {
  return {
    seq,
    sessionId: 's1',
    kind,
    payload,
    createdAt: '2026-12-12T10:00:00.000Z',
  };
}

test('a message of the harness becomes an entry of the stream', () => {
  const item = toStreamItem(
    event('session.update', {
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '我来看一下这个文件' },
      },
    }),
  );
  assert.equal(item.kind, 'agent-message');
  assert.equal(item.text, '我来看一下这个文件');
  assert.equal(item.raw, false);
});

test('a message of the person becomes an entry of the stream', () => {
  const item = toStreamItem(
    event('session.update', { message: { role: 'user', text: '改一下这个文件' } }),
  );
  assert.equal(item.kind, 'user-message');
  assert.equal(item.text, '改一下这个文件');
});

test('a tool call shows its title and its state', () => {
  const item = toStreamItem(
    event('session.update', {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: '写文件',
        status: 'pending',
      },
    }),
  );
  assert.equal(item.kind, 'tool-call');
  assert.equal(item.title, '写文件');
  assert.equal(item.status, 'pending');
  assert.equal(item.toolCallId, 'call-1');
});

test('the update of a tool call joins the call it belongs to', () => {
  const items = mergeStreamItems([
    toStreamItem(
      event('session.update', {
        update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: '写文件', status: 'pending' },
      }, 1),
    ),
    toStreamItem(
      event('session.update', {
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' },
      }, 2),
    ),
  ]);
  assert.equal(items.length, 1, 'one tool call is one entry');
  assert.equal(items[0]!.status, 'completed');
  assert.equal(items[0]!.title, '写文件');
});

test('the pieces of a message become one entry', () => {
  const items = mergeStreamItems([
    toStreamItem(
      event('session.update', {
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段' } },
      }, 1),
    ),
    toStreamItem(
      event('session.update', {
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二段' } },
      }, 2),
    ),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.text, '第一段第二段');
});

test('a permission request shows the tool and the choices', () => {
  const item = toStreamItem(
    event('permission.requested', {
      sessionId: 'agent-1',
      toolCall: { toolCallId: 'call-1', title: '写文件' },
      options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }],
    }),
  );
  assert.equal(item.kind, 'permission');
  assert.match(item.text, /写文件/);
  assert.match(item.text, /允许一次/);
});

test('the exit of a session shows its reason code', () => {
  const item = toStreamItem(event('session.exited', { reason: 'stopped', code: 'STOPPED' }));
  assert.equal(item.kind, 'exit');
  assert.equal(item.code, 'STOPPED');
  assert.equal(item.text, describeReason('STOPPED'));
  assert.match(item.text, /停止/);
});

test('a failure shows its reason code', () => {
  const item = toStreamItem(event('error', { code: 'AUTH_REQUIRED', message: '没有身份' }));
  assert.equal(item.kind, 'error');
  assert.equal(item.code, 'AUTH_REQUIRED');
  assert.equal(item.text, '没有身份');
});

test('an event the hub does not know is kept', () => {
  const item = toStreamItem(event('raw', { rawKind: 'plan/whatever', data: { n: 1 } }));
  assert.equal(item.kind, 'raw');
  assert.equal(item.raw, true);
  assert.equal(item.title, 'plan/whatever');
});

test('a row of the http replay is read into the shape of an event', () => {
  const parsed = parseEventRow({
    seq: 3,
    session_id: 's1',
    kind: 'session.update',
    payload: JSON.stringify({ status: 'running' }),
    created_at: '2026-12-12T10:00:00.000Z',
  });
  assert.equal(parsed.seq, 3);
  assert.equal(parsed.sessionId, 's1');
  assert.equal(parsed.kind, 'session.update');
  assert.deepEqual(parsed.payload, { status: 'running' });
  assert.equal(parsed.createdAt, '2026-12-12T10:00:00.000Z');
});

test('the state of a session is read out of the stream', () => {
  assert.equal(statusAfterEvent(event('session.update', { status: 'running' })), 'running');
  assert.equal(statusAfterEvent(event('session.exited', { reason: 'stopped' })), 'stopped');
  assert.equal(statusAfterEvent(event('session.exited', { reason: 'failed' })), 'failed');
  assert.equal(statusAfterEvent(event('session.exited', { reason: 'exited' })), 'exited');
  assert.equal(statusAfterEvent(event('turn.finished', { stopReason: 'end_turn' })), null);
});

test('a session that runs can be stopped', () => {
  assert.equal(isAliveStatus('running'), true);
  assert.equal(isAliveStatus('waiting_approval'), true);
  assert.equal(isAliveStatus('stopped'), false);
  assert.equal(isAliveStatus('exited'), false);
  assert.equal(isAliveStatus(undefined), false);
});

test('the state of a session is shown in words', () => {
  assert.equal(statusText('running'), '运行中');
  assert.equal(statusText('waiting_approval'), '等待权限确认');
  assert.equal(statusText('failed'), '失败');
  assert.equal(statusText('something-new'), 'something-new');
});

test('a normal stop and a termination are told apart', () => {
  const normal = toStreamItem(
    event('session.exited', {
      reason: 'stopped',
      code: 'STOPPED',
      exit: {
        mode: 'graceful',
        initiator: 'user',
        durationMs: 1200,
        processTreeConfirmed: true,
      },
    }),
  );
  assert.equal(normal.title, '会话已停止');
  assert.match(normal.text, /发起方：人/);
  assert.match(normal.text, /耗时 1.2 秒/);
  assert.match(normal.text, /已确认/);

  const enforced = toStreamItem(
    event('session.exited', {
      reason: 'stopped',
      code: 'TERMINATED',
      exit: {
        mode: 'terminated',
        initiator: 'host',
        durationMs: 5000,
        processTreeConfirmed: false,
      },
    }),
  );
  assert.equal(enforced.title, '会话被强制终止');
  assert.match(enforced.text, /发起方：中枢/);
  assert.match(enforced.text, /未确认/);
  assert.equal(enforced.code, 'TERMINATED');
});

test('the way a session ended is told in words', () => {
  assert.equal(describeExitMode('graceful'), '正常停止');
  assert.equal(describeExitMode('terminated'), '超时终止');
  assert.equal(describeExitMode(undefined), '未知');
});

test('the evidence of an exit is one line of facts', () => {
  const detail = exitDetail({
    mode: 'graceful',
    initiator: 'user',
    durationMs: 800,
    processTreeConfirmed: true,
  });
  assert.match(detail, /发起方：人/);
  assert.match(detail, /耗时 0.8 秒/);
  assert.match(detail, /进程退出：已确认/);
  assert.equal(exitDetail({}), '');
});

test('the form of the workspace takes the values of the session, not the values of an empty one', () => {
  const values = workspaceFormValues({
    mode: 'directory',
    path: 'C:\\work\\repo',
    repoPath: null,
  });
  assert.equal(values.mode, 'directory');
  assert.equal(values.directoryPath, 'C:\\work\\repo');
  assert.equal(values.repoPath, '', 'the path of the other mode is not filled in');
});

test('a session without a workspace starts with an empty path', () => {
  const values = workspaceFormValues(null);
  assert.equal(values.mode, 'worktree');
  assert.equal(values.repoPath, '');
  assert.equal(values.directoryPath, '');
});

test('an empty path is not sent to the hub', () => {
  assert.equal(canSwitchWorkspace('directory', '   '), false);
  assert.equal(canSwitchWorkspace('worktree', ''), false);
  assert.equal(canSwitchWorkspace('worktree', 'C:\\repo'), true);
  assert.equal(canSwitchWorkspace('directory', 'C:\\work'), true);
});

test('a crash of the harness is told apart from a stop', () => {
  assert.equal(describeExitMode('crashed'), '崩溃退出');
  assert.equal(describeReason('CRASHED'), '执行代理崩溃了。');
});

test('the exit of the process and the exit of the tree are told apart', () => {
  assert.equal(describeExitConfirmation('harness-process-tree', true), '已确认（进程树）');
  assert.equal(describeExitConfirmation('harness-process', false), '已确认（仅进程）');
  assert.equal(describeExitConfirmation('none', false), '未确认');
});

test('the decision of a permission request is shown', () => {
  const allowed = toStreamItem(
    event('permission.requested', {
      toolCall: { toolCallId: 'call-1', title: '写文件' },
      options: [{ optionId: 'allow-once', name: '允许一次', kind: 'allow_once' }],
      decision: { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
    }),
  );
  assert.match(allowed.text, /一次性放行/);

  const refused = toStreamItem(
    event('permission.requested', {
      toolCall: { toolCallId: 'call-1', title: '写文件' },
      options: [{ optionId: 'always', name: '总是允许', kind: 'allow_always' }],
      decision: { outcome: 'cancelled', reason: 'the harness only offered a lasting permission' },
    }),
  );
  assert.match(refused.text, /没有放行/);
});

test('a delete that does not lift the gate says so', () => {
  assert.equal(describeUnconfirmedExit(null), '');
  assert.equal(describeUnconfirmedExit({ processTreeConfirmed: true }), '');
  assert.equal(describeUnconfirmedExit({ processTreeConfirmed: false, acknowledged: true }), '');
  const warning = describeUnconfirmedExit({ processTreeConfirmed: false, acknowledged: false });
  assert.match(warning, /不会解除/);
  assert.match(warning, /标记为已处理/);
});

test('a blocker whose session is gone says so', () => {
  assert.equal(describeBlockerSession(true), '');
  assert.match(describeBlockerSession(false), /会话已删除/);
});

test('a start that failed is told apart from a stop', () => {
  assert.equal(describeExitMode('failed'), '启动失败');
});

test('the state of a session is not shown as a reason code', () => {
  const item = toStreamItem(event('session.update', { status: 'running' }));

  assert.equal(item.kind, 'status');
  assert.equal(item.code, undefined, 'a state is not a reason code');
  assert.equal(item.text, '运行中');
});
