import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import {
  CDN_BOOT_GUARD_PROP,
  CDN_OVERRIDE_KEY,
  CDN_RUNTIME_STATE_PROP,
  DEFAULT_CDN_REPO,
  DEFAULT_WORLDBOOK_NAME,
  VERSION_CARD_OPEN_KEY,
  WORLDBOOK_BACKUP_KEY,
  bootTavernWithCdnOverride,
  buildCdnCandidateUrls,
  candidateCdnRefs,
  checkVersions,
  compareVersions,
  convertStWorldbookToTavernEntries,
  deriveReleaseInfo,
  encodeCdnFilePath,
  fetchAndReplaceWorldbook,
  inspectWorldbook,
  latestVersion,
  loadCdnOverride,
  loadWorldbookBackup,
  normalizeCdnRef,
  normalizeCdnRepo,
  parseVersion,
  resetCdnToBuiltin,
  restoreWorldbookFromBackup,
  sameCdnVersion,
  saveCdnOverride,
  switchCdnVersion,
} from '../src/tavern/version-switch.js';
import { mountTavernOverlay } from '../src/tavern/overlay.js';

const packageVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const repoWorldbookPath = 'worldbooks/沙盘战斗世界书.json';
const externalWorldbookPath = '../combat/战斗沙盘/沙盘战斗世界书.json';
const backupPath = 'roming/ui_and_version_20261130/沙盘战斗世界书.backup.json';

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    dump: () => Object.fromEntries(map),
  };
}

function matchesSelector(node, selector) {
  if (!node || typeof node.tagName !== 'string') return false;
  const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length > 1) return parts.some(part => matchesSelector(node, part));
  const sel = parts[0];
  if (!sel) return false;
  if (sel.startsWith('#')) return node.id === sel.slice(1);
  const attrMatches = [...sel.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
  const base = sel.replace(/\[[^\]]+\]/g, '');
  for (const [, attrName, attrVal] of attrMatches) {
    const actual = node.getAttribute(attrName);
    if (actual === null) return false;
    if (attrVal !== undefined && actual !== attrVal) return false;
  }
  if (!base) return true;
  const segments = base.split('.');
  const tag = segments[0];
  const classes = segments.slice(1).filter(Boolean);
  if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  for (const cls of classes) {
    if (!node.classList.contains(cls)) return false;
  }
  return true;
}

