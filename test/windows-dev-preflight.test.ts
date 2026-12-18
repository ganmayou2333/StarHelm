import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The Windows development preflight (scripts/check-windows-dev.ps1).
 *
 * The fixture is a temporary copy of the worktree layout: a package manifest,
 * its lockfile and installed packages, plus shims for git, node and npm on a
 * private PATH. No real tool, Hub, model or network call is involved.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const preflightScript = path.join(repoRoot, 'scripts', 'check-windows-dev.ps1');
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
  bridge?: { version: string; entry?: boolean };
  typescript?: string | null;
  typesNode?: string | null;
  typescriptEntry?: boolean;
  typesNodeEntry?: boolean;
  nodeVersion?: string;
  lockPin?: string;
  malformedLock?: boolean;
  includeGit?: boolean;
}

interface PreflightRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Fixture {
  root: string;
  repo: string;
  run(args?: string[], options?: { path?: string }): PreflightRun;
}

function createFixture(t: { after(fn: () => void): void }, options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-preflight-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows: a shim may still hold a handle.
    }
  });

  const repo = path.join(root, 'repo');
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  copyFileSync(preflightScript, path.join(repo, 'scripts', 'check-windows-dev.ps1'));

  const bridgePin = '0.117.0';
  const lockPin = options.lockPin ?? bridgePin;
  writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify(
      {
        name: 'preflight-fixture',
        optionalDependencies: { '@agentclientprotocol/claude-agent-acp': bridgePin },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    path.join(repo, 'package-lock.json'),
    options.malformedLock
      ? '{ "lockfileVersion": 3, "packages": '
      : JSON.stringify(
          {
            name: 'preflight-fixture',
            lockfileVersion: 3,
            packages: {
              '': { optionalDependencies: { '@agentclientprotocol/claude-agent-acp': lockPin } },
              'node_modules/@agentclientprotocol/claude-agent-acp': { version: lockPin, optional: true },
            },
          },
          null,
          2,
        ) + '\n',
  );

  const writePackage = (relative: string, manifest: Record<string, unknown>): void => {
    const dir = path.join(repo, ...relative.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  };

  if (options.typescript !== null) {
    writePackage('node_modules/typescript', {
      name: 'typescript',
      version: options.typescript ?? '5.9.3',
      main: './lib/typescript.js',
      bin: { tsc: './bin/tsc' },
    });
    if (options.typescriptEntry !== false) {
      const lib = path.join(repo, 'node_modules', 'typescript', 'lib');
      mkdirSync(lib, { recursive: true });
      writeFileSync(path.join(lib, 'tsc.js'), '// fixture compiler entry\n');
    }
  }
  if (options.typesNode !== null) {
    writePackage('node_modules/@types/node', {
      name: '@types/node',
      version: options.typesNode ?? '24.10.1',
      types: 'index.d.ts',
    });
    if (options.typesNodeEntry !== false) {
      writeFileSync(
        path.join(repo, 'node_modules', '@types', 'node', 'index.d.ts'),
        '// fixture declarations\n',
      );
    }
  }
  if (options.bridge) {
    writePackage('node_modules/@agentclientprotocol/claude-agent-acp', {
      name: '@agentclientprotocol/claude-agent-acp',
      version: options.bridge.version,
    });
    if (options.bridge.entry !== false) {
      const dist = path.join(repo, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist');
      mkdirSync(dist, { recursive: true });
      writeFileSync(path.join(dist, 'index.js'), '// fixture bridge entry\n');
    }
  }

  const shims = path.join(root, 'shims');
  mkdirSync(shims, { recursive: true });
  const writeShim = (name: string, output: string): void => {
    writeFileSync(path.join(shims, name + '.cmd'), '@echo off\r\necho ' + output + '\r\nexit /b 0\r\n');
  };
  const nodeVersion = options.nodeVersion ?? 'v24.18.0';
  writeFileSync(
    path.join(shims, 'node.cmd'),
    '@echo off\r\n' +
      'if "%~1"=="-e" (\r\n' +
      '  "' +
      process.execPath +
      '" %*\r\n' +
      ') else (\r\n' +
      '  echo ' +
      nodeVersion +
      '\r\n' +
      ')\r\n',
  );
  writeShim('npm', '11.16.0');
  if (options.includeGit !== false) writeShim('git', 'git version 2.56.0.windows.3');

  const powershell = findPowerShell();
  const entry = path.join(repo, 'scripts', 'check-windows-dev.ps1');
  return {
    root,
    repo,
    run(args = [], runOptions = {}) {
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (key.toLowerCase() !== 'path') env[key] = value;
      }
      env.PATH =
        runOptions.path ?? [shims, process.env.PATH ?? ''].filter((part) => part !== '').join(';');
      const result = spawnSync(
        powershell,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', entry, ...args],
        { cwd: repo, encoding: 'utf8', env, windowsHide: true, timeout: 30_000 },
      );
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    },
  };
}

test('preflight reports the toolchain and the pinned bridge when everything is installed', { skip }, (t) => {
  const fixture = createFixture(t, { bridge: { version: '0.117.0' } });
  const before = readdirSync(fixture.repo, { recursive: true }).map(String).sort();

  const result = fixture.run();

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Git: 2\.56\.0\.windows\.3/);
  assert.match(result.stdout, /Node\.js: v24\.18\.0/);
  assert.match(result.stdout, /npm: 11\.16\.0/);
  assert.match(result.stdout, /TypeScript: 5\.9\.3/);
  assert.match(result.stdout, /@types\/node: 24\.10\.1/);
  assert.match(result.stdout, /Claude Code ACP bridge \(local package\): 0\.117\.0/);
  assert.match(result.stdout, /Preflight passed/);
  assert.equal(result.stderr.trim(), '');
  const after = readdirSync(fixture.repo, { recursive: true }).map(String).sort();
  assert.deepEqual(after, before, 'the preflight must not change the worktree');
});

