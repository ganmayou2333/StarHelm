/**
 * Controlled Claude Code execution and read-only Helm calls (Issue #118).
 *
 * This module is separate from the ordinary Claude Code ACP adapter used by
 * hub sessions. An ordinary session keeps its own permission behavior; a
 * controlled task never reuses it.
 *
 * Every call starts one fresh Claude Code CLI process through a purpose-bound
 * Windows launcher enforcement:
 *
 * - `claude-code-readonly` (Helm draft and acceptance) runs with no tools and
 *   no session persistence;
 * - `claude-code-write` (execution agent) runs the Claude Code binary in its
 *   restricted mode, with only file tools, no MCP servers, no user/project
 *   settings, manual permission mode and no interactive prompt approval. The
 *   only file write rules allowed are the approved task scope; denied and
 *   protected paths stay denied. The model channel environment is read from
 *   the operator's Claude settings (only the channel allowlist) and handed to
 *   the launcher separately from the tool permissions. Secrets are never put
 *   into arguments or logs.
 *
 * The Windows launcher confines the process tree in a Job and writes durable
 * launch receipts; the write boundary inside the worktree is carried by the
 * payload's own restricted tool permission system, so reports label it as a
 * delegated sandbox, never as AppContainer file-system isolation.
 */

import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { RedactedLogSink } from './redact-log.js';
import type {
  ExecutionAgent,
  ExecutorContext,
  ExecutorRequest,
  ExecutorResult,
  HelmAcceptRequest,
  HelmAgent,
  HelmCallContext,
  HelmDraftRequest,
  HelmScope,
} from './agents.js';
import { ErrorCode, StarHelmError, fail, messageOf } from './errors.js';
import { redact } from './hub/adapters/claude-code/redact.js';
import type { IsolationEnforcement } from './isolation.js';
import type { PermissionGate } from './permissions.js';
import type { ProcessControl, SupervisedCheck } from './processes.js';
import { requestCancelLaunch } from './windows-launcher.js';

/** Environment names that may carry the operator's model channel to Claude Code. */
export const CLAUDE_CODE_CHANNEL_ENV_ALLOWLIST: readonly string[] = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_EXECUTABLE',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];

const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|API_KEY|AUTH)/iu;

/** Options of the controlled Claude Code CLI agents. */
export interface ClaudeCodeCliOptions {
  /** Absolute path to the Claude Code CLI binary (hash-allowlisted by the launcher config). */
  readonly executable: string;
  /** Optional model alias/id passed as `--model`; credentials stay in the channel environment. */
  readonly model?: string;
  /**
   * Operator Claude settings file carrying the model channel `env` map.
   * Defaults to `~/.claude/settings.json`. Only the channel allowlist is read.
   */
  readonly channelSettingsPath?: string;
  /** Explicit channel environment values (tests or callers that already resolved them). */
  readonly channelEnv?: Readonly<Record<string, string>>;
  /** Grace before escalating a stop request to a process-tree kill. */
  readonly killGraceMs?: number;
  /** Maximum captured stdout/stderr bytes for one call. */
  readonly maxOutputBytes?: number;
}

export interface ClaudeCodePermissionSettings {
  readonly permissions: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
    readonly defaultMode: 'manual';
    readonly disableBypassPermissionsMode: 'disable';
    readonly disableAutoMode: 'disable';
  };
}

// Claude Code reads file permission paths as gitignore patterns (single leading
// / anchors settings, bare filenames match at any depth). StarHelm's pathInScope
// has different rules. Only path shapes whose mapping is provably equivalent
// (allow) or stricter (deny) are accepted; everything else is refused before a
// process starts instead of being translated optimistically.
const SAFE_CLAUDE_SEGMENT = /^[A-Za-z0-9._-]+$/u;

interface ScopePathPattern {
  readonly raw: string;
  readonly normalized: string;
  readonly segments: string[];
}

function scopeConversionError(
  kind: 'allowed' | 'denied',
  raw: unknown,
  reason: string,
): never {
  const pathText = typeof raw === 'string' ? JSON.stringify(raw) : String(raw);
  return fail(
    ErrorCode.PermissionUnverified,
    `approved scope ${kind} path ${pathText} cannot be safely expressed as a Claude Code file-permission rule: ${reason}`,
    { kind, path: raw, reason },
  );
}

