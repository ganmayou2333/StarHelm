import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isStarHelmError } from '../src/index.js';
import { ALLOWED_HUB_HOSTS, HubAuth, checkLocalRequest, startHubHost } from '../src/hub/index.js';
import type { HubConfig, HubHost, TokenFileProtector } from '../src/hub/index.js';
import {
  buildWindowsTokenProtectionArgs,
  isAllowedWindowsTokenAcl,
  protectWindowsTokenFile,
  readWindowsTokenAcl,
  verifyWindowsTokenFile,
} from '../src/hub/windows-acl.js';

const windowsOnly = process.platform === 'win32';
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_USERS = 'S-1-5-32-545';
const SID_EVERYONE = 'S-1-1-0';

function tempHome(t: { after(fn: () => void): void }): string {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-auth-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return home;
}

function rejectsWithCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    if (isStarHelmError(error) && error.code === code) return;
    const actual = isStarHelmError(error) ? error.code : String(error);
    throw new Error('expected ' + code + ', got ' + actual);
  }
  throw new Error('expected ' + code + ', but the call resolved');
}

function windowsSystem32(tool: string): string {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', tool);
}

function powershellExe(): string {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(candidate) ? candidate : 'powershell.exe';
}

function runPowerShell(script: string): string {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, 'Windows ACL inspection failed: ' + (result.stderr || ''));
  return (result.stdout || '').trim();
}

function currentUserSid(): string {
  const result = spawnSync(windowsSystem32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, 'whoami failed');
  const match = /"(S-1-5-[0-9-]+)"/.exec(result.stdout || '');
  assert.ok(match, 'whoami returned a user SID');
  return match[1];
}

let cachedAdministratorSid: string | undefined;

/**
 * SID of the built-in Administrator account (RID 500). Win32 SDDL output names
 * this account with the alias LA; the production code maps it the same way.
 */
