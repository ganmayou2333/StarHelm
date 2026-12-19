import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StarHelmError } from '../src/errors.js';
import { HubAuth } from '../src/hub/auth.js';
import { protectWindowsTokenFile, verifyWindowsTokenFile } from '../src/hub/windows-acl.js';

const userSid = 'S-1-5-21-10-20-30-1001';
const administratorSid = 'S-1-5-21-10-20-30-500';
const usersSid = 'S-1-5-32-545';
const everyoneSid = 'S-1-1-0';

function commandResult(stdout: string, status: number | null = 0, error?: Error): SpawnSyncReturns<string> {
  return { pid: 0, stdout, stderr: '', output: [null, stdout, ''], status, signal: null, error };
}

test('Windows token protection handles a fixed LA descriptor through the real protection code', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-token-la-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const auth = new HubAuth({ home, protectTokenFile: protectWindowsTokenFile });
  const initialDacl = `D:AI(A;;FA;;;LA)(D;;FA;;;${usersSid})(A;ID;FA;;;${everyoneSid})`;
  const protectedDacl = `D:P(A;;FA;;;${userSid})(A;;FA;;;SY)(A;;FA;;;BA)`;
  const confirmedFiles = new Set<string>();
  const savedAclPaths: string[] = [];
  const queries: SpawnSyncOptionsWithStringEncoding[] = [];
  const updates: string[][] = [];
  let lookupResult = commandResult('', 1);
  const subprocess = t.mock.method(childProcess, 'spawnSync', (
    tool: string,
    args: string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => {
    switch (path.basename(tool)) {
      case 'powershell.exe':
        assert.match(args.at(-1) ?? '', /Get-LocalUser -ErrorAction Stop/);
        queries.push(options);
        return lookupResult;
      case 'whoami.exe':
        return commandResult(`"WORKSTATION\\person","${userSid}"\r\n`);
      case 'icacls.exe': {
        const [filePath, operation, savePath] = args;
        if (operation === '/save') {
          savedAclPaths.push(savePath);
          writeFileSync(savePath, confirmedFiles.has(filePath) ? protectedDacl : initialDacl, 'utf16le');
        } else {
          assert.equal(readFileSync(filePath, 'utf8'), '', 'protection must precede writing a new token');
          updates.push(args);
          confirmedFiles.add(filePath);
          // A real rename preserves the now-protected ACL on the final path.
          confirmedFiles.add(auth.tokenPath);
        }
        return commandResult('');
      }
      default:
        assert.fail('unexpected subprocess: ' + tool);
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    subprocess.mock.restore();
    syncBuiltinESMExports();
  });

  const failures = [
    { result: commandResult(administratorSid, 1), cause: /cannot resolve/ },
    { result: commandResult('S-1-5-21-10-20--500'), cause: /cannot resolve/ },
    { result: commandResult('S-1-5-21-10-20-4294967296-500'), cause: /cannot resolve/ },
    {
      result: commandResult(administratorSid, null, Object.assign(new Error('spawn timed out'), { code: 'ETIMEDOUT' })),
      cause: /timed out/,
    },
  ];
  for (const { result, cause } of failures) {
    const refused = (error: unknown) =>
      error instanceof StarHelmError && error.code === 'HUB_TOKEN_PROTECTION_FAILED'
      && cause.test(String(error.details.cause));
    lookupResult = result;
    assert.throws(() => auth.ensureToken(), refused);
    assert.deepEqual(readdirSync(home), [], 'no token or unverified temporary file is left');
    writeFileSync(auth.tokenPath, 'existing-token\n');
    assert.throws(() => auth.verifyBearer('Bearer existing-token'), refused);
    assert.deepEqual(readdirSync(home), ['hub.token']);
    rmSync(auth.tokenPath);
  }
  assert.equal(updates.length, 0, 'an unresolved LA must stop before any DACL update');

  lookupResult = commandResult(administratorSid + '\r\n');
  const token = auth.ensureToken();
  assert.equal(auth.verifyBearer('Bearer ' + token), token);
  verifyWindowsTokenFile(auth.tokenPath);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].slice(1), [
    '/inheritance:r', '/remove', '*' + administratorSid, '*' + usersSid,
    '/grant:r', '*' + userSid + ':(F)', '*S-1-5-18:(F)', '*S-1-5-32-544:(F)',
  ]);
  assert.equal(queries.length, failures.length * 2 + 1, 'only a successful resolution may be cached');
  for (const { timeout, killSignal } of queries) {
    assert.equal(timeout, 10_000);
    assert.equal(killSignal, 'SIGKILL');
  }
  assert.ok(savedAclPaths.length > 0);
  assert.ok(savedAclPaths.every((filePath) => !existsSync(filePath)), 'temporary ACL descriptors are removed');
});
