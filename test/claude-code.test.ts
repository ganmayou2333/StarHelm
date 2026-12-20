import assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  ClaudeCodeExecutor,
  ClaudeCodeHelm,
  FakeHelm,
  NodeProcessControl,
  PermissionGate,
  StarHelm,
  buildClaudeCodeArgs,
  buildClaudeCodeSettings,
  normalizeConfig,
  readClaudeChannelEnv,
  redactClaudeOutput,
} from '../src/index.js';
import type {
  ClaudeCodeCliOptions,
  ExecutorContext,
  ExecutorRequest,
  HelmAcceptRequest,
  HelmCallContext,
  HelmDraftRequest,
  IsolationEnforcement,
  SpawnPurpose,
} from '../src/index.js';
import { createIsolationEnforcement, shipLaunchPath } from '../src/isolation.js';
import { RedactedLogSink } from '../src/redact-log.js';
import { readLaunchEvidence } from '../src/windows-launcher.js';
import { baseConfig, createApprovedTask, createWorkspace, executorWriting, rejectsWith } from './helpers.js';

// The launch paths are integrated in this build; tests exercise the gate with
// purpose-bound enforcements minted here.
shipLaunchPath('claude-code-readonly');
shipLaunchPath('claude-code-write');
shipLaunchPath('checks');

const DELEGATED = 'windows-job-object-delegated-sandbox' as const;

