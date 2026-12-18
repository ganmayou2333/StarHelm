import { spawnSync } from 'node:child_process';
import path from 'node:path';

/**
 * Windows DACL helpers for the hub token file.
 *
 * The POSIX mode bits do not restrict who may read a file on Windows: the
 * effective access comes from the DACL. A local single-user hub therefore
 * replaces the inherited DACL with an explicit one before any token content
 * is written, and grants access only to:
 *
 * - the current user (SID resolved at runtime): the hub runs as this user;
 * - SYSTEM (S-1-5-18): local OS services, backup and endpoint protection;
 * - BUILTIN\Administrators (S-1-5-32-544): machine administrators.
 *
 * Every other principal, including ordinary users and inherited groups, is
 * left without an allow ACE.
 */

export const WINDOWS_SYSTEM_SID = 'S-1-5-18';
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';

let cachedUserSid: string | undefined;

function system32(tool: string): string {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', tool);
}

/** Resolves the SID of the Windows account running this process. */
export function currentWindowsUserSid(): string {
  if (cachedUserSid !== undefined) return cachedUserSid;
  const result = spawnSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error('cannot resolve the current Windows user SID');
  }
  const match = /"(S-1-5-[0-9-]+)"/.exec(result.stdout);
  if (!match) {
    throw new Error('cannot resolve the current Windows user SID');
  }
  cachedUserSid = match[1];
  return cachedUserSid;
}

/** The only principals granted access to the hub token file on Windows. */
export function allowedWindowsTokenSids(): readonly string[] {
  return [currentWindowsUserSid(), WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID];
}

/**
 * Replaces the DACL of the file with an explicit, non-inherited DACL that
 * grants FullControl only to the allowed principals. Callers must only write
 * token content after this succeeds.
 */
export function protectWindowsTokenFile(filePath: string): void {
  const grants = allowedWindowsTokenSids().map((sid) => '*' + sid + ':(F)');
  const result = spawnSync(
    system32('icacls.exe'),
    [filePath, '/inheritance:r', '/grant:r', ...grants],
    { encoding: 'utf8', windowsHide: true },
  );
  if (result.error) {
    throw new Error('cannot run icacls to protect the hub token file');
  }
  if (result.status !== 0) {
    throw new Error('icacls could not protect the hub token file (exit ' + String(result.status) + ')');
  }
}
