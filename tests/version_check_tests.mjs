import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { compareVersions, checkVersions, deriveReleaseInfo, inspectWorldbook, latestVersion, parseVersion } from '../src/tavern/version-check.js';

const packageVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const worldbookPath = '../combat/战斗沙盘/沙盘战斗世界书.json';
const backupPath = 'roming/ui_and_version_20261130/沙盘战斗世界书.backup.json';

test('formal release versions accept v prefixes and exclude prereleases', () => {
  assert.equal(parseVersion('v0.5.7').text, 'v0.5.7');
  assert.equal(parseVersion('0.5.7').text, 'v0.5.7');
  assert.equal(parseVersion('0.5.5beta'), null);
  assert.equal(latestVersion(['v0.5.5beta', '0.5.4', '0.5.7']).text, 'v0.5.7');
  assert.equal(compareVersions('v1.0.0', '0.9.99') > 0, true);
});

test('release derivation selects latest frontend, worldbook and compatible branch', () => {
  const info = deriveReleaseInfo(['v0.5.4', '0.5.7', 'v0.6.0', 'v0.6.0rc1'], '0.5.7', 'v0.5.0');
  assert.equal(info.latestFrontend.text, 'v0.6.0');
  assert.equal(info.latestWorldbook.text, 'v0.6.0');
  assert.equal(info.compatibleFrontend.text, 'v0.5.7');
});

test('jsDelivr is preferred by default, skips GitHub on success, and cache cooldown skips fetch', async () => {
  const values = [];
  const storage = { getItem: key => values.find(item => item[0] === key)?.[1] ?? null, setItem: (key, value) => values.push([key, value]) };
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    assert.ok(url.includes('data.jsdelivr.com'), `expected jsDelivr first, got ${url}`);
    return { ok: true, json: async () => ({ tags: { latest: '0.5.9' }, versions: ['0.5.9', '0.5.7', '0.5.7beta'] }) };
  };
  const first = await checkVersions({ fetch, storage, now: 1000, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }] }) });
  assert.equal(first.source, 'jsdelivr');
  assert.equal(first.error, null);
  assert.equal(first.latestFrontend.text, 'v0.5.9');
  assert.equal(calls.length, 1);
  assert.equal(calls.some(u => u.includes('api.github.com')), false);
  const second = await checkVersions({ fetch, storage, now: 1001, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [] }) });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 1);
  await checkVersions({ fetch, storage, force: true, now: 1002, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [] }) });
  assert.equal(calls.length, 2);
});

test('jsDelivr failure falls back to GitHub with error cleared, and dual failure records error', async () => {
  const calls = [];
  const fallbackFetch = async url => {
    calls.push(url);
    if (url.includes('data.jsdelivr.com')) return { ok: false, status: 503 };
    return { ok: true, json: async () => [{ name: 'v0.5.4' }, { name: 'v0.5.7' }] };
  };
  const fallbackRes = await checkVersions({ fetch: fallbackFetch, now: 2000, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }] }) });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('data.jsdelivr.com'));
  assert.ok(calls[1].includes('api.github.com'));
  assert.equal(fallbackRes.source, 'github');
  assert.equal(fallbackRes.error, null);
  assert.equal(fallbackRes.latestFrontend.text, 'v0.5.7');

  const dualFailRes = await checkVersions({
    fetch: async () => ({ ok: false, status: 500 }),
    now: 3000,
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    readWorldbook: () => ({ interfaceAvailable: true, entries: [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }] }),
  });
  assert.equal(typeof dualFailRes.error, 'string');
  assert.ok(dualFailRes.error.includes('500'));
});

test('async TavernHelper worldbook lookup accepts named books and legacy entry fields', async () => {
  const calls = [];
  const result = await (await import('../src/tavern/version-check.js')).hostWorldbookEntries({}, { hostScopes: () => [{
    getChatWorldbookName: async () => 'chat-book',
    getCharWorldbookNames: async () => ({ primary: 'char-book', additional: ['extra-book'] }),
    getGlobalWorldbookNames: async () => ['global-book'],
    getWorldbook: async name => { calls.push(name); return [{ name: '[沙盘战斗][核心]', enabled: true }]; },
  }] });
  assert.deepEqual(calls, ['chat-book', 'char-book', 'extra-book', 'global-book']);
  assert.equal(result.entries.length, 4);
  assert.equal(inspectWorldbook(result.entries).hasUnversionedCore, true);
});

test('worldbook status distinguishes old worldbooks, newer worldbooks and enable conflicts', async () => {
  const old = inspectWorldbook([{ comment: '[沙盘战斗][版本信息] v0.4.0', disable: false }]);
  const newer = inspectWorldbook([{ comment: '[沙盘战斗][版本信息] v0.6.0', disable: false }]);
  const conflict = inspectWorldbook([
    { comment: '[沙盘战斗][版本信息] v0.4.0', disable: false },
    { comment: '[沙盘战斗][版本信息] v0.5.0', disable: false },
  ]);
  const info = deriveReleaseInfo(['v0.5.7', 'v0.6.0'], 'v0.5.7', 'v0.5.0');
  assert.equal(old.current.text, 'v0.4.0');
  assert.equal(newer.current.text, 'v0.6.0');
  assert.equal(conflict.hasConflict, true);
  assert.equal(inspectWorldbook([{ name: '[沙盘战斗][核心]', enabled: true }]).hasUnversionedCore, true);
  assert.equal((await checkVersions({ fetch: async () => ({ ok: true, json: async () => ({ versions: ['v0.5.7'] }) }), scriptVersion: 'v0.5.7', worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: old.entries }) })).status, 'worldbook-old');
  assert.equal((await checkVersions({ fetch: async () => ({ ok: true, json: async () => ({ versions: ['v0.5.7'] }) }), scriptVersion: 'v0.5.7', readWorldbook: async () => ({ interfaceAvailable: true, entries: [{ name: '[沙盘战斗][核心]', enabled: true }] }) })).status, 'worldbook-unmarked');
  assert.equal(info.compatibleFrontend.text, 'v0.5.7');
});

test('distributed worldbook keeps all original entries byte-for-byte and adds inert metadata', () => {
  const original = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const current = JSON.parse(fs.readFileSync(worldbookPath, 'utf8'));
  const oldEntries = Object.entries(original.entries);
  assert.equal(oldEntries.length, 14);
  for (const [uid, entry] of oldEntries) assert.deepEqual(current.entries[uid], entry);
  const metadata = current.entries['999999'];
  assert.equal(current.entries && Object.keys(current.entries).length, 15);
  assert.equal(metadata.constant, false);
  assert.equal(metadata.disable, false);
  assert.deepEqual(metadata.key, []);
  assert.equal(metadata.content, '<%# @version v0.5.0 | 命定战术沙盘配套世界书基准版本（本条目默认不触发不注入；EJS 注释确保即使误开常驻也输出零字符） %>');
});