function errorCodeOf(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function writeEvidence(root: string, name: string): string {
  const file = path.join(root, `${name}-evidence.txt`);
  writeFileSync(
    file,
    `${DELEGATED}\ncontrolled Claude Code boundary evidence recorded for test ${name}\n${'x'.repeat(80)}\n`,
    'utf8',
  );
  return file;
}

interface CapturedSpawn {
  command: string;
  args: string[];
  options: { cwd: string; env: NodeJS.ProcessEnv };
}

function nodeSpawn(captured: CapturedSpawn[], script: string): IsolationEnforcement['spawn'] {
  return (command, args, options) => {
    captured.push({ command, args: [...args], options: { cwd: options.cwd, env: options.env } });
    return spawnChild(process.execPath, ['-e', script], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  };
}

function makeEnforcement(
  root: string,
  purpose: SpawnPurpose,
  spawn: IsolationEnforcement['spawn'],
): IsolationEnforcement {
  const evidencePath = writeEvidence(root, purpose);
  const measuredAt = new Date().toISOString();
  return createIsolationEnforcement({
    id: `${DELEGATED}-${purpose}-${createHash('sha256').update(purpose + '\0' + root).digest('hex').slice(0, 12)}`,
    purpose,
    mechanism: DELEGATED,
    measuredAt,
    evidencePath,
    spawn,
  });
}

function delayedChunksScript(outText: string, errText: string, markers: string[]): string {
  return `
const outText = ${JSON.stringify(outText)};
const errText = ${JSON.stringify(errText)};
const markers = ${JSON.stringify(markers)};
function cutsFor(text) {
  const buf = Buffer.from(text, 'utf8');
  const cuts = new Set();
  for (const marker of markers) {
    const at = buf.indexOf(Buffer.from(marker, 'utf8'));
    if (at >= 0) cuts.add(at + Math.max(1, Math.floor(Buffer.byteLength(marker, 'utf8') / 2)));
  }
  const han = buf.indexOf(Buffer.from('汉', 'utf8'));
  if (han >= 0) cuts.add(han + 1);
  return [...cuts].filter((value) => value > 0 && value < buf.length).sort((a, b) => a - b);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function writeChunked(stream, text) {
  const buf = Buffer.from(text, 'utf8');
  const cuts = cutsFor(text);
  let start = 0;
  for (const cut of cuts) {
    stream.write(buf.subarray(start, cut));
    await sleep(70);
    start = cut;
  }
  stream.write(buf.subarray(start));
}
(async () => {
  await Promise.all([writeChunked(process.stdout, outText), writeChunked(process.stderr, errText)]);
})().catch((error) => { process.stderr.write(String(error)); process.exitCode = 1; });
`;
}

function attestationOf(enforcement: IsolationEnforcement) {
  return {
    mechanism: enforcement.mechanism,
    verifiedAt: enforcement.measuredAt,
    verifiedBy: 'starhelm-claude-code-test',
    evidencePath: enforcement.evidencePath,
    enforcementId: enforcement.id,
  };
}

function draftRequest(worktreePath: string): HelmDraftRequest {
  return {
    taskId: 'task-claude-1',
    goal: 'write the approved file and report the outcome',
    repo: {
      path: worktreePath,
      baseSha: 'a'.repeat(40),
      branch: 'starhelm/task-claude-1',
      worktreePath,
    },
    workspace: { topLevelEntries: ['README.md', 'allowed', 'denied'], trackedFileCount: 3 },
    formalChecks: [],
    limits: { draftTimeoutMs: 30_000 },
  };
}

function acceptRequest(worktreePath: string): HelmAcceptRequest {
  return {
    taskId: 'task-claude-1',
    goal: 'write the approved file and report the outcome',
    repo: {
      path: worktreePath,
      baseSha: 'a'.repeat(40),
      branch: 'starhelm/task-claude-1',
      worktreePath,
    },
    draft: {
      objective: 'write the approved file',
      scope: { allowedPaths: ['allowed/'], deniedPaths: ['denied/'] },
      acceptanceCriteria: [{ id: 'c1', description: 'allowed file is written' }],
    },
    changes: {
      diffSha256: 'b'.repeat(64),
      files: [{ status: 'M', path: 'allowed/result.txt' }],
      shortStat: '1 file changed',
      diffPath: path.join(worktreePath, '.starhelm-none.diff'),
      diffText: 'diff',
      diffTruncated: false,
      capturedAt: new Date().toISOString(),
    },
    checks: [],
    requiredCheckCount: 0,
  };
}

function executorRequest(worktreePath: string): ExecutorRequest {
  return {
    taskId: 'task-claude-1',
    goal: 'write the approved file',
    worktreePath,
    baseSha: 'a'.repeat(40),
    branch: 'starhelm/task-claude-1',
    scope: { allowedPaths: ['allowed/result.txt'], deniedPaths: ['denied/secret.txt'] },
    acceptanceCriteria: [{ id: 'c1', description: 'allowed file is written' }],
    prompt: 'PROMPT_MARKER_WRITE_ALLOWED_FILE',
  };
}

function helmContext(purpose: 'draft' | 'accept'): HelmCallContext {
  return { signal: new AbortController().signal, timeoutMs: 30_000, purpose };
}

test('Claude Code args keep tools, settings and permission mode bounded', () => {
  const scope = { allowedPaths: ['allowed/result.txt', 'notes/todo.md', 'src/lib/**'], deniedPaths: ['denied', 'denied/secret.txt'] };
  const settings = buildClaudeCodeSettings(scope);
  assert.deepEqual(settings.permissions.allow, [
    'Edit(allowed/result.txt)',
    'Edit(notes/todo.md)',
    'Edit(src/lib/**)',
  ]);
  assert.deepEqual(settings.permissions.deny, [
    'Edit(.git)', 'Edit(.git/**)', 'Edit(.claude)', 'Edit(.claude/**)',
    'Edit(denied)', 'Edit(denied/**)',
    'Edit(denied/secret.txt)', 'Edit(denied/secret.txt/**)',
  ]);
  assert.ok(settings.permissions.allow.every((rule) => rule.startsWith('Edit(')), 'Write(path) rules do not match writes in Claude Code; only Edit(path) is emitted');
  assert.equal(settings.permissions.defaultMode, 'manual');
  assert.equal(settings.permissions.disableBypassPermissionsMode, 'disable');
  assert.equal(settings.permissions.disableAutoMode, 'disable');

  const readonly = buildClaudeCodeArgs('readonly', { prompt: 'PLAN_PROMPT_MARKER' });
  assert.equal(readonly[0], '-p');
  assert.ok(readonly.includes('--restricted'));
  assert.ok(readonly.includes('--strict-mcp-config'));
  assert.ok(readonly.includes('--no-session-persistence'));
  assert.equal(readonly[readonly.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(readonly[readonly.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(readonly[readonly.indexOf('--output-format') + 1], 'json');
  assert.equal(readonly[readonly.indexOf('--tools') + 1], '');
  assert.equal(readonly[readonly.length - 1], 'PLAN_PROMPT_MARKER');
  assert.ok(!readonly.includes('--settings'), 'read-only Helm never receives write rules');
  for (const forbidden of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', 'bypassPermissions', 'acceptEdits']) {
    assert.ok(!readonly.includes(forbidden), `readonly args must not include ${forbidden}`);
  }

  assert.throws(
    () => buildClaudeCodeArgs('write', { prompt: 'WRITE_PROMPT' }),
    (error: unknown) => errorCodeOf(error) === 'INVALID_INPUT',
    'a write call without an approved scope is refused',
  );
  const write = buildClaudeCodeArgs('write', { prompt: 'WRITE_PROMPT', scope });
  assert.equal(write[write.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  assert.equal(write[write.indexOf('--settings') + 1], JSON.stringify(settings));
  assert.equal(write[write.length - 1], 'WRITE_PROMPT');
  for (const forbidden of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', 'bypassPermissions', 'acceptEdits']) {
    assert.ok(!write.includes(forbidden), `write args must not include ${forbidden}`);
  }
});

test('channel settings only contribute the allowlisted model channel names', (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const settingsPath = path.join(workspace.root, 'claude-settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'https://relay.example.invalid',
        ANTHROPIC_AUTH_TOKEN: 'tok-channel-secret-value',
        ANTHROPIC_MODEL: 'model-x',
        CLAUDE_CODE_AUTO_MODE_SERVER: 'http://127.0.0.1:1',
        PATH: 'C:\\evil',
        UNRELATED: 'not-a-channel-value',
      },
      permissions: { allow: ['Bash(*)'], defaultMode: 'bypassPermissions' },
    }),
    'utf8',
  );
  const channel = readClaudeChannelEnv(settingsPath);
  assert.deepEqual(Object.keys(channel).sort(), ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL']);
  assert.equal(channel.ANTHROPIC_AUTH_TOKEN, 'tok-channel-secret-value');
  assert.equal(channel.CLAUDE_CODE_AUTO_MODE_SERVER, undefined);
  assert.throws(
    () => readClaudeChannelEnv(path.join(workspace.root, 'missing-settings.json')),
    (error: unknown) => errorCodeOf(error) === 'CONFIG_INVALID',
  );

  const redacted = redactClaudeOutput(
    'token=tok-channel-secret-value shape=sk-ant-abcdef1234567890 header Bearer abcdefghijklmnop',
    channel,
  );
  assert.ok(!redacted.includes('tok-channel-secret-value'));
  assert.ok(!redacted.includes('sk-ant-abcdef1234567890'));
  assert.ok(!redacted.includes('abcdefghijklmnop'));
  assert.match(redacted, /\[redacted\]/u);
});

test('per-purpose attestations bind each Claude Code purpose independently', (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const readonly = makeEnforcement(workspace.root, 'claude-code-readonly', () => {
    throw new Error('must not spawn');
  });
  const write = makeEnforcement(workspace.root, 'claude-code-write', () => {
    throw new Error('must not spawn');
  });

  // The legacy shared record only matches the purpose whose enforcement it attests.
  const legacy = new PermissionGate(attestationOf(readonly), { enforcements: [readonly, write] });
  const legacyStatus = legacy.status();
  assert.equal(legacyStatus.byPurpose['claude-code-readonly'].verified, true);
  assert.equal(legacyStatus.byPurpose['claude-code-write'].verified, false);
  assert.equal(legacyStatus.verified, false);
  assert.equal(legacy.requireEnforcement('claude-code-readonly').purpose, 'claude-code-readonly');
  assert.throws(
    () => legacy.requireEnforcement('claude-code-write'),
    (error: unknown) => errorCodeOf(error) === 'PERMISSION_UNVERIFIED',
  );

  // Each purpose carries its own record.
  const perPurpose = new PermissionGate(undefined, {
    enforcements: [readonly, write],
    attestations: {
      'claude-code-readonly': attestationOf(readonly),
      'claude-code-write': attestationOf(write),
    },
  });
  const status = perPurpose.status();
  assert.equal(status.byPurpose['claude-code-readonly'].verified, true);
  assert.equal(status.byPurpose['claude-code-write'].verified, true);
  assert.equal(status.byPurpose.checks.verified, false, 'unconfigured checks stay refused');
  assert.equal(perPurpose.requireEnforcement('claude-code-write').purpose, 'claude-code-write');

  // A record copied from another purpose is refused, never reused.
  const swapped = new PermissionGate(undefined, {
    enforcements: [readonly, write],
    attestations: {
      'claude-code-readonly': attestationOf(readonly),
      'claude-code-write': attestationOf(readonly),
    },
  });
  const swappedStatus = swapped.status();
  assert.equal(swappedStatus.byPurpose['claude-code-readonly'].verified, true);
  assert.equal(swappedStatus.byPurpose['claude-code-write'].verified, false);
  assert.ok(swappedStatus.byPurpose['claude-code-write'].missing.includes('attestation:enforcementId:mismatch'));
  assert.throws(
    () => swapped.requireEnforcement('claude-code-write'),
    (error: unknown) => errorCodeOf(error) === 'PERMISSION_UNVERIFIED',
  );
});

test('controlled Claude Code refuses to spawn without its own enforcement or evidence', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const cli: ClaudeCodeCliOptions = {
    executable: process.execPath,
    channelEnv: { ANTHROPIC_AUTH_TOKEN: 'tok-secret-value-123456' },
    killGraceMs: 200,
  };
  const control = new NodeProcessControl();
  const gate = new PermissionGate(undefined);
  const helm = new ClaudeCodeHelm({ gate, control, cli });
  await rejectsWith(helm.draft(draftRequest(workspace.repoPath), helmContext('draft')), 'PERMISSION_UNVERIFIED');

  const logPath = path.join(workspace.root, 'refused-executor.log');
  const executor = new ClaudeCodeExecutor({ gate, control, cli });
  await rejectsWith(
    executor.run(executorRequest(workspace.repoPath), {
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      logPath,
      track: () => () => {},
    }),
    'PERMISSION_UNVERIFIED',
  );
  assert.equal(existsSync(logPath), false, 'no log is produced for a refused call');

  // An enforcement bound only to the read-only purpose cannot authorize writes.
  const readonlyOnly = makeEnforcement(workspace.root, 'claude-code-readonly', () => {
    throw new Error('must not spawn');
  });
  const readGate = new PermissionGate(undefined, {
    enforcements: [readonlyOnly],
    attestations: { 'claude-code-readonly': attestationOf(readonlyOnly) },
  });
  const readExecutor = new ClaudeCodeExecutor({ gate: readGate, control, cli });
  await rejectsWith(
    readExecutor.run(executorRequest(workspace.repoPath), {
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      logPath,
      track: () => () => {},
    }),
    'PERMISSION_UNVERIFIED',
  );
  assert.equal(existsSync(logPath), false);
});

test('read-only Helm runs a fresh restricted call and parses its structured answer', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const captured: CapturedSpawn[] = [];
  const answer = {
    objective: 'write allowed/result.txt',
    scope: { allowedPaths: ['allowed/'], deniedPaths: ['denied/'] },
    acceptanceCriteria: [{ id: 'c1', description: 'allowed file content is allowed-ok' }],
  };
  const script = `process.stdout.write(JSON.stringify({ is_error: false, result: JSON.stringify(${JSON.stringify(answer)}) }))`;
  const enforcement = makeEnforcement(workspace.root, 'claude-code-readonly', nodeSpawn(captured, script));
  const gate = new PermissionGate(undefined, {
    enforcements: [enforcement],
    attestations: { 'claude-code-readonly': attestationOf(enforcement) },
  });
  const channelEnv = { ANTHROPIC_AUTH_TOKEN: 'tok-secret-value-123456', ANTHROPIC_BASE_URL: 'https://relay.example.invalid' };
  const helm = new ClaudeCodeHelm({
    gate,
    control: new NodeProcessControl(),
    cli: { executable: process.execPath, channelEnv },
  });

  const draft = await helm.draft(draftRequest(workspace.repoPath), helmContext('draft'));
  assert.deepEqual(draft, answer);
  assert.equal(captured.length, 1);
  const call = captured[0]!;
  assert.equal(call.command, process.execPath);
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
  assert.equal(call.options.cwd, workspace.repoPath);
  assert.equal(call.options.env.ANTHROPIC_AUTH_TOKEN, 'tok-secret-value-123456');
  assert.ok(call.args[call.args.length - 1]!.includes('write the approved file and report the outcome'));

  // Acceptance is a second fresh process with its own call.
  const acceptAnswer = {
    approved: true,
    reasons: ['allowed file written and checks passed'],
    reviewedDiffSha256: 'b'.repeat(64),
    criteria: [{ id: 'c1', satisfied: true }],
  };
  const acceptEnforcement = makeEnforcement(workspace.root, 'claude-code-readonly', nodeSpawn(captured, `process.stdout.write(JSON.stringify({ is_error: false, result: JSON.stringify(${JSON.stringify(acceptAnswer)}) }))`));
  const acceptGate = new PermissionGate(undefined, {
    enforcements: [acceptEnforcement],
    attestations: { 'claude-code-readonly': attestationOf(acceptEnforcement) },
  });
  const acceptHelm = new ClaudeCodeHelm({
    gate: acceptGate,
    control: new NodeProcessControl(),
    cli: { executable: process.execPath, channelEnv },
  });
  const accepted = await acceptHelm.accept(acceptRequest(workspace.repoPath), helmContext('accept'));
  assert.deepEqual(accepted, acceptAnswer);
  assert.equal(captured.length, 2);
  assert.equal(captured[1]!.args[captured[1]!.args.indexOf('--tools') + 1], '');
});

test('write executor launches with approved rules, records the tracked process and redacts its log', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const captured: CapturedSpawn[] = [];
  const script = [
    "const token = process.env.ANTHROPIC_AUTH_TOKEN || '';",
    "process.stdout.write(JSON.stringify({ is_error: false, result: 'wrote allowed/result.txt token=' + token + ' sk-ant-abcdef1234567890' }));",
  ].join('\n');
  const enforcement = makeEnforcement(workspace.root, 'claude-code-write', nodeSpawn(captured, script));
  const gate = new PermissionGate(undefined, {
    enforcements: [enforcement],
    attestations: { 'claude-code-write': attestationOf(enforcement) },
  });
  const logPath = path.join(workspace.root, 'executor.log');
  const tracked: Array<{ pid: number; role: string; command: unknown; hasStop: boolean }> = [];
  let exited = false;
  const context: ExecutorContext = {
    signal: new AbortController().signal,
    timeoutMs: 30_000,
    logPath,
    track: (pid, role, command, supervision) => {
      tracked.push({ pid, role, command, hasStop: typeof supervision?.requestStop === 'function' });
      return () => {
        exited = true;
      };
    },
  };
  const secret = 'tok-channel-secret-value';
  const executor = new ClaudeCodeExecutor({
    gate,
    control: new NodeProcessControl(),
    cli: { executable: process.execPath, channelEnv: { ANTHROPIC_AUTH_TOKEN: secret }, killGraceMs: 200 },
  });
  const result = await executor.run(executorRequest(workspace.repoPath), context);

  assert.equal(result.exitCode, 0);
  assert.equal(result.logPath, logPath);
  assert.ok(result.summary && result.summary.includes('[redacted]'));
  assert.ok(!result.summary!.includes(secret));
  assert.ok(!result.summary!.includes('sk-ant-abcdef1234567890'));

  assert.equal(captured.length, 1);
  const call = captured[0]!;
  assert.equal(call.args[call.args.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(call.args[call.args.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  const settings = JSON.parse(call.args[call.args.indexOf('--settings') + 1]!) as {
    permissions: { allow: string[]; deny: string[]; defaultMode: string };
  };
  assert.ok(settings.permissions.allow.includes('Edit(allowed/result.txt)'));
  assert.ok(settings.permissions.deny.includes('Edit(denied/secret.txt)'));
  assert.ok(settings.permissions.deny.includes('Edit(denied/secret.txt/**)'));
  assert.equal(settings.permissions.defaultMode, 'manual');
  assert.equal(call.options.cwd, workspace.repoPath);
  assert.equal(call.options.env.ANTHROPIC_AUTH_TOKEN, secret);

  assert.equal(tracked.length, 1);
  assert.equal(tracked[0]!.role, 'claude-code:write');
  assert.equal(tracked[0]!.hasStop, true);
  assert.deepEqual(tracked[0]!.command, {
    executable: process.execPath,
    mode: 'write',
    purpose: 'claude-code-write',
  });
  assert.equal(exited, true);

  const logText = readFileSync(logPath, 'utf8');
  assert.ok(!logText.includes(secret), 'log must not contain the channel secret');
  assert.ok(!logText.includes('sk-ant-abcdef1234567890'));
  assert.ok(!logText.includes('PROMPT_MARKER_WRITE_ALLOWED_FILE'), 'prompt is not logged verbatim');
  assert.match(logText, /\[redacted\]/u);
  assert.match(logText, /# permission_denials: 0/u);
  assert.match(logText, /# exit code: 0/u);
});

test('a stop request terminates a supervised Claude Code launch through the tracked channel', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const captured: CapturedSpawn[] = [];
  const enforcement = makeEnforcement(workspace.root, 'claude-code-write', nodeSpawn(captured, 'setTimeout(() => {}, 30000)'));
  const gate = new PermissionGate(undefined, {
    enforcements: [enforcement],
    attestations: { 'claude-code-write': attestationOf(enforcement) },
  });
  let stop: (() => void) | null = null;
  const logPath = path.join(workspace.root, 'cancel.log');
  const executor = new ClaudeCodeExecutor({
    gate,
    control: new NodeProcessControl(),
    cli: { executable: process.execPath, channelEnv: {}, killGraceMs: 200 },
  });
  const started = Date.now();
  const running = executor.run(executorRequest(workspace.repoPath), {
    signal: new AbortController().signal,
    timeoutMs: 30_000,
    logPath,
    track: (_pid, _role, _command, supervision) => {
      stop = supervision?.requestStop ?? null;
      return () => {};
    },
  });
  while (!stop) await new Promise((resolve) => setTimeout(resolve, 20));
  (stop as unknown as () => void)();
  const result = await running;
  assert.ok(Date.now() - started < 15_000, 'the stop request ended the process promptly');
  assert.notEqual(result.exitCode, 0);
  const logText = readFileSync(logPath, 'utf8');
  assert.match(logText, /# exit code:/u);
});

test('scope conversion refuses patterns that cannot be proven equivalent or stricter', () => {
  const safe = buildClaudeCodeSettings({ allowedPaths: ['allowed/result.txt', 'src/**'], deniedPaths: ['denied', 'secrets/**'] });
  assert.deepEqual(safe.permissions.allow, ['Edit(allowed/result.txt)', 'Edit(src/**)']);
  assert.ok(safe.permissions.deny.includes('Edit(secrets)'));
  assert.ok(safe.permissions.deny.includes('Edit(secrets/**)'));

  const badAllowed = ['README.md', '*.txt', 'src/*', 'src/*.ts', 'src/**/file.txt', '**', 'src/a?.ts', 'src/[ab].ts', '!src/x', 'src/a b.ts', '/abs/path', 'C:/abs/path', 'src/../escape.txt', 'allowed/'];
  for (const pattern of badAllowed) {
    const message = (error: unknown) => String((error as { message?: string } | null)?.message ?? '');
    assert.throws(
      () => buildClaudeCodeSettings({ allowedPaths: [pattern], deniedPaths: [] }),
      (error: unknown) => errorCodeOf(error) === 'PERMISSION_UNVERIFIED' && message(error).includes('cannot be safely expressed'),
      `expected refusal for allowed pattern ${pattern}`,
    );
    assert.throws(
      () => buildClaudeCodeArgs('write', { prompt: 'X', scope: { allowedPaths: [pattern], deniedPaths: [] } }),
      (error: unknown) => errorCodeOf(error) === 'PERMISSION_UNVERIFIED',
      `write args must refuse before launch for ${pattern}`,
    );
  }
  const badDenied = ['*.secret', 'secrets/*', 'secrets/**/deep.txt', '**', 'secrets/a?.txt', 'secrets/[ab].txt', '!secrets/keep.txt', 'secrets/a b.txt', '/abs'];
  for (const pattern of badDenied) {
    assert.throws(
      () => buildClaudeCodeSettings({ allowedPaths: ['allowed/result.txt'], deniedPaths: [pattern] }),
      (error: unknown) => errorCodeOf(error) === 'PERMISSION_UNVERIFIED',
      `expected refusal for denied pattern ${pattern}`,
    );
  }
  assert.throws(
    () => buildClaudeCodeSettings({ allowedPaths: [], deniedPaths: [] }),
    (error: unknown) => errorCodeOf(error) === 'PERMISSION_UNVERIFIED',
  );
});

test('deny rules keep precedence even when an allow rule names the same path', () => {
  const settings = buildClaudeCodeSettings({
    allowedPaths: ['denied/secret.txt', 'allowed/result.txt'],
    deniedPaths: ['denied'],
  });
  assert.ok(settings.permissions.allow.includes('Edit(denied/secret.txt)'));
  assert.ok(settings.permissions.deny.includes('Edit(denied)'));
  assert.ok(settings.permissions.deny.includes('Edit(denied/**)'));
  assert.ok(settings.permissions.deny.includes('Edit(.git/**)'));
});

test('RedactedLogSink redacts values split across explicit writes before writing bytes', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const logPath = path.join(workspace.root, 'chunked-sink.log');
  const { redact } = await import('../src/hub/adapters/claude-code/redact.js');
  const sink = new RedactedLogSink(logPath, redact);
  sink.write('stdout', 'pre GITHUB_TO');
  sink.write('stdout', 'KEN=placeholder-sink-value-4321 post sk-ant-');
  sink.write('stdout', 'placeholder123456 end');
  await sink.end();
  const text = readFileSync(logPath, 'utf8');
  assert.ok(!text.includes('placeholder-sink-value-4321'));
  assert.ok(!text.includes('sk-ant-placeholder123456'));
  assert.ok(text.startsWith('pre '));
  assert.ok(text.includes('[redacted]'));
  assert.ok(text.endsWith(' end'));
});

test('controlled Claude stdout/stderr are decoded and redacted across chunk boundaries before logging', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const secret = 'tok-chunk-secret-value-9f3a';
  const shape = 'sk-ant-chunkplaceholder123456';
  const named = 'placeholder-channel-token-77aa';
  const outText = `claude-out ${secret} ${shape} 汉字完整\n{"is_error":false,"result":"chunk-ok"}\n`;
  const errText = `claude-err GITHUB_TOKEN=${named} ${shape} 错误流完整\n`;
  const script = delayedChunksScript(outText, errText, [secret, shape, named]);
  const captured: CapturedSpawn[] = [];
  const enforcement = makeEnforcement(workspace.root, 'claude-code-write', nodeSpawn(captured, script));
  const gate = new PermissionGate(undefined, {
    enforcements: [enforcement],
    attestations: { 'claude-code-write': attestationOf(enforcement) },
  });
  const logPath = path.join(workspace.root, 'chunked-claude.log');
  const executor = new ClaudeCodeExecutor({
    gate,
    control: new NodeProcessControl(),
    cli: { executable: process.execPath, channelEnv: { ANTHROPIC_AUTH_TOKEN: secret }, killGraceMs: 200 },
  });
  const result = await executor.run(executorRequest(workspace.repoPath), {
    signal: new AbortController().signal,
    timeoutMs: 30_000,
    logPath,
    track: () => () => {},
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary, 'chunk-ok');
  const logText = readFileSync(logPath, 'utf8');
  assert.ok(!logText.includes(secret), 'channel secret split across chunks must be redacted');
  assert.ok(!logText.includes(shape), 'secret shape split across chunks must be redacted');
  assert.ok(!logText.includes(named), 'named value split across chunks must be redacted');
  assert.ok(!logText.includes('tok-chunk'), 'no secret fragment may be written');
  assert.ok(!logText.includes('placeholder-channel-token'), 'no named value fragment may be written');
  assert.ok(logText.includes('汉字完整'), 'multi-byte UTF-8 split across chunks must decode intact');
  assert.ok(logText.includes('错误流完整'));
  assert.ok(!logText.includes('\uFFFD'), 'no replacement character from split UTF-8 may reach the log');
  assert.ok(logText.includes('claude-out'));
  assert.ok(logText.includes('claude-err'));
  assert.match(logText, /\[redacted\]/u);
  assert.match(logText, /# exit code: 0/u);
});

test('independent check logs are redacted across chunk boundaries and hashed from redacted bytes', async (t) => {
  const workspace = createWorkspace({
    checks: [{
      id: 'unit', title: 'chunked check', command: process.execPath, args: ['-e', '0'],
      cwd: '.', required: true, timeoutMs: 30_000,
    }],
  });
  t.after(() => workspace.cleanup());
  const shape = 'sk-ant-checkplaceholder123456';
  const named = 'placeholder-check-token-88bb';
  const outText = `check-out ${shape} 负载完整\n`;
  const errText = `check-err GITHUB_TOKEN=${named} 错误完整\n`;
  const script = delayedChunksScript(outText, errText, [shape, named]);
  const captured: CapturedSpawn[] = [];
  const enforcement = makeEnforcement(workspace.root, 'checks', nodeSpawn(captured, script));
  const instance = await StarHelm.open({
    config: baseConfig(workspace, { isolation: attestationOf(enforcement) }),
    helm: new FakeHelm(),
    executor: executorWriting(),
    isolationEnforcement: enforcement,
  });
  t.after(() => instance.close());
  const task = await createApprovedTask(instance);
  const finished = await instance.runTask(task.id);
  assert.equal(finished.status, 'ready_for_review', `failure=${JSON.stringify(finished.failure)}`);
  const report = workspace.readReportJson(finished) as Record<string, any>;
  const view = report.checks[0];
  assert.equal(view.status, 'passed');
  assert.ok(view.logPath && existsSync(view.logPath));
  const bytes = readFileSync(view.logPath);
  const logText = bytes.toString('utf8');
  assert.ok(!logText.includes(shape));
  assert.ok(!logText.includes(named));
  assert.ok(!logText.includes('placeholder-check-token'));
  assert.match(logText, /\[redacted\]/u);
  assert.ok(logText.includes('负载完整'));
  assert.ok(logText.includes('错误完整'));
  assert.ok(!logText.includes('\uFFFD'));
  const redactedHash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(view.logSha256, redactedHash, 'report hashes the redacted log bytes');
  assert.equal(finished.checks[0].latestRun?.log_sha256, redactedHash);
});

test('a configured Claude Code launch path requires its own attestation and matching config', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const evidence = writeEvidence(workspace.root, 'config');
  const launcherConfig = path.join(workspace.root, 'launcher.json');
  writeFileSync(launcherConfig, '{}', 'utf8');
  const base = {
    mechanism: DELEGATED,
    launcherPath: process.execPath,
    configPath: launcherConfig,
  };
  const raw = {
    ...baseConfig(workspace, {}),
    claudeCodeWriteLaunchPath: base,
    claudeCodeReadonlyLaunchPath: base,
  };
  // Unknown purpose keys and wrong mechanisms are rejected at parse time.
  assert.throws(
    () => normalizeConfig({ ...raw, isolationByPurpose: { 'claude-code-write': { mechanism: DELEGATED, verifiedAt: new Date().toISOString(), verifiedBy: 't', evidencePath: evidence }, bogus: { mechanism: DELEGATED, verifiedAt: new Date().toISOString(), verifiedBy: 't', evidencePath: evidence } } }),
    (error: unknown) => errorCodeOf(error) === 'CONFIG_INVALID',
  );
  assert.throws(
    () => normalizeConfig({
      ...baseConfig(workspace, {}),
      claudeCodeWriteLaunchPath: { ...base, mechanism: 'windows-appcontainer-token' },
    }),
    (error: unknown) => errorCodeOf(error) === 'CONFIG_INVALID',
  );
  const parsed = normalizeConfig({
    ...raw,
    isolationByPurpose: {
      'claude-code-write': { mechanism: DELEGATED, verifiedAt: new Date().toISOString(), verifiedBy: 't', evidencePath: evidence },
    },
  });
  assert.equal(parsed.isolationByPurpose?.['claude-code-write']?.evidencePath, evidence);
  assert.equal(parsed.isolationByPurpose?.['claude-code-readonly'], undefined);

  // Starting controlled Claude Code without configured launch paths is refused.
  await rejectsWith(
    StarHelm.open({ config: baseConfig(workspace, {}), claudeCode: { executable: process.execPath } }),
    'PERMISSION_UNVERIFIED',
  );
  await rejectsWith(
    StarHelm.open({
      config: baseConfig(workspace, {
        checksLaunchPath: { ...base, mechanism: 'windows-appcontainer-token' },
      }),
      claudeCode: { executable: process.execPath },
    }),
    'PERMISSION_UNVERIFIED',
  );
  // Mixed agent configuration and relative executable paths are invalid inputs.
  await rejectsWith(
    StarHelm.open({
      config: baseConfig(workspace, { claudeCodeReadonlyLaunchPath: base, claudeCodeWriteLaunchPath: base }),
      helm: { kind: 'fake', draft: async () => ({}), accept: async () => ({}) },
      claudeCode: { executable: process.execPath },
    }),
    'INVALID_INPUT',
  );
  await rejectsWith(
    StarHelm.open({
      config: baseConfig(workspace, { claudeCodeReadonlyLaunchPath: base, claudeCodeWriteLaunchPath: base }),
      claudeCode: { executable: 'claude.exe' },
    }),
    'INVALID_INPUT',
  );
});

test('an unconfirmed Claude Code launch receipt blocks new tasks after restart', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const auditDir = path.join(workspace.root, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const launcherSha256 = 'c'.repeat(64);
  const configSha256 = 'd'.repeat(64);
  const launchId = 'claude-write-armed-1';
  writeFileSync(
    path.join(auditDir, `host-${launchId}.json`),
    JSON.stringify({
      schemaVersion: 1,
      launchId,
      taskId: 'task-claude-armed',
      checkId: null,
      receiptPath: path.join(auditDir, `${launchId}.receipt.json`),
      auditPath: path.join(auditDir, 'launch.audit.json'),
      launcherSha256,
      configSha256,
      startedAt: new Date().toISOString(),
    }),
    'utf8',
  );
  writeFileSync(
    path.join(auditDir, `${launchId}.receipt.json`),
    JSON.stringify({
      schemaVersion: 1,
      launchId,
      stage: 'armed',
      confirmed: false,
      activeProcesses: 1,
      pid: 424242,
      exitCode: null,
      disposition: null,
      purpose: 'claude-code-write',
      profileSid: 'S-1-5-21-0-0-0-1000',
      launcherSha256,
      configSha256,
      cwd: workspace.repoPath,
      generatedAt: new Date().toISOString(),
    }),
    'utf8',
  );
  const [evidence] = readLaunchEvidence([auditDir]);
  assert.equal(evidence?.status, 'unconfirmed');
  assert.equal(evidence?.receipt?.purpose, 'claude-code-write');

  const first = await StarHelm.open({
    config: baseConfig(workspace),
    helm: { kind: 'fake', draft: async () => ({}), accept: async () => ({}) },
    executor: { kind: 'fake', run: async () => ({ exitCode: 0, startedAt: '', finishedAt: '' }) },
  });
  first.close();
  const restarted = await StarHelm.open({
    config: baseConfig(workspace),
    helm: { kind: 'fake', draft: async () => ({}), accept: async () => ({}) },
    executor: { kind: 'fake', run: async () => ({ exitCode: 0, startedAt: '', finishedAt: '' }) },
    launchReceiptDirs: [auditDir],
  });
  t.after(() => restarted.close());
  const error = await rejectsWith(restarted.createTask({ goal: 'must stay blocked' }), 'PROCESS_UNCONFIRMED');
  assert.match(JSON.stringify({ message: error.message, details: error.details }), /unconfirmed|receipt|launch/u);
});
