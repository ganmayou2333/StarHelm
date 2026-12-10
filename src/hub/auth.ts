import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail } from '../errors.js';

export const HUB_TOKEN_FILE_NAME = 'hub.token';

/**
 * The only hosts the hub answers to. The hub is a local, single-user host, so
 * anything that is not loopback is refused before it reaches the API.
 */
export const ALLOWED_HUB_HOSTS: readonly string[] = ['127.0.0.1', 'localhost'];

const TOKEN_BYTES = 32;

export interface HubAuthOptions {
  /** The hub home directory that holds hub.token. */
  home: string;
  /** When true the token is rotated on every start instead of being kept. */
  rotateToken?: boolean;
}

/** Extracts the host name from a Host header value. */
function hostName(host: string): string | null {
  const trimmed = host.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return null;
    return trimmed.slice(1, end).toLowerCase();
  }
  const colon = trimmed.indexOf(':');
  const name = colon === -1 ? trimmed : trimmed.slice(0, colon);
  return name === '' ? null : name.toLowerCase();
}

/**
 * Owns the hub bearer token and the local-only checks the host applies to
 * every HTTP and WebSocket request.
 */
export class HubAuth {
  readonly home: string;
  readonly tokenPath: string;
  private readonly rotateOnStart: boolean;

  constructor(options: HubAuthOptions) {
    this.home = path.resolve(options.home);
    this.tokenPath = path.join(this.home, HUB_TOKEN_FILE_NAME);
    this.rotateOnStart = options.rotateToken === true;
  }

  /**
   * Returns the token, generating it on first use. The token is kept across
   * restarts unless the config asks for rotation.
   */
  ensureToken(): string {
    if (this.rotateOnStart) return this.rotateToken();
    const existing = this.readToken();
    if (existing !== null) return existing;
    return this.writeToken(this.generateToken());
  }

  /** Reads the stored token, or null when there is none yet. */
  readToken(): string | null {
    if (!existsSync(this.tokenPath)) return null;
    const text = readFileSync(this.tokenPath, 'utf8').trim();
    return text === '' ? null : text;
  }

  /** Replaces the token with a fresh one. */
  rotateToken(): string {
    return this.writeToken(this.generateToken());
  }

  private generateToken(): string {
    return randomBytes(TOKEN_BYTES).toString('base64url');
  }

  private writeToken(token: string): string {
    mkdirSync(this.home, { recursive: true });
    const tempPath = this.tokenPath + '.' + process.pid + '.tmp';
    try {
      writeFileSync(tempPath, token + '\n', { mode: 0o600 });
      chmodSync(tempPath, 0o600);
      renameSync(tempPath, this.tokenPath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Nothing to clean up.
      }
      fail(ErrorCode.Internal, 'cannot write the hub token file', {
        tokenPath: this.tokenPath,
        cause: String(error),
      });
    }
    return token;
  }

  /**
   * Verifies an Authorization header. A missing or wrong token is refused
   * with HUB_UNAUTHORIZED; a correct one is returned unchanged.
   */
  verifyBearer(header: string | undefined | null): string {
    if (typeof header !== 'string') {
      fail(ErrorCode.HubUnauthorized, 'the hub requires a bearer token', { reason: 'missing' });
    }
    const prefix = 'Bearer ';
    if (!header.startsWith(prefix)) {
      fail(ErrorCode.HubUnauthorized, 'the hub requires a bearer token', { reason: 'malformed' });
    }
    const presented = header.slice(prefix.length).trim();
    if (!this.tokensMatch(presented, this.ensureToken())) {
      fail(ErrorCode.HubUnauthorized, 'the bearer token is not valid', { reason: 'mismatch' });
    }
    return presented;
  }

  private tokensMatch(presented: string, expected: string): boolean {
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /** True when the Host header names a loopback host the hub answers to. */
  isAllowedHost(host: string | undefined | null): boolean {
    if (typeof host !== 'string') return false;
    const name = hostName(host);
    return name !== null && ALLOWED_HUB_HOSTS.includes(name);
  }

  /**
   * Checks the Origin header. A request without an Origin is not a browser
   * request and is allowed; a browser Origin must name a loopback host.
   */
  checkOrigin(origin: string | undefined | null): void {
    if (origin === undefined || origin === null || origin === '') return;
    let hostname: string;
    try {
      hostname = new URL(origin).hostname.toLowerCase();
    } catch {
      fail(ErrorCode.HubForbidden, 'the request origin is not allowed', {
        origin,
        reason: 'unparsable',
      });
    }
    if (!ALLOWED_HUB_HOSTS.includes(hostname)) {
      fail(ErrorCode.HubForbidden, 'the request origin is not allowed', { origin, hostname });
    }
  }
}

/** Checks both the Host and the Origin of a request. */
export function checkLocalRequest(
  auth: HubAuth,
  headers: { host?: string | undefined; origin?: string | undefined },
): void {
  if (!auth.isAllowedHost(headers.host)) {
    fail(ErrorCode.HubForbidden, 'the request host is not allowed', { host: headers.host });
  }
  auth.checkOrigin(headers.origin);
}