function normalizeScopePatternForClaude(raw: unknown, kind: 'allowed' | 'denied'): ScopePathPattern {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return scopeConversionError(kind, raw, 'path must be a non-empty string');
  }
  const normalized = raw.replace(/\\/gu, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) {
    return scopeConversionError(kind, raw, 'absolute or drive-qualified paths are not repository-relative');
  }
  if (normalized.endsWith('/')) {
    return scopeConversionError(kind, raw, 'trailing slash is not a canonical repository-relative path');
  }
  if (normalized.includes('\0')) {
    return scopeConversionError(kind, raw, 'path contains NUL');
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return scopeConversionError(kind, raw, 'path contains empty, "." or ".." segments');
  }
  for (const segment of segments) {
    if (segment !== '**' && segment.includes('**')) {
      return scopeConversionError(kind, raw, 'consecutive ** must be a whole path segment');
    }
  }
  return { raw, normalized, segments };
}

/**
 * Builds the Claude Code settings for one approved task scope.
 *
 * Claude Code evaluates deny rules before allow rules and matches Edit(path)
 * for both the Edit and Write tools (Write(path) rules are accepted but never
 * match a write). Every allow pattern must map to an equivalent or narrower
 * rule; every deny pattern must map to an equal or broader rule so denied paths
 * stay denied. Anything outside the provable subset refuses the launch.
 */
export function buildClaudeCodeSettings(scope: HelmScope): ClaudeCodePermissionSettings {
  if (!scope || !Array.isArray(scope.allowedPaths) || !Array.isArray(scope.deniedPaths)) {
    fail(ErrorCode.InvalidInput, 'Claude Code settings require a scope with allowedPaths and deniedPaths arrays');
  }
  const allow: string[] = [];
  const deny: string[] = ['Edit(.git)', 'Edit(.git/**)', 'Edit(.claude)', 'Edit(.claude/**)'];
  for (const raw of scope.allowedPaths) {
    const pattern = normalizeScopePatternForClaude(raw, 'allowed');
    const last = pattern.segments[pattern.segments.length - 1];
    if (last === '**') {
      const prefix = pattern.segments.slice(0, -1);
      if (prefix.length === 0) {
        scopeConversionError('allowed', raw, 'a bare ** pattern is not accepted; name the approved directory or file');
      }
      if (!prefix.every((segment) => SAFE_CLAUDE_SEGMENT.test(segment))) {
        scopeConversionError('allowed', raw, 'wildcards or non-literal segments before /** are not accepted');
      }
      // Docs: Edit(src/**) as an allow rule matches <cwd>/src and files under it,
      // which equals StarHelm's src/** (zero or more segments below src).
      allow.push('Edit(' + prefix.join('/') + '/**)');
      continue;
    }
    if (pattern.segments.some((segment) => segment.includes('*'))) {
      scopeConversionError('allowed', raw, 'wildcards inside a segment are not provably equivalent to gitignore matching');
    }
    if (pattern.segments.length < 2) {
      scopeConversionError('allowed', raw, 'a single-segment allow path is matched at any depth by gitignore rules; add a directory segment to anchor it');
    }
    if (!pattern.segments.every((segment) => SAFE_CLAUDE_SEGMENT.test(segment))) {
      scopeConversionError('allowed', raw, 'path contains characters with gitignore semantics that are not in the safe literal subset');
    }
    // A literal path containing a slash is anchored at cwd in gitignore
    // patterns; it matches the path and, when it is a directory, its contents,
    // which equals StarHelm's exact-or-prefix match for a bare path.
    allow.push('Edit(' + pattern.normalized + ')');
  }
  if (allow.length === 0) {
    fail(ErrorCode.PermissionUnverified, 'approved scope has no allowed path that can be safely expressed for Claude Code');
  }
  for (const raw of scope.deniedPaths) {
    const pattern = normalizeScopePatternForClaude(raw, 'denied');
    const last = pattern.segments[pattern.segments.length - 1];
    if (last === '**') {
      const prefix = pattern.segments.slice(0, -1);
      if (prefix.length === 0) {
        scopeConversionError('denied', raw, 'a bare ** deny pattern is not accepted; deny explicit paths instead');
      }
      if (!prefix.every((segment) => SAFE_CLAUDE_SEGMENT.test(segment))) {
        scopeConversionError('denied', raw, 'wildcards or non-literal segments before /** are not accepted');
      }
      const base = prefix.join('/');
      // Deny matching in gitignore applies at any depth and to directory
      // descendants; both rules are therefore at least as broad as StarHelm.
      deny.push('Edit(' + base + ')', 'Edit(' + base + '/**)');
      continue;
    }
    if (pattern.segments.some((segment) => segment.includes('*'))) {
      scopeConversionError('denied', raw, 'wildcards inside a deny path are not accepted; deny the explicit path');
    }
    if (!pattern.segments.every((segment) => SAFE_CLAUDE_SEGMENT.test(segment))) {
      scopeConversionError('denied', raw, 'path contains characters with gitignore semantics that are not in the safe literal subset');
    }
    deny.push('Edit(' + pattern.normalized + ')', 'Edit(' + pattern.normalized + '/**)');
  }
  return {
    permissions: {
      allow,
      deny: [...new Set(deny)],
      defaultMode: 'manual',
      disableBypassPermissionsMode: 'disable',
      disableAutoMode: 'disable',
    },
  };
}