function administratorSid(): string {
  if (cachedAdministratorSid !== undefined) return cachedAdministratorSid;
  const result = spawnSync(
    windowsSystem32(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$a = Get-LocalUser | Where-Object { $_.SID.Value -like 'S-1-5-21-*-500' } | Select-Object -First 1; if ($null -eq $a) { exit 2 }; [Console]::Out.Write($a.SID.Value)",
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const match = /^S-1-5-21-[0-9-]+-500$/.exec((result.stdout || '').trim());
  assert.equal(result.status, 0, 'the built-in Administrator SID resolves');
  assert.ok(match, 'the built-in Administrator SID has the RID 500 form');
  cachedAdministratorSid = match[0];
  return cachedAdministratorSid;
}

interface DaclEntry {
  type: string;
  flags: string;
  rights: string;
  sid: string;
}

interface DaclInfo {
  protected: boolean;
  entries: DaclEntry[];
}

function parseWindowsDacl(sddl: string): DaclInfo {
  const dacl = /D:([A-Z]*)(.*)$/.exec(sddl);
  assert.ok(dacl, 'the SDDL carries a DACL');
  const flags = dacl[1];
  const entries: DaclEntry[] = [];
  const acePattern = /\(([^()]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = acePattern.exec(dacl[2])) !== null) {
    const fields = match[1].split(';');
    if (fields.length < 6) continue;
    const sidAliases: Record<string, string> = {
      SY: SID_SYSTEM,
      BA: SID_ADMINISTRATORS,
      BU: SID_USERS,
      WD: SID_EVERYONE,
      LA: administratorSid(),
    };
    const sid = sidAliases[fields[5]] ?? fields[5];
    entries.push({ type: fields[0], flags: fields[1], rights: fields[2], sid });
  }
  return { protected: flags.includes('P'), entries };
}

function inspectWindowsToken(
  filePath: string,
  sids: readonly string[],
): { dacl: DaclInfo; rights: Record<string, number> } {
  const csharp = [
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class TokenAclInspector {',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct TRUSTEE { public IntPtr pMultipleTrustee; public int MultipleTrusteeOperation; public int TrusteeForm; public int TrusteeType; public IntPtr ptstrName; }',
    '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]',
    '  static extern uint GetNamedSecurityInfoW(string pObjectName, int ObjectType, uint SecurityInfo, out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl, out IntPtr ppSecurityDescriptor);',
    '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]',
    '  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr pSecurityDescriptor, uint RequestedStringSDRevision, uint SecurityInformation, out IntPtr StringSecurityDescriptor, out uint StringSecurityDescriptorLen);',
    '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)]',
    '  static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);',
    '  [DllImport("advapi32.dll", SetLastError=true, ExactSpelling=true)]',
    '  static extern uint GetEffectiveRightsFromAclW(IntPtr pDacl, ref TRUSTEE pTrustee, out uint pAccessRights);',
    '  [DllImport("kernel32.dll")]',
    '  static extern IntPtr LocalFree(IntPtr hMem);',
    '  public static string Sddl(string path) {',
    '    IntPtr owner, group, dacl, sacl, sd;',
    '    uint err = GetNamedSecurityInfoW(path, 1, 4, out owner, out group, out dacl, out sacl, out sd);',
    '    if (err != 0) throw new Exception("GetNamedSecurityInfo failed " + err);',
    '    IntPtr text; uint len;',
    '    if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 4, out text, out len)) {',
    '      err = (uint)Marshal.GetLastWin32Error(); LocalFree(sd); throw new Exception("ConvertSecurityDescriptorToString failed " + err);',
    '    }',
    '    string result = Marshal.PtrToStringUni(text);',
    '    LocalFree(text); LocalFree(sd);',
    '    return result;',
    '  }',
    '  public static uint EffectiveRights(string path, string sid) {',
    '    IntPtr owner, group, dacl, sacl, sd;',
    '    uint err = GetNamedSecurityInfoW(path, 1, 4, out owner, out group, out dacl, out sacl, out sd);',
    '    if (err != 0) throw new Exception("GetNamedSecurityInfo failed " + err);',
    '    IntPtr sidPtr;',
    '    if (!ConvertStringSidToSidW(sid, out sidPtr)) throw new Exception("ConvertStringSidToSid failed " + Marshal.GetLastWin32Error());',
    '    TRUSTEE trustee = new TRUSTEE();',
    '    trustee.TrusteeForm = 0;',
    '    trustee.TrusteeType = 0;',
    '    trustee.ptstrName = sidPtr;',
    '    uint rights;',
    '    uint result = GetEffectiveRightsFromAclW(dacl, ref trustee, out rights);',
    '    LocalFree(sidPtr);',
    '    LocalFree(sd);',
    '    if (result != 0) throw new Exception("GetEffectiveRightsFromAcl failed " + result);',
    '    return rights;',
    '  }',
    '}',
  ].join('\n');
  const escaped = filePath.replace(/'/g, "''");
  const sidList = sids.map((sid) => "'" + sid + "'").join(',');
  const script = [
    'Add-Type -TypeDefinition @"',
    csharp,
    '"@',
    "$path = '" + escaped + "'",
    '$out = [ordered]@{ sddl = [TokenAclInspector]::Sddl($path); rights = [ordered]@{} }',
    'foreach ($sid in @(' + sidList + ')) { $out.rights[$sid] = [TokenAclInspector]::EffectiveRights($path, $sid) }',
    '$out | ConvertTo-Json -Compress -Depth 5',
  ].join('\n');
  const parsed = JSON.parse(runPowerShell(script)) as { sddl: string; rights: Record<string, number> };
  return { dacl: parseWindowsDacl(parsed.sddl), rights: parsed.rights };
}

function readWindowsDacl(filePath: string): DaclInfo {
  return inspectWindowsToken(filePath, []).dacl;
}

function grantLooseParentAcl(dir: string): void {
  const result = spawnSync(
    windowsSystem32('icacls.exe'),
    [dir, '/grant', '*' + SID_USERS + ':(OI)(CI)(M)', '*' + SID_EVERYONE + ':(OI)(CI)(M)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, 'the fixture could not add loose inherited permissions');
}

function assertProtectedWindowsToken(filePath: string): void {
  const userSid = currentUserSid();
  const inspected = inspectWindowsToken(filePath, [userSid, SID_USERS, SID_EVERYONE]);
  const dacl = inspected.dacl;
  const expected = [userSid, SID_SYSTEM, SID_ADMINISTRATORS].sort();
  assert.equal(dacl.protected, true, 'the token DACL is protected from inheritance');
  assert.deepEqual(dacl.entries.map((entry) => entry.sid).sort(), expected, 'only the current user, SYSTEM and Administrators may access the token');
  for (const entry of dacl.entries) {
    assert.equal(entry.type, 'A');
    assert.equal(entry.flags.includes('ID'), false, 'no inherited ACE remains on the token');
    assert.equal(entry.rights, 'FA');
  }
  const rights = inspected.rights;
  const readBit = 0x1;
  assert.ok((rights[userSid] & readBit) === readBit, 'the current user has effective read access');
  assert.equal(rights[SID_USERS] & readBit, 0, 'BUILTIN\\Users has no effective read access');
  assert.equal(rights[SID_EVERYONE] & readBit, 0, 'Everyone has no effective read access');
}

function assertProtectedToken(filePath: string): void {
  if (windowsOnly) {
    assertProtectedWindowsToken(filePath);
    return;
  }
  const mode = statSync(filePath).mode & 0o777;
  assert.equal(mode, 0o600, 'the token file mode is 0o600 on POSIX');
}

function assertNoTempTokens(home: string): void {
  const leftovers = (readdirSync(home, { recursive: true }) as string[]).filter((name) => String(name).endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'no temporary token file is left behind');
}

function protectionFailure(): TokenFileProtector {
  return () => {
    throw new Error('simulated token protection failure');
  };
}

function testConfig(home: string, rotateToken: boolean): HubConfig {
  return {
    port: 0,
    dataDir: path.join(home, 'data'),
    workspacesRoot: path.join(home, 'workspaces'),
    openBrowser: false,
    rotateToken,
  };
}

function wsHandshakeStatus(port: number, token: string | null): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('the websocket handshake timed out'));
    }, 5000);
    let received = '';
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('connect', () => {
      const target = '/ws' + (token === null ? '' : '?token=' + encodeURIComponent(token));
      socket.write(
        [
          'GET ' + target + ' HTTP/1.1',
          'Host: 127.0.0.1:' + port,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '',
          '',
        ].join('\r\n'),
      );
    });
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      const match = /^HTTP\/1\.1 (\d{3})/.exec(received);
      if (match) {
        clearTimeout(timer);
        socket.destroy();
        resolve(Number(match[1]));
      }
    });
  });
}

