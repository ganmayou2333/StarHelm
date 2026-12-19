import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Windows DACL helpers for the hub token file.
 *
 * The POSIX mode bits do not restrict who may read a file on Windows: the
 * effective access comes from the DACL. A local single-user hub therefore
 * replaces the DACL with an explicit protected one before any token content
 * is written, and grants access only to:
 *
 * - the current user (SID resolved at runtime): the hub runs as this user;
 * - SYSTEM (S-1-5-18): local OS services, backup and endpoint protection;
 * - BUILTIN\Administrators (S-1-5-32-544): machine administrators.
 *
 * Every other principal, including ordinary users, explicit grants on an old
 * file and inherited groups, is left without an allow ACE. The completed DACL
 * is read back and compared with this complete allow list before it counts as
 * protected.
 */

export const WINDOWS_SYSTEM_SID = 'S-1-5-18';
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';

const SID_ALIASES: Readonly<Record<string, string>> = {
  SY: WINDOWS_SYSTEM_SID,
  BA: WINDOWS_ADMINISTRATORS_SID,
};

let cachedUserSid: string | undefined;

function system32(tool: string): string {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', tool);
}

let cachedAdministratorSid: string | undefined;
const ADMINISTRATOR_SID_TIMEOUT_MS = 10_000;

/**
 * Resolves the SID of the built-in Administrator account (RID 500). The SDDL
 * alias `LA` names this account, and `icacls /remove *LA` cannot remove its
 * explicit ACE, so the alias is mapped to the full SID before comparison.
 * The lookup requires Windows PowerShell with Microsoft.PowerShell.LocalAccounts
 * (unavailable in 32-bit Windows PowerShell on 64-bit Windows). If the module
 * is missing or the lookup fails, the unresolved alias fails verification.
 */
