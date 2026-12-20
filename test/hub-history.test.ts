import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalPath } from '../src/git.js';
import {
  HubAuth,
  HubStore,
  buildHistoryReport,
  createHubServer,
  readHistoryConversation,
  type HistoryConversationDetail,
  type HistoryReport,
} from '../src/hub/index.js';
import { createGitRepository, git } from './helpers.js';

/**
 * The read-only history reader (#120).
 *
 * The cases build Hub sessions and Claude Code transcripts for the same
 * repository, a linked worktree and another repository, and check that only
 * the readable same-repository conversations are listed, that the message
 * bodies are read only when a conversation is selected, that every message
 * can be located in its source, and that the source files stay unchanged.
 */

interface Fixture {
  readonly home: string;
  readonly claudeConfigDir: string;
  readonly repoA: ReturnType<typeof createGitRepository>;
  readonly repoB: ReturnType<typeof createGitRepository>;
  readonly worktreeA: string;
  readonly nonGitDir: string;
  readonly url: string;
  readonly token: string;
  readonly store: HubStore;
}

async function setup(t: TestContext): Promise<Fixture> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-history-'));
  const claudeConfigDir = path.join(home, 'claude');
  mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
  const repoA = createGitRepository(t);
  const repoB = createGitRepository(t);
  const worktreeA = path.join(home, 'worktree-a');
  git(repoA.repoPath, ['worktree', 'add', '-q', '-b', 'history-wt', worktreeA]);
  const nonGitDir = path.join(home, 'plain-dir');
  mkdirSync(nonGitDir, { recursive: true });
  const store = new HubStore(path.join(home, 'hub.db'));
  // The token file protection is not what this card tests; the Hub ACL work
  // is tracked by #125. The bearer check of the history endpoints is tested.
  const auth = new HubAuth({ home, protectTokenFile: () => {} });
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    claudeConfigDir,
    workspaces: { root: path.join(home, 'workspaces'), repoPath: repoA.repoPath },
  });
  t.after(async () => {
    await handle.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows.
    }
  });
  return {
    home,
    claudeConfigDir,
    repoA,
    repoB,
    worktreeA,
    nonGitDir,
    url: handle.url,
    token: auth.ensureToken(),
    store,
  };
}

function headers(token: string): Record<string, string> {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
}

async function createSession(
  fixture: Fixture,
  title: string,
  workspace:
    | { workspaceMode: 'worktree'; repoPath?: string }
    | { workspaceMode: 'directory'; directoryPath: string },
): Promise<string> {
  const created = await fetch(fixture.url + '/api/sessions', {
    method: 'POST',
    headers: headers(fixture.token),
    body: JSON.stringify({ title, harness: 'fake-harness', ...workspace }),
  });
  assert.equal(created.status, 201, 'the session is created');
  const body = (await created.json()) as { session: { id: string } };
  return body.session.id;
}

function writeTranscript(
  configDir: string,
  project: string,
  file: string,
  lines: ReadonlyArray<string | Record<string, unknown>>,
): string {
  const dir = path.join(configDir, 'projects', project);
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, file + '.jsonl');
  writeFileSync(
    filePath,
    lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n',
    'utf8',
  );
  return filePath;
}

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function readJson<T>(url: string, token?: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url, token === undefined ? {} : { headers: headers(token) });
  const text = await response.text();
  return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
}

function transcriptLine(
  type: 'user' | 'assistant',
  text: string,
  options: {
    readonly uuid: string;
    readonly sessionId: string;
    readonly cwd?: string;
    readonly timestamp: string;
  },
): Record<string, unknown> {
  return {
    type,
    uuid: options.uuid,
    sessionId: options.sessionId,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    timestamp: options.timestamp,
    message: {
      role: type,
      content:
        type === 'assistant'
          ? [{ type: 'text', text }, { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }]
          : text,
    },
  };
}