test('the first start generates a token file that only the user can read', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const token = auth.ensureToken();
  assert.ok(token.length >= 32, 'the token carries real entropy');
  assert.ok(auth.readToken() === token, 'the stored token reads back');
  assertProtectedToken(auth.tokenPath);
  assertNoTempTokens(home);
});

test('the temporary token file is empty when protection runs and the final token is protected', (t) => {
  const home = tempHome(t);
  const observed: Array<{ path: string; content: string }> = [];
  const auth = new HubAuth({
    home,
    protectTokenFile: (filePath) => {
      observed.push({ path: filePath, content: readFileSync(filePath, 'utf8') });
      if (windowsOnly) protectWindowsTokenFile(filePath);
      else chmodSync(filePath, 0o600);
    },
  });
  const token = auth.ensureToken();
  assert.equal(observed.length, 2, 'protection runs on the temporary file and verifies the final file');
  assert.ok(observed[0].path.endsWith('.tmp'), 'protection runs on the temporary file first');
  assert.equal(observed[0].content, '', 'the temporary file carries no token content before protection');
  assert.equal(observed[1].path, auth.tokenPath, 'the final token file is verified after the rename');
  assert.ok(observed[1].content.trim() === token, 'the final file carries the token when it is verified');
  assert.ok(readFileSync(auth.tokenPath, 'utf8').trim() === token, 'the final token reads back');
  assertProtectedToken(auth.tokenPath);
  assertNoTempTokens(home);
});

test('a new token ignores a loose parent directory inheritance', { skip: !windowsOnly }, (t) => {
  const home = tempHome(t);
  grantLooseParentAcl(home);
  const auth = new HubAuth({ home });
  const token = auth.ensureToken();
  assert.ok(token.length >= 32);
  assertProtectedToken(auth.tokenPath);
  assertNoTempTokens(home);
});

