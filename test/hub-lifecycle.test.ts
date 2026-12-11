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
import { createGitRepository } from './helpers.js';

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

function tempHome(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/**
 * Starts a hub and registers its teardown: the host is stopped first and the
 * temporary home is removed afterwards, so the shutdown record still has a
 * directory to be written to.
 */
async function startHub(
  t: { after(fn: () => void | Promise<void>): void },
  home: string,
  port: number,
  lines?: string[],
  repoPath?: string,
): Promise<HubHost> {
  const host = await startHubHost({
    config: makeConfig(home, port, repoPath),
    home,
    log: (line) => {
      lines?.push(line);
    },
  });
  t.after(async () => {
    await host.stop('test-teardown');
    rmSync(home, { recursive: true, force: true });
  });
  return host;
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
  const home = tempHome('starhelm-hub-life-');
  const lines: string[] = [];
  const first = await startHub(t, home, 0, lines);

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
  const firstHome = tempHome('starhelm-hub-life-');
  const first = await startHub(t, firstHome, 0);

  const secondHome = tempHome('starhelm-hub-life-');
  const lines: string[] = [];
  const second = await startHub(t, secondHome, first.port, lines);

  assert.notEqual(second.port, first.port, 'the busy port was not reused');
  const printed = lines.join('\n');
  assert.match(printed, /端口 \d+ 已被占用，改用随机端口/);
  assert.ok(printed.includes('http://127.0.0.1:' + second.port), 'the printed URL is the real one');
  // The token never reaches the terminal in full.
  assert.ok(!printed.includes(second.token), 'the raw token is not printed');
  assert.match(printed, /令牌已脱敏/);
});

test('a hub that fell back to a random port still records the api events', async (t) => {
  const firstHome = tempHome('starhelm-hub-life-');
  const first = await startHub(t, firstHome, 0);

  // The second host asks for the port of the first one, so it falls back to
  // a random port. The events of the api must still be recorded.
  const secondHome = tempHome('starhelm-hub-life-');
  // The session cuts its work tree from a real repository.
  const repo = createGitRepository(t);
  const second = await startHub(t, secondHome, first.port, undefined, repo.repoPath);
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
  const home = tempHome('starhelm-hub-life-');
  const port = await freePort();
  const first = await startHub(t, home, port);
  await first.stop('SIGINT');

  assert.equal(first.stopped, true);
  await assertPortFree(port);

  // The lock was released too, so the next instance may take the same port.
  const second = await startHub(t, home, port);
  assert.equal(second.port, port);

  const record = JSON.parse(
    readFileSync(path.join(home, 'data', 'hub.shutdown.json'), 'utf8'),
  ) as { stoppedAt: string; reason: string; port: number };
  assert.ok(record.stoppedAt, 'the shutdown time is recorded');
  assert.equal(record.reason, 'SIGINT');
  assert.equal(record.port, port);
});

test('Ctrl+C stops the hub, frees the port and leaves no process behind', { timeout: 30000 }, async (t) => {
  const home = tempHome('starhelm-hub-life-');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'hub', '--port', '0', '--no-open'], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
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
