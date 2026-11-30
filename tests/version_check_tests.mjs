import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import {
  CDN_BOOT_GUARD_PROP,
  CDN_OVERRIDE_KEY,
  CDN_RUNTIME_STATE_PROP,
  DEFAULT_CDN_REPO,
  VERSION_CARD_OPEN_KEY,
  bootTavernWithCdnOverride,
  buildCdnCandidateUrls,
  candidateCdnRefs,
  checkVersions,
  compareVersions,
  deriveReleaseInfo,
  hostWorldbookEntries,
  inspectWorldbook,
  latestVersion,
  loadCdnOverride,
  normalizeCdnRef,
  normalizeCdnRepo,
  parseVersion,
  resetCdnToBuiltin,
  sameCdnVersion,
  saveCdnOverride,
  scopes,
  switchCdnVersion,
} from '../src/tavern/version-switch.js';
import { mountTavernOverlay } from '../src/tavern/overlay.js';

const packageVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const externalWorldbookPath = '../combat/战斗沙盘/沙盘战斗世界书.json';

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

test('GitHub tags are preferred, success skips jsDelivr, and cache cooldown caches only remote tags while reassessing local worldbooks', async () => {
  const storage = makeMemoryStorage();
  const calls = [];
  let readCalls = 0;
  const fetch = async url => {
    calls.push(url);
    assert.equal(new URL(url).hostname, 'api.github.com');
    return { ok: true, json: async () => [{ name: '0.5.9' }, { name: '0.5.7beta' }] };
  };
  const first = await checkVersions({
    fetch,
    storage,
    now: 1000,
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    readWorldbook: () => {
      readCalls++;
      return {
        interfaceAvailable: true,
        names: ['沙盘战斗世界书'],
        entries: [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }],
      };
    },
  });
  assert.equal(first.source, 'github');
  assert.equal(first.error, null);
  assert.equal(first.latestFrontend.text, 'v0.5.9');
  assert.equal(first.status, 'matched');
  assert.equal(first.current?.text, 'v0.5.0');
  assert.equal(calls.length, 1);
  assert.equal(readCalls, 1);
  assert.equal(calls.some(u => u.includes('data.jsdelivr.com')), false);

  const second = await checkVersions({
    fetch,
    storage,
    now: 1001,
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    readWorldbook: () => {
      readCalls++;
      return {
        interfaceAvailable: true,
        names: ['空世界书'],
        entries: [],
      };
    },
  });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 1);
  assert.equal(readCalls, 2);
  assert.equal(second.latestFrontend?.text, 'v0.5.9');
  assert.equal(second.status, 'abnormal');
  assert.equal(second.current, null);

  await checkVersions({
    fetch,
    storage,
    force: true,
    now: 1002,
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    readWorldbook: () => {
      readCalls++;
      return { interfaceAvailable: true, names: [], entries: [] };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(readCalls, 3);
});

test('GitHub rate limits, timeouts and invalid tags fall back to jsDelivr without a stale error', async () => {
  for (const github of [
    () => ({ ok: false, status: 403 }),
    () => ({ ok: false, status: 429 }),
    () => { throw new DOMException('timed out', 'TimeoutError'); },
    () => ({ ok: true, json: async () => [{ name: '0.5.9beta' }] }),
  ]) {
    const calls = [];
    const result = await checkVersions({
      fetch: async url => {
        calls.push(new URL(url).hostname);
        return calls.length === 1 ? github() : { ok: true, json: async () => ({ versions: ['0.5.7'] }) };
      },
      readWorldbook: () => ({ interfaceAvailable: true, entries: [] }),
    });
    assert.deepEqual(calls, ['api.github.com', 'data.jsdelivr.com']);
    assert.equal(result.source, 'jsdelivr');
    assert.equal(result.error, null);
    assert.equal(result.latestFrontend.text, 'v0.5.7');
  }
});

test('both index failures are reported with their sources', async () => {

  const dualFailRes = await checkVersions({
    fetch: async url => url.includes('api.github.com') ? { ok: false, status: 403 } : { ok: true, json: async () => ({ versions: [] }) },
    now: 3000,
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    readWorldbook: () => ({ interfaceAvailable: true, entries: [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }] }),
  });
  assert.equal(dualFailRes.source, 'jsdelivr');
  assert.match(dualFailRes.error, /github: HTTP 403; jsdelivr: 未返回有效语义化版本/);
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

test('external worldbook has 15 entries and an inert version marker', () => {
  const currentRaw = fs.readFileSync(externalWorldbookPath, 'utf8');
  const current = JSON.parse(currentRaw);
  assert.equal(current.entries && Object.keys(current.entries).length, 15);
  assert.equal(inspectWorldbook(Object.values(current.entries)).current?.text, 'v0.5.0');
  const metadata = current.entries['999999'];
  assert.equal(metadata.constant, false);
  assert.equal(metadata.disable, false);
  assert.deepEqual(metadata.key, []);
  assert.equal(metadata.content, '<%# @version v0.5.0 | 命定战术沙盘配套世界书基准版本（本条目默认不触发不注入；EJS 注释确保即使误开常驻也输出零字符） %>');

});

test('disabled legacy entries in main book plus actual external 15-entry independent book are matched', async () => {
  const externalBook = JSON.parse(fs.readFileSync(externalWorldbookPath, 'utf8'));
  const mainBookEntries = [
    { comment: '[沙盘战斗][核心]', disable: true, enabled: false, content: '旧版已禁用核心条目' },
    { comment: '[沙盘战斗][战斗协议]', disable: true, enabled: false, content: '旧版已禁用协议' },
    { comment: '[沙盘战斗][版本信息] v0.4.0', disable: true, enabled: false, content: '<%# @version v0.4.0 %>' },
    { comment: '主世界书设定', disable: false, enabled: true, content: '世界观背景设定 1.2.3' },
  ];
  const host = {
    TavernHelper: {
      getCharWorldbookNames: async () => ({ primary: '命定主世界书', additional: [] }),
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书'],
      getWorldbook: async name => {
        if (name === '命定主世界书') return mainBookEntries;
        if (name === '沙盘战斗世界书') return externalBook;
        return null;
      },
    },
  };
  const result = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host,
  });
  assert.equal(result.status, 'matched');
  assert.equal(result.current?.text, 'v0.5.0');
  assert.equal(result.worldbookState.usable, true);
  assert.equal(result.worldbookState.hasDisabled, false);
  assert.equal(result.worldbookState.hasConflict, false);
  assert.equal(result.worldbookState.hasUnversionedCore, false);
  assert.deepEqual(result.worldbookState.readErrors, []);
  assert.equal(Array.isArray(result.worldbookState.scannedBooks), true);
  assert.equal(result.worldbookState.scannedBooks.every(name => typeof name === 'string'), true);
  assert.deepEqual(result.worldbookState.scannedBooks, ['命定主世界书', '沙盘战斗世界书']);
  assert.equal(Array.isArray(result.worldbookState.matchedBooks), true);
  assert.equal(result.worldbookState.matchedBooks.every(name => typeof name === 'string'), true);
  assert.deepEqual(result.worldbookState.matchedBooks, ['沙盘战斗世界书']);
});