test('preflight passes without the optional bridge and says ordinary regression stays available', { skip }, (t) => {
  const fixture = createFixture(t);

  const result = fixture.run();

  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Claude Code ACP bridge \(local package\): missing; optional for ordinary regression/);
  assert.match(result.stdout, /Preflight passed/);
  assert.equal(result.stderr.trim(), '');
});

test('preflight fails when the bridge is required and missing', { skip }, (t) => {
  const fixture = createFixture(t);

  const result = fixture.run(['-RequireClaudeBridge']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Claude Code ACP bridge/);
  assert.match(result.stderr, /missing/);
  assert.match(result.stderr, /Run 'npm ci'/);
  assert.doesNotMatch(result.stdout, /Preflight passed/);
});

test('preflight rejects an installed bridge whose version differs from the repository pin', { skip }, (t) => {
  const fixture = createFixture(t, { bridge: { version: '0.116.0' } });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not match the version pinned by the repository \(0\.117\.0\)/);
  assert.match(result.stderr, /Run 'npm ci'/);
});

test('preflight rejects an installed bridge without its entry point', { skip }, (t) => {
  const fixture = createFixture(t, { bridge: { version: '0.117.0', entry: false } });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /incomplete: dist\/index\.js is missing/);
});

test('preflight fails with an actionable error when a development dependency is missing', { skip }, (t) => {
  const fixture = createFixture(t, { typesNode: null });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /@types\/node/);
  assert.match(result.stderr, /Run 'npm ci'/);
});

test('preflight rejects a TypeScript install that has only a package manifest', { skip }, (t) => {
  const fixture = createFixture(t, { typescriptEntry: false });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /TypeScript package is incomplete: the compiler entry lib\/tsc\.js is missing/);
  assert.match(result.stderr, /Run 'npm ci'/);
});

test('preflight rejects an @types/node install that has only a package manifest', { skip }, (t) => {
  const fixture = createFixture(t, { typesNodeEntry: false });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /@types\/node package is incomplete: the declaration entry index\.d\.ts is missing/);
  assert.match(result.stderr, /Run 'npm ci'/);
});

test('preflight fails when Node.js is older than 24', { skip }, (t) => {
  const fixture = createFixture(t, { nodeVersion: 'v22.1.0' });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node\.js 24 or later\. Found v22\.1\.0/);
});

test('preflight fails with an actionable error when Git is missing from PATH', { skip }, (t) => {
  const fixture = createFixture(t, { includeGit: false });
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const shims = path.join(fixture.root, 'shims');
  const restrictedPath = [shims, path.join(systemRoot, 'System32'), systemRoot].join(';');

  const result = fixture.run([], { path: restrictedPath });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing git on PATH\./);
  assert.match(result.stderr, /Install Git for Windows/);
});

test('preflight fails when package.json and package-lock.json disagree on the bridge pin', { skip }, (t) => {
  const fixture = createFixture(t, { lockPin: '0.116.0' });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /package-lock\.json records version '0\.116\.0'/);
});

test('preflight reports a malformed lockfile instead of crashing', { skip }, (t) => {
  const fixture = createFixture(t, { malformedLock: true });

  const result = fixture.run();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Preflight failed: package-lock\.json could not be parsed as JSON:/);
});
