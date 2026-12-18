import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HubConfig, HubHost } from '../src/hub/index.js';
import { startHubHost } from '../src/hub/index.js';
import { createGitRepository, runCleanup } from './helpers.js';

/**
 * The M0-5 lifecycle: one hub per data directory, a port that is really
 * free, and a clean stop that hands the port and the lock back.
 */

function makeConfig(home: string, port: number, repoPath?: string): HubConfig {
  return {
    port,
    dataDir: path.join(home, 'data'),
    workspacesRoot: path.join(home, 'workspaces'),
    ...(repoPath ? { repoPath } : {}),
    openBrowser: false,
    rotateToken: false,
  };
}

interface LifecycleCleanup {
  home(prefix: string): string;
  startHub(home: string, port: number, lines?: string[], repoPath?: string): Promise<HubHost>;
}

/**
 * Registers one teardown for a lifecycle test: every host is stopped first,
 * then every temporary home is removed. The hosts are stopped in reverse
 * start order, so a home shared by two hosts is removed only after both are
 * closed. If one step fails, the remaining steps still run and the original
 * error is kept by runCleanup.
 */
function createLifecycleCleanup(t: { after(fn: () => void | Promise<void>): void }): LifecycleCleanup {
  const hosts: HubHost[] = [];
  const homes: string[] = [];
  t.after(async () => {
    await runCleanup([
      ...hosts
        .slice()
        .reverse()
        .map((host) => async () => {
          await host.stop('test-teardown');
        }),
      ...homes.map((home) => () => {
        rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
      }),
    ]);
  });
  return {
    home(prefix: string): string {
      const home = mkdtempSync(path.join(tmpdir(), prefix));
      homes.push(home);
      return home;
    },
    async startHub(home: string, port: number, lines?: string[], repoPath?: string): Promise<HubHost> {
      const host = await startHubHost({
        config: makeConfig(home, port, repoPath),
        home,
        log: (line) => {
          lines?.push(line);
        },
      });
      hosts.push(host);
      return host;
    },
  };
}

/** Picks a port that is free right now. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        probe.close();
        reject(new Error('cannot read the probe port'));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });
}

/** Binds a port and closes it again; it fails when the port is still taken. */
async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
  });
}

test('a second hub on the same data directory is refused and says why', async (t) => {
  const cleanup = createLifecycleCleanup(t);
  const home = cleanup.home('starhelm-hub-life-');
  const lines: string[] = [];
  const first = await cleanup.startHub(home, 0, lines);

  await assert.rejects(
    () => startHubHost({ config: makeConfig(home, 0), home, log: () => {} }),
    (error: any) => {
      assert.equal(error.code, 'HUB_ALREADY_RUNNING');
      assert.match(error.message, /另一个星枢 hub 实例已经在运行/);
      assert.ok(error.details.holder, 'the refusal names the holder');
      assert.equal(error.details.holder.pid, process.pid);
      return true;
    },
  );

  // The refusal is about the running instance, not about the port.
  assert.ok(!lines.join('\n').includes('已被占用'));
});

test('a busy port falls back to a random port and the printed URL matches', async (t) => {
  const cleanup = createLifecycleCleanup(t);
  const firstHome = cleanup.home('starhelm-hub-life-');
  const first = await cleanup.startHub(firstHome, 0);

  const secondHome = cleanup.home('starhelm-hub-life-');
  const lines: string[] = [];
  const second = await cleanup.startHub(secondHome, first.port, lines);

  assert.notEqual(second.port, first.port, 'the busy port was not reused');
  const printed = lines.join('\n');
  assert.match(printed, /端口 \d+ 已被占用，改用随机端口/);
  assert.ok(printed.includes('http://127.0.0.1:' + second.port), 'the printed URL is the real one');
  // The token never reaches the terminal in full.
  assert.ok(!printed.includes(second.token), 'the raw token is not printed');
  assert.match(printed, /令牌已脱敏/);
});