export type ClaudeCodeMode = 'readonly' | 'write';

/** Builds the one-shot Claude Code CLI arguments for a controlled call. */
export function buildClaudeCodeArgs(
  mode: ClaudeCodeMode,
  options: { readonly prompt: string; readonly scope?: HelmScope; readonly model?: string },
): string[] {
  if (typeof options.prompt !== 'string' || options.prompt.trim() === '') {
    fail(ErrorCode.InvalidInput, 'Claude Code prompt must be a non-empty string');
  }
  const args: string[] = ['-p', '--restricted'];
  if (mode === 'readonly') {
    // Empty tool list means no built-in tool is exposed. It must be followed by
    // another option so the variadic `--tools` cannot swallow the positional
    // prompt (measured on Claude Code 2.1.341).
    args.push('--tools', '');
  }
  args.push(
    '--strict-mcp-config',
    '--no-session-persistence',
    '--permission-mode',
    'manual',
    '--permission-prompts',
    'none',
    '--output-format',
    'json',
  );
  if (options.model !== undefined && options.model.trim() !== '') {
    args.push('--model', options.model.trim());
  }
  if (mode === 'write') {
    if (!options.scope) fail(ErrorCode.InvalidInput, 'a write-mode Claude Code call requires the approved scope');
    args.push(
      '--tools',
      'Read,Glob,Grep,Edit,Write',
      '--settings',
      JSON.stringify(buildClaudeCodeSettings(options.scope)),
    );
  }
  // The prompt is the final positional argument (never logged verbatim).
  args.push(options.prompt);
  return args;
}

/** Reads only the channel environment allowlist from the operator's Claude settings. */
export function readClaudeChannelEnv(
  settingsPath?: string,
): Record<string, string> {
  const explicit = settingsPath !== undefined;
  const file = path.resolve(settingsPath ?? path.join(os.homedir(), '.claude', 'settings.json'));
  if (!existsSync(file)) {
    if (explicit) fail(ErrorCode.ConfigInvalid, 'Claude Code channel settings file does not exist: ' + file);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(ErrorCode.ConfigInvalid, 'Claude Code channel settings file is not readable JSON', {
      path: file,
      cause: messageOf(error),
    });
  }
  const settings = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  const rawEnv = settings.env;
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return {};
  const result: Record<string, string> = {};
  for (const name of CLAUDE_CODE_CHANNEL_ENV_ALLOWLIST) {
    const value = (rawEnv as Record<string, unknown>)[name];
    if (typeof value === 'string' && value !== '') result[name] = value;
  }
  return result;
}

/** Masks known channel secrets in text in addition to the shape-based redaction. */
export function redactClaudeOutput(text: string, channelEnv: Readonly<Record<string, string>>): string {
  let masked = text;
  for (const [name, value] of Object.entries(channelEnv)) {
    if (SECRET_ENV_NAME.test(name) && value.length >= 4) {
      masked = masked.split(value).join('[redacted]');
    }
  }
  return redact(masked);
}