function makeBubblingDom() {
  const makeNode = tag => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const classSet = new Set();
    const syncClassAttr = () => {
      const val = [...classSet].join(' ');
      if (val) attrs.set('class', val);
      else attrs.delete('class');
    };
    const dataset = new Proxy({}, {
      get(_, prop) {
        if (typeof prop !== 'string') return undefined;
        const attr = 'data-' + prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
        return attrs.has(attr) ? attrs.get(attr) : undefined;
      },
      set(_, prop, val) {
        const attr = 'data-' + prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
        attrs.set(attr, String(val));
        return true;
      },
      deleteProperty(_, prop) {
        const attr = 'data-' + prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
        attrs.delete(attr);
        return true;
      },
    });

    const node = {
      tagName: String(tag).toUpperCase(),
      parentNode: null,
      ownerDocument: null,
      style: {},
      dataset,
      children,
      value: '',
      checked: false,
      disabled: false,
      open: false,
      get id() { return attrs.get('id') ?? ''; },
      set id(v) { attrs.set('id', String(v)); },
      get hidden() { return attrs.has('hidden'); },
      set hidden(v) { if (v) attrs.set('hidden', ''); else attrs.delete('hidden'); },
      get className() { return [...classSet].join(' '); },
      set className(v) {
        classSet.clear();
        for (const c of String(v ?? '').split(/\s+/).filter(Boolean)) classSet.add(c);
        syncClassAttr();
      },
      get textContent() {
        let out = node._text ?? '';
        for (const ch of children) out += typeof ch === 'string' ? ch : (ch.textContent ?? '');
        return out;
      },
      set textContent(v) {
        children.length = 0;
        node._text = String(v ?? '');
      },
      get childElementCount() {
        return children.filter(c => c && typeof c === 'object').length;
      },
      classList: {
        add(...cs) { for (const c of cs) if (c) classSet.add(c); syncClassAttr(); },
        remove(...cs) { for (const c of cs) classSet.delete(c); syncClassAttr(); },
        toggle(c, force) {
          const next = force === undefined ? !classSet.has(c) : Boolean(force);
          if (next) classSet.add(c); else classSet.delete(c);
          syncClassAttr();
          return next;
        },
        contains(c) { return classSet.has(c); },
      },
      setAttribute(k, v) {
        const str = String(v);
        attrs.set(k, str);
        if (k === 'class') {
          classSet.clear();
          for (const c of str.split(/\s+/).filter(Boolean)) classSet.add(c);
        }
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === 'class') classSet.clear();
      },
      append(...items) {
        for (const item of items) {
          if (item == null || item === false) continue;
          if (typeof item === 'object') {
            if (item.parentNode) item.remove();
            item.parentNode = node;
            children.push(item);
          } else {
            const textNode = makeNode('#text');
            textNode._text = String(item);
            textNode.parentNode = node;
            children.push(textNode);
          }
        }
      },
      insertBefore(item, ref) {
        if (!item) return item;
        if (item.parentNode) item.remove();
        item.parentNode = node;
        const idx = children.indexOf(ref);
        if (idx >= 0) children.splice(idx, 0, item);
        else children.push(item);
        return item;
      },
      replaceChildren(...items) {
        for (const ch of children) if (ch && typeof ch === 'object') ch.parentNode = null;
        children.length = 0;
        node._text = '';
        node.append(...items);
      },
      remove() {
        if (!node.parentNode) return;
        const arr = node.parentNode.children;
        const idx = arr.indexOf(node);
        if (idx >= 0) arr.splice(idx, 1);
        node.parentNode = null;
      },
      addEventListener(ev, fn) {
        (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatchEvent(ev) {
        const type = typeof ev === 'string' ? ev : ev.type;
        let stopped = false;
        let prevented = false;
        const eventObj = {
          ...(typeof ev === 'object' ? ev : {}),
          type,
          target: ev?.target ?? node,
          defaultPrevented: false,
          preventDefault() { prevented = true; this.defaultPrevented = true; },
          stopPropagation() { stopped = true; },
        };
        let cur = node;
        while (cur && !stopped) {
          eventObj.currentTarget = cur;
          const handlers = [...(cur._listeners?.get(type) ?? [])];
          for (const fn of handlers) {
            fn(eventObj);
            if (stopped) break;
          }
          if (ev?.bubbles === false) break;
          cur = cur.parentNode;
        }
        return !prevented;
      },
      click() {
        if (node.disabled) return;
        node.dispatchEvent({ type: 'click', target: node, bubbles: true });
      },
      matches(sel) { return matchesSelector(node, sel); },
      closest(sel) {
        let cur = node;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelectorAll(sel) {
        const groups = sel.split(',').map(s => s.trim()).filter(Boolean);
        if (groups.length > 1) {
          const seen = new Set();
          for (const g of groups) for (const el of node.querySelectorAll(g)) seen.add(el);
          return [...seen];
        }
        const tokens = (groups[0] ?? '').split(/\s+/).filter(Boolean);
        if (!tokens.length) return [];
        const matchSimple = (el, tok) => {
          if (tok === '>') return false;
          return matchesSelector(el, tok);
        };
        let current = [node];
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === '>') {
            const nextTok = tokens[++i];
            if (!nextTok) return [];
            const next = [];
            for (const p of current) {
              for (const ch of p.children ?? []) {
                if (ch && ch.tagName !== '#TEXT' && matchSimple(ch, nextTok)) next.push(ch);
              }
            }
            current = [...new Set(next)];
            continue;
          }
          const next = [];
          const walk = parent => {
            for (const ch of parent.children ?? []) {
              if (!ch || ch.tagName === '#TEXT') continue;
              if (matchSimple(ch, tok)) next.push(ch);
              walk(ch);
            }
          };
          for (const p of current) walk(p);
          current = [...new Set(next)];
        }
        return current;
      },
      querySelector(sel) {
        return node.querySelectorAll(sel)[0] ?? null;
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 48 }; },
      focus() { if (node.ownerDocument) node.ownerDocument.activeElement = node; },
      scrollIntoView() {},
      _listeners: listeners,
    };
    return node;
  };

  const docListeners = new Map();
  const doc = {
    head: makeNode('head'),
    body: makeNode('body'),
    documentElement: makeNode('html'),
    activeElement: null,
    createElement(tag) {
      const n = makeNode(tag);
      n.ownerDocument = doc;
      return n;
    },
    querySelector(sel) { return doc.body.querySelector(sel) ?? doc.head.querySelector(sel); },
    querySelectorAll(sel) { return [...doc.head.querySelectorAll(sel), ...doc.body.querySelectorAll(sel)]; },
    addEventListener(ev, fn) { (docListeners.get(ev) ?? docListeners.set(ev, []).get(ev)).push(fn); },
    removeEventListener(ev, fn) {
      const arr = docListeners.get(ev);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      for (const fn of [...(docListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
  };
  doc.documentElement.append(doc.head, doc.body);
  return doc;
}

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
  const storage = makeMemoryStorage();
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
  const info = deriveReleaseInfo(['v0.5.7', 'v0.6.0'], '0.5.7', 'v0.5.0');
  assert.equal(old.current.text, 'v0.4.0');
  assert.equal(newer.current.text, 'v0.6.0');
  assert.equal(conflict.hasConflict, true);
  assert.equal(inspectWorldbook([{ name: '[沙盘战斗][核心]', enabled: true }]).hasUnversionedCore, true);
  assert.equal((await checkVersions({ fetch: async () => ({ ok: true, json: async () => ({ versions: ['v0.5.7'] }) }), scriptVersion: 'v0.5.7', worldbookVersion: 'v0.5.0', readWorldbook: () => ({ interfaceAvailable: true, entries: old.entries }) })).status, 'worldbook-old');
  assert.equal((await checkVersions({ fetch: async () => ({ ok: true, json: async () => ({ versions: ['v0.5.7'] }) }), scriptVersion: 'v0.5.7', readWorldbook: async () => ({ interfaceAvailable: true, entries: [{ name: '[沙盘战斗][核心]', enabled: true }] }) })).status, 'worldbook-unmarked');
  assert.equal(info.compatibleFrontend.text, 'v0.5.7');
});

test('distributed worldbook in repo keeps all original entries and inert metadata', () => {
  const currentRaw = fs.readFileSync(repoWorldbookPath, 'utf8');
  const current = JSON.parse(currentRaw);
  assert.equal(current.entries && Object.keys(current.entries).length, 15);
  const metadata = current.entries['999999'];
  assert.equal(metadata.constant, false);
  assert.equal(metadata.disable, false);
  assert.deepEqual(metadata.key, []);
  assert.equal(metadata.content, '<%# @version v0.5.0 | 命定战术沙盘配套世界书基准版本（本条目默认不触发不注入；EJS 注释确保即使误开常驻也输出零字符） %>');

  if (fs.existsSync(externalWorldbookPath)) {
    assert.equal(currentRaw, fs.readFileSync(externalWorldbookPath, 'utf8'));
  }
  if (fs.existsSync(backupPath)) {
    const original = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    const oldEntries = Object.entries(original.entries);
    assert.equal(oldEntries.length, 14);
    for (const [uid, entry] of oldEntries) assert.deepEqual(current.entries[uid], entry);
  }
});

test('ref/repo normalization handles v-prefixed, bare semver, beta tags, branches, and Chinese paths', () => {
  assert.equal(normalizeCdnRepo('https://github.com/foo/bar.git'), 'foo/bar');
  assert.equal(normalizeCdnRepo('https://cdn.jsdelivr.net/gh/foo/bar@0.5.7/dist/tavern.iife.js'), 'foo/bar');
  assert.equal(normalizeCdnRepo(''), DEFAULT_CDN_REPO);

  assert.equal(normalizeCdnRef(' @V0.5.7 '), 'v0.5.7');
  assert.equal(normalizeCdnRef('0.5.5beta'), '0.5.5beta');
  assert.equal(normalizeCdnRef('master'), 'master');
  assert.equal(sameCdnVersion('v0.5.7', '0.5.7'), true);
  assert.equal(sameCdnVersion('0.5.5beta', '0.5.5'), false);
  assert.equal(sameCdnVersion('master', '0.5.7'), false);

  assert.deepEqual(candidateCdnRefs('0.5.7'), ['0.5.7', 'v0.5.7']);
  assert.deepEqual(candidateCdnRefs('v0.5.7'), ['v0.5.7', '0.5.7']);
  assert.deepEqual(candidateCdnRefs('v0.5.7', { remoteTags: ['v0.2.2', '0.5.7'] }), ['0.5.7', 'v0.5.7']);
  assert.deepEqual(candidateCdnRefs('0.2.2', { remoteTags: ['v0.2.2', '0.5.7'] }), ['v0.2.2', '0.2.2']);
  assert.deepEqual(candidateCdnRefs('0.5.5beta'), ['0.5.5beta', 'v0.5.5beta']);
  assert.deepEqual(candidateCdnRefs('master'), ['master']);
  assert.deepEqual(candidateCdnRefs('main'), ['main']);
  assert.deepEqual(candidateCdnRefs('', { remoteTags: ['0.5.7'], mode: 'worldbook' }), ['0.5.7', 'v0.5.7', 'latest', 'master', 'main']);

  const encoded = encodeCdnFilePath('worldbooks/沙盘战斗世界书.json');
  assert.equal(encoded, 'worldbooks/%E6%B2%99%E7%9B%98%E6%88%98%E6%96%97%E4%B8%96%E7%95%8C%E4%B9%A6.json');
  assert.equal(encodeCdnFilePath(encoded), encoded);

  const candidates = buildCdnCandidateUrls({ targetVersion: '0.5.7', filePath: 'worldbooks/沙盘战斗世界书.json' });
  assert.equal(candidates[0].url, 'https://cdn.jsdelivr.net/gh/a398276230-debug/fated-tactical-game@0.5.7/worldbooks/%E6%B2%99%E7%9B%98%E6%88%98%E6%96%97%E4%B8%96%E7%95%8C%E4%B9%A6.json');
});

test('switchCdnVersion supports multi-mirror fallback, HTML rejection, JSON .content, and safe rollback on failure', async () => {
  const storage = makeMemoryStorage();
  let disposedCount = 0;
  let executedCode = null;
  const host = {
    __fatedTacticalTavern: { dispose() { disposedCount++; delete host.__fatedTacticalTavern; } },
  };
  const validBundle = 'window.__fatedTacticalMockLoaded = "0.5.6"; /* valid tactical bundle payload */';
  const calls = [];
  const mockFetch = async url => {
    calls.push(url);
    if (url.includes('cdn.jsdelivr.net') && url.includes('@v0.5.6/')) {
      return { ok: false, status: 404 };
    }
    if (url.includes('cdn.jsdelivr.net') && url.includes('@0.5.6/')) {
      return { ok: false, status: 503 };
    }
    if (url.includes('testingcf.jsdelivr.net') && url.includes('@0.5.6/')) {
      return { ok: true, headers: { get: () => 'text/html' }, text: async () => '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>' };
    }
    if (url.includes('fastly.jsdelivr.net') && url.includes('@0.5.6/')) {
      return { ok: true, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ content: validBundle }) };
    }
    return { ok: false, status: 404 };
  };

  const res = await switchCdnVersion({
    host,
    storage,
    targetVersion: 'v0.5.6',
    builtinVersion: '0.5.7',
    fetch: mockFetch,
    executor: async code => { executedCode = code; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mirror, 'fastly.jsdelivr.net');
  assert.equal(res.resolvedRef, '0.5.6');
  assert.equal(disposedCount, 1);
  assert.equal(executedCode, validBundle);
  assert.equal(host[CDN_BOOT_GUARD_PROP], '');
  assert.equal(host[CDN_RUNTIME_STATE_PROP]?.active, true);
  assert.equal(loadCdnOverride(storage).enabled, true);
  assert.equal(loadCdnOverride(storage).targetVersion, 'v0.5.6');

  // Reset to builtin marks pendingReloadToBuiltin while active remote instance is running
  const resetRes = resetCdnToBuiltin({ host, storage, builtinVersion: '0.5.7' });
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.needsReload, true);
  assert.equal(loadCdnOverride(storage).enabled, false);

  // Total failure across all mirrors must NOT dispose existing active instance
  let aliveDisposed = false;
  const hostAlive = { __fatedTacticalTavern: { dispose() { aliveDisposed = true; } } };
  const failRes = await switchCdnVersion({
    host: hostAlive,
    storage,
    targetVersion: '9.9.9',
    builtinVersion: '0.5.7',
    fetch: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(aliveDisposed, false);
});

test('bootTavernWithCdnOverride prevents recursive boot loops via guard and falls back to builtin on failure', async () => {
  // 1) Disabled or same version boots builtin synchronously without network calls
  const storageSame = makeMemoryStorage();
  saveCdnOverride(storageSame, { enabled: true, targetVersion: 'v0.5.7' }, { builtinVersion: '0.5.7' });
  let syncMounted = 0;
  const sameBoot = bootTavernWithCdnOverride({
    host: {},
    storage: storageSame,
    builtinVersion: '0.5.7',
    initBuiltin: () => { syncMounted++; return { version: '0.5.7' }; },
    fetch: async () => { throw new Error('must not fetch when same_version'); },
  });
  assert.equal(sameBoot.decision, 'same_version');
  assert.equal(syncMounted, 1);

  // 2) Remote takeover to branch 'master' (whose internal TAVERN_VERSION is also '0.5.7') must NOT loop infinitely
  const storageMaster = makeMemoryStorage();
  saveCdnOverride(storageMaster, { enabled: true, targetVersion: 'master' }, { builtinVersion: '0.5.7' });
  const hostMaster = {};
  let localBootCount = 0;
  let remoteBootCount = 0;
  let fetchCount = 0;

  const takeover = bootTavernWithCdnOverride({
    host: hostMaster,
    storage: storageMaster,
    builtinVersion: '0.5.7',
    initBuiltin: () => { localBootCount++; },
    fetch: async () => {
      fetchCount++;
      return { ok: true, text: async () => '/* simulated remote master bundle with >=32 chars */' };
    },
    executor: async () => {
      // Simulate the remote bundle executing its own top-level bootTavernWithCdnOverride!
      const inner = bootTavernWithCdnOverride({
        host: hostMaster,
        storage: storageMaster,
        builtinVersion: '0.5.7',
        initBuiltin: () => { remoteBootCount++; },
        fetch: async () => { throw new Error('recursive fetch must be blocked by boot guard!'); },
      });
      assert.equal(inner.decision, 'already_loading_target');
    },
  });
  assert.equal(takeover.decision, 'attempt_remote_takeover');
  assert.equal(localBootCount, 0);
  const settled = await takeover.promise;
  assert.equal(settled.status, 'remote_loaded');
  assert.equal(fetchCount, 1);
  assert.equal(remoteBootCount, 1);
  assert.equal(localBootCount, 0);
  assert.equal(hostMaster[CDN_BOOT_GUARD_PROP], '');

  // 3) Remote takeover failure gracefully falls back to builtin and records fallback runtime state
  const hostFallback = {};
  let fallbackMounted = 0;
  const failedTakeover = bootTavernWithCdnOverride({
    host: hostFallback,
    storage: storageMaster,
    builtinVersion: '0.5.7',
    initBuiltin: () => { fallbackMounted++; return { ok: true }; },
    fetch: async () => ({ ok: false, status: 502 }),
  });
  const fallbackSettled = await failedTakeover.promise;
  assert.equal(fallbackSettled.status, 'fallback_to_builtin');
  assert.equal(fallbackMounted, 1);
  assert.equal(hostFallback[CDN_RUNTIME_STATE_PROP]?.mode, 'fallback');
});

test('convertStWorldbookToTavernEntries preserves all 15 sandtable entries and fields without loss', () => {
  const rawJson = JSON.parse(fs.readFileSync(repoWorldbookPath, 'utf8'));
  const entries = convertStWorldbookToTavernEntries(rawJson);
  assert.equal(entries.length, 15);

  const protocolEntry = entries.find(e => e.uid === 115371);
  assert.ok(protocolEntry);
  assert.equal(protocolEntry.name, '[沙盘战斗][战斗协议]');
  assert.equal(protocolEntry.enabled, true);
  assert.equal(protocolEntry.strategy.type, 'constant');
  assert.deepEqual(protocolEntry.strategy.keys, []);
  assert.deepEqual(protocolEntry.strategy.keys_secondary, { logic: 'and_any', keys: [] });
  assert.equal(protocolEntry.strategy.scan_depth, 'same_as_global');
  assert.deepEqual(protocolEntry.position, {
    type: 'before_character_definition',
    role: 'system',
    depth: 4,
    order: 1005,
  });
  assert.equal(protocolEntry.probability, 100);
  assert.deepEqual(protocolEntry.recursion, {
    prevent_incoming: false,
    prevent_outgoing: true,
    delay_until: null,
  });
  assert.deepEqual(protocolEntry.effect, { sticky: null, cooldown: null, delay: null });
  assert.equal(protocolEntry.extra.stMeta.displayIndex, 13);
  assert.deepEqual(protocolEntry.extra.stMeta.characterFilter, { isExclude: false, names: [], tags: [] });

  const markerEntry = entries.find(e => e.uid === 999999);
  assert.ok(markerEntry);
  assert.equal(markerEntry.name, '[沙盘战斗][版本信息] v0.5.0');
  assert.equal(markerEntry.enabled, true);
  assert.equal(markerEntry.strategy.type, 'selective');
  assert.deepEqual(markerEntry.strategy.keys, []);

  const inspected = inspectWorldbook(entries);
  assert.equal(inspected.hasCore, true);
  assert.equal(inspected.usable, true);
  assert.equal(inspected.hasDisabled, false);
  assert.equal(inspected.hasConflict, false);
  assert.equal(inspected.current?.text, 'v0.5.0');
});

test('fetchAndReplaceWorldbook backs up original book, replaces whole book via TavernHelper, refreshes check, and supports backup restore', async () => {
  const rawWorldbookText = fs.readFileSync(repoWorldbookPath, 'utf8');
  const storage = makeMemoryStorage();

  const books = new Map([
    ['命定沙盘旧书', [
      { uid: 1, name: '[沙盘战斗][版本信息] v0.4.0', content: '@version v0.4.0', enabled: true },
      { uid: 2, name: '[沙盘战斗][旧废弃规则]', content: 'legacy', enabled: true },
    ]],
  ]);
  const replaceCalls = [];
  const host = {
    TavernHelper: {
      getChatWorldbookName: async () => '命定沙盘旧书',
      getGlobalWorldbookNames: async () => [],
      getWorldbook: async name => structuredClone(books.get(name) ?? null),
      replaceWorldbook: async (name, newEntries) => {
        // Backup MUST already exist in localStorage BEFORE replaceWorldbook mutates SillyTavern!
        const savedBeforeWrite = loadWorldbookBackup(storage);
        assert.ok(savedBeforeWrite, 'backup must be written before replaceWorldbook executes');
        assert.equal(savedBeforeWrite.bookName, '命定沙盘旧书');
        assert.equal(savedBeforeWrite.entryCount, 2);
        replaceCalls.push({ name, count: newEntries.length });
        books.set(name, structuredClone(newEntries));
      },
    },
  };

  // Initial check detects worldbook-old (v0.4.0 < v0.5.0) and caches it
  const beforeCheck = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => ({ versions: ['0.5.7'] }) }),
    storage,
    now: 5000,
    scriptVersion: 'v0.5.7',
    worldbookVersion: 'v0.5.0',
    host,
  });
  assert.equal(beforeCheck.status, 'worldbook-old');

  // One-click latest worldbook pull: @0.5.7 returns 404 (pre-worldbooks tag), falls back to @master on testingcf!
  const wbFetchUrls = [];
  const wbRes = await fetchAndReplaceWorldbook({
    host,
    storage,
    targetVersion: '',
    remoteTags: ['0.5.7'],
    fetch: async url => {
      wbFetchUrls.push(url);
      assert.ok(url.includes('worldbooks/%E6%B2%99%E7%9B%98%E6%88%98%E6%96%97%E4%B8%96%E7%95%8C%E4%B9%A6.json'));
      if (url.includes('@0.5.7/') || url.includes('@v0.5.7/') || url.includes('@latest/')) {
        return { ok: false, status: 404 };
      }
      if (url.includes('cdn.jsdelivr.net') && url.includes('@master/')) {
        return { ok: false, status: 503 };
      }
      if (url.includes('testingcf.jsdelivr.net') && url.includes('@master/')) {
        return { ok: true, text: async () => rawWorldbookText };
      }
      return { ok: false, status: 404 };
    },
  });

  assert.equal(wbRes.ok, true);
  assert.equal(wbRes.bookName, '命定沙盘旧书');
  assert.equal(wbRes.entryCount, 15);
  assert.equal(wbRes.worldbookVersion, 'v0.5.0');
  assert.equal(wbRes.resolvedRef, 'master');
  assert.equal(wbRes.mirror, 'testingcf.jsdelivr.net');
  assert.equal(wbRes.writeMethod, 'replaceWorldbook');
  assert.deepEqual(replaceCalls, [{ name: '命定沙盘旧书', count: 15 }]);
  assert.equal(books.get('命定沙盘旧书').some(e => e.name.includes('旧废弃规则')), false, 'whole-book replace removes obsolete entries');

  // Version check cache was invalidated, so re-checking immediately sees v0.5.0 matched!
  const afterCheck = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => ({ versions: ['0.5.7'] }) }),
    storage,
    now: 5001,
    scriptVersion: 'v0.5.7',
    worldbookVersion: 'v0.5.0',
    host,
  });
  assert.equal(afterCheck.status, 'matched');

  // Rejects non-sandtable JSON without touching the existing worldbook
  const badRes = await fetchAndReplaceWorldbook({
    host,
    storage,
    targetVersion: 'master',
    fetch: async () => ({ ok: true, text: async () => JSON.stringify({ entries: { 1: { uid: 1, comment: '普通设定条目', content: 'abc' } } }) }),
  });
  assert.equal(badRes.ok, false);
  assert.equal(books.get('命定沙盘旧书').length, 15);

  // Restore backup brings back the original 2 entries
  const restoreRes = await restoreWorldbookFromBackup({ host, storage });
  assert.equal(restoreRes.ok, true);
  assert.equal(books.get('命定沙盘旧书').length, 2);

  // Creating & globally binding when no sandtable worldbook exists yet
  const freshGlobal = ['其他世界书'];
  const createdBooks = new Map();
  const freshHost = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => [...freshGlobal],
      rebindGlobalWorldbooks: async next => { freshGlobal.splice(0, freshGlobal.length, ...next); },
      getWorldbook: async name => createdBooks.get(name) ?? null,
      createOrReplaceWorldbook: async (name, entries) => { createdBooks.set(name, entries); return true; },
    },
  };
  const createRes = await fetchAndReplaceWorldbook({
    host: freshHost,
    storage: makeMemoryStorage(),
    targetVersion: '0.5.8',
    fetch: async () => ({ ok: true, text: async () => rawWorldbookText }),
  });
  assert.equal(createRes.ok, true);
  assert.equal(createRes.bookName, DEFAULT_WORLDBOOK_NAME);
  assert.equal(createRes.writeMethod, 'createOrReplaceWorldbook');
  assert.equal(createRes.autoBoundGlobal, true);
  assert.deepEqual(freshGlobal, ['其他世界书', DEFAULT_WORLDBOOK_NAME]);
});