test('disabled entry inside independent worldbook is reported as abnormal', async () => {
  const externalBook = JSON.parse(fs.readFileSync(externalWorldbookPath, 'utf8'));
  const partialDisabled = structuredClone(externalBook);
  const firstEntryKey = Object.keys(partialDisabled.entries).find(k => k !== '999999');
  partialDisabled.entries[firstEntryKey].disable = true;

  const hostPartial = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书'],
      getWorldbook: async () => partialDisabled,
    },
  };
  const partialRes = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host: hostPartial,
  });
  assert.equal(partialRes.status, 'abnormal');
  assert.equal(partialRes.worldbookState.hasDisabled, true);
  assert.deepEqual(partialRes.worldbookState.scannedBooks, ['沙盘战斗世界书']);
  assert.deepEqual(partialRes.worldbookState.matchedBooks, ['沙盘战斗世界书']);

  const allDisabled = structuredClone(externalBook);
  for (const entry of Object.values(allDisabled.entries)) entry.disable = true;
  const hostAllDisabled = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书'],
      getWorldbook: async () => allDisabled,
    },
  };
  const allDisabledRes = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host: hostAllDisabled,
  });
  assert.equal(allDisabledRes.status, 'abnormal');
  assert.equal(allDisabledRes.worldbookState.usable, false);
  assert.deepEqual(allDisabledRes.worldbookState.scannedBooks, ['沙盘战斗世界书']);
  assert.deepEqual(allDisabledRes.worldbookState.matchedBooks, ['沙盘战斗世界书']);
});