export interface ClaudeCliResultJson {
  readonly is_error?: boolean;
  readonly subtype?: string;
  readonly result?: string;
  readonly permission_denials?: ReadonlyArray<{
    readonly tool_name?: string;
    readonly tool_input?: { readonly file_path?: string; readonly [key: string]: unknown };
  }>;
  readonly num_turns?: number;
  readonly duration_ms?: number;
  readonly total_cost_usd?: number;
}

function parseClaudeResultJson(stdout: string): ClaudeCliResultJson | null {
  const text = stdout.trim();
  if (text === '') return null;
  const candidates = [text];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first && (first > 0 || last < text.length - 1)) {
    candidates.push(text.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as ClaudeCliResultJson;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/** Extracts the structured answer object from a read-only Claude Code result. */
export function extractClaudeStructuredAnswer(stdout: string): unknown {
  const parsed = parseClaudeResultJson(stdout);
  if (!parsed) {
    fail(ErrorCode.HelmCallFailed, 'Claude Code output did not contain a JSON result object', {
      preview: redact(stdout.slice(0, 500)),
    });
  }
  if (parsed.is_error === true) {
    fail(ErrorCode.HelmCallFailed, 'Claude Code reported an error: ' + redact(String(parsed.result ?? '')).slice(0, 500));
  }
  const answerText = typeof parsed.result === 'string' ? parsed.result.trim() : '';
  if (answerText === '') fail(ErrorCode.HelmCallFailed, 'Claude Code returned an empty result');
  try {
    return JSON.parse(answerText);
  } catch {
    const start = answerText.indexOf('{');
    const end = answerText.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(answerText.slice(start, end + 1));
      } catch {
        // Fall through to the typed error.
      }
    }
  }
  fail(ErrorCode.HelmCallFailed, 'Claude Code result did not contain a structured JSON object', {
    preview: redact(answerText).slice(0, 500),
  });
}

interface TransportResult {
  readonly code: number | null;
  readonly parsed: ClaudeCliResultJson | null;
  readonly outputTail: string;
  readonly stderrTail: string;
}

class ClaudeCodeCliTransport {
  private readonly gate: PermissionGate;
  private readonly control: ProcessControl;
  private readonly options: ClaudeCodeCliOptions;

  constructor(options: { gate: PermissionGate; control: ProcessControl; cli: ClaudeCodeCliOptions }) {
    this.gate = options.gate;
    this.control = options.control;
    this.options = options.cli;
  }