test('lists same-repository conversations of both sources and excludes another repository', async (t) => {
  const fixture = await setup(t);
  const sessionA = await createSession(fixture, 'A 会话', { workspaceMode: 'worktree' });
  const sessionB = await createSession(fixture, 'B 会话', {
    workspaceMode: 'worktree',
    repoPath: fixture.repoB.repoPath,
  });
  const sessionPlain = await createSession(fixture, '普通目录会话', {
    workspaceMode: 'directory',
    directoryPath: fixture.nonGitDir,
  });
  const sessionEmpty = await createSession(fixture, '空会话', { workspaceMode: 'worktree' });

  fixture.store.appendEvent(
    sessionA,
    'session.update',
    { message: { role: 'user', text: '同仓库问题' } },
    '2026-12-19T10:00:00.000Z',
  );
  fixture.store.appendEvent(
    sessionA,
    'session.update',
    {
      sessionId: 'claude-in-hub',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先看 ' } },
    },
    '2026-12-19T10:00:01.000Z',
  );
  fixture.store.appendEvent(
    sessionA,
    'session.update',
    {
      sessionId: 'claude-in-hub',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '现有实现' } },
    },
    '2026-12-19T10:00:02.000Z',
  );
  fixture.store.appendEvent(
    sessionB,
    'session.update',
    { message: { role: 'user', text: 'B仓库秘密' } },
    '2026-12-19T10:00:03.000Z',
  );

  const transcriptSame = writeTranscript(fixture.claudeConfigDir, 'proj-a', 'same-session', [
    transcriptLine('user', '同仓库旧对话', {
      uuid: 'u-1',
      sessionId: 'same-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T09:00:00.000Z',
    }),
    transcriptLine('assistant', '结论是保留只读边界', {
      uuid: 'a-1',
      sessionId: 'same-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T09:00:05.000Z',
    }),
    {
      type: 'system',
      subtype: 'info',
      sessionId: 'same-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T09:00:06.000Z',
    },
    {
      type: 'user',
      uuid: 'u-tool',
      sessionId: 'same-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T09:00:07.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file text' }],
      },
    },
  ]);
  const transcriptWorktree = writeTranscript(fixture.claudeConfigDir, 'proj-wt', 'worktree-session', [
    transcriptLine('user', '工作树里的旧对话', {
      uuid: 'wt-u-1',
      sessionId: 'worktree-session',
      cwd: fixture.worktreeA,
      timestamp: '2026-12-19T08:00:00.000Z',
    }),
    transcriptLine('assistant', '工作树归属同一仓库', {
      uuid: 'wt-a-1',
      sessionId: 'worktree-session',
      cwd: fixture.worktreeA,
      timestamp: '2026-12-19T08:00:05.000Z',
    }),
  ]);
  const transcriptOther = writeTranscript(fixture.claudeConfigDir, 'proj-b', 'other-session', [
    transcriptLine('user', 'B仓库秘密对话', {
      uuid: 'other-u-1',
      sessionId: 'other-session',
      cwd: fixture.repoB.repoPath,
      timestamp: '2026-12-19T07:00:00.000Z',
    }),
    transcriptLine('assistant', 'B仓库里的回答', {
      uuid: 'other-a-1',
      sessionId: 'other-session',
      cwd: fixture.repoB.repoPath,
      timestamp: '2026-12-19T07:00:05.000Z',
    }),
  ]);
  writeTranscript(fixture.claudeConfigDir, 'proj-plain', 'unverified-session', [
    transcriptLine('user', '无法验证归属的对话', {
      uuid: 'plain-u-1',
      sessionId: 'unverified-session',
      cwd: fixture.nonGitDir,
      timestamp: '2026-12-19T06:00:00.000Z',
    }),
  ]);

  const hashSameBefore = sha256(transcriptSame);
  const hashWorktreeBefore = sha256(transcriptWorktree);
  const hashOtherBefore = sha256(transcriptOther);
  const mtimeSameBefore = statSync(transcriptSame).mtimeMs;
  const eventCountBefore = fixture.store.listEvents(sessionA, 1000).length;

  const reportAnswer = await readJson<HistoryReport>(
    fixture.url + '/api/history?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(reportAnswer.status, 200);
  const report = reportAnswer.body;
  assert.equal(report.repo.state, 'ok');
  assert.equal(report.repo.resolved, canonicalPath(fixture.repoA.repoPath));

  const hubA = report.hub.conversations.find((entry) => entry.conversationId === sessionA);
  assert.ok(hubA, 'the session of repository A is listed');
  assert.equal(hubA.available, true);
  assert.equal(hubA.status, 'ok');
  assert.equal(hubA.repository.state, 'verified');
  assert.equal(hubA.repository.path, canonicalPath(fixture.repoA.repoPath));
  assert.equal(
    report.hub.conversations.some((entry) => entry.conversationId === sessionB),
    false,
    'a session of repository B is not mixed into repository A',
  );
  assert.ok(report.hub.excluded.otherRepository >= 1, 'the other-repository session is counted');
  const plain = report.hub.conversations.find((entry) => entry.conversationId === sessionPlain);
  assert.ok(plain, 'a session without a verifiable repository is still visible as unavailable');
  assert.equal(plain.available, false);
  assert.equal(plain.status, 'repo-unverified');
  assert.equal(plain.repository.state, 'unverified');

  const same = report.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'same-session',
  );
  assert.ok(same, 'the same-repository Claude Code transcript is listed');
  assert.equal(same.available, true);
  assert.equal(same.status, 'ok');
  assert.equal(same.repository.state, 'verified');
  assert.equal(same.repository.path, canonicalPath(fixture.repoA.repoPath));
  const worktreeConversation = report.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'worktree-session',
  );
  assert.ok(worktreeConversation, 'the linked worktree transcript matches the main repository');
  assert.equal(worktreeConversation.repository.state, 'verified');
  assert.equal(worktreeConversation.repository.path, canonicalPath(fixture.repoA.repoPath));
  assert.equal(worktreeConversation.workspacePath, fixture.worktreeA);
  assert.equal(
    report.claudeCode.conversations.some((entry) => entry.conversationId === 'other-session'),
    false,
    'a transcript of repository B is not mixed into repository A',
  );
  assert.ok(report.claudeCode.excluded.otherRepository >= 1);
  const unverified = report.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'unverified-session',
  );
  assert.ok(unverified, 'an unverifiable transcript is listed as unavailable');
  assert.equal(unverified.available, false);
  assert.equal(unverified.status, 'repo-unverified');
  assert.equal(unverified.repository.state, 'unverified');

  const listText = JSON.stringify(report);
  for (const secret of ['同仓库问题', '先看', '现有实现', '同仓库旧对话', '结论是保留只读边界', 'B仓库秘密', 'B仓库秘密对话', '无法验证归属的对话']) {
    assert.equal(listText.includes(secret), false, 'the list does not carry message text: ' + secret);
  }
  const sessionBRow = fixture.store.getSession(sessionB);
  assert.ok(sessionBRow);
  assert.equal(listText.includes('B 会话'), false, 'the excluded session is not named in the list');
  if (sessionBRow.workspace_path) {
    assert.equal(listText.includes(sessionBRow.workspace_path), false);
  }

  const hubDetailAnswer = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/hub/' + encodeURIComponent(sessionA) +
      '?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(hubDetailAnswer.status, 200);
  const hubDetail = hubDetailAnswer.body;
  assert.equal(hubDetail.status, 'ok');
  assert.equal(hubDetail.available, true);
  assert.equal(hubDetail.messages.length, 2, 'the two assistant chunks become one message');
  assert.equal(hubDetail.messages[0]?.role, 'user');
  assert.equal(hubDetail.messages[0]?.text, '同仓库问题');
  assert.equal(hubDetail.messages[1]?.role, 'assistant');
  assert.equal(hubDetail.messages[1]?.text, '先看 现有实现');
  assert.equal(hubDetail.messages[0]?.ref.source, 'hub');
  assert.equal(hubDetail.messages[0]?.ref.conversationId, sessionA);
  assert.equal(hubDetail.messages[0]?.ref.messageId, 'seq:' + String(hubDetail.messages[0]?.locator.kind === 'hub-event' ? hubDetail.messages[0]?.locator.seq : 0));
  assert.ok(hubDetail.messages[0]?.locator.kind === 'hub-event');
  assert.ok(
    hubDetail.messages[1]?.locator.kind === 'hub-event' &&
      hubDetail.messages[1]?.locator.endSeq > hubDetail.messages[1]?.locator.seq,
    'the merged message locates its first and last event',
  );
  assert.equal(
    hubDetail.messages[1]?.ref.messageId,
    'seq:' + String(hubDetail.messages[1]?.locator.kind === 'hub-event' ? hubDetail.messages[1]?.locator.seq : 0),
  );

  const claudeDetailAnswer = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/claude-code/same-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(claudeDetailAnswer.status, 200);
  const claudeDetail = claudeDetailAnswer.body;
  assert.equal(claudeDetail.status, 'ok');
  assert.equal(claudeDetail.messages.length, 2);
  assert.deepEqual(claudeDetail.messages[0]?.ref, {
    source: 'claude-code',
    conversationId: 'same-session',
    messageId: 'u-1',
  });
  assert.deepEqual(claudeDetail.messages[0]?.locator, {
    kind: 'claude-line',
    line: 1,
    uuid: 'u-1',
  });
  assert.equal(claudeDetail.messages[0]?.text, '同仓库旧对话');
  assert.equal(claudeDetail.messages[1]?.text, '结论是保留只读边界');
  assert.deepEqual(claudeDetail.messages[1]?.locator, {
    kind: 'claude-line',
    line: 2,
    uuid: 'a-1',
  });

  const worktreeDetail = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/claude-code/worktree-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(worktreeDetail.status, 200);
  assert.equal(worktreeDetail.body.status, 'ok');
  assert.equal(worktreeDetail.body.repository.path, canonicalPath(fixture.repoA.repoPath));
  assert.equal(worktreeDetail.body.messages[0]?.text, '工作树里的旧对话');

  const otherDetail = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/claude-code/other-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(otherDetail.status, 200);
  assert.equal(otherDetail.body.status, 'missing');
  assert.equal(otherDetail.body.available, false);
  assert.equal(otherDetail.body.messages.length, 0);
  assert.equal(JSON.stringify(otherDetail.body).includes('B仓库'), false);

  const hubOtherDetail = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/hub/' + encodeURIComponent(sessionB) +
      '?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(hubOtherDetail.body.status, 'missing');
  assert.equal(hubOtherDetail.body.messages.length, 0);
  assert.equal(hubOtherDetail.body.title, sessionB, 'another repository session is named by id only');
  assert.equal(hubOtherDetail.body.workspacePath, null, 'its workspace path is not handed out');
  assert.equal(hubOtherDetail.body.updatedAt, null, 'its update time is not handed out');
  const hubOtherJson = JSON.stringify(hubOtherDetail.body);
  assert.equal(hubOtherJson.includes('B仓库'), false);
  assert.equal(hubOtherJson.includes('B 会话'), false, 'its title is not handed out');
  if (sessionBRow.workspace_path) {
    assert.equal(hubOtherJson.includes(sessionBRow.workspace_path), false);
  }

  const emptyDetail = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/hub/' + encodeURIComponent(sessionEmpty) +
      '?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(emptyDetail.status, 200);
  assert.equal(emptyDetail.body.status, 'unsupported');
  assert.equal(emptyDetail.body.available, false);
  assert.equal(emptyDetail.body.messages.length, 0);

  const hubLimited = readHistoryConversation({
    store: fixture.store,
    source: 'hub',
    conversationId: sessionA,
    repoPath: fixture.repoA.repoPath,
    limits: { maxEvents: 1 },
  });
  assert.equal(hubLimited.status, 'limit-exceeded');
  assert.equal(hubLimited.available, false);
  assert.equal(hubLimited.messages.length, 0, 'an over-limit hub stream returns no bodies');

  assert.equal(sha256(transcriptSame), hashSameBefore, 'the source file hash is unchanged');
  assert.equal(sha256(transcriptWorktree), hashWorktreeBefore);
  assert.equal(sha256(transcriptOther), hashOtherBefore);
  assert.equal(statSync(transcriptSame).mtimeMs, mtimeSameBefore, 'the source file is not rewritten');
  assert.equal(fixture.store.listEvents(sessionA, 1000).length, eventCountBefore, 'no event is written');
});