test('disabled version marker does not cause conflict or override enabled version', async () => {
  const inspected = inspectWorldbook([
    { comment: '[沙盘战斗][版本信息] v0.4.0', disable: true, content: '<%# @version v0.4.0 %>' },
    { comment: '[沙盘战斗][版本信息] v0.6.0', disable: true, content: '<%# @version v0.6.0 %>' },
    { comment: '[沙盘战斗][版本信息] v0.5.0', disable: false, content: '<%# @version v0.5.0 %>' },
  ]);
  assert.equal(inspected.hasConflict, false);
  assert.equal(inspected.current?.text, 'v0.5.0');

  const host = {
    TavernHelper: {
      getCharWorldbookNames: async () => ({ primary: '旧版残留书', additional: [] }),
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书'],
      getWorldbook: async name => (
        name === '旧版残留书'
          ? [{ comment: '[沙盘战斗][版本信息] v0.6.0', disable: true, content: '<%# @version v0.6.0 %>' }]
          : [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false, content: '<%# @version v0.5.0 %>' }]
      ),
    },
  };
  const res = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host,
  });
  assert.equal(res.status, 'matched');
  assert.equal(res.current?.text, 'v0.5.0');
  assert.equal(res.worldbookState.hasConflict, false);
});

test('unrelated prose numbers and prerelease tags are not parsed as worldbook versions', () => {
  const proseOnly = inspectWorldbook([
    { comment: '[沙盘战斗][战斗协议]', disable: false, content: '本规则遵循协议 1.2.3 与示例 v9.8.7，不代表版本标记。' },
    { comment: '[沙盘战斗][版本信息] v0.5.5beta', disable: false, content: '<%# @version v0.6.0-rc.1 %>' },
    { comment: '[沙盘战斗][测试条目]', disable: false, content: '@version v0.7.0-beta.2 测试预览' },
  ]);
  assert.equal(proseOnly.current, null);
  assert.equal(proseOnly.hasUnversionedCore, true);
  assert.equal(proseOnly.hasConflict, false);

  const mixed = inspectWorldbook([
    { comment: '[沙盘战斗][战斗协议]', disable: false, content: '条款 9.9.9 与示例 v8.8.8 说明' },
    { comment: '[沙盘战斗][版本信息] v0.6.0beta', disable: false, content: '<%# @version v0.6.0-beta.1 %>' },
    { comment: '[沙盘战斗][版本信息] v0.5.0', disable: false, content: '<%# @version v0.5.0 %>' },
  ]);
  assert.equal(mixed.current?.text, 'v0.5.0');
  assert.equal(mixed.hasConflict, false);
  assert.equal(mixed.hasUnversionedCore, false);
});