  async run(params: {
    purpose: 'claude-code-readonly' | 'claude-code-write';
    mode: ClaudeCodeMode;
    taskId: string;
    cwd: string;
    prompt: string;
    scope?: HelmScope;
    signal: AbortSignal;
    logPath?: string;
    track?: (pid: number, role: string, command?: unknown, supervision?: SupervisedCheck) => (exitCode: number | null) => void;
  }): Promise<{ result: TransportResult; channelEnv: Record<string, string> }> {
    const enforcement: IsolationEnforcement = this.gate.requireEnforcement(params.purpose);
    const executable = this.options.executable;
    if (typeof executable !== 'string' || !path.isAbsolute(executable) || !existsSync(executable)) {
      fail(ErrorCode.PermissionUnverified, 'controlled Claude Code executable must be an absolute existing file');
    }
    if (!path.isAbsolute(params.cwd) || !existsSync(params.cwd)) {
      fail(ErrorCode.InvalidInput, 'controlled Claude Code working directory is missing: ' + params.cwd);
    }
    const channelEnv = this.options.channelEnv
      ? { ...this.options.channelEnv }
      : readClaudeChannelEnv(this.options.channelSettingsPath);
    const args = buildClaudeCodeArgs(params.mode, {
      prompt: params.prompt,
      ...(params.scope === undefined ? {} : { scope: params.scope }),
      ...(this.options.model === undefined ? {} : { model: this.options.model }),
    });

    if (params.signal.aborted) {
      return {
        channelEnv,
        result: { code: null, parsed: null, outputTail: '', stderrTail: '' },
      };
    }

    // The whole stream is decoded and redacted together at end(); writing a
    // per-chunk redaction would miss values split across chunk boundaries.
    const logSink = params.logPath
      ? new RedactedLogSink(params.logPath, (text) => redactClaudeOutput(text, channelEnv))
      : null;
    const writeLog = (text: string, channel: 'head' | 'stdout' | 'stderr' | 'tail' = 'head'): void => {
      logSink?.write(channel, text);
    };
    const startedAt = new Date().toISOString();
    writeLog(
      '# StarHelm controlled Claude Code (' + params.mode + ')\n' +
        '# purpose: ' + params.purpose + '\n' +
        '# executable: ' + executable + '\n' +
        '# cwd: ' + params.cwd + '\n' +
        '# started: ' + startedAt + '\n' +
        '# args: ' + JSON.stringify(args.slice(0, -1)) + '\n\n',
    );

    let child: ChildProcess;
    try {
      // The launcher config's envAllowlist decides which channel names reach the
      // payload; the host only forwards those names from this environment.
      child = enforcement.spawn(executable, args, {
        cwd: params.cwd,
        // Explicit channel settings win over ambient variables; the launcher
        // config's envAllowlist decides which names actually reach the payload.
        // STARHELM_TASK_ID only binds the host launch record to this task.
        env: { ...process.env, ...channelEnv, STARHELM_TASK_ID: params.taskId },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      writeLog('\n# spawn refused: ' + messageOf(error) + '\n', 'tail');
      if (logSink) await logSink.end();
      throw error;
    }

    const pid = child.pid;
    const maxBytes = this.options.maxOutputBytes ?? 8 * 1024 * 1024;
    let outBytes = 0;
    let errBytes = 0;
    let outputTruncated = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    // Separate decoders keep multi-byte UTF-8 sequences intact per stream.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => {
      writeLog(outDecoder.write(chunk), 'stdout');
      if (outBytes < maxBytes) {
        outChunks.push(chunk);
        outBytes += chunk.length;
        if (outBytes > maxBytes) outputTruncated = true;
      } else outputTruncated = true;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      writeLog(errDecoder.write(chunk), 'stderr');
      if (errBytes < 64 * 1024) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });

    let stopTimer: ReturnType<typeof setTimeout> | null = null;
    let stopRequested = false;
    const requestStop = (): void => {
      if (stopRequested) return;
      stopRequested = true;
      // Launcher sentinel gives it a chance to terminate the Job and write a
      // closed receipt; only then escalate to killing the launcher tree.
      requestCancelLaunch(child, 'cancel');
      if (typeof pid === 'number') {
        stopTimer = setTimeout(() => {
          void this.control.killTree(pid);
        }, this.options.killGraceMs ?? 10_000);
        stopTimer.unref?.();
      }
    };
    const abortHandler = (): void => requestStop();
    params.signal.addEventListener('abort', abortHandler, { once: true });

    let finishHandle: ((exitCode: number | null) => void) | null = null;
    if (typeof pid === 'number' && params.track) {
      finishHandle = params.track(pid, 'claude-code:' + params.mode, {
        executable,
        mode: params.mode,
        purpose: params.purpose,
      }, { requestStop });
    }

    const closed = await new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
      child.once('error', (error: Error) => resolve({ code: null, spawnError: messageOf(error) }));
      child.once('close', (code: number | null) => resolve({ code }));
    });
    params.signal.removeEventListener('abort', abortHandler);
    if (stopTimer) clearTimeout(stopTimer);
    if (params.signal.aborted && !stopRequested) requestStop();
    finishHandle?.(closed.code);

    writeLog(outDecoder.end(), 'stdout');
    writeLog(errDecoder.end(), 'stderr');
    const stdout = Buffer.concat(outChunks).toString('utf8');
    const stderr = Buffer.concat(errChunks).toString('utf8');
    const parsed = outputTruncated ? null : parseClaudeResultJson(stdout);
    writeLog(
      '\n# exit code: ' + (closed.code === null ? 'none' : String(closed.code)) + '\n' +
        (closed.spawnError ? '# spawn error: ' + closed.spawnError + '\n' : '') +
        (outputTruncated ? '# output truncated at ' + maxBytes + ' bytes\n' : '') +
        (parsed
          ? '# claude is_error: ' + String(parsed.is_error === true) +
            '\n# permission_denials: ' + String(parsed.permission_denials?.length ?? 0) + '\n'
          : '# claude result: unreadable JSON\n'),
      'tail',
    );
    if (logSink) await logSink.end();

    return {
      channelEnv,
      result: {
        code: closed.code,
        parsed,
        outputTail: redactClaudeOutput(outputTruncated ? stdout.slice(0, 500) : '', channelEnv),
        stderrTail: redactClaudeOutput(stderr.slice(-2000), channelEnv),
      },
    };
  }
}

