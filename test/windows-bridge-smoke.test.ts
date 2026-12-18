import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The Windows Claude Code bridge smoke runner (scripts/run-claude-code-bridge-smoke.ps1).
 *
 * The fixture is a temporary copy of the worktree layout with a fake strict
 * preflight script, fake npm and node shims, a fixture bridge entry and a
 * fixture built test file. It proves the runner stops before npm or node when
 * one of the steps before the test fails, and never touches a real account,
 * model or network service.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const smokeScript = path.join(repoRoot, 'scripts', 'run-claude-code-bridge-smoke.ps1');
const skip = process.platform !== 'win32';

function findPowerShell(): string {
  const requested = process.env.STARHELM_TEST_POWERSHELL?.trim();
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const windowsPowerShell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const name = (requested ?? '').toLowerCase();
  if (name === 'pwsh' || name === 'pwsh.exe') {
    for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
      const candidate = path.join(dir, 'pwsh.exe');
      if (existsSync(candidate)) return candidate;
    }
    return 'pwsh.exe';
  }
  if (requested && name !== 'powershell' && name !== 'powershell.exe') return requested;
  return existsSync(windowsPowerShell) ? windowsPowerShell : 'powershell.exe';
}

interface FixtureOptions {
  preflightExit?: number;
  buildExit?: number;
  nodeExit?: number;
}

interface SmokeRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface SmokeRunOptions {
  cwd?: string;
  env?: Record<string, string>;
}

const FAKE_CREDENTIALS: Record<string, string> = {
  ANTHROPIC_API_KEY: 'fake-api-key-value',
  ANTHROPIC_AUTH_TOKEN: 'fake-auth-token-value',
  ANTHROPIC_BASE_URL: 'https://fake.invalid',
  CLAUDE_CONFIG_DIR: 'C:\\fake-claude-config',
  CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth-token',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: '1',
  CLAUDE_CODE_USE_FOUNDRY: '1',
};

interface Fixture {
  repo: string;
  markers: string;
  bridgeEntry: string;
  testEntry: string;
  run(scenario?: string, options?: SmokeRunOptions): SmokeRun;
  marker(name: string): string | null;
}

