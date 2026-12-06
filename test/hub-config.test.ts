import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isStarHelmError } from '../src/index.js';
import {
  DEFAULT_HUB_PORT,
  HUB_CONFIG_FILE_NAME,
  loadHubConfig,
  normalizeHubConfig,
} from '../src/hub/index.js';

function tempHome(t: { after(fn: () => void): void }): string {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-config-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function rejectsConfigInvalid(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    if (isStarHelmError(error) && error.code === 'CONFIG_INVALID') return;
    const actual = isStarHelmError(error) ? error.code : String(error);
    throw new Error('expected CONFIG_INVALID, got ' + actual);
  }
  throw new Error('expected CONFIG_INVALID, but the call resolved');
}

test('a missing hub config falls back to the documented defaults', (t) => {
  const home = tempHome(t);
  const config = loadHubConfig(home);
  assert.equal(config.port, DEFAULT_HUB_PORT);
  assert.equal(config.openBrowser, true);
  assert.equal(config.rotateToken, false);
  assert.equal(config.dataDir, path.join(home, 'data'));
  assert.equal(config.workspacesRoot, path.join(home, 'workspaces'));
  assert.equal(config.configPath, undefined);
});

test('the hub config is read from hub.json in the hub home', (t) => {
  const home = tempHome(t);
  writeFileSync(
    path.join(home, HUB_CONFIG_FILE_NAME),
    JSON.stringify({ port: 8123, dataDir: 'db', workspacesRoot: '/tmp/ws', openBrowser: false }),
    'utf8',
  );
  const config = loadHubConfig(home);
  assert.equal(config.port, 8123);
  assert.equal(config.openBrowser, false);
  assert.equal(config.dataDir, path.join(home, 'db'), 'a relative path resolves inside the hub home');
  assert.equal(config.workspacesRoot, path.resolve('/tmp/ws'));
  assert.equal(config.configPath, path.join(home, HUB_CONFIG_FILE_NAME));
});

test('an invalid hub config is refused with CONFIG_INVALID', (t) => {
  const home = tempHome(t);
  rejectsConfigInvalid(() => normalizeHubConfig({ port: 0 }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig({ port: 70000 }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig({ port: 1.5 }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig({ port: '8080' }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig({ openBrowser: 'yes' }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig({ rotateToken: 1 }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig({ dataDir: '' }, { home }));
  rejectsConfigInvalid(() => normalizeHubConfig([], { home }));
});

test('a hub config that is not valid JSON is refused with CONFIG_INVALID', (t) => {
  const home = tempHome(t);
  writeFileSync(path.join(home, HUB_CONFIG_FILE_NAME), '{ not json', 'utf8');
  rejectsConfigInvalid(() => loadHubConfig(home));
});