test('DOM: collapsible version card toggles cleanly, inner buttons do not collapse card, and version/worldbook controls work', async () => {
  const rawWorldbookText = fs.readFileSync(repoWorldbookPath, 'utf8');
  const doc = makeBubblingDom();
  const storage = makeMemoryStorage();
  const wbStore = new Map([
    [DEFAULT_WORLDBOOK_NAME, [{ uid: 1, name: '[沙盘战斗][版本信息] v0.4.0', content: '@version v0.4.0', enabled: true }]],
  ]);
  let executedBundle = null;

  const host = {
    document: doc,
    localStorage: storage,
    location: { pathname: '/test-version-ui', reload() {} },
    innerWidth: 1280,
    innerHeight: 800,
    confirm: () => true,
    TavernHelper: {
      getGlobalWorldbookNames: async () => [DEFAULT_WORLDBOOK_NAME],
      getWorldbook: async name => structuredClone(wbStore.get(name) ?? []),
      replaceWorldbook: async (name, entries) => { wbStore.set(name, structuredClone(entries)); },
    },
  };

  const mockFetch = async url => {
    if (url.includes('data.jsdelivr.com')) {
      return { ok: true, json: async () => ({ versions: ['0.5.7', '0.5.8'] }) };
    }
    if (url.includes('dist/tavern.iife.js')) {
      return { ok: true, text: async () => 'window.__switchedTo058 = true; /* mock remote bundle payload */' };
    }
    if (url.includes('worldbooks/%E6%B2%99%E7%9B%98%E6%88%98%E6%96%97%E4%B8%96%E7%95%8C%E4%B9%A6.json')) {
      return { ok: true, text: async () => rawWorldbookText };
    }
    return { ok: false, status: 404 };
  };

  const api = mountTavernOverlay({
    host,
    document: doc,
    storage,
    instanceId: 'ver-dom-test',
    fetch: mockFetch,
    scriptExecutor: async code => { executedBundle = code; },
  });

  await api.open();
  await new Promise(r => setTimeout(r, 20));

  // Default collapsed on Instances page
  const getCard = () => doc.querySelector('[data-page="instances"] [data-version-card]');
  assert.ok(getCard(), 'version card rendered in instances page');
  assert.equal(getCard().dataset.collapsed, 'true');
  assert.equal(getCard().querySelector('.fated-version-card-body').hidden, true);

  // Clicking top-right version badge opens compact popover, and clicking its link jumps to instances & expands card!
  doc.querySelector('.fated-tavern-version').click();
  const popover = doc.querySelector('.fated-version-popover');
  assert.equal(popover.hidden, false);
  popover.querySelector('.fated-version-link').click();
  assert.equal(popover.hidden, true);
  assert.equal(getCard().dataset.collapsed, 'false');
  assert.equal(getCard().querySelector('.fated-version-card-body').hidden, false);
  assert.equal(storage.getItem(VERSION_CARD_OPEN_KEY), 'true');

  // Clicking inner controls (check button, input, repo summary) must NOT collapse the card!
  getCard().querySelector('[data-version-target]').click();
  getCard().querySelector('[data-version-repo-details] > summary').click();
  assert.equal(getCard().dataset.collapsed, 'false');

  // Clicking header collapses card and persists 'false'
  getCard().querySelector('[data-version-toggle]').click();
  assert.equal(getCard().dataset.collapsed, 'true');
  assert.equal(storage.getItem(VERSION_CARD_OPEN_KEY), 'false');

  // Re-expand and execute worldbook update via UI button
  getCard().querySelector('[data-version-toggle]').click();
  assert.equal(getCard().dataset.collapsed, 'false');
  getCard().querySelector('[data-worldbook-apply]').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wbStore.get(DEFAULT_WORLDBOOK_NAME).length, 15);
  assert.ok(storage.getItem(WORLDBOOK_BACKUP_KEY), 'worldbook backup written to localStorage');
  assert.ok(getCard().querySelector('[data-worldbook-restore]'), 'restore backup button appears after update');
  assert.equal(getCard().querySelector('.fated-version-status').textContent, '有可用更新'); // 0.5.8 > 0.5.7

  // Execute script version switch via UI input + apply button (with non-disposing mock executor)
  const verInput = getCard().querySelector('[data-version-target]');
  verInput.value = '0.5.8';
  verInput.dispatchEvent({ type: 'input', target: verInput, bubbles: false });
  assert.equal(getCard().querySelector('[data-version-reset-builtin]').disabled, true);

  // Note: switchCdnVersion calls host.__fatedTacticalTavern.dispose() before executor; test resetCdnToBuiltin on a fresh mount with saved override!
  getCard().querySelector('[data-version-apply]').click();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(executedBundle?.includes('__switchedTo058'));
  assert.equal(JSON.parse(storage.getItem(CDN_OVERRIDE_KEY)).targetVersion, '0.5.8');

  // Mount new instance simulating the newly loaded 0.5.8 bundle
  const api2 = mountTavernOverlay({
    host,
    document: doc,
    storage,
    instanceId: 'ver-dom-test',
    fetch: mockFetch,
  });
  await api2.open();
  await new Promise(r => setTimeout(r, 20));
  const card2 = getCard();
  assert.equal(card2.dataset.collapsed, 'false', 'handover keeps version card expanded');
  assert.match(card2.querySelector('[data-version-source-status]').textContent, /云端热更/);
  const resetBtn = card2.querySelector('[data-version-reset-builtin]');
  assert.equal(resetBtn.disabled, false);
  resetBtn.click();
  assert.equal(JSON.parse(storage.getItem(CDN_OVERRIDE_KEY)).enabled, false);
  api2.dispose();
});