function draftPrompt(request: HelmDraftRequest): string {
  return [
    'You are Helm, the read-only planning agent of StarHelm. You have no tools and must not modify files.',
    'Produce one structured task brief for the execution agent.',
    'Return ONLY a JSON object with this exact shape and no markdown fences:',
    '{"objective":string,"scope":{"allowedPaths":string[],"deniedPaths":string[]},',
    '"acceptanceCriteria":[{"id":string,"description":string}],"notes"?:string,"risk"?:"low"|"medium"|"high"}',
    'allowedPaths are repository-relative globs or directories; never use absolute paths or "..".',
    'Scope paths must not start or end with a slash and must not contain empty segments.',
    'Formal checks below are fixed by local configuration; you cannot change them.',
    '',
    JSON.stringify(request, null, 2),
  ].join('\n');
}

function acceptPrompt(request: HelmAcceptRequest): string {
  const criterionIds = request.draft.acceptanceCriteria.map((criterion) => criterion.id);
  const requiredPassed = request.checks.filter(
    (check) => check.required && check.status === 'passed' && check.exitCode === 0,
  ).length;
  return [
    'You are Helm, the read-only acceptance agent of StarHelm. You have no tools and must not modify files.',
    'Judge the task using ONLY the evidence below. The execution agent self-report is not evidence.',
    'Return ONLY a JSON object with this exact shape and no markdown fences:',
    '{"approved":boolean,"reasons":string[],"reviewedDiffSha256":string,',
    '"criteria":[{"id":string,"satisfied":boolean,"note"?:string}],"notes"?:string}',
    'reviewedDiffSha256 MUST be exactly "' + request.changes.diffSha256 + '".',
    `The "criteria" array MUST contain exactly ${criterionIds.length} entries whose "id" values are exactly ${JSON.stringify(criterionIds)}, once each and no others.`,
    `Evidence summary: changes.diffText is the complete diff of the task worktree (truncated=${request.changes.diffTruncated}); a file that does not appear in changes.diffText was not changed relative to baseSha, so do not demand separate content proof for unchanged files. In the checks array ${requiredPassed}/${request.requiredCheckCount} required checks have status "passed" with exitCode 0; those check entries are StarHelm's own independent check evidence, not the executor's claim.`,
    'Assess every criterion exactly once against the evidence provided. Only approve when all criteria are satisfied and all required checks passed.',
    'If you approve, "reasons" MUST contain at least one non-empty explanation; if you do not approve, list the concrete missing evidence.',
    'Never emit an empty "reasons" array.',
    '',
    JSON.stringify(request, null, 2),
  ].join('\n');
}

/**
 * Read-only Helm over the controlled Claude Code CLI. Each draft/accept call is
 * a fresh restricted process with no tools and requires the
 * `claude-code-readonly` enforcement.
 */
export class ClaudeCodeHelm implements HelmAgent {
  readonly kind = 'claude-code-cli';
  private readonly transport: ClaudeCodeCliTransport;

  constructor(options: { gate: PermissionGate; control: ProcessControl; cli: ClaudeCodeCliOptions }) {
    this.transport = new ClaudeCodeCliTransport(options);
  }