function resolveAdministratorSid(): string {
  if (cachedAdministratorSid !== undefined) return cachedAdministratorSid;
  const script =
    "$a = Get-LocalUser -ErrorAction Stop | Where-Object { $_.SID.Value -like 'S-1-5-21-*-500' } | Select-Object -First 1; " +
    "if ($null -eq $a) { exit 2 }; [Console]::Out.Write($a.SID.Value)";
  const result = spawnSync(
    system32(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: ADMINISTRATOR_SID_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new Error('timed out resolving the built-in Administrator SID for the LA alias');
  }
  const match = /^S-1-5-21-(\d{1,10})-(\d{1,10})-(\d{1,10})-500$/.exec((result.stdout ?? '').trim());
  if (result.error || result.status !== 0 || !match || match.slice(1).some((part) => Number(part) > 0xffffffff)) {
    throw new Error('cannot resolve the built-in Administrator SID for the LA alias');
  }
  cachedAdministratorSid = match[0];
  return cachedAdministratorSid;
}

function normalizeSid(raw: string): string {
  if (raw === 'LA') return resolveAdministratorSid();
  return SID_ALIASES[raw] ?? raw;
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

export interface WindowsAclEntry {
  readonly type: string;
  readonly flags: string;
  readonly rights: string;
  readonly sid: string;
}

export interface WindowsAcl {
  readonly protected: boolean;
  readonly entries: readonly WindowsAclEntry[];
}

function parseSddlDacl(sddl: string): WindowsAcl {
  const dacl = /D:([A-Z]*)(.*)$/.exec(sddl);
  if (!dacl) throw new Error('cannot read the hub token file DACL: no DACL in the security descriptor');
  const flags = dacl[1];
  const entries: WindowsAclEntry[] = [];
  const acePattern = /\(([^()]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = acePattern.exec(dacl[2])) !== null) {
    const fields = match[1].split(';');
    if (fields.length !== 6 || fields[5] === '') {
      throw new Error('cannot verify the hub token file DACL: unsupported ACE format');
    }
    entries.push({
      type: fields[0],
      flags: fields[1],
      rights: fields[2],
      sid: normalizeSid(fields[5]),
    });
  }
  return { protected: flags.includes('P'), entries };
}

/**
 * Reads the complete DACL of a token file through Windows icacls /save (SDDL).
 * The temporary SDDL file lives in the OS temp directory and is removed in
 * finally; it never contains the token value.
 */
export function readWindowsTokenAcl(filePath: string): WindowsAcl {
  const savePath = path.join(
    tmpdir(),
    'starhelm-acl-' + process.pid + '-' + randomBytes(6).toString('hex') + '.tmp',
  );
  try {
    const result = spawnSync(
      system32('icacls.exe'),
      [filePath, '/save', savePath],
      { encoding: 'utf8', windowsHide: true },
    );
    if (result.error) {
      throw new Error('cannot run icacls to verify the hub token file');
    }
    if (result.status !== 0) {
      throw new Error('icacls could not read the hub token file DACL (exit ' + String(result.status) + ')');
    }
    let text: string;
    try {
      text = readFileSync(savePath, 'utf16le');
    } catch {
      throw new Error('cannot read the saved hub token file DACL');
    }
    const line = text
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find((part) => part.startsWith('D:'));
    if (!line) {
      throw new Error('cannot verify the hub token file DACL: the saved SDDL is empty');
    }
    return parseSddlDacl(line);
  } finally {
    try {
      unlinkSync(savePath);
    } catch {
      // Best effort: an SDDL temporary file has no token content.
    }
  }
}

/** True when the DACL contains exactly the allowed allow list and no inherited or extra ACE. */
export function isAllowedWindowsTokenAcl(acl: WindowsAcl): boolean {
  if (!acl.protected) return false;
  const allowed = [...allowedWindowsTokenSids()].sort();
  const listed = acl.entries.map((entry) => entry.sid).sort();
  if (listed.length !== allowed.length) return false;
  for (let index = 0; index < allowed.length; index += 1) {
    if (listed[index] !== allowed[index]) return false;
  }
  for (const entry of acl.entries) {
    if (entry.type !== 'A') return false;
    if (entry.flags !== '') return false;
    if (entry.rights !== 'FA' && entry.rights !== '0x1f01ff') return false;
  }
  return true;
}

/**
 * Verifies the complete DACL of the token file. Throws when the file is not
 * readable or when its DACL does not match the required allow list exactly.
 */
export function verifyWindowsTokenFile(filePath: string): void {
  const acl = readWindowsTokenAcl(filePath);
  if (!isAllowedWindowsTokenAcl(acl)) {
    throw new Error('the hub token file DACL does not match the required allow list');
  }
}

function runIcacls(args: readonly string[], action: string): void {
  const result = spawnSync(system32('icacls.exe'), [...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) {
    throw new Error('cannot run icacls to ' + action + ' the hub token file');
  }
  if (result.status !== 0) {
    throw new Error('icacls could not ' + action + ' the hub token file (exit ' + String(result.status) + ')');
  }
}

/**
 * Builds the single icacls invocation that replaces an existing token file's
 * DACL directly:
 *
 * - `/inheritance:r` removes inherited ACEs and disables inheritance without
 *   copying the parent's ACEs into the file;
 * - `/remove *SID ...` removes every explicit ACE (allow, deny or a stale
 *   entry) for every principal with an explicit entry in the current DACL;
 *   inherited entries need no `/remove` (and may reference orphan SIDs that
 *   `icacls` cannot map) because `/inheritance:r` removes them;
 * - `/grant:r` grants FullControl only to the allowed principals.
 *
 * There is deliberately no `/reset`: resetting the DACL first would restore
 * the parent directory's inherited permissions (which may be loose) for the
 * window before the protection command runs.
 */
export function buildWindowsTokenProtectionArgs(filePath: string, acl: WindowsAcl): string[] {
  const explicitSids = [
    ...new Set(
      acl.entries
        .filter((entry) => !entry.flags.includes('ID'))
        .map((entry) => '*' + entry.sid),
    ),
  ];
  const grants = allowedWindowsTokenSids().map((sid) => '*' + sid + ':(F)');
  const args = [filePath, '/inheritance:r'];
  if (explicitSids.length > 0) args.push('/remove', ...explicitSids);
  args.push('/grant:r', ...grants);
  return args;
}

/**
 * Ensures the token file has the complete protected allow list:
 *
 * 1. verify the current DACL; if it already matches, leave it untouched;
 * 2. otherwise rewrite the DACL in one icacls invocation that disables
 *    inheritance, removes every explicit ACE (including explicit grants or
 *    denies for non-allowed principals from an older file) and grants
 *    FullControl only to the allowed principals;
 * 3. read the final DACL back and require the complete allow list to match.
 *
 * The token content is never written before step 3 succeeds on the temporary
 * file, and the final file is verified again after the rename.
 */
export function protectWindowsTokenFile(filePath: string): void {
  const acl = readWindowsTokenAcl(filePath);
  if (isAllowedWindowsTokenAcl(acl)) return;
  runIcacls(buildWindowsTokenProtectionArgs(filePath, acl), 'protect');
  verifyWindowsTokenFile(filePath);
}