function createFixture(t: { after(fn: () => void): void }, options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-bridge-smoke-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows: a shim may still hold a handle.
    }
  });

  const repo = path.join(root, 'repo');
  const markers = path.join(root, 'markers');
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  mkdirSync(markers, { recursive: true });
  copyFileSync(smokeScript, path.join(repo, 'scripts', 'run-claude-code-bridge-smoke.ps1'));

  const preflightMarker = path.join(markers, 'preflight-called.txt');
  writeFileSync(
    path.join(repo, 'scripts', 'check-windows-dev.ps1'),
    'param([switch] $RequireClaudeBridge)\n' +
      "[System.IO.File]::WriteAllText('" +
      preflightMarker +
      "', [string] [bool] $RequireClaudeBridge)\n" +
      "Write-Output 'fixture strict preflight'\n" +
      'exit ' +
      String(options.preflightExit ?? 0) +
      '\n',
  );

  const bridgeEntry = path.join(
    repo,
    'node_modules',
    '@agentclientprotocol',
    'claude-agent-acp',
    'dist',
    'index.js',
  );
  mkdirSync(path.dirname(bridgeEntry), { recursive: true });
  writeFileSync(bridgeEntry, '// fixture bridge entry\n');
  const testEntry = path.join(repo, 'dist', 'test', 'hub-claude-code-e2e.test.js');
  mkdirSync(path.dirname(testEntry), { recursive: true });
  writeFileSync(testEntry, '// fixture built smoke test\n');

  const shims = path.join(root, 'shims');
  mkdirSync(shims, { recursive: true });
  const npmCalled = path.join(markers, 'npm-called.txt');
  const npmCwd = path.join(markers, 'npm-cwd.txt');
  writeFileSync(
    path.join(shims, 'npm.cmd'),
    '@echo off\r\n' +
      'echo called>"' + npmCalled + '"\r\n' +
      'echo %*>>"' + npmCalled + '"\r\n' +
      'echo %CD%>"' + npmCwd + '"\r\n' +
      'exit /b ' + String(options.buildExit ?? 0) + '\r\n',
  );
  const nodeCalled = path.join(markers, 'node-called.txt');
  const nodeArgs = path.join(markers, 'node-args.txt');
  const nodeEnv = path.join(markers, 'node-env.txt');
  const nodeCwd = path.join(markers, 'node-cwd.txt');
  const nodeCredentials = path.join(markers, 'node-credentials.txt');
  writeFileSync(
    path.join(shims, 'node.cmd'),
    '@echo off\r\n' +
      'echo called>"' + nodeCalled + '"\r\n' +
      'echo %*>"' + nodeArgs + '"\r\n' +
      'echo %CD%>"' + nodeCwd + '"\r\n' +
      'set STARHELM_>"' + nodeEnv + '"\r\n' +
      '(set | findstr /b "ANTHROPIC_ CLAUDE_")>"' + nodeCredentials + '"\r\n' +
      'echo pass 1\r\n' +
      'exit /b ' + String(options.nodeExit ?? 0) + '\r\n',
  );

  const powershell = findPowerShell();
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const restrictedPath = [shims, path.join(systemRoot, 'System32'), systemRoot].join(';');
  return {
    repo,
    markers,
    bridgeEntry,
    testEntry,
    run(scenario = 'write', runOptions: SmokeRunOptions = {}) {
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        const lower = key.toLowerCase();
        if (
          lower !== 'path' &&
          !lower.startsWith('starhelm_') &&
          !lower.startsWith('anthropic_') &&
          !lower.startsWith('claude_')
        ) {
          env[key] = value;
        }
      }
      env.PATH = restrictedPath;
      for (const [key, value] of Object.entries(runOptions.env ?? {})) env[key] = value;
      const result = spawnSync(
        powershell,
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          path.join(repo, 'scripts', 'run-claude-code-bridge-smoke.ps1'),
          '-Scenario',
          scenario,
        ],
        { cwd: runOptions.cwd ?? repo, encoding: 'utf8', env, windowsHide: true, timeout: 30_000 },
      );
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    },
    marker(name: string) {
      const file = path.join(markers, name);
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    },
  };
}

test('bridge smoke runs strict preflight, build and the write scenario with the repository bridge entry', { skip }, (t) => {
  const fixture = createFixture(t);

  const result = fixture.run('write');

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Strict preflight/);
  assert.match(result.stdout, /Build: npm run build/);
  assert.match(result.stdout, /Bridge entry: /);
  assert.match(result.stdout, /Claude Code bridge smoke \(write\) passed\./);
  assert.equal(fixture.marker('preflight-called.txt')?.trim(), 'True');
  assert.ok(fixture.marker('npm-called.txt')?.includes('run build'));
  assert.ok(fixture.marker('node-called.txt'));
  const args = fixture.marker('node-args.txt') ?? '';
  assert.ok(args.includes('--test'));
  assert.ok(args.includes('--test-name-pattern=a real Claude Code session changes a file in a temporary repository'));
  assert.ok(args.toLowerCase().includes(realpathSync.native(fixture.testEntry).toLowerCase()), args);
  const env = fixture.marker('node-env.txt') ?? '';
  assert.match(env, /STARHELM_CLAUDE_CODE_BRIDGE=.*node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index\.js/);
  assert.match(env, /STARHELM_CLAUDE_CODE_E2E=1/);
});

