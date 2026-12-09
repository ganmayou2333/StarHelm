import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCode, fail } from '../errors.js';

/**
 * The static host of the v1 hub (M0-4).
 *
 * It serves the built web application from disk and falls back to the
 * application document for unknown paths, so the front end owns its own
 * routing. The API is never touched by it: `/api/*` keeps answering with
 * the API's own bodies, and a request may never read a file outside the
 * static root.
 */

/** The document that also serves as the single page application fallback. */
export const HUB_STATIC_INDEX = 'index.html';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** The content type of a file, by its extension. */
export function contentTypeFor(filePath: string): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * The default static root: the built web application inside the repository.
 *
 * The module lives in `dist/src/hub/` after the build, so the repository root
 * is three levels up.
 */
export function defaultWebRoot(moduleUrl: string = import.meta.url): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  return path.resolve(here, '..', '..', '..', 'web', 'dist');
}

/**
 * Resolves a request path to a file inside the static root.
 *
 * A path that would leave the root is refused rather than normalised: a
 * browser may not reach a file outside the web application, not even by
 * asking for `..` or for a percent-encoded `..`.
 */
export function resolveStaticPath(rootDir: string, requestPath: string): string {
  const root = path.resolve(rootDir);
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    fail(ErrorCode.InvalidInput, 'the request path is not a valid percent-encoding', {
      path: requestPath,
    });
  }
  if (decoded.includes('\0')) {
    fail(ErrorCode.InvalidInput, 'the request path contains a null byte', { path: requestPath });
  }
  const segments = decoded.split('/').filter((segment) => segment !== '' && segment !== '.');
  for (const segment of segments) {
    // A backslash is a separator on Windows and a colon can name an
    // alternate data stream; both are refused everywhere.
    if (segment === '..' || segment.includes('\\') || segment.includes(':')) {
      fail(ErrorCode.InvalidInput, 'the request path escapes the static root', { path: requestPath });
    }
  }
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep)) {
    fail(ErrorCode.InvalidInput, 'the request path escapes the static root', { path: requestPath });
  }
  return target;
}

export interface StaticResponse {
  status: number;
  /** The bytes to send; null when the body is not sent. */
  body: Buffer | null;
  headers: Record<string, string>;
  /** True when the application document answered the request. */
  fallback: boolean;
}

export interface StaticHostOptions {
  /** The directory that holds the built web application. */
  rootDir: string;
  /** The document that also serves as the routing fallback. */
  indexFile?: string;
}

/** Serves the built web application from a directory on disk. */
export class StaticHost {
  readonly rootDir: string;
  readonly indexFile: string;

  constructor(options: StaticHostOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.indexFile = options.indexFile ?? HUB_STATIC_INDEX;
  }

  /** True when the application document is on disk. */
  get available(): boolean {
    return existsSync(path.join(this.rootDir, this.indexFile));
  }

  /** The absolute path of the application document. */
  get indexPath(): string {
    return path.join(this.rootDir, this.indexFile);
  }

  /** Serves one request; it never throws: a refusal becomes a response. */
  serve(requestPath: string, method: string): StaticResponse {
    const upper = method.toUpperCase();
    if (upper !== 'GET' && upper !== 'HEAD') {
      fail(ErrorCode.HubMethodNotAllowed, 'the static host only answers GET and HEAD', {
        method: upper,
      });
    }
    if (!this.available) {
      fail(ErrorCode.HubStaticUnavailable, 'the web application is not built yet', {
        rootDir: this.rootDir,
        hint: 'run "npm run build:web" to build it',
      });
    }
    const target = resolveStaticPath(this.rootDir, requestPath);
    const direct = this.read(target);
    if (direct) return direct;
    // Every other path belongs to the front end router.
    const index = this.read(this.indexPath);
    if (!index) {
      fail(ErrorCode.HubStaticUnavailable, 'the web application document is missing', {
        rootDir: this.rootDir,
        indexFile: this.indexFile,
      });
    }
    return { ...index, fallback: true };
  }

  private read(filePath: string): StaticResponse | null {
    let stats;
    try {
      stats = statSync(filePath);
    } catch {
      return null;
    }
    if (!stats.isFile()) return null;
    const body = readFileSync(filePath);
    const headers: Record<string, string> = {
      'Content-Type': contentTypeFor(filePath),
      'Content-Length': String(body.length),
    };
    // The application document must never be cached, or a refresh would keep
    // serving an old build. Hashed assets are safe to keep for a long time.
    headers['Cache-Control'] = isHashedAsset(filePath)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    return { status: 200, body, headers, fallback: false };
  }
}

/** True for a build artifact whose name carries a content hash. */
export function isHashedAsset(filePath: string): boolean {
  return /-[A-Za-z0-9_]{8,}\.[A-Za-z0-9]+$/.test(path.basename(filePath));
}
