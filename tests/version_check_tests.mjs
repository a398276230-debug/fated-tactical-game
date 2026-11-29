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

test('GitHub failure falls back to jsDelivr and cache cooldown skips fetch', async () => {
  const values = [];
  const storage = { getItem: key => values.find(item => item[0] === key)?.[1] ?? null, setItem: (key, value) => values.push([key, value]) };
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    if (url.includes('api.github.com')) return { ok: false, status: 403 };
    return { ok: true, json: async () => ({ versions: ['0.5.4', '0.5.7', '0.5.7beta'] }) };
  };
  const first = await checkVersions({ fetch, storage, now: 1000, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }] }) });
  assert.equal(first.source, 'jsdelivr');
  assert.equal(first.latestFrontend.text, 'v0.5.7');
  const second = await checkVersions({ fetch, storage, now: 1001, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [] }) });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 2);
  await checkVersions({ fetch, storage, force: true, now: 1002, scriptVersion: packageVersion, worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: [] }) });
  assert.equal(calls.length, 4);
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
  assert.equal((await checkVersions({ fetch: async () => ({ ok: true, json: async () => ({ versions: ['v0.5.7'] }) }), scriptVersion: 'v0.5.7', worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: old.entries }) })).status, 'worldbook-old');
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
  assert.match(metadata.content, /^\/\/ @version v0\.5\.0/);
});
