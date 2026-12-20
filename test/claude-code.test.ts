import assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  ClaudeCodeExecutor,
  ClaudeCodeHelm,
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
} from '../src/index.js';
import { createIsolationEnforcement, shipLaunchPath } from '../src/isolation.js';
import { readLaunchEvidence } from '../src/windows-launcher.js';
import { baseConfig, createWorkspace, rejectsWith } from './helpers.js';

// The Claude Code launch paths are integrated in this build; tests exercise the
// gate with purpose-bound enforcements minted here.
shipLaunchPath('claude-code-readonly');
shipLaunchPath('claude-code-write');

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
  purpose: 'claude-code-readonly' | 'claude-code-write',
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
    scope: { allowedPaths: ['allowed/'], deniedPaths: ['denied/secret.txt'] },
    acceptanceCriteria: [{ id: 'c1', description: 'allowed file is written' }],
    prompt: 'PROMPT_MARKER_WRITE_ALLOWED_FILE',
  };
}

function helmContext(purpose: 'draft' | 'accept'): HelmCallContext {
  return { signal: new AbortController().signal, timeoutMs: 30_000, purpose };
}

test('Claude Code args keep tools, settings and permission mode bounded', () => {
  const scope = { allowedPaths: ['allowed/', 'notes/todo.md'], deniedPaths: ['denied/secret.txt'] };
  const settings = buildClaudeCodeSettings(scope);
  assert.deepEqual(settings.permissions.allow, [
    'Write(allowed)', 'Edit(allowed)', 'Write(allowed/**)', 'Edit(allowed/**)',
    'Write(notes/todo.md)', 'Edit(notes/todo.md)', 'Write(notes/todo.md/**)', 'Edit(notes/todo.md/**)',
  ]);
  assert.ok(settings.permissions.deny.includes('Write(.git/**)'));
  assert.ok(settings.permissions.deny.includes('Edit(.claude/**)'));
  assert.ok(settings.permissions.deny.includes('Write(denied/secret.txt)'));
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
  assert.ok(settings.permissions.allow.includes('Write(allowed/**)'));
  assert.ok(settings.permissions.deny.includes('Write(denied/secret.txt)'));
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
