import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail } from '../errors.js';

/**
 * Configuration for the v1 hub host.
 *
 * The hub config describes the host itself: where it listens, where it keeps
 * data and which workspaces it may touch. It is deliberately a separate type
 * from the v0.1 task config: the two answer different questions and must
 * never be merged into a single file.
 */
export interface HubConfig {
  /** TCP port the host listens on. */
  port: number;
  /** Directory that holds the hub database and the session event log. */
  dataDir: string;
  /** Root directory under which per-session workspaces are created. */
  workspacesRoot: string;
  /** The repository new session work trees are cut from. */
  repoPath?: string;
  /** Whether the host opens a browser once it is up. */
  openBrowser: boolean;
  /** When true the bearer token is rotated on every start instead of kept. */
  rotateToken: boolean;
  /** Directory that holds the built web application; the default is inside the repository. */
  webRoot?: string;
  /**
   * The task library of the core.
   *
   * It is the file starhelm.db in the data directory of the core. The hub
   * reads it to show the task plans that wait for a person and to write the
   * person's confirmation down.
   */
  taskDbPath?: string;
  /** Absolute path of the file this config was read from, when it exists. */
  configPath?: string;
}

export const DEFAULT_HUB_PORT = 7717;
export const HUB_CONFIG_FILE_NAME = 'hub.json';

/** Resolves the hub home directory (~/.starhelm) for the current user. */
export function resolveHubHome(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.HOME || env.USERPROFILE;
  if (!base) {
    fail(ErrorCode.ConfigInvalid, 'cannot resolve the user home directory', { field: 'HOME' });
  }
  return path.join(base, '.starhelm');
}

function configError(message: string, details: Record<string, unknown> = {}): never {
  fail(ErrorCode.ConfigInvalid, message, details);
}

function parsePort(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_HUB_PORT;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 65535) {
    configError('hub config field "port" must be an integer between 1 and 65535', {
      field: 'port',
      port: raw,
    });
  }
  return raw;
}

function parseBoolean(raw: unknown, field: string, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'boolean') {
    configError('hub config field "' + field + '" must be a boolean', { field });
  }
  return raw;
}

/**
 * The repository the session work trees are cut from.
 *
 * It is optional: a hub without a repository can still hold sessions and
 * plain directory workspaces, it just cannot cut a work tree on its own.
 */
function parseRepoPath(raw: unknown, home: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    configError('hub config field "repoPath" must be a non-empty string', { field: 'repoPath' });
  }
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
}

function resolveHubDir(raw: unknown, field: string, home: string, fallback: string): string {
  if (raw === undefined || raw === null) return path.join(home, fallback);
  if (typeof raw !== 'string' || raw.trim() === '') {
    configError('hub config field "' + field + '" must be a non-empty string', { field });
  }
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
}

/** Validates a parsed hub config object. */
export function normalizeHubConfig(raw: unknown, options: { home: string }): HubConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    configError('hub config must be a JSON object');
  }
  const input = raw as Record<string, unknown>;
  const repoPath = parseRepoPath(input.repoPath, options.home);
  return {
    port: parsePort(input.port),
    dataDir: resolveHubDir(input.dataDir, 'dataDir', options.home, 'data'),
    workspacesRoot: resolveHubDir(input.workspacesRoot, 'workspacesRoot', options.home, 'workspaces'),
    ...(repoPath === undefined ? {} : { repoPath }),
    openBrowser: parseBoolean(input.openBrowser, 'openBrowser', true),
    rotateToken: parseBoolean(input.rotateToken, 'rotateToken', false),
    ...(input.webRoot === undefined || input.webRoot === null
      ? {}
      : { webRoot: resolveHubDir(input.webRoot, 'webRoot', options.home, 'web/dist') }),
    ...(input.taskDbPath === undefined || input.taskDbPath === null
      ? {}
      : { taskDbPath: resolveHubDir(input.taskDbPath, 'taskDbPath', options.home, 'starhelm.db') }),
  };
}

/**
 * Reads hub.json from the hub home. A missing file is not an error: the host
 * then runs on the documented defaults.
 */
export function loadHubConfig(home: string): HubConfig {
  const configPath = path.join(path.resolve(home), HUB_CONFIG_FILE_NAME);
  if (!existsSync(configPath)) {
    return normalizeHubConfig({}, { home: path.resolve(home) });
  }
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (error) {
    configError('cannot read the hub config file: ' + configPath, {
      configPath,
      cause: String(error),
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    configError('hub config file is not valid JSON: ' + configPath, {
      configPath,
      cause: String(error),
    });
  }
  return {
    ...normalizeHubConfig(parsed, { home: path.resolve(home) }),
    configPath,
  };
}
