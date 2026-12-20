import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { NAV_ITEMS, todoRedirect } from '../web/src/routes.js';
import {
  historyLocatorText,
  historyRefText,
  historyRoleText,
  historySourceLabel,
  historyStatusText,
  toHistoryDetail,
  toHistoryReport,
} from '../web/src/history.js';

/**
 * The view model of the history page (#120).
 *
 * The page lists both sources with their states and reads a selected
 * conversation on demand. These cases check the labels, the tolerant readers
 * and that the navigation and the built application carry the page.
 */

const reportBody = {
  generatedAt: '2026-12-19T10:00:00.000Z',
  repo: { requested: 'C:\\work\\repo', resolved: 'C:\\work\\repo', state: 'ok', reason: '' },
  hub: {
    source: 'hub',
    state: 'ok',
    reason: '',
    excluded: { otherRepository: 1 },
    truncated: false,
    conversations: [
      {
        source: 'hub',
        conversationId: 'hub-1',
        title: '旧会话',
        repository: { state: 'verified', path: 'C:\\work\\repo', reason: '' },
        workspacePath: 'C:\\work\\repo',
        updatedAt: '2026-12-19T09:00:00.000Z',
        status: 'ok',
        available: true,
        note: '',
      },
    ],
  },
  claudeCode: {
    source: 'claude-code',
    state: 'ok',
    reason: '',
    excluded: { otherRepository: 0 },
    truncated: false,
    conversations: [
      {
        source: 'claude-code',
        conversationId: 'cc-1',
        title: 'Claude Code 会话 cc-1',
        repository: { state: 'unverified', path: null, reason: '无法验证仓库归属' },
        workspacePath: 'C:\\outside',
        updatedAt: '2026-12-19T08:00:00.000Z',
        status: 'repo-unverified',
        available: false,
        note: '无法验证仓库归属',
      },
    ],
  },
};

const detailBody = {
  source: 'claude-code',
  conversationId: 'cc-1',
  title: 'Claude Code 会话 cc-1',
  repository: { state: 'verified', path: 'C:\\work\\repo', reason: '' },
  workspacePath: 'C:\\work\\repo',
  updatedAt: '2026-12-19T08:00:00.000Z',
  status: 'partial',
  available: true,
  note: '部分读取：跳过 1 行无法解析的记录。',
  skippedLines: 1,
  truncated: false,
  messages: [
    {
      ref: { source: 'claude-code', conversationId: 'cc-1', messageId: 'u-1' },
      role: 'user',
      text: '旧决定',
      createdAt: '2026-12-19T08:00:00.000Z',
      locator: { kind: 'claude-line', line: 1, uuid: 'u-1' },
    },
    {
      ref: { source: 'hub', conversationId: 'hub-1', messageId: 'seq:3' },
      role: 'assistant',
      text: '回答',
      createdAt: '2026-12-19T08:00:05.000Z',
      locator: { kind: 'hub-event', seq: 3, endSeq: 5 },
    },
  ],
};

test('the navigation has the history page and the labels tell the states apart', () => {
  assert.ok(
    NAV_ITEMS.some((item) => item.path === '/history' && item.label === '对话历史'),
    'the history page is in the navigation',
  );
  assert.ok(NAV_ITEMS.some((item) => item.path === '/usage'), 'the other pages are still there');
  assert.equal(todoRedirect('/history'), null, 'the history page is not an old todo route');
  assert.equal(historyStatusText('ok'), '可读');
  assert.equal(historyStatusText('partial'), '部分可读');
  assert.equal(historyStatusText('missing'), '缺失');
  assert.equal(historyStatusText('corrupt'), '记录损坏');
  assert.equal(historyStatusText('unsupported'), '格式不支持');
  assert.equal(historyStatusText('limit-exceeded'), '超出读取上限');
  assert.match(historyStatusText('repo-unverified'), /不可用/);
  assert.equal(historySourceLabel('hub'), 'Hub 会话');
  assert.equal(historySourceLabel('claude-code'), '本机 Claude Code');
  assert.equal(historyRoleText('user'), '你');
  assert.equal(historyRoleText('assistant'), '执行代理');
});

test('the history response readers keep states, refs and locators', () => {
  const report = toHistoryReport(reportBody);
  assert.equal(report.repo.state, 'ok');
  assert.equal(report.hub.conversations[0]?.conversationId, 'hub-1');
  assert.equal(report.hub.excluded.otherRepository, 1);
  assert.equal(report.claudeCode.conversations[0]?.available, false);
  assert.equal(report.claudeCode.conversations[0]?.status, 'repo-unverified');

  const detail = toHistoryDetail(detailBody);
  assert.equal(detail.status, 'partial');
  assert.equal(detail.skippedLines, 1);
  assert.equal(detail.messages.length, 2);
  assert.equal(historyRefText(detail.messages[0]!.ref), 'claude-code:cc-1#u-1');
  assert.equal(historyLocatorText(detail.messages[0]!.locator), '第 1 行 · u-1');
  assert.equal(historyLocatorText(detail.messages[1]!.locator), '事件 #3–#5');

  // A malformed response does not crash the page.
  const empty = toHistoryReport({});
  assert.equal(empty.repo.state, 'unavailable');
  assert.equal(empty.hub.conversations.length, 0);
  const emptyDetail = toHistoryDetail({ source: 'unknown' });
  assert.equal(emptyDetail.status, 'corrupt');
  assert.equal(emptyDetail.messages.length, 0);
});

test('the built application carries the history page', () => {
  const root = path.resolve(import.meta.dirname, '..', 'web', 'dist');
  if (!existsSync(path.join(root, 'index.html'))) return;
  const assets = path.join(root, 'assets');
  const files = existsSync(assets)
    ? readdirSync(assets).filter((name) => name.endsWith('.js'))
    : [];
  const text = files.map((name) => readFileSync(path.join(assets, name), 'utf8')).join('\n');
  assert.match(text, /对话历史/, 'the navigation names the history page');
  assert.match(text, /读取内容/, 'the page reads a selected conversation on demand');
  assert.match(text, /仓库归属无法验证/, 'the page names the unverified repository state');
  assert.match(text, /只有选中后才会读取消息内容/, 'the page says the read is on demand');
});