test('unversioned tactical extension book alongside versioned core book stays matched, and extension-only is worldbook-unmarked', async () => {
  const externalBook = JSON.parse(fs.readFileSync(externalWorldbookPath, 'utf8'));
  const extensionEntries = [{ comment: '[扩展][沙盘战斗][自定义法术扩展]', disable: false, content: '扩展法术说明' }];
  const host = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书', '沙盘自定义扩展'],
      getWorldbook: async name => {
        if (name === '沙盘战斗世界书') return externalBook;
        if (name === '沙盘自定义扩展') return extensionEntries;
        return null;
      },
    },
  };
  const res = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host,
  });
  assert.equal(res.status, 'matched');
  assert.equal(res.current?.text, 'v0.5.0');
  assert.equal(res.worldbookState.hasUnversionedCore, false);
  assert.equal(res.worldbookState.hasConflict, false);
  assert.deepEqual(res.worldbookState.scannedBooks, ['沙盘战斗世界书', '沙盘自定义扩展']);
  assert.equal(res.worldbookState.matchedBooks.includes('沙盘战斗世界书'), true);

  const extOnlyHost = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['沙盘自定义扩展'],
      getWorldbook: async () => extensionEntries,
    },
  };
  const extOnlyRes = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host: extOnlyHost,
  });
  assert.equal(extOnlyRes.status, 'worldbook-unmarked');
  assert.equal(extOnlyRes.worldbookState.hasUnversionedCore, true);
  assert.deepEqual(extOnlyRes.worldbookState.scannedBooks, ['沙盘自定义扩展']);
  assert.deepEqual(extOnlyRes.worldbookState.matchedBooks, ['沙盘自定义扩展']);
});

test('native SillyTavern worldbook object maps are unpacked by inspectWorldbook and hostWorldbookEntries', async () => {
  const nativeWorldbook = JSON.parse(fs.readFileSync(externalWorldbookPath, 'utf8'));
  const inspected = inspectWorldbook(nativeWorldbook);
  assert.equal(inspected.entries.length, 15);
  assert.equal(inspected.current?.text, 'v0.5.0');
  assert.equal(inspected.usable, true);

  const host = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书'],
    },
    SillyTavern: {
      getContext: () => ({
        loadWorldInfo: async name => (name === '沙盘战斗世界书' ? nativeWorldbook : null),
      }),
    },
  };
  const loaded = await hostWorldbookEntries(host);
  assert.equal(loaded.interfaceAvailable, true);
  assert.equal(loaded.entries.length, 15);
  assert.equal(inspectWorldbook(loaded.entries).current?.text, 'v0.5.0');
});

test('hostWorldbookEntries and scopes traverse parent/top scopes and tolerate cross-origin SecurityError', async () => {
  const crossOrigin = new Proxy({}, {
    get() {
      throw new DOMException('Blocked a frame with origin from accessing a cross-origin frame.', 'SecurityError');
    },
  });
  const topScope = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['顶层沙盘世界书'],
      getWorldbook: async () => [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }],
    },
  };
  const hostViaTop = { parent: crossOrigin, top: topScope };
  assert.equal(scopes(hostViaTop, {}).includes(topScope.TavernHelper), true);
  const fromTop = await hostWorldbookEntries(hostViaTop);
  assert.equal(fromTop.interfaceAvailable, true);
  assert.deepEqual(fromTop.names, ['顶层沙盘世界书']);
  assert.equal(inspectWorldbook(fromTop.entries).current?.text, 'v0.5.0');

  const parentScope = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['父级沙盘世界书'],
      getWorldbook: async () => [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }],
    },
  };
  const hostViaParent = { parent: parentScope };
  Object.defineProperty(hostViaParent, 'top', {
    get() {
      throw new DOMException('Blocked a frame with origin from accessing a cross-origin frame.', 'SecurityError');
    },
  });
  assert.equal(scopes(hostViaParent, {}).includes(parentScope.TavernHelper), true);
  const fromParent = await hostWorldbookEntries(hostViaParent);
  assert.equal(fromParent.interfaceAvailable, true);
  assert.deepEqual(fromParent.names, ['父级沙盘世界书']);
  assert.equal(inspectWorldbook(fromParent.entries).current?.text, 'v0.5.0');
});

