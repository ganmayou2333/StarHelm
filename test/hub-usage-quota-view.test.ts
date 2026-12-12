import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UNKNOWN,
  consistencyText,
  coverageText,
  formatTokens,
  formatTokensShort,
  meterShare,
  meterStatusText,
  percentText,
  poolStateText,
  resetText,
  seriesBars,
  totalsBasisText,
  usageTotals,
  windowText,
  type LocalUsageEntry,
  type UsageCounts,
} from '../web/src/usage-quota.js';

/**
 * The mapping of the report onto the board of the usage and the quota
 * (#96).
 *
 * The mapping is the part of the ui that decides what a person in front of
 * the screen reads. It is checked here without a browser, because the
 * browser is not always there.
 */

function counts(overrides: Partial<UsageCounts> = {}): UsageCounts {
  return {
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
    totalTokens: null,
    reported: 0,
    counted: 0,
    ...overrides,
  };
}

test('a count that is not there is not a zero', () => {
  assert.equal(formatTokens(null), UNKNOWN);
  assert.equal(formatTokens(0), '0', 'a count of zero is a count of zero');
  assert.equal(formatTokens(1234), '1,234', 'the number is written out as it is');
  assert.equal(formatTokensShort(null), UNKNOWN);
  assert.equal(formatTokensShort(12_345), '1.2 万');
});

test('the counts of a session that reported nothing are all unknown', () => {
  const totals = usageTotals(counts({ counted: 2 }));
  assert.equal(totals.input, UNKNOWN);
  assert.equal(totals.output, UNKNOWN);
  assert.equal(totals.cachedRead, UNKNOWN);
  assert.equal(totals.cachedWrite, UNKNOWN);
  assert.equal(totals.total, UNKNOWN);
  assert.equal(totals.known, false);
});

test('the counts of a session that reported a usage are shown as they are', () => {
  const totals = usageTotals(
    counts({
      inputTokens: 10,
      outputTokens: 5,
      cachedReadTokens: 100,
      cachedWriteTokens: 7,
      totalTokens: 122,
      reported: 1,
      counted: 1,
    }),
  );
  assert.equal(totals.input, '10');
  assert.equal(totals.output, '5');
  assert.equal(totals.cachedRead, '100');
  assert.equal(totals.cachedWrite, '7');
  assert.equal(totals.total, '122');
  assert.equal(totals.known, true);
});

test('the board says how much of a session is known', () => {
  assert.equal(coverageText(counts()), '');
  assert.equal(coverageText(counts({ counted: 2 })), '2 回合都没有报告用量');
  assert.equal(
    coverageText(counts({ reported: 1, counted: 2 })),
    '1 / 2 回合报告了用量',
  );
  assert.equal(coverageText(counts({ reported: 2, counted: 2 })), '2 回合都报告了用量');
});

test('the length of a window is read as a time', () => {
  assert.equal(windowText('PT5H'), '5 小时');
  assert.equal(windowText('P7D'), '7 天');
  assert.equal(windowText('PT30M'), '30 分钟');
  assert.equal(windowText('P1DT2H'), '1 天 2 小时');
  assert.equal(windowText(null), UNKNOWN);
});

test('the state of a quota is read in the words of a person', () => {
  assert.equal(poolStateText('available'), '可用');
  assert.equal(poolStateText('exhausted'), '已用尽');
  assert.equal(poolStateText('unavailable'), '不可用');
  assert.equal(poolStateText('something-else'), 'something-else');
  assert.equal(meterStatusText('ok'), '正常');
  assert.equal(meterStatusText('warning'), '接近上限');
  assert.equal(meterStatusText('exceeded'), '已用尽');
  assert.equal(meterStatusText(null), UNKNOWN);
});

test('the share of a window is a number between none and all of it', () => {
  assert.equal(meterShare(42.5), 0.425);
  assert.equal(meterShare(120), 1, 'a window over its limit is full');
  assert.equal(meterShare(-5), 0);
  assert.equal(meterShare(null), null, 'a window that was not measured has no share');
  assert.equal(percentText(null), UNKNOWN);
  assert.equal(percentText(42.5), '42.5%');
});

test('the time of a reset is read in the words of the browser', () => {
  assert.equal(resetText(null), UNKNOWN);
  assert.equal(resetText('not a time'), 'not a time');
  assert.notEqual(resetText('2026-12-12T15:00:00.000Z'), UNKNOWN);
});

test('the bars of the usage over time are relative to the biggest turn', () => {
  const bars = seriesBars([
    { at: 'a', inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 25 },
    { at: 'b', inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 100 },
    { at: 'c', inputTokens: null, outputTokens: null, cachedReadTokens: null, cachedWriteTokens: null, totalTokens: null },
  ]);
  assert.equal(bars.length, 3);
  assert.equal(bars[0]?.height, 0.25);
  assert.equal(bars[1]?.height, 1);
  assert.equal(bars[2]?.height, 0, 'a turn without a usage has no bar');
  assert.equal(bars[2]?.total, null);
});

test('the bars of a session without a usage are all empty', () => {
  const bars = seriesBars([
    { at: 'a', inputTokens: null, outputTokens: null, cachedReadTokens: null, cachedWriteTokens: null, totalTokens: null },
  ]);
  assert.equal(bars[0]?.height, 0);
});

test('the board says where the totals of a local record come from', () => {
  assert.equal(totalsBasisText('claude-code-cost-state'), 'Claude Code 自报合计');
  assert.equal(totalsBasisText('request-records'), '本机请求记录去重累加');
  assert.equal(totalsBasisText('unknown'), UNKNOWN);
});

test('a local record that does not add up says so', () => {
  const entry = (consistent: boolean | null): LocalUsageEntry => ({
    sessionId: 'local-1',
    cwd: 'C:\\repo',
    lastActivityAt: null,
    totals: counts(),
    totalsBasis: 'claude-code-cost-state',
    consistent,
    series: [],
  });
  assert.equal(consistencyText(entry(null)), '');
  assert.equal(consistencyText(entry(true)), '');
  assert.notEqual(consistencyText(entry(false)), '');
});