test('reports partial, corrupt, unsupported and unverified records with clear states', async (t) => {
  const fixture = await setup(t);
  writeTranscript(fixture.claudeConfigDir, 'proj-partial', 'partial-session', [
    transcriptLine('user', '保留的问题', {
      uuid: 'p-u-1',
      sessionId: 'partial-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T05:00:00.000Z',
    }),
    '{this is not json',
    transcriptLine('assistant', '保留的回答', {
      uuid: 'p-a-1',
      sessionId: 'partial-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T05:00:05.000Z',
    }),
  ]);
  writeTranscript(fixture.claudeConfigDir, 'proj-corrupt', 'corrupt-session', [
    {
      type: 'system',
      sessionId: 'corrupt-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T04:00:00.000Z',
    },
    'not-json-at-all',
  ]);
  writeTranscript(fixture.claudeConfigDir, 'proj-unsupported', 'unsupported-session', [
    {
      type: 'summary',
      summary: '只是一个摘要',
      sessionId: 'unsupported-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T03:00:00.000Z',
    },
    {
      type: 'system',
      subtype: 'info',
      sessionId: 'unsupported-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T03:00:01.000Z',
    },
  ]);
  writeTranscript(fixture.claudeConfigDir, 'proj-nocwd', 'no-cwd-session', [
    transcriptLine('user', '没有 cwd 的记录', {
      uuid: 'nc-u-1',
      sessionId: 'no-cwd-session',
      timestamp: '2026-12-19T02:00:00.000Z',
    }),
  ]);

  const answer = await readJson<HistoryReport>(
    fixture.url + '/api/history?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(answer.status, 200);
  const byId = new Map(
    answer.body.claudeCode.conversations.map((entry) => [entry.conversationId, entry]),
  );

  const partial = byId.get('partial-session');
  assert.ok(partial);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.available, true);
  assert.match(partial.note, /跳过 1 行/);

  const corrupt = byId.get('corrupt-session');
  assert.ok(corrupt);
  assert.equal(corrupt.status, 'corrupt');
  assert.equal(corrupt.available, false);
  assert.match(corrupt.note, /记录损坏/);

  const unsupported = byId.get('unsupported-session');
  assert.ok(unsupported);
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.available, false);
  assert.match(unsupported.note, /没有支持的对话消息/);

  const noCwd = byId.get('no-cwd-session');
  assert.ok(noCwd);
  assert.equal(noCwd.status, 'repo-unverified');
  assert.equal(noCwd.available, false);
  assert.equal(noCwd.repository.state, 'unverified');

  const partialDetail = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/claude-code/partial-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(partialDetail.body.status, 'partial');
  assert.equal(partialDetail.body.available, true);
  assert.equal(partialDetail.body.skippedLines, 1);
  assert.equal(partialDetail.body.messages.length, 2);
  assert.equal(partialDetail.body.messages[1]?.locator.kind, 'claude-line');
  assert.equal(
    partialDetail.body.messages[1]?.locator.kind === 'claude-line'
      ? partialDetail.body.messages[1]?.locator.line
      : 0,
    3,
    'the line locator is the line of the source file',
  );

  for (const [id, status] of [
    ['corrupt-session', 'corrupt'],
    ['unsupported-session', 'unsupported'],
    ['no-cwd-session', 'repo-unverified'],
  ] as const) {
    const detail = await readJson<HistoryConversationDetail>(
      fixture.url + '/api/history/claude-code/' + id + '?repo=' +
        encodeURIComponent(fixture.repoA.repoPath),
      fixture.token,
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.status, status);
    assert.equal(detail.body.available, false);
    assert.equal(detail.body.messages.length, 0);
  }
});

