import path from 'node:path';
import { ErrorCode, fail } from '../errors.js';
import { loadHubConfig, resolveHubHome, type HubConfig } from './config.js';
import { startHubHost } from './lifecycle.js';

/**
 * The `starhelm hub` command (M0-5).
 *
 * The command reads the hub config from the hub home and lets the command
 * line override it. It never opens a real browser in the tests: the browser
 * opener is injected.
 */

export interface HubCommandOptions {
  /** The preferred port; 0 lets the system pick one. */
  port?: string | undefined;
  /** The data directory that holds the database and the lock file. */
  dataDir?: string | undefined;
  /** The repository the session work trees are cut from. */
  repo?: string | undefined;
  /** Suppresses opening a browser. */
  noOpen?: boolean | undefined;
  /** The environment the hub home is resolved from. */
  env?: NodeJS.ProcessEnv;
  /** Prints one line to the user. */
  log?: (line: string) => void;
  /** Opens the hub in a browser. */
  open?: (url: string) => void;
}

function parsePortOption(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    fail(ErrorCode.ConfigInvalid, 'hub 的 --port 必须是 0 到 65535 之间的整数（0 表示由系统分配）', {
      port: raw,
    });
  }
  return value;
}

function resolveDataDirOption(raw: string, home: string): string {
  if (raw.trim() === '') {
    fail(ErrorCode.ConfigInvalid, 'hub 的 --data-dir 不能为空');
  }
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
}

function resolveRepoOption(raw: string, home: string): string {
  if (raw.trim() === '') {
    fail(ErrorCode.ConfigInvalid, 'hub 的 --repo 不能为空');
  }
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
}

/** Applies the command line overrides to the config read from the hub home. */
export function resolveHubCommandConfig(
  base: HubConfig,
  options: {
    port?: string | undefined;
    dataDir?: string | undefined;
    repo?: string | undefined;
    noOpen?: boolean | undefined;
  },
  home: string,
): HubConfig {
  return {
    ...base,
    ...(options.port !== undefined ? { port: parsePortOption(options.port) } : {}),
    ...(options.dataDir !== undefined ? { dataDir: resolveDataDirOption(options.dataDir, home) } : {}),
    ...(options.repo !== undefined ? { repoPath: resolveRepoOption(options.repo, home) } : {}),
    ...(options.noOpen ? { openBrowser: false } : {}),
  };
}

/**
 * Runs the hub until the user stops it. The returned exit code is 0 for a
 * clean stop; a refused start throws instead.
 */
export async function runHubCommand(options: HubCommandOptions): Promise<number> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => {
    process.stdout.write(line + '\n');
  });
  const home = resolveHubHome(env);
  const config = resolveHubCommandConfig(loadHubConfig(home), options, home);
  const host = await startHubHost({
    config,
    home,
    log,
    ...(options.open ? { open: options.open } : {}),
  });
  await host.wait();
  return 0;
}