test('an existing token with loose inherited permissions is hardened before it is read or reused', { skip: !windowsOnly }, (t) => {
  const home = tempHome(t);
  grantLooseParentAcl(home);
  const legacyToken = 'legacy-token-0123456789abcdefghijklmnopqrstuv';
  const tokenPath = path.join(home, 'hub.token');
  writeFileSync(tokenPath, legacyToken + '\n', 'utf8');
  const before = readWindowsDacl(tokenPath);
  assert.ok(
    !before.protected || before.entries.some((entry) => entry.sid === SID_EVERYONE || entry.flags.includes('ID')),
    'the fixture starts with a loose or inherited DACL',
  );

  const auth = new HubAuth({ home });
  assert.ok(auth.ensureToken() === legacyToken, 'the existing token value is kept');
  assertProtectedToken(tokenPath);
  assert.ok(new HubAuth({ home }).ensureToken() === legacyToken, 'a restart keeps the hardened token');
  assertProtectedToken(tokenPath);
  assertNoTempTokens(home);
});

test('an existing token with explicit grants for other principals is rebuilt to the complete allow list', { skip: !windowsOnly }, (t) => {
  const home = tempHome(t);
  const tokenPath = path.join(home, 'hub.token');
  const legacyToken = 'legacy-explicit-token-0123456789abcdefghij';
  writeFileSync(tokenPath, legacyToken + '\n', 'utf8');
  const grant = spawnSync(
    windowsSystem32('icacls.exe'),
    [tokenPath, '/grant', '*' + SID_USERS + ':(R)', '*' + SID_EVERYONE + ':(F)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(grant.status, 0, 'the fixture could add explicit grants for other principals');
  const before = readWindowsDacl(tokenPath);
  const extra = before.entries.filter((entry) => entry.sid === SID_USERS || entry.sid === SID_EVERYONE);
  assert.equal(extra.length, 2, 'the fixture has explicit grants for non-allowed principals');
  assert.ok(extra.every((entry) => !entry.flags.includes('ID')), 'the extra grants are explicit, not inherited');
  const beforeRights = inspectWindowsToken(tokenPath, [SID_USERS, SID_EVERYONE]).rights;
  assert.ok((beforeRights[SID_USERS] & 0x1) !== 0, 'the fixture lets Users read the token');
  assert.ok((beforeRights[SID_EVERYONE] & 0x1) !== 0, 'the fixture lets Everyone read the token');

  const auth = new HubAuth({ home });
  assert.ok(auth.ensureToken() === legacyToken, 'the existing token value is reused');
  assertProtectedToken(tokenPath);
  assert.ok(auth.readToken() === legacyToken, 'reading the token still verifies the DACL');
  assert.equal(auth.verifyBearer('Bearer ' + legacyToken), legacyToken);
  assertProtectedToken(tokenPath);
  const rotated = auth.rotateToken();
  assert.ok(rotated !== legacyToken, 'rotation replaces the legacy token');
  assertProtectedToken(tokenPath);
  rejectsWithCode(() => auth.verifyBearer('Bearer ' + legacyToken), 'HUB_UNAUTHORIZED');
  assert.equal(auth.verifyBearer('Bearer ' + rotated), rotated);
  assertNoTempTokens(home);
});

test('a legacy token in a loose parent is rebuilt by one direct protected DACL update without reset', { skip: !windowsOnly }, (t) => {
  const home = tempHome(t);
  grantLooseParentAcl(home);
  const tokenPath = path.join(home, 'hub.token');
  const legacyToken = 'legacy-direct-dacl-token-0123456789abcdefghijklmn';
  writeFileSync(tokenPath, legacyToken + '\n', 'utf8');
  const loose = spawnSync(
    windowsSystem32('icacls.exe'),
    [tokenPath, '/grant', '*' + SID_USERS + ':(R)', '*' + SID_EVERYONE + ':(F)', '*S-1-5-11:(R)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(loose.status, 0, 'the fixture could add explicit grants');
  const denied = spawnSync(
    windowsSystem32('icacls.exe'),
    [tokenPath, '/deny', '*' + SID_USERS + ':(W)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(denied.status, 0, 'the fixture could add an explicit deny');

  const beforeAcl = readWindowsTokenAcl(tokenPath);
  assert.equal(isAllowedWindowsTokenAcl(beforeAcl), false, 'the fixture is not protected');
  assert.ok(
    beforeAcl.entries.some((entry) => entry.flags.includes('ID')),
    'the fixture inherits ACL entries from the loose parent',
  );
  const beforeRights = inspectWindowsToken(tokenPath, [SID_USERS, SID_EVERYONE]).rights;
  assert.ok((beforeRights[SID_USERS] & 0x1) !== 0, 'the fixture lets Users read the token');
  assert.ok((beforeRights[SID_EVERYONE] & 0x1) !== 0, 'the fixture lets Everyone read the token');

  const args = buildWindowsTokenProtectionArgs(tokenPath, beforeAcl);
  assert.equal(args.includes('/reset'), false, 'the update never resets the DACL to inherited permissions');
  assert.equal(args[0], tokenPath);
  assert.equal(args[1], '/inheritance:r', 'inheritance is removed in the same update');
  const removeIndex = args.indexOf('/remove');
  const grantIndex = args.indexOf('/grant:r');
  assert.ok(removeIndex > 1, 'existing ACEs are removed in the same update');
  assert.ok(grantIndex > removeIndex, 'the allow list is granted after removing old entries');
  const explicitSids = [
    ...new Set(
      beforeAcl.entries
        .filter((entry) => !entry.flags.includes('ID'))
        .map((entry) => '*' + entry.sid),
    ),
  ];
  assert.deepEqual(
    args.slice(removeIndex + 1, grantIndex),
    explicitSids,
    'every explicit ACE in the DACL is removed by the same icacls invocation',
  );
  assert.ok(explicitSids.includes('*' + SID_USERS) || explicitSids.includes('*BU'), 'explicit Users grant is removed');
  assert.ok(explicitSids.includes('*' + SID_EVERYONE) || explicitSids.includes('*WD'), 'explicit Everyone grant is removed');
  assert.deepEqual(
    args.slice(grantIndex + 1),
    [currentUserSid(), SID_SYSTEM, SID_ADMINISTRATORS].map((sid) => '*' + sid + ':(F)'),
    'only the allowed principals are granted FullControl',
  );

  protectWindowsTokenFile(tokenPath);
  assertProtectedWindowsToken(tokenPath);
  assert.ok(readFileSync(tokenPath, 'utf8').trim() === legacyToken, 'the token value is unchanged');
  assert.ok(isAllowedWindowsTokenAcl(readWindowsTokenAcl(tokenPath)), 'the DACL reads back as the complete allow list');
  const mtimeAfterProtect = statSync(tokenPath).mtimeMs;
  protectWindowsTokenFile(tokenPath);
  assert.equal(statSync(tokenPath).mtimeMs, mtimeAfterProtect, 'an already protected file is left untouched');
  assertNoTempTokens(home);
});

test('the production DACL verifier rejects a drifted token file and reports missing files', { skip: !windowsOnly }, (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  auth.ensureToken();
  const grant = spawnSync(
    windowsSystem32('icacls.exe'),
    [auth.tokenPath, '/grant', '*' + SID_EVERYONE + ':(F)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(grant.status, 0, 'the fixture could loosen the token DACL');
  assert.equal(isAllowedWindowsTokenAcl(readWindowsTokenAcl(auth.tokenPath)), false);
  assert.throws(() => verifyWindowsTokenFile(auth.tokenPath), /does not match the required allow list/);
  assert.throws(() => protectWindowsTokenFile(path.join(home, 'missing.token')), /icacls could not read/);
});

test('a permission drift with unchanged content metadata is detected and repaired before bearer verification', { skip: !windowsOnly }, (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const token = auth.ensureToken();
  const beforeStat = statSync(auth.tokenPath);
  const grant = spawnSync(
    windowsSystem32('icacls.exe'),
    [auth.tokenPath, '/grant', '*' + SID_EVERYONE + ':(F)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(grant.status, 0, 'the fixture could loosen the token DACL');
  const driftStat = statSync(auth.tokenPath);
  assert.equal(driftStat.size, beforeStat.size, 'the permission drift did not change the file size');
  assert.equal(driftStat.mtimeMs, beforeStat.mtimeMs, 'the permission drift did not change mtimeMs');
  const drifted = inspectWindowsToken(auth.tokenPath, [SID_EVERYONE]);
  assert.ok((drifted.rights[SID_EVERYONE] & 0x1) !== 0, 'the drifted token is readable by Everyone');

  assert.equal(auth.verifyBearer('Bearer ' + token), token, 'bearer verification repairs and confirms permissions first');
  assertProtectedToken(auth.tokenPath);

  const grantAgain = spawnSync(
    windowsSystem32('icacls.exe'),
    [auth.tokenPath, '/grant', '*' + SID_USERS + ':(R)'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(grantAgain.status, 0);
  assert.ok(auth.readToken() === token, 'readToken repairs and confirms permissions before reading');
  assertProtectedToken(auth.tokenPath);
  assertNoTempTokens(home);
});

test('an externally replaced token is protected and read back before use', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const first = auth.ensureToken();
  const replacement = 'replacement-token-0123456789abcdefghijklmnop';
  writeFileSync(auth.tokenPath, replacement + '\n', 'utf8');
  assert.ok(auth.readToken() === replacement, 'the replaced token is read back after protection');
  assertProtectedToken(auth.tokenPath);
  rejectsWithCode(() => auth.verifyBearer('Bearer ' + first), 'HUB_UNAUTHORIZED');
  assert.equal(auth.verifyBearer('Bearer ' + replacement), replacement);
  assertProtectedToken(auth.tokenPath);
  assertNoTempTokens(home);
});

test('a failed permission confirmation refuses an otherwise valid bearer token and read', (t) => {
  const home = tempHome(t);
  let failConfirmation = false;
  let calls = 0;
  const auth = new HubAuth({
    home,
    protectTokenFile: (filePath) => {
      calls += 1;
      if (failConfirmation) throw new Error('simulated permission confirmation failure');
      if (windowsOnly) protectWindowsTokenFile(filePath);
      else chmodSync(filePath, 0o600);
    },
  });
  const token = auth.ensureToken();
  assert.ok(calls >= 1, 'protection ran for the new token');
  assert.equal(auth.verifyBearer('Bearer ' + token), token, 'a confirmed token passes bearer verification');
  const callsAfterFirstVerify = calls;
  assert.equal(auth.verifyBearer('Bearer ' + token), token, 'a repeated bearer request still passes');
  assert.ok(calls > callsAfterFirstVerify, 'permission confirmation runs on every bearer verification, not only on a cache miss');
  failConfirmation = true;
  rejectsWithCode(() => auth.verifyBearer('Bearer ' + token), 'HUB_TOKEN_PROTECTION_FAILED');
  rejectsWithCode(() => auth.readToken(), 'HUB_TOKEN_PROTECTION_FAILED');
  rejectsWithCode(() => auth.ensureToken(), 'HUB_TOKEN_PROTECTION_FAILED');
});

test('the token survives a restart and is not rotated on its own', (t) => {
  const home = tempHome(t);
  const first = new HubAuth({ home }).ensureToken();
  const restarted = new HubAuth({ home });
  assert.ok(restarted.ensureToken() === first, 'a restart keeps the token');
  const rotating = new HubAuth({ home, rotateToken: true });
  const rotated = rotating.ensureToken();
  assert.ok(rotated !== first, 'rotation changes the token');
  assert.ok(rotating.ensureToken() === rotated, 'the rotation on start happens once per instance, not on every request');
});

test('rotating the token invalidates the previous one and replaces the protected file', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const first = auth.ensureToken();
  const firstTemp = readFileSync(auth.tokenPath, 'utf8');
  const second = auth.rotateToken();
  assert.notEqual(second, first);
  assert.ok(readFileSync(auth.tokenPath, 'utf8').trim() === second, 'the rotated token is on disk');
  assertProtectedToken(auth.tokenPath);
  assertNoTempTokens(home);
  assert.equal(auth.verifyBearer('Bearer ' + second), second);
  rejectsWithCode(() => auth.verifyBearer('Bearer ' + first), 'HUB_UNAUTHORIZED');
  assert.ok(new HubAuth({ home }).ensureToken() === second, 'a restart keeps the rotated token');
  assertProtectedToken(auth.tokenPath);
});

test('a request without a valid bearer token is refused with 401', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const token = auth.ensureToken();
  rejectsWithCode(() => auth.verifyBearer(undefined), 'HUB_UNAUTHORIZED');
  rejectsWithCode(() => auth.verifyBearer(''), 'HUB_UNAUTHORIZED');
  rejectsWithCode(() => auth.verifyBearer('Basic ' + token), 'HUB_UNAUTHORIZED');
  rejectsWithCode(() => auth.verifyBearer('Bearer wrong-token'), 'HUB_UNAUTHORIZED');
  assert.equal(auth.verifyBearer('Bearer ' + token), token);
});

test('a protection failure aborts token creation and removes the temporary file', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home, protectTokenFile: protectionFailure() });
  rejectsWithCode(() => auth.ensureToken(), 'HUB_TOKEN_PROTECTION_FAILED');
  rejectsWithCode(() => auth.verifyBearer('Bearer any-token'), 'HUB_TOKEN_PROTECTION_FAILED');
  assert.equal(existsSync(auth.tokenPath), false, 'no unprotected token file exists');
  assert.deepEqual(readdirSync(home), [], 'no token or temporary file is left behind');
});

test('a failure when confirming the final token removes the unverified file', (t) => {
  const home = tempHome(t);
  let calls = 0;
  const auth = new HubAuth({
    home,
    protectTokenFile: (filePath) => {
      calls += 1;
      if (calls === 2) throw new Error('simulated final confirmation failure');
      if (windowsOnly) protectWindowsTokenFile(filePath);
      else chmodSync(filePath, 0o600);
    },
  });
  rejectsWithCode(() => auth.ensureToken(), 'HUB_TOKEN_PROTECTION_FAILED');
  assert.equal(calls, 2, 'the temporary file and the final file were both checked');
  assert.equal(existsSync(auth.tokenPath), false, 'the unverified final token file is removed');
  assert.deepEqual(readdirSync(home), [], 'no temporary or final token file is left behind');
});

test('a protection failure on an existing token refuses to read or verify it', (t) => {
  const home = tempHome(t);
  const pathToken = path.join(home, 'hub.token');
  const existing = 'existing-token-0123456789abcdefghijklmnopqrst';
  writeFileSync(pathToken, existing + '\n', 'utf8');
  const auth = new HubAuth({ home, protectTokenFile: protectionFailure() });
  rejectsWithCode(() => auth.ensureToken(), 'HUB_TOKEN_PROTECTION_FAILED');
  rejectsWithCode(() => auth.readToken(), 'HUB_TOKEN_PROTECTION_FAILED');
  rejectsWithCode(() => auth.verifyBearer('Bearer ' + existing), 'HUB_TOKEN_PROTECTION_FAILED');
  assert.equal(existsSync(pathToken), true, 'the original file is kept for inspection');
  assert.deepEqual(readdirSync(home), ['hub.token'], 'no temporary file is left behind');
});

test('hub startup fails closed when token protection fails', async (t) => {
  const home = tempHome(t);
  await assert.rejects(
    () => startHubHost({ config: testConfig(home, false), home, log: () => {}, protectTokenFile: protectionFailure() }),
    (error: any) => {
      assert.ok(isStarHelmError(error));
      assert.equal(error.code, 'HUB_TOKEN_PROTECTION_FAILED');
      assert.match(error.message, /cannot protect the hub token file/);
      return true;
    },
  );
  assert.equal(existsSync(path.join(home, 'hub.token')), false, 'no token file was created');
  assert.equal(existsSync(path.join(home, 'data', 'hub.lock')), false, 'the instance lock was released');
  assert.equal(existsSync(path.join(home, 'data', 'hub.db')), false, 'no hub database was opened');
  const leftovers = (readdirSync(home, { recursive: true }) as string[]).filter((name) => String(name).includes('hub.token'));
  assert.deepEqual(leftovers, [], 'no temporary token file is left behind');
});

test('the hub startup path creates, reuses and rotates a protected token with HTTP and WebSocket checks', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-auth-hub-'));
  let host: HubHost | undefined;
  t.after(async () => {
    try {
      if (host) await host.stop('test-teardown');
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
  const tokenPath = path.join(home, 'hub.token');

  host = await startHubHost({ config: testConfig(home, false), home, log: () => {} });
  const firstToken = host.token;
  assert.ok(readFileSync(tokenPath, 'utf8').trim() === firstToken, 'the created token is on disk');
  assertProtectedToken(tokenPath);
  assert.equal((await fetch(host.url + '/api/sessions')).status, 401, 'HTTP without a token is refused');
  assert.equal((await fetch(host.url + '/api/sessions', { headers: { authorization: 'Bearer wrong-token' } })).status, 401, 'HTTP with a wrong token is refused');
  assert.equal((await fetch(host.url + '/api/sessions', { headers: { authorization: 'Bearer ' + firstToken } })).status, 200, 'HTTP with the valid token succeeds');
  assert.equal(await wsHandshakeStatus(host.port, null), 401, 'WebSocket without a token is refused');
  assert.equal(await wsHandshakeStatus(host.port, 'wrong-token'), 401, 'WebSocket with a wrong token is refused');
  assert.equal(await wsHandshakeStatus(host.port, firstToken), 101, 'WebSocket with the valid token is upgraded');
  await host.stop('test-teardown');
  host = undefined;

  host = await startHubHost({ config: testConfig(home, false), home, log: () => {} });
  assert.ok(host.token === firstToken, 'restart reuses the token');
  assert.ok(readFileSync(tokenPath, 'utf8').trim() === firstToken, 'restart reads the token back');
  assertProtectedToken(tokenPath);
  assert.equal((await fetch(host.url + '/api/sessions', { headers: { authorization: 'Bearer ' + firstToken } })).status, 200);
  await host.stop('test-teardown');
  host = undefined;

  host = await startHubHost({ config: testConfig(home, true), home, log: () => {} });
  const rotatedToken = host.token;
  assert.ok(rotatedToken !== firstToken, 'rotation issues a new token');
  assert.ok(readFileSync(tokenPath, 'utf8').trim() === rotatedToken, 'the rotated token is on disk');
  assertProtectedToken(tokenPath);
  assert.equal((await fetch(host.url + '/api/sessions', { headers: { authorization: 'Bearer ' + firstToken } })).status, 401, 'the old token is rejected after rotation');
  assert.equal((await fetch(host.url + '/api/sessions', { headers: { authorization: 'Bearer ' + rotatedToken } })).status, 200, 'the rotated token is accepted');
  assert.equal(await wsHandshakeStatus(host.port, firstToken), 401, 'WebSocket rejects the old token after rotation');
  assert.equal(await wsHandshakeStatus(host.port, rotatedToken), 101, 'WebSocket accepts the rotated token');
  assertNoTempTokens(home);
  await host.stop('test-teardown');
  host = undefined;
});

test('only loopback hosts and origins are accepted', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  assert.ok(auth.isAllowedHost('127.0.0.1:7717'));
  assert.ok(auth.isAllowedHost('localhost:7717'));
  assert.ok(auth.isAllowedHost('LOCALHOST'));
  assert.equal(auth.isAllowedHost('evil.example'), false);
  assert.equal(auth.isAllowedHost('127.0.0.1.evil.example'), false);
  assert.equal(auth.isAllowedHost(undefined), false);

  auth.checkOrigin('http://localhost:7717');
  auth.checkOrigin('http://127.0.0.1:7717');
  auth.checkOrigin(undefined);
  rejectsWithCode(() => auth.checkOrigin('https://evil.example'), 'HUB_FORBIDDEN');
  rejectsWithCode(() => auth.checkOrigin('not-a-url'), 'HUB_FORBIDDEN');
});

test('a request from a foreign host is refused with 403', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  checkLocalRequest(auth, { host: '127.0.0.1:7717', origin: 'http://localhost:7717' });
  rejectsWithCode(() => checkLocalRequest(auth, { host: 'evil.example' }), 'HUB_FORBIDDEN');
  rejectsWithCode(
    () => checkLocalRequest(auth, { host: '127.0.0.1:7717', origin: 'https://evil.example' }),
    'HUB_FORBIDDEN',
  );
  assert.deepEqual([...ALLOWED_HUB_HOSTS], ['127.0.0.1', 'localhost']);
});