test('enforces read bounds and reports limit-exceeded without reading content', async (t) => {
  const repo = createGitRepository(t);
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-history-limits-'));
  const claudeConfigDir = path.join(home, 'claude');
  mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
  const store = new HubStore(path.join(home, 'hub.db'));
  t.after(() => {
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort.
    }
  });

  const messageLine = (uuid: string, text: string): Record<string, unknown> =>
    transcriptLine('user', text, {
      uuid,
      sessionId: 'limit-msg',
      cwd: repo.repoPath,
      timestamp: '2026-12-19T01:00:00.000Z',
    });
  writeTranscript(claudeConfigDir, 'proj-many', 'limit-msg', [
    messageLine('m-1', '第一条'),
    messageLine('m-2', '第二条'),
    messageLine('m-3', '第三条'),
  ]);
  const largeFile = writeTranscript(claudeConfigDir, 'proj-large', 'limit-file', [
    transcriptLine('user', '超大的文件', {
      uuid: 'f-1',
      sessionId: 'limit-file',
      cwd: repo.repoPath,
      timestamp: '2026-12-19T00:50:00.000Z',
    }),
  ]);
  const cwdLine = JSON.stringify(
    transcriptLine('user', '长行', {
      uuid: 'l-1',
      sessionId: 'limit-line',
      cwd: repo.repoPath,
      timestamp: '2026-12-19T00:40:00.000Z',
    }),
  );
  const longLineLimit = cwdLine.length + 32;
  const longLineFile = writeTranscript(claudeConfigDir, 'proj-long', 'limit-line', [
    cwdLine,
    JSON.stringify({
      type: 'assistant',
      uuid: 'l-2',
      sessionId: 'limit-line',
      cwd: repo.repoPath,
      timestamp: '2026-12-19T00:41:00.000Z',
      message: { role: 'assistant', content: 'x'.repeat(longLineLimit + 100) },
    }),
  ]);

  const hashesBefore = [largeFile, longLineFile].map((file) => sha256(file));

  const limitsReport = buildHistoryReport({
    store,
    repoPath: repo.repoPath,
    claudeConfigDir,
    limits: { maxMessages: 2, maxLineChars: longLineLimit },
  });
  const byId = new Map(
    limitsReport.claudeCode.conversations.map((entry) => [entry.conversationId, entry]),
  );
  const many = byId.get('limit-msg');
  assert.ok(many);
  assert.equal(many.status, 'limit-exceeded');
  assert.equal(many.available, false);
  assert.match(many.note, /消息上限/);
  const longLine = byId.get('limit-line');
  assert.ok(longLine);
  assert.equal(longLine.status, 'limit-exceeded');
  assert.match(longLine.note, /单行读取上限/);
  assert.equal(longLine.available, false);

  const sizeReport = buildHistoryReport({
    store,
    repoPath: repo.repoPath,
    claudeConfigDir,
    limits: { maxFileBytes: 64, maxMetadataBytes: 4096 },
  });
  const large = sizeReport.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'limit-file',
  );
  assert.ok(large);
  assert.equal(large.status, 'limit-exceeded');
  assert.match(large.note, /单文件读取上限/);
  assert.equal(large.available, false);

  const manyDetail = readHistoryConversation({
    store,
    source: 'claude-code',
    conversationId: 'limit-msg',
    repoPath: repo.repoPath,
    claudeConfigDir,
    limits: { maxMessages: 2 },
  });
  assert.equal(manyDetail.status, 'limit-exceeded');
  assert.equal(manyDetail.available, false);
  assert.equal(manyDetail.messages.length, 0, 'an over-limit conversation returns no bodies');

  const largeDetail = readHistoryConversation({
    store,
    source: 'claude-code',
    conversationId: 'limit-file',
    repoPath: repo.repoPath,
    claudeConfigDir,
    limits: { maxFileBytes: 64, maxMetadataBytes: 4096 },
  });
  assert.equal(largeDetail.status, 'limit-exceeded');
  assert.equal(largeDetail.messages.length, 0);

  const longLineDetail = readHistoryConversation({
    store,
    source: 'claude-code',
    conversationId: 'limit-line',
    repoPath: repo.repoPath,
    claudeConfigDir,
    limits: { maxLineChars: longLineLimit },
  });
  assert.equal(longLineDetail.status, 'limit-exceeded');
  assert.equal(longLineDetail.messages.length, 0);

  const scanLimited = buildHistoryReport({
    store,
    repoPath: repo.repoPath,
    claudeConfigDir,
    limits: { maxTranscripts: 1 },
  });
  assert.equal(scanLimited.claudeCode.truncated, true);
  assert.equal(scanLimited.claudeCode.conversations.length, 1);
  assert.match(scanLimited.claudeCode.reason, /扫描上限/);

  assert.deepEqual([largeFile, longLineFile].map((file) => sha256(file)), hashesBefore);
});