  async draft(request: HelmDraftRequest, context: HelmCallContext): Promise<unknown> {
    const cwd = request.repo.worktreePath;
    const { result, channelEnv } = await this.transport.run({
      purpose: 'claude-code-readonly',
      mode: 'readonly',
      taskId: request.taskId,
      cwd,
      prompt: draftPrompt(request),
      signal: context.signal,
    });
    if (result.code !== 0) {
      fail(ErrorCode.HelmCallFailed, 'Claude Code draft call exited with code ' + String(result.code), {
        stderr: result.stderrTail.slice(0, 1000),
        output: result.outputTail,
      });
    }
    if (!result.parsed) {
      fail(ErrorCode.HelmCallFailed, 'Claude Code draft call returned no readable JSON result', {
        stderr: result.stderrTail.slice(0, 1000),
      });
    }
    if (result.parsed.is_error === true) {
      fail(
        ErrorCode.HelmCallFailed,
        'Claude Code draft call reported an error: ' +
          redactClaudeOutput(String(result.parsed.result ?? ''), channelEnv).slice(0, 500),
      );
    }
    return extractClaudeStructuredAnswer(JSON.stringify(result.parsed));
  }

  async accept(request: HelmAcceptRequest, context: HelmCallContext): Promise<unknown> {
    const cwd = request.repo.worktreePath;
    const { result, channelEnv } = await this.transport.run({
      purpose: 'claude-code-readonly',
      mode: 'readonly',
      taskId: request.taskId,
      cwd,
      prompt: acceptPrompt(request),
      signal: context.signal,
    });
    if (result.code !== 0) {
      fail(ErrorCode.HelmCallFailed, 'Claude Code acceptance call exited with code ' + String(result.code), {
        stderr: result.stderrTail.slice(0, 1000),
        output: result.outputTail,
      });
    }
    if (!result.parsed) {
      fail(ErrorCode.HelmCallFailed, 'Claude Code acceptance call returned no readable JSON result', {
        stderr: result.stderrTail.slice(0, 1000),
      });
    }
    if (result.parsed.is_error === true) {
      fail(
        ErrorCode.HelmCallFailed,
        'Claude Code acceptance call reported an error: ' +
          redactClaudeOutput(String(result.parsed.result ?? ''), channelEnv).slice(0, 500),
      );
    }
    return extractClaudeStructuredAnswer(JSON.stringify(result.parsed));
  }
}

/** Write-capable execution agent over the controlled Claude Code CLI. */
export class ClaudeCodeExecutor implements ExecutionAgent {
  readonly kind = 'claude-code-cli';
  private readonly transport: ClaudeCodeCliTransport;

  constructor(options: { gate: PermissionGate; control: ProcessControl; cli: ClaudeCodeCliOptions }) {
    this.transport = new ClaudeCodeCliTransport(options);
  }

  async run(request: ExecutorRequest, context: ExecutorContext): Promise<ExecutorResult> {
    const startedAt = new Date().toISOString();
    const { result, channelEnv } = await this.transport.run({
      purpose: 'claude-code-write',
      mode: 'write',
      taskId: request.taskId,
      cwd: request.worktreePath,
      prompt: request.prompt,
      scope: request.scope,
      signal: context.signal,
      ...(context.logPath === undefined ? {} : { logPath: context.logPath }),
      track: context.track,
    });
    const finishedAt = new Date().toISOString();
    const parsed = result.parsed;
    const summary = parsed && typeof parsed.result === 'string'
      ? redactClaudeOutput(parsed.result, channelEnv).slice(0, 500)
      : undefined;
    const redactedResult = parsed?.is_error === true
      ? redactClaudeOutput(String(parsed.result ?? 'Claude Code reported an error'), channelEnv)
      : undefined;
    const error = redactedResult !== undefined
      ? redactedResult.slice(0, 1000)
      : result.code !== 0
        ? result.stderrTail.slice(0, 1000) || 'Claude Code exited with code ' + String(result.code)
        : undefined;
    if (redactedResult !== undefined) {
      throw new StarHelmError(ErrorCode.ExecutorFailed, 'Claude Code reported an error: ' + redactedResult.slice(0, 500), {
        exitCode: result.code,
      });
    }
    return {
      exitCode: result.code,
      startedAt,
      finishedAt,
      ...(context.logPath === undefined ? {} : { logPath: context.logPath }),
      ...(summary === undefined ? {} : { summary }),
      ...(error === undefined ? {} : { error }),
    };
  }
}
