import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { errorResponse, handleApi, type ApiDeps, type ApiResponse, type HubWorkspaces } from './api.js';
import type { HubAuth } from './auth.js';
import { EventBus } from './events.js';
import type { SessionRuntime } from './session-runtime.js';
import { StaticHost, type StaticResponse } from './static.js';
import { handleUpgrade } from './ws.js';
import type { HubStore } from './store.js';
import type { HubTasks } from './tasks.js';

export interface HubServerOptions {
  store: HubStore;
  auth: HubAuth;
  /** The shared event bus; a private one is created when it is not given. */
  bus?: EventBus;
  /** Port to listen on; 0 picks a free one. */
  port?: number;
  /** Serves the built web application; without it only the API answers. */
  staticHost?: StaticHost;
  /** Where the sessions get their workspaces. */
  workspaces?: HubWorkspaces;
  /**
   * The runtime that starts, prompts and stops the sessions.
   *
   * The host builds one with the adapters it knows. A hub that only serves
   * the api does not need one.
   */
  runtime?: SessionRuntime;
  /**
   * The controlled task service. A host injects one when it has a task core
   * instance; without it the task endpoints refuse.
   */
  tasks?: HubTasks | undefined;
  /**
   * The directory Claude Code keeps its records in.
   *
   * The board of the usage and the quota reads them from there.
   */
  claudeConfigDir?: string | undefined;
  /**
   * Opens a directory in the file manager of the machine.
   *
   * The default opens the file manager of the platform; a host that hands
   * in its own keeps the window off the screen.
   */
  openDirectory?: (directoryPath: string) => Promise<boolean>;
  /** The host only ever answers to loopback. */
  host?: string;
  now?: () => Date;
}

export interface HubServerHandle {
  server: Server;
  port: number;
  host: string;
  url: string;
  close(): Promise<void>;
}

/** Starts the hub HTTP server on loopback. */
export function createHubServer(options: HubServerOptions): Promise<HubServerHandle> {
  const host = options.host ?? '127.0.0.1';
  // The bus is created once and shared: the api and the websocket clients
  // must see the same stream, or a session would be two streams.
  const bus = options.bus ?? new EventBus(options.store);
  const server = createServer((request, response) => {
    void handleRequest(request, response, options, bus);
  });
  // A connection that was upgraded to a websocket is handed over to the caller
  // and is no longer tracked by the http server, so the host keeps its own list
  // and destroys those sockets when it shuts down.
  const upgraded = new Set<Duplex>();
  server.on('upgrade', (request, socket, head) => {
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    handleUpgrade(request, socket, head, { store: options.store, bus, auth: options.auth });
  });
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', onError);
      const address = server.address() as AddressInfo;
      resolve({
        server,
        port: address.port,
        host,
        url: 'http://' + host + ':' + address.port,
        close: () => closeServer(server, upgraded),
      });
    });
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: HubServerOptions,
  bus: EventBus,
): Promise<void> {
  // The raw request target is used for the static host on purpose: the URL
  // parser normalises percent-encoded ".." away, so a traversal attempt
  // would arrive as a harmless looking path instead of being refused.
  const rawPath = (request.url ?? '/').split('?')[0];
  if (!isApiPath(rawPath)) {
    serveStatic(request, response, options, rawPath);
    return;
  }
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  let result: ApiResponse;
  try {
    const body = await readBody(request);
    const deps: ApiDeps = {
      store: options.store,
      auth: options.auth,
      // The bus that was resolved here, not the one of the options: the api
      // and the websocket clients must share one stream of a session.
      bus,
      ...(options.now ? { now: options.now } : {}),
      ...(options.workspaces ? { workspaces: options.workspaces } : {}),
      ...(options.runtime ? { runtime: options.runtime } : {}),
      ...(options.tasks ? { tasks: options.tasks } : {}),
      ...(options.openDirectory ? { openDirectory: options.openDirectory } : {}),
      ...(options.claudeConfigDir ? { claudeConfigDir: options.claudeConfigDir } : {}),
    };
    result = await handleApi(
      {
        method: request.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: {
          host: request.headers.host,
          origin: request.headers.origin,
          authorization: request.headers.authorization,
          'idempotency-key':
            typeof request.headers['idempotency-key'] === 'string'
              ? request.headers['idempotency-key']
              : undefined,
        },
        body,
      },
      deps,
    );
  } catch (error) {
    result = {
      status: 500,
      body: { code: 'INTERNAL', message: 'the hub hit an internal error', details: {} },
    };
  }
  send(response, result);
}

/** The API owns every path under /api; the front end owns the rest. */
function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Serves the built web application.
 *
 * A request that names a file inside the static root gets that file; every
 * other path belongs to the front end router and gets the application
 * document back.
 */
function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  options: HubServerOptions,
  pathname: string,
): void {
  const host = options.staticHost;
  if (!host) {
    send(response, {
      status: 404,
      body: { code: 'HUB_NOT_FOUND', message: 'no route matches ' + pathname, details: {} },
    });
    return;
  }
  let result: StaticResponse;
  try {
    result = host.serve(pathname, request.method ?? 'GET');
  } catch (error) {
    send(response, errorResponse(error));
    return;
  }
  response.writeHead(result.status, result.headers);
  response.end(request.method?.toUpperCase() === 'HEAD' ? undefined : result.body);
}

function send(response: ServerResponse, result: ApiResponse): void {
  if (result.status === 204 || result.body === null) {
    response.writeHead(result.status, { 'Content-Length': '0' });
    response.end();
    return;
  }
  const text = JSON.stringify(result.body);
  response.writeHead(result.status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Closes the server and every connection it still owns.
 *
 * Without the explicit destroy of the upgraded sockets the host would keep the
 * process alive after it was asked to stop, which is exactly what the M0-5
 * lifecycle rules forbid.
 */
function closeServer(server: Server, upgraded: Set<Duplex>): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
    for (const socket of upgraded) socket.destroy();
  });
}
