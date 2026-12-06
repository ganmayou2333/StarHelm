import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isStarHelmError } from '../src/index.js';
import { ALLOWED_HUB_HOSTS, HubAuth, checkLocalRequest } from '../src/hub/index.js';

function tempHome(t: { after(fn: () => void): void }): string {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-auth-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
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

test('the first start generates a token file that only the user can read', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const token = auth.ensureToken();
  assert.ok(token.length >= 32, 'the token carries real entropy');
  assert.equal(auth.readToken(), token);
  const mode = statSync(auth.tokenPath).mode & 0o777;
  assert.equal(mode, 0o600, 'the token file is not readable by anyone else');
});

test('the token survives a restart and is not rotated on its own', (t) => {
  const home = tempHome(t);
  const first = new HubAuth({ home }).ensureToken();
  const restarted = new HubAuth({ home });
  assert.equal(restarted.ensureToken(), first, 'a restart keeps the token');
  assert.equal(new HubAuth({ home, rotateToken: true }).ensureToken() !== first, true);
});

test('rotating the token invalidates the previous one', (t) => {
  const home = tempHome(t);
  const auth = new HubAuth({ home });
  const first = auth.ensureToken();
  const second = auth.rotateToken();
  assert.notEqual(second, first);
  assert.equal(auth.verifyBearer('Bearer ' + second), second);
  rejectsWithCode(() => auth.verifyBearer('Bearer ' + first), 'HUB_UNAUTHORIZED');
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