test('requires the bearer token and reports an unavailable repository context', async (t) => {
  const fixture = await setup(t);

  const anonymous = await fetch(fixture.url + '/api/history?repo=' +
    encodeURIComponent(fixture.repoA.repoPath));
  assert.equal(anonymous.status, 401);
  const anonymousBody = (await anonymous.json()) as { code: string };
  assert.equal(anonymousBody.code, 'HUB_UNAUTHORIZED');

  const badToken = await fetch(fixture.url + '/api/history', {
    headers: { authorization: 'Bearer wrong-token' },
  });
  assert.equal(badToken.status, 401);

  const notRepo = await readJson<HistoryReport>(
    fixture.url + '/api/history?repo=' + encodeURIComponent(fixture.nonGitDir),
    fixture.token,
  );
  assert.equal(notRepo.status, 200);
  assert.equal(notRepo.body.repo.state, 'unavailable');
  assert.match(notRepo.body.repo.reason, /无法验证仓库上下文/);
  assert.equal(notRepo.body.hub.state, 'unavailable');
  assert.equal(notRepo.body.claudeCode.state, 'unavailable');
  assert.equal(notRepo.body.hub.conversations.length, 0);
  assert.equal(notRepo.body.claudeCode.conversations.length, 0);

  const detailWithoutRepo = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/claude-code/any-session?repo=' +
      encodeURIComponent(fixture.nonGitDir),
    fixture.token,
  );
  assert.equal(detailWithoutRepo.status, 200);
  assert.equal(detailWithoutRepo.body.status, 'repo-unverified');
  assert.equal(detailWithoutRepo.body.available, false);
  assert.equal(detailWithoutRepo.body.messages.length, 0);

  for (const badPath of ['%ZZ', '%E0%A4%A']) {
    const malformed = await fetch(
      fixture.url + '/api/history/hub/' + badPath + '?repo=' +
        encodeURIComponent(fixture.repoA.repoPath),
      { headers: headers(fixture.token) },
    );
    assert.equal(malformed.status, 400, 'malformed percent-encoding is a refused input');
    const malformedBody = (await malformed.json()) as { code: string };
    assert.equal(malformedBody.code, 'INVALID_INPUT');
  }

  const unknownSource = await fetch(
    fixture.url + '/api/history/unknown/abc?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    { headers: headers(fixture.token) },
  );
  assert.equal(unknownSource.status, 404);
  const unknownBody = (await unknownSource.json()) as { code: string };
  assert.equal(unknownBody.code, 'HUB_NOT_FOUND');

  const missing = await readJson<HistoryConversationDetail>(
    fixture.url + '/api/history/claude-code/does-not-exist?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(missing.status, 200);
  assert.equal(missing.body.status, 'missing');
  assert.equal(missing.body.available, false);
});