test('a hub that fell back to a random port still records the api events', async (t) => {
  const cleanup = createLifecycleCleanup(t);
  const firstHome = cleanup.home('starhelm-hub-life-');
  const first = await cleanup.startHub(firstHome, 0);

  // The second host asks for the port of the first one, so it falls back to
  // a random port. The events of the api must still be recorded.
  const secondHome = cleanup.home('starhelm-hub-life-');
  // The session cuts its work tree from a real repository.
  const repo = createGitRepository(t);
  const second = await cleanup.startHub(secondHome, first.port, undefined, repo.repoPath);
  assert.notEqual(second.port, first.port, 'the busy port was not reused');

  const created = await fetch(second.url + '/api/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + second.token },
    body: '{}',
  });
  assert.equal(created.status, 201);
  const id = ((await created.json()) as any).session.id as string;

  const events = await fetch(second.url + '/api/sessions/' + id + '/events', {
    headers: { authorization: 'Bearer ' + second.token },
  });
  const body = (await events.json()) as any;
  assert.equal(body.events.length, 1, 'the creation is in the event stream');
  assert.equal(body.events[0].kind, 'session.created');
});

test('a stopped hub gives the port and the lock back', async (t) => {
  const cleanup = createLifecycleCleanup(t);
  const home = cleanup.home('starhelm-hub-life-');
  const port = await freePort();
  const first = await cleanup.startHub(home, port);
  await first.stop('SIGINT');

  assert.equal(first.stopped, true);
  await assertPortFree(port);

  // The lock was released too, so the next instance may take the same port.
  const second = await cleanup.startHub(home, port);
  assert.equal(second.port, port);

  const record = JSON.parse(
    readFileSync(path.join(home, 'data', 'hub.shutdown.json'), 'utf8'),
  ) as { stoppedAt: string; reason: string; port: number };
  assert.ok(record.stoppedAt, 'the shutdown time is recorded');
  assert.equal(record.reason, 'SIGINT');
  assert.equal(record.port, port);
});

test('Ctrl+C stops the hub, frees the port and leaves no process behind', { timeout: 30000 }, async (t) => {
  if (process.platform === 'win32') {
    // ChildProcess.kill('SIGINT') on Windows terminates the process directly
    // instead of delivering a console Ctrl+C event. Verify the repository's
    // graceful stop entry and its observable shutdown evidence here; the real
    // console Ctrl+C path is reported separately as not exercised by this test.
    t.diagnostic(
      'Windows: verifying graceful stop through HubHost.stop("SIGINT"); real console Ctrl+C is not exercised by this automated test.',
    );
    const cleanup = createLifecycleCleanup(t);
    const home = cleanup.home('starhelm-hub-life-');
    const port = await freePort();
    const host = await cleanup.startHub(home, port);

    await host.stop('SIGINT');

    assert.equal(host.stopped, true, 'the hub is marked stopped');
    await assertPortFree(port);
    const dataDir = path.join(home, 'data');
    assert.equal(existsSync(path.join(dataDir, 'hub.lock')), false, 'the lock is gone');
    const record = JSON.parse(
      readFileSync(path.join(dataDir, 'hub.shutdown.json'), 'utf8'),
    ) as { stoppedAt: string; reason: string; port: number };
    assert.ok(record.stoppedAt, 'the shutdown time is recorded');
    assert.equal(record.reason, 'SIGINT');
    assert.equal(record.port, port);
    return;
  }

  // POSIX: keep the real signal coverage through a child process.
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-life-'));
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'hub', '--port', '0', '--no-open'], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await runCleanup([
      async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
          child.kill('SIGKILL');
          await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
        }
      },
      () => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]);
  });

  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the hub did not start in time: ' + stdout)), 15000);
    const check = () => {
      const match = stdout.match(/星枢 hub 已启动：(http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });

  const port = Number(new URL(url).port);
  const exited = new Promise<number>((resolve) => {
    child.on('exit', (code) => resolve(code ?? -1));
  });
  child.kill('SIGINT');
  assert.equal(await exited, 0, 'the hub exits cleanly on Ctrl+C');

  await assertPortFree(port);
  assert.equal(existsSync(path.join(home, '.starhelm', 'data', 'hub.lock')), false, 'the lock is gone');
  assert.equal(existsSync(path.join(home, '.starhelm', 'data', 'hub.shutdown.json')), true, 'the stop was recorded');
});
