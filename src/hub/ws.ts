import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { ErrorCode, fail, isStarHelmError } from '../errors.js';
import type { HubAuth } from './auth.js';
import type { EventBus } from './events.js';
import type { HubEvent } from './events.js';
import type { HubEventKindOrRaw } from './event-model.js';
import type { HubEventRow, HubStore } from './store.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

/** The Sec-WebSocket-Accept value for a client key. */
export function acceptKey(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

export interface Frame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** Reads WebSocket frames out of a byte stream. */
export class FrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const frames: Frame[] = [];
    for (;;) {
      const frame = this.read();
      if (!frame) break;
      frames.push(frame);
    }
    return frames;
  }

  private read(): Frame | null {
    if (this.buffer.length < 2) return null;
    const first = this.buffer[0];
    const second = this.buffer[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (this.buffer.length < offset + 2) return null;
      length = this.buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (this.buffer.length < offset + 8) return null;
      const big = this.buffer.readBigUInt64BE(offset);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        fail(ErrorCode.InvalidInput, 'the websocket frame is too large');
      }
      length = Number(big);
      offset += 8;
    }

    let mask: Buffer | null = null;
    if (masked) {
      if (this.buffer.length < offset + 4) return null;
      mask = this.buffer.subarray(offset, offset + 4);
      offset += 4;
    }

    if (this.buffer.length < offset + length) return null;

    const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
    if (mask) {
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index % 4];
      }
    }
    this.buffer = this.buffer.subarray(offset + length);
    return { fin, opcode, payload };
  }
}

/** Encodes one frame. A server never masks the frames it sends. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

export interface WsDeps {
  store: HubStore;
  bus: EventBus;
  auth: HubAuth;
}

/**
 * Takes over an HTTP upgrade request and speaks WebSocket on the socket.
 *
 * The token may arrive as a query parameter, because a browser cannot set
 * headers on a WebSocket, or as an Authorization header for other clients. A
 * token that arrives in the query is never written back to the client.
 */
export function handleUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: WsDeps,
): void {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    deps.auth.checkOrigin(request.headers.origin);
    const key = request.headers['sec-websocket-key'];
    if (typeof key !== 'string' || key === '') {
      fail(ErrorCode.InvalidInput, 'the websocket handshake needs a Sec-WebSocket-Key header');
    }
    const token = url.searchParams.get('token') ?? bearerOf(request.headers.authorization);
    if (token === null) {
      fail(ErrorCode.HubUnauthorized, 'the hub requires a bearer token', { reason: 'missing' });
    }
    deps.auth.verifyBearer('Bearer ' + token);

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n',
    );
    new HubSocket(socket, deps, head).start();
  } catch (error) {
    const status = isStarHelmError(error) && error.code === ErrorCode.HubUnauthorized ? 401 : 403;
    const body = isStarHelmError(error)
      ? { code: error.code, message: error.message, details: error.details }
      : { code: ErrorCode.Internal, message: 'the hub refused the websocket', details: {} };
    const text = JSON.stringify(body);
    socket.end(
      'HTTP/1.1 ' + status + ' ' + (status === 401 ? 'Unauthorized' : 'Forbidden') + '\r\n' +
        'Content-Type: application/json; charset=utf-8\r\n' +
        'Content-Length: ' + Buffer.byteLength(text) + '\r\n' +
        'Connection: close\r\n\r\n' + text,
    );
  }
}

function bearerOf(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return null;
  const token = header.slice(prefix.length).trim();
  return token === '' ? null : token;
}

/** One connected WebSocket client. */
class HubSocket {
  private readonly parser = new FrameParser();
  private readonly socket: Duplex;
  private readonly deps: WsDeps;
  private unsubscribe: (() => void) | null = null;
  private sessionId: string | null = null;
  /** Events up to this sequence number were already delivered or replayed. */
  private boundary = 0;
  /** The live events that arrived while the replay was still running. */
  private backlog: HubEvent[] = [];
  private replaying = false;
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private closed = false;

  constructor(socket: Duplex, deps: WsDeps, head: Buffer) {
    this.socket = socket;
    this.deps = deps;
    if (head && head.length > 0) this.consume(head);
  }

  start(): void {
    this.socket.on('data', (chunk: Buffer) => this.consume(chunk));
    this.socket.on('error', () => this.teardown());
    this.socket.on('close', () => this.teardown());
  }