test('bridge smoke runs the build and the test artifact from the script repository root when called outside it', { skip }, (t) => {
  const fixture = createFixture(t);
  const outside = path.join(path.dirname(fixture.repo), 'outside');
  mkdirSync(outside, { recursive: true });

  const result = fixture.run('write', { cwd: outside });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const expectedRepo = realpathSync.native(fixture.repo).toLowerCase();
  const npmCwd = realpathSync.native((fixture.marker('npm-cwd.txt') ?? '').trim()).toLowerCase();
  assert.equal(npmCwd, expectedRepo);
  const nodeCwd = realpathSync.native((fixture.marker('node-cwd.txt') ?? '').trim()).toLowerCase();
  assert.equal(nodeCwd, expectedRepo);
  const args = fixture.marker('node-args.txt') ?? '';
  assert.ok(args.toLowerCase().includes(realpathSync.native(fixture.testEntry).toLowerCase()), args);
});

test('bridge smoke login-failure scenario does not pass inherited Claude Code credential variables to the test child', { skip }, (t) => {
  const fixture = createFixture(t);

  const result = fixture.run('login-failure', { env: FAKE_CREDENTIALS });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const credentials = fixture.marker('node-credentials.txt') ?? '';
  for (const [name, value] of Object.entries(FAKE_CREDENTIALS)) {
    assert.ok(!credentials.toLowerCase().includes((name + '=' + value).toLowerCase()), name + ' leaked to login-failure');
  }
  assert.equal(credentials.trim(), '');
});

test('bridge smoke write scenario keeps inherited Claude Code credential variables for the test child', { skip }, (t) => {
  const fixture = createFixture(t);

  const result = fixture.run('write', { env: FAKE_CREDENTIALS });

  assert.equal(result.status, 0, result.stderr + result.stdout);
  const credentials = fixture.marker('node-credentials.txt') ?? '';
  for (const [name, value] of Object.entries(FAKE_CREDENTIALS)) {
    assert.ok(credentials.includes(name + '=' + value), name + ' was not passed to write');
  }
});

test('bridge smoke stops before the build and the model when the strict preflight fails', { skip }, (t) => {
  const fixture = createFixture(t, { preflightExit: 1, buildExit: 0, nodeExit: 0 });

  const result = fixture.run('write');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Strict preflight failed \(exit 1\)/);
  assert.match(result.stderr, /no model was started/);
  assert.equal(fixture.marker('preflight-called.txt')?.trim(), 'True');
  assert.equal(fixture.marker('npm-called.txt'), null);
  assert.equal(fixture.marker('node-called.txt'), null);
});

test('bridge smoke stops before the model when the build fails', { skip }, (t) => {
  const fixture = createFixture(t, { preflightExit: 0, buildExit: 1, nodeExit: 0 });

  const result = fixture.run('write');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Build failed \(exit 1\)/);
  assert.match(result.stderr, /no model was started/);
  assert.equal(fixture.marker('preflight-called.txt')?.trim(), 'True');
  assert.ok(fixture.marker('npm-called.txt')?.includes('run build'));
  assert.equal(fixture.marker('node-called.txt'), null);
});

test('bridge smoke runs the login-failure scenario as its own filtered run', { skip }, (t) => {
  const fixture = createFixture(t);

  const result = fixture.run('login-failure');

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Claude Code bridge smoke \(login-failure\) passed\./);
  const args = fixture.marker('node-args.txt') ?? '';
  assert.ok(args.includes('--test-name-pattern=the real bridge without an account is a readable error, not a crash'));
  assert.ok(!args.includes('--test-name-pattern=a real Claude Code session changes a file in a temporary repository'));
  assert.match(fixture.marker('node-env.txt') ?? '', /STARHELM_CLAUDE_CODE_E2E=1/);
});

test('bridge smoke reports a failing scenario and exits non-zero', { skip }, (t) => {
  const fixture = createFixture(t, { nodeExit: 1 });

  const result = fixture.run('write');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Claude Code bridge smoke \(write\) failed \(exit 1\)/);
  assert.ok(fixture.marker('node-called.txt'));
});