test('hostWorldbookEntries passes current to plural chat/char getters and zero arguments to global getter', async () => {
  const argLog = {};
  const host = {
    TavernHelper: {
      getChatWorldbookName: async (...args) => { argLog.getChatWorldbookName = args; return 'chat-single'; },
      getChatWorldbookNames: async (...args) => { argLog.getChatWorldbookNames = args; return ['chat-plural']; },
      getCharWorldbookNames: async (...args) => { argLog.getCharWorldbookNames = args; return { primary: 'char-book', additional: [] }; },
      getGlobalWorldbookNames: async (...args) => { argLog.getGlobalWorldbookNames = args; return ['global-book']; },
      getWorldbook: async () => [],
    },
  };
  const res = await hostWorldbookEntries(host);
  assert.deepEqual(argLog.getChatWorldbookName, ['current']);
  assert.deepEqual(argLog.getChatWorldbookNames, ['current']);
  assert.deepEqual(argLog.getCharWorldbookNames, ['current']);
  assert.deepEqual(argLog.getGlobalWorldbookNames, []);
  assert.deepEqual(res.names, ['chat-single', 'chat-plural', 'char-book', 'global-book']);
});

test('hostWorldbookEntries and checkVersions record readErrors without aborting other books', async () => {
  const host = {
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['broken-book', '沙盘战斗世界书'],
      getWorldbook: async name => {
        if (name === 'broken-book') throw new Error('disk read failed');
        if (name === '沙盘战斗世界书') {
          return [{ comment: '[沙盘战斗][版本信息] v0.5.0', disable: false }];
        }
        return null;
      },
    },
  };
  const loaded = await hostWorldbookEntries(host);
  assert.equal(Array.isArray(loaded.readErrors), true);
  assert.ok(loaded.readErrors.length >= 1, 'expected at least one readError');
  assert.ok(
    loaded.readErrors.some(item => String(typeof item === 'string' ? item : JSON.stringify(item)).includes('broken-book')),
    'readErrors should reference the failing book name',
  );

  const res = await checkVersions({
    fetch: async () => ({ ok: true, json: async () => [{ name: packageVersion }] }),
    scriptVersion: packageVersion,
    worldbookVersion: 'v0.5.0',
    host,
  });
  assert.equal(Array.isArray(res.worldbookState.readErrors), true);
  assert.ok(res.worldbookState.readErrors.length >= 1);
  assert.equal(res.current?.text, 'v0.5.0');
  assert.deepEqual(res.worldbookState.scannedBooks, ['broken-book', '沙盘战斗世界书']);
  assert.deepEqual(res.worldbookState.matchedBooks, ['沙盘战斗世界书']);
});

test('ref/repo normalization handles v-prefixed, bare semver, beta tags, branches, and script bundle paths', () => {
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
  assert.deepEqual(candidateCdnRefs(''), []);
  assert.ok(buildCdnCandidateUrls({ targetVersion: 'main' })[0].url.endsWith('@main/dist/tavern.iife.js'));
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

test('DOM: collapsible version card toggles cleanly, inner buttons do not collapse card, and read-only status and script controls work', async () => {
  const doc = makeBubblingDom();
  const storage = makeMemoryStorage();
  let executedBundle = null;

  const host = {
    document: doc,
    localStorage: storage,
    location: { pathname: '/test-version-ui', reload() {} },
    innerWidth: 1280,
    innerHeight: 800,
    confirm: () => true,
    TavernHelper: {
      getGlobalWorldbookNames: async () => ['沙盘战斗世界书'],
      getWorldbook: async () => [{ name: '[沙盘战斗][版本信息] v0.4.0', enabled: true }],
    },
  };

  const mockFetch = async url => {
    if (url.includes('api.github.com')) {
      return { ok: true, json: async () => [{ name: '0.5.7' }, { name: '0.5.8' }] };
    }
    if (url.includes('dist/tavern.iife.js')) {
      return { ok: true, text: async () => 'window.__switchedTo058 = true; /* mock remote bundle payload */' };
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

  // Re-expand and verify the read-only status.
  getCard().querySelector('[data-version-toggle]').click();
  assert.equal(getCard().dataset.collapsed, 'false');

  assert.equal(getCard().querySelector('.fated-version-status').textContent, '世界书过旧');
  const cardBody = getCard().querySelector('.fated-version-card-body');
  assert.equal(cardBody.hidden, false);
  assert.match(cardBody.textContent, /沙盘战斗世界书/);
  assert.equal(getCard().querySelectorAll('.fated-version-section').length, 2);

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
