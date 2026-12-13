import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { ErrorCode, fail } from '../errors.js';
import { InstanceLock } from '../lock.js';
import { HubAuth } from './auth.js';
import { TaskConfirmations } from './confirmations.js';
import { CLAUDE_CODE_HARNESS, ClaudeCodeAdapter } from './adapters/claude-code/adapter.js';
import { EventBus } from './events.js';
import { SessionRuntime } from './session-runtime.js';
import type { HubConfig } from './config.js';
import type { HubWorkspaces } from './api.js';
import { createHubServer, type HubServerHandle } from './server.js';
import { StaticHost, defaultWebRoot } from './static.js';
import { HubStore } from './store.js';

/**
 * The host lifecycle of the v1 hub (M0-5).
 *
 * The lifecycle owns the four things that make a hub a well behaved local
 * host: it refuses to run twice on the same data directory, it lands on a port
 * that is actually free, it stops cleanly when the user presses Ctrl+C, and it
 * writes down when it stopped. Everything else (the API, the websocket bus)
 * stays in the modules that were built for it.
 */

/** The lock file that keeps a single hub instance per data directory. */
export const HUB_LOCK_FILE_NAME = 'hub.lock';
/** The SQLite database the hub keeps in its data directory. */
export const HUB_DB_FILE_NAME = 'hub.db';
/** The file that records when the hub was stopped last. */
export const HUB_SHUTDOWN_FILE_NAME = 'hub.shutdown.json';
/** The hub only ever answers to loopback. */
export const HUB_HOST = '127.0.0.1';

export interface HubHostOptions {
  /** The effective config, after the command line overrides were applied. */
  config: HubConfig;
  /** The hub home that holds the bearer token. */
  home: string;
  /** Prints one line to the user. */
  log?: (line: string) => void;
  /** Opens the hub in a browser; the default opens the platform browser. */
  open?: (url: string) => void;
  /** Overrides the clock, for tests. */
  now?: () => Date;
  /** Overrides the instance identity, for tests. */
  instanceId?: string;
}

export interface HubHost {
  /** The loopback URL the hub answers on. */
  readonly url: string;
  /** The port the hub actually listens on. */
  readonly port: number;
  /** The bearer token of this instance. */
  readonly token: string;
  /** The URL that carries the masked token. */
  readonly tokenUrl: string;
  /** True once the host has stopped. */
  readonly stopped: boolean;
  /** Stops the host: server first, then the database, then the lock. */
  stop(reason: string): Promise<void>;
  /** Resolves once the host has stopped. */
  wait(): Promise<void>;
}

/** Hides the middle of a token so it can be shown without handing it out. */
export function maskToken(token: string): string {
  if (token.length <= 8) return '*'.repeat(token.length);
  return token.slice(0, 4) + '…' + token.slice(-4);
}

/** Asks the platform to open a URL. Failing to do so never stops the host. */
export function openInBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {
      // Opening a browser is a convenience, never a requirement.
    });
    child.unref();
  } catch {
    // Same here: a missing browser opener must not take the hub down.
  }
}

/** True when a TCP port can be bound on the loopback interface right now. */
export function isPortAvailable(port: number, host: string = HUB_HOST): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, host);
  });
}

/**
 * Starts the hub: takes the instance lock, opens the database, binds a port
 * and installs the signal handlers that stop it again.
 */