test('does not return compact summaries or meta records as user messages', async (t) => {
  const fixture = await setup(t);
  const summaryText = '自动摘要：这段内容不是用户原话';
  const metaText = '内部元数据：这段内容不是用户原话';
  const toolText = '工具结果旁的文本：不是用户原话';
  const commandText = '<command-name>/compact</command-name>';
  const otherSecret = 'B仓库的自动摘要秘密';
  const mixed = writeTranscript(fixture.claudeConfigDir, 'proj-mixed', 'mixed-session', [
    transcriptLine('user', '真实问题一', {
      uuid: 'real-u-1',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:00.000Z',
    }),
    transcriptLine('assistant', '真实回答一', {
      uuid: 'real-a-1',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:05.000Z',
    }),
    {
      type: 'user',
      isCompactSummary: true,
      uuid: 'summary-u-1',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:06.000Z',
      message: { role: 'user', content: summaryText },
    },
    {
      type: 'user',
      isMeta: true,
      uuid: 'meta-u-1',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:07.000Z',
      message: { role: 'user', content: [{ type: 'text', text: metaText }] },
    },
    {
      type: 'user',
      uuid: 'tool-u-1',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:08.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-1', content: 'file text' },
          { type: 'text', text: toolText },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'command-u-1',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:09.000Z',
      message: { role: 'user', content: commandText },
    },
    transcriptLine('user', '真实问题二', {
      uuid: 'real-u-2',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:10.000Z',
    }),
    transcriptLine('assistant', '真实回答二', {
      uuid: 'real-a-2',
      sessionId: 'mixed-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T11:00:15.000Z',
    }),
  ]);
  const pseudoOnly = writeTranscript(fixture.claudeConfigDir, 'proj-pseudo', 'pseudo-only-session', [
    {
      type: 'user',
      isCompactSummary: true,
      uuid: 'pseudo-summary-u-1',
      sessionId: 'pseudo-only-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T10:00:00.000Z',
      message: { role: 'user', content: summaryText },
    },
    {
      type: 'user',
      isMeta: true,
      uuid: 'pseudo-meta-u-1',
      sessionId: 'pseudo-only-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T10:00:05.000Z',
      message: { role: 'user', content: [{ type: 'text', text: metaText }] },
    },
    {
      type: 'user',
      uuid: 'pseudo-tool-u-1',
      sessionId: 'pseudo-only-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T10:00:06.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-1', content: 'file text' },
          { type: 'text', text: toolText },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'pseudo-command-u-1',
      sessionId: 'pseudo-only-session',
      cwd: fixture.repoA.repoPath,
      timestamp: '2026-12-19T10:00:07.000Z',
      message: { role: 'user', content: commandText },
    },
  ]);
  const otherRepo = writeTranscript(fixture.claudeConfigDir, 'proj-other-mixed', 'other-mixed-session', [
    transcriptLine('user', 'B仓库真实问题', {
      uuid: 'other-real-u-1',
      sessionId: 'other-mixed-session',
      cwd: fixture.repoB.repoPath,
      timestamp: '2026-12-19T09:00:00.000Z',
    }),
    {
      type: 'user',
      isCompactSummary: true,
      uuid: 'other-summary-u-1',
      sessionId: 'other-mixed-session',
      cwd: fixture.repoB.repoPath,
      timestamp: '2026-12-19T09:00:05.000Z',
      message: { role: 'user', content: otherSecret },
    },
    {
      type: 'user',
      isMeta: true,
      uuid: 'other-meta-u-1',
      sessionId: 'other-mixed-session',
      cwd: fixture.repoB.repoPath,
      timestamp: '2026-12-19T09:00:06.000Z',
      message: { role: 'user', content: 'B仓库的元数据秘密' },
    },
  ]);
  const hashesBefore = [mixed, pseudoOnly, otherRepo].map((file) => sha256(file));

  const listed = await readJson<HistoryReport>(
    fixture.url + '/api/history?repo=' + encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(listed.status, 200);
  const mixedConversation = listed.body.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'mixed-session',
  );
  assert.ok(mixedConversation);
  assert.equal(mixedConversation.status, 'ok');
  assert.equal(mixedConversation.available, true);
  const pseudoConversation = listed.body.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'pseudo-only-session',
  );
  assert.ok(pseudoConversation);
  assert.equal(
    pseudoConversation.status,
    'unsupported',
    'a transcript with only summary and meta records has no user message to list',
  );
  assert.equal(pseudoConversation.available, false);
  assert.equal(
    listed.body.claudeCode.conversations.some(
      (entry) => entry.conversationId === 'other-mixed-session',
    ),
    false,
    'the other repository transcript is not mixed into the current repository',
  );
  assert.ok(listed.body.claudeCode.excluded.otherRepository >= 1);
  const listText = JSON.stringify(listed.body);
  for (const secret of [summaryText, metaText, toolText, commandText, otherSecret, '真实问题一', '真实回答一']) {
    assert.equal(listText.includes(secret), false, 'the list carries no message text: ' + secret);
  }

  const detail = await readJson<HistoryConversationDetail>(
    fixture.url +
      '/api/history/claude-code/mixed-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.body.status, 'ok');
  assert.equal(detail.body.available, true);
  assert.equal(detail.body.skippedLines, 0, 'generated and internal lines are ignored, not read errors');
  assert.deepEqual(
    detail.body.messages.map((message) => ({
      role: message.role,
      text: message.text,
      messageId: message.ref.messageId,
      line: message.locator.kind === 'claude-line' ? message.locator.line : 0,
      uuid: message.locator.kind === 'claude-line' ? message.locator.uuid : null,
    })),
    [
      { role: 'user', text: '真实问题一', messageId: 'real-u-1', line: 1, uuid: 'real-u-1' },
      { role: 'assistant', text: '真实回答一', messageId: 'real-a-1', line: 2, uuid: 'real-a-1' },
      { role: 'user', text: '真实问题二', messageId: 'real-u-2', line: 7, uuid: 'real-u-2' },
      { role: 'assistant', text: '真实回答二', messageId: 'real-a-2', line: 8, uuid: 'real-a-2' },
    ],
    'the summary and meta lines are neither user messages nor shifted line locators',
  );

  const pseudoDetail = await readJson<HistoryConversationDetail>(
    fixture.url +
      '/api/history/claude-code/pseudo-only-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(pseudoDetail.status, 200);
  assert.equal(pseudoDetail.body.status, 'unsupported');
  assert.equal(pseudoDetail.body.available, false);
  assert.equal(pseudoDetail.body.messages.length, 0);
  assert.equal(pseudoDetail.body.skippedLines, 0);
  assert.equal(JSON.stringify(pseudoDetail.body).includes(summaryText), false);
  assert.equal(JSON.stringify(pseudoDetail.body).includes(metaText), false);
  assert.equal(JSON.stringify(pseudoDetail.body).includes(toolText), false);
  assert.equal(JSON.stringify(pseudoDetail.body).includes(commandText), false);

  const otherDetail = await readJson<HistoryConversationDetail>(
    fixture.url +
      '/api/history/claude-code/other-mixed-session?repo=' +
      encodeURIComponent(fixture.repoA.repoPath),
    fixture.token,
  );
  assert.equal(otherDetail.status, 200);
  assert.equal(otherDetail.body.status, 'missing');
  assert.equal(otherDetail.body.messages.length, 0);
  const otherDetailText = JSON.stringify(otherDetail.body);
  assert.equal(otherDetailText.includes(otherSecret), false);
  assert.equal(otherDetailText.includes('B仓库真实问题'), false);

  // The list counts only real messages against its read bound: four real
  // messages fit exactly, three do not, even with four pseudo-user lines present.
  const exactReport = buildHistoryReport({
    store: fixture.store,
    repoPath: fixture.repoA.repoPath,
    claudeConfigDir: fixture.claudeConfigDir,
    limits: { maxMessages: 4 },
  });
  const exactConversation = exactReport.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'mixed-session',
  );
  assert.ok(exactConversation);
  assert.equal(exactConversation.status, 'ok');
  const underReport = buildHistoryReport({
    store: fixture.store,
    repoPath: fixture.repoA.repoPath,
    claudeConfigDir: fixture.claudeConfigDir,
    limits: { maxMessages: 3 },
  });
  const underConversation = underReport.claudeCode.conversations.find(
    (entry) => entry.conversationId === 'mixed-session',
  );
  assert.ok(underConversation);
  assert.equal(underConversation.status, 'limit-exceeded');

  assert.deepEqual([mixed, pseudoOnly, otherRepo].map((file) => sha256(file)), hashesBefore);
});