  private consume(chunk: Buffer): void {
    if (this.closed) return;
    for (const frame of this.parser.push(chunk)) {
      this.onFrame(frame);
    }
  }

  private onFrame(frame: Frame): void {
    if (frame.opcode === OPCODE.CLOSE) {
      this.socket.write(encodeFrame(OPCODE.CLOSE, Buffer.alloc(0)));
      this.teardown();
      return;
    }
    if (frame.opcode === OPCODE.PING) {
      this.socket.write(encodeFrame(OPCODE.PONG, frame.payload));
      return;
    }
    if (frame.opcode === OPCODE.PONG) return;

    if (frame.opcode === OPCODE.CONTINUATION) {
      this.fragments.push(frame.payload);
    } else {
      this.fragmentOpcode = frame.opcode;
      this.fragments = [frame.payload];
    }
    if (!frame.fin) return;
    const payload = Buffer.concat(this.fragments);
    this.fragments = [];
    if (this.fragmentOpcode === OPCODE.TEXT) {
      this.onMessage(payload.toString('utf8'));
    }
  }

  private onMessage(text: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(ErrorCode.InvalidInput, 'the websocket message must be a JSON object');
      }
      message = parsed as Record<string, unknown>;
    } catch (error) {
      this.send({ type: 'error', code: ErrorCode.InvalidInput, message: 'the message is not valid JSON' });
      return;
    }

    if (message.type === 'ping') {
      this.send({ type: 'pong' });
      return;
    }
    if (message.type === 'subscribe') {
      this.subscribe(message);
      return;
    }
    this.send({ type: 'error', code: ErrorCode.InvalidInput, message: 'unknown message type' });
  }

  private subscribe(message: Record<string, unknown>): void {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : null;
    if (sessionId === null) {
      this.send({ type: 'error', code: ErrorCode.InvalidInput, message: 'the session id is missing' });
      return;
    }
    const cursor = typeof message.cursor === 'number' && Number.isInteger(message.cursor) ? message.cursor : 0;
    this.unsubscribe?.();
    this.sessionId = sessionId;
    this.backlog = [];
    this.replaying = true;

    // Subscribe first, then read the boundary: the other order would lose
    // every event that arrives between the two steps.
    this.unsubscribe = this.deps.bus.subscribe(sessionId, (event) => {
      if (this.replaying) {
        // The event arrives while the replay is running. It waits, because
        // the replay may already carry it.
        this.backlog.push(event);
        return;
      }
      if (event.seq > this.boundary) this.sendEvent(event);
    });
    // The whole stream is replayed, not just the first page: a client that
    // reconnects with a cursor must not miss the events behind it. The
    // replay comes from the bus, so the events the database refused are in
    // it too: a client must not miss an event because of a write error.
    //
    // The boundary is the last number of the replay. It keeps the replay
    // and the live events apart, so an event is never delivered twice.
    const rows = this.deps.bus.replay(sessionId);
    this.boundary = rows.length > 0 ? rows[rows.length - 1]!.seq : 0;
    for (const row of rows) {
      if (row.seq > cursor) this.sendEvent(toHubEvent(row));
    }

    // The events that arrived during the replay go out now, unless the
    // replay already carried them.
    this.replaying = false;
    for (const event of this.backlog) {
      if (event.seq > this.boundary) this.sendEvent(event);
    }
    this.backlog = [];
    this.send({ type: 'subscribed', sessionId, cursor: this.boundary });
  }

  private sendEvent(event: HubEvent): void {
    this.send({
      type: 'event',
      sessionId: event.sessionId,
      seq: event.seq,
      kind: event.kind,
      payload: event.payload,
      createdAt: event.createdAt,
      ...(event.degraded ? { degraded: true } : {}),
    });
  }

  private send(message: unknown): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(OPCODE.TEXT, Buffer.from(JSON.stringify(message), 'utf8')));
  }

  private teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sessionId = null;
  }
}

function toHubEvent(row: HubEventRow): HubEvent {
  let payload: unknown = null;
  if (row.payload !== null) {
    try {
      payload = JSON.parse(row.payload);
    } catch {
      payload = row.payload;
    }
  }
  return {
    seq: row.seq,
    sessionId: row.session_id,
    kind: row.kind as HubEventKindOrRaw,
    payload,
    createdAt: row.created_at,
  };
}