export async function startHubHost(options: HubHostOptions): Promise<HubHost> {
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date());
  const open = options.open ?? openInBrowser;
  const dataDir = path.resolve(options.config.dataDir);
  mkdirSync(dataDir, { recursive: true });

  // One hub per data directory. The lock file is the v0.1 mechanism reused
  // verbatim; only the file name differs so the hub never fights the task
  // lock of a v0.1 run that happens to use the same directory.
  const instanceId = options.instanceId ?? process.pid + '-' + randomUUID();
  const lock = new InstanceLock(path.join(dataDir, HUB_LOCK_FILE_NAME), { instanceId });
  const holder = lock.holderIfBusy();
  if (holder) {
    fail(ErrorCode.HubAlreadyRunning, '另一个星枢 hub 实例已经在运行，拒绝启动第二个实例', {
      lockPath: lock.lockPath,
      dataDir,
      holder,
    });
  }
  lock.acquire('hub');

  let store: HubStore | undefined;
  let bus: EventBus | undefined;
  let server: HubServerHandle | undefined;
  let runtime: SessionRuntime | undefined;
  let confirmations: TaskConfirmations | undefined;
  let token = '';
  try {
    const auth = new HubAuth({ home: options.home, rotateToken: options.config.rotateToken });
    token = auth.ensureToken();
    store = new HubStore(path.join(dataDir, HUB_DB_FILE_NAME));
    // One bus for the whole host: the api and the websocket clients must
    // see the same event stream of a session.
    bus = new EventBus(store, { logger: log });
    const staticHost = new StaticHost({
      rootDir: options.config.webRoot ?? defaultWebRoot(),
    });
    // The workspaces of the hub: the root under which the session work trees
    // are created and the repository they are cut from.
    const workspaces: HubWorkspaces = {
      root: options.config.workspacesRoot,
      ...(options.config.repoPath ? { repoPath: options.config.repoPath } : {}),
    };
    // The runtime is the bridge between the sessions of the database and
    // the harnesses that work in them. It is built here, so the host owns
    // the harnesses it starts.
    runtime = new SessionRuntime({
      store,
      bus,
      adapters: {
        [CLAUDE_CODE_HARNESS]: new ClaudeCodeAdapter({ logger: log }),
      },
      logger: log,
    });
    // The task library of the core: the plans that wait for a person are read
    // from there, and the person's decision is written back there.
    confirmations = new TaskConfirmations({
      dbPath: options.config.taskDbPath,
      now: () => now(),
    });
    server = await listen(store, auth, options.config.port, log, staticHost, bus, workspaces, runtime, confirmations);
  } catch (error) {
    server?.close().catch(() => {});
    confirmations?.close();
    store?.close();
    lock.release();
    throw error;
  }

  const active = server;
  const url = active.url;
  const tokenUrl = url + '/?token=' + encodeURIComponent(maskToken(token));
  let stopped = false;
  let notify: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    notify = resolve;
  });

  const stop = async (reason: string): Promise<void> => {
    if (stopped) return;
    stopped = true;
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    try {
      // The harnesses are stopped first: a harness that keeps running would
      // work in a workspace whose hub is gone.
      await runtime?.stopAll();
      // The websocket sockets are destroyed by the server, then the database is
      // closed, and only then the lock is handed back.
      await active.close();
      confirmations?.close();
      store?.close();
      const stoppedAt = now().toISOString();
      try {
        writeFileSync(
          path.join(dataDir, HUB_SHUTDOWN_FILE_NAME),
          JSON.stringify({ stoppedAt, reason, port: active.port, url }, null, 2) + '\n',
        );
      } catch (error) {
        // A missing data directory must not keep the host from stopping.
        log('未能记录关闭时间：' + String(error));
      }
      lock.release();
      log('已停止（' + reason + '）：端口 ' + active.port + ' 已释放。关闭时间：' + stoppedAt);
    } finally {
      notify();
    }
  };

  const onSigint = () => {
    void stop('SIGINT');
  };
  const onSigterm = () => {
    void stop('SIGTERM');
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  if (options.config.port > 0 && active.port !== options.config.port) {
    log('端口 ' + options.config.port + ' 已被占用，改用随机端口 ' + active.port + '。');
  }
  log('星枢 hub 已启动：' + url);
  log('带令牌的链接（令牌已脱敏）：' + tokenUrl);
  log('令牌文件：' + path.join(options.home, 'hub.token'));
  log('按 Ctrl+C 停止。');
  if (options.config.openBrowser) open(url);

  return {
    url,
    port: active.port,
    token,
    tokenUrl,
    get stopped() {
      return stopped;
    },
    stop,
    wait: () => done,
  };
}

/**
 * Binds the preferred port, or a random one when the preferred port is taken.
 *
 * The port is probed first so the user gets a clear message, and the bind is
 * retried on a random port as well because the probe and the bind are not one
 * atomic step.
 */
async function listen(
  store: HubStore,
  auth: HubAuth,
  preferred: number,
  log: (line: string) => void,
  staticHost: StaticHost,
  bus: EventBus,
  workspaces: HubWorkspaces,
  runtime: SessionRuntime,
  confirmations: TaskConfirmations,
): Promise<HubServerHandle> {
  if (preferred > 0 && !(await isPortAvailable(preferred))) {
    return createHubServer({ store, auth, port: 0, staticHost, bus, workspaces, runtime, confirmations });
  }
  try {
    return await createHubServer({
      store,
      auth,
      port: preferred,
      staticHost,
      bus,
      workspaces,
      runtime,
      confirmations,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    log('端口 ' + preferred + ' 在探测之后被占用，改用随机端口。');
    // The bus is handed over here as well: every way the host starts ends
    // up with one bus, so the api and the websocket clients never see two
    // streams of the same session.
    return createHubServer({ store, auth, port: 0, staticHost, bus, workspaces, runtime });
  }
}
