import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { buildCodexArgs, extractStructuredAnswer } from '../src/codex.js';
import { isStarHelmError } from '../src/errors.js';

// Calibration record: codex-cli 0.172.0 (Windows x64) emits `--json` as a JSONL
// event stream; the structured answer travels inside an agent_message item.
const SAMPLE_STREAM = [
  '{"type":"thread.started","thread_id":"01a21d10-ea42-7753-9bab-8694af2a49b7"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Codex is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.\\n  user (C:\\\\Users\\\\HikariFly\\\\.codex\\\\config.toml): `mcp_servers.asus.toolCallTimeoutMs` is ignored."}}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_2","type":"error","message":"Codex could not update marketplace `stylus-nexus`: git ls-remote marketplace source failed with status exit code: 128: fatal: unable to access \'https://github.com/stylusnexus/agent-plugins.git/\': CONNECT tunnel failed, response 502"}}',
  '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"{\\"objective\\":\\"fix the bug\\",\\"scope\\":{\\"allowedPaths\\":[\\"src/app.ts\\"],\\"deniedPaths\\":[]},\\"acceptanceCriteria\\":[{\\"id\\":\\"c1\\",\\"description\\":\\"tests pass\\"}]}"}}',
  '{"type":"turn.completed","usage":{"input_tokens":66580,"cached_input_tokens":4096,"output_tokens":5}}',
].join('\n');

test('a codex 0.172.0 JSONL event stream yields the structured answer inside the agent message', () => {
  const answer = extractStructuredAnswer(SAMPLE_STREAM) as Record<string, unknown>;
  assert.equal(answer.objective, 'fix the bug');
  const scope = answer.scope as Record<string, unknown>;
  assert.deepEqual(scope.allowedPaths, ['src/app.ts']);
});

test('a fenced agent message still parses', () => {
  const stream = [
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"```json\\n{\\"approved\\":true,\\"reasons\\":[\\"ok\\"]}\\n```"}}',
    '{"type":"turn.completed"}',
  ].join('\n');
  const answer = extractStructuredAnswer(stream) as Record<string, unknown>;
  assert.equal(answer.approved, true);
});

test('a single raw JSON object without an event stream still parses (legacy shape)', () => {
  const answer = extractStructuredAnswer('{"approved":false,"reasons":["nope"]}') as Record<string, unknown>;
  assert.equal(answer.approved, false);
});

test('a stream without an agent message is a typed failure, not a crash', () => {
  const stream = [
    '{"type":"thread.started","thread_id":"t"}',
    '{"type":"turn.completed"}',
  ].join('\n');
  assert.throws(
    () => extractStructuredAnswer(stream),
    (error: unknown) => isStarHelmError(error) && error.code === 'HELM_CALL_FAILED' &&
      /JSON object|structured answer/u.test(error.message),
  );
});

test('non-JSON noise alone is a typed failure', () => {
  assert.throws(
    () => extractStructuredAnswer('garbage\r\nmore garbage'),
    (error: unknown) => isStarHelmError(error) && error.code === 'HELM_CALL_FAILED',
  );
});

test('pinned flags match the calibrated codex-cli 0.172.0 surface', () => {
  const readOnly = buildCodexArgs('read-only', { workdir: 'C:\\repo', prompt: 'p' });
  assert.deepEqual(readOnly, ['exec', '--sandbox', 'read-only', '--cd', pathResolve('C:\\repo'), '--json', '--skip-git-repo-check', 'p']);
  const write = buildCodexArgs('workspace-write', { workdir: 'C:\\w', prompt: 'p' });
  assert.deepEqual(write, [
    'exec', '--sandbox', 'workspace-write', '--cd', pathResolve('C:\\w'), '--json', '--skip-git-repo-check',
    '-c', 'sandbox_workspace_write.network_access=false', 'p',
  ]);
  assert.throws(
    () => buildCodexArgs('read-only', { workdir: 'C:\\repo', prompt: 'p', extraArgs: ['--full-auto'] }),
    (error: unknown) => isStarHelmError(error) && error.code === 'INVALID_INPUT',
  );
});

const pathResolve = (value: string): string => path.resolve(value);

test('a real event stream whose agent message is not JSON is a typed failure', () => {
  const stream = [
    '{"type":"thread.started","thread_id":"t"}',
    '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"I could not complete the review."}}',
    '{"type":"turn.completed"}',
  ].join('\n');
  assert.throws(
    () => extractStructuredAnswer(stream),
    (error: unknown) => isStarHelmError(error) && error.code === 'HELM_CALL_FAILED' &&
      /JSON object|structured answer/u.test(error.message),
  );
});
