import { readWritebackTarget, writeBattleVariables } from './host.js';
import { sha256Hex } from './crypto.js';

const field = (key, suffix) => `fated-tactical/${key}/mvu-${suffix}`;
const branch = id => id != null && /^\d+$/.test(String(id)) ? Number(id) : NaN;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const missing = { exists: false };
const present = value => ({ exists: true, value });
const segments = path => path.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
function atParts(value, parts) {
  for (const key of parts) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return missing;
    value = value[key];
  }
  return present(value);
}
function at(root, path) {
  if (!path.startsWith('/stat_data/')) throw new Error('战果路径不在 stat_data 内');
  return atParts(root, segments(path));
}
function read(storage, key) { return JSON.parse(storage.getItem(key) || 'null'); }
export async function outcomeDigest(patch) {
  return sha256Hex(JSON.stringify(patch));
}
const counter = /^(.+?[:：]\s*)(\d+)(\s*[/／]\s*(\d+))?$/u;
function project(old, end, latest, path, cap) {
  if (old.exists && end.exists && latest.exists) {
    const a = old.value, b = end.value, c = latest.value;
    if ([a,b,c].every(Number.isFinite)) return { exists: true, value: Math.max(0, Math.min(cap, c + b - a)) };
    const [x,y,z] = [a,b,c].map(v => typeof v === 'string' && counter.exec(v));
    if (x && y && z && x[1] === y[1] && y[1] === z[1]) {
      const max = z[4] ?? y[4];
      const n = Math.min(max == null ? Infinity : +max, Math.max(0, +z[2] + +y[2] - +x[2]));
      return { exists: true, value: `${z[1]}${n}${z[3] ?? (n < +max ? y[3] ?? '' : '')}` };
    }
  }
  if (equal(old, latest)) return end;
  throw new Error(`最新楼层的字段已改变，无法安全合并：${path}`);
}
function difference(path, before, after) {
  return equal(before, after) ? [] : [after.exists ? { op: before.exists ? 'replace' : 'add', path, value: after.value } : { op: 'remove', path }];
}
const bagPath = /^(\/stat_data\/(?:[^/]+|关系列表\/[^/]+)\/背包\/[^/]+)(?:\/(数量|count))?$/u;
const quantity = value => (typeof value === 'number' || (typeof value === 'string' && value.trim())) ? Number(value) : NaN;
function bagQuantity(item, preferredKey) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return {};
  const key = [preferredKey, '数量', 'count'].find(key => key && Object.hasOwn(item, key));
  return { key, count: quantity(item[key]) };
}
function projectBagItem(old, end, baseline, path, countKey, sameFloor) {
  const oldCount = countKey ? quantity(atParts(old.value, [countKey]).value) : bagQuantity(old.value).count;
  const nextCount = end.exists ? end.value : 0;
  const latest = bagQuantity(baseline.value, countKey);
  const fail = () => { throw new Error(`最新楼层的字段已改变，无法安全合并：${path}`); };
  if (![oldCount, nextCount].every(n => Number.isFinite(n) && n >= 0)) fail();
  if (sameFloor) {
    const before = countKey ? atParts(old.value, [countKey]) : old;
    const current = countKey ? atParts(baseline.value, [countKey]) : baseline;
    if (!equal(before, current)) throw new Error(`战斗楼层与开场基线不符：${path}`);
  }
  // An item removed in later narrative is never recreated by settlement.
  if (!baseline.exists) return missing;
  if (!Number.isFinite(latest.count) || latest.count < 0) fail();
  const remaining = Math.max(0, Math.round(latest.count + nextCount - oldCount));
  return remaining > 0 ? present({ ...baseline.value, [latest.key]: remaining }) : missing;
}
function setRelative(item, parts, entry) {
  if (!item.exists && !entry.exists) return;
  const key = parts.at(-1), parent = atParts(item.value, parts.slice(0, -1)).value;
  if (!parent || typeof parent !== 'object' || parts.some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) {
    throw new Error('背包物品子路径不可写');
  }
  if (entry.exists) parent[key] = entry.value;
  else if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
}
function projectField(old, end, baseline, path, sameFloor, cap = Infinity) {
  if (!end) return baseline;
  if (!sameFloor) return project(old, end, baseline, path, cap);
  if (!equal(old, baseline)) throw new Error(`战斗楼层与开场基线不符：${path}`);
  return end;
}
const active = new Map();
async function exclusive(key, callback) {
  if (active.has(key)) throw new Error('本场 MVU 同步正在进行');
  active.set(key, true);
  try { return await (globalThis.navigator?.locks ? navigator.locks.request(`fated-mvu:${key}`, callback) : callback()); }
  finally { active.delete(key); }
}
export function writebackReceipt(storage, key) { return read(storage, field(key, 'writeback-receipt')); }
export function rollbackBattleOutcome({ storage, host, key, lastMessageId, assertContext = () => {} }) {
  return exclusive(key, async () => {
    const journalKey = field(key, 'pre-writeback'), journal = read(storage, journalKey);
    if (!journal || Number(lastMessageId) > journal.targetMessageId) return false;
    const { statData, swipeId } = await readWritebackTarget(host, journal.targetMessageId);
    if (branch(swipeId) !== branch(journal.targetSwipeId)) throw new Error('SWIPE_MISMATCH：无法回滚其他 Swipe');
    const root = { stat_data: statData }, patch = [];
    for (const [path, baseline] of Object.entries(journal.baselineValues)) {
      const now = at(root, path);
      if (!equal(now, baseline) && !equal(now, journal.finalValues[path])) throw new Error(`写回后变量已被修改，未回滚：${path}`);
      patch.push(...difference(path, now, baseline));
    }
    assertContext();
    if (patch.length) await guardedWrite(host, journal, patch, statData);
    storage.removeItem(field(key, 'writeback-receipt')); storage.removeItem(journalKey);
    return true;
  });
}
async function guardedWrite(host, target, patch, expectedStatData) {
  const result = await writeBattleVariables(host, { messageId: target.targetMessageId, expectedSwipeId: target.targetSwipeId, patch, expectedStatData });
  if (!result?.ok) throw new Error(`${result?.code ?? 'MVU_WRITE_FAILED'}：${result?.message ?? '未写入'}`);
}
export function writeBattleOutcome({ storage, host, key, battleId, opening, patch, source, targetMessageId, targetSwipeId, force = false, assertContext = () => {} }) {
  return exclusive(key, async () => {
    const origin = await readWritebackTarget(host, Number(source.messageId));
    if (branch(origin.swipeId) !== branch(source.swipeId)) throw new Error('SWIPE_MISMATCH：触发战斗的楼层已切换 Swipe');
    const sameFloor = Number(source.messageId) === targetMessageId;
    const target = sameFloor ? origin : await readWritebackTarget(host, targetMessageId);
    if (branch(target.swipeId) !== branch(targetSwipeId)) throw new Error('SWIPE_MISMATCH：目标楼层已切换 Swipe');
    const digest = await outcomeDigest(patch), receipt = writebackReceipt(storage, key);
    const journalKey = field(key, 'pre-writeback');
    const prior = read(storage, journalKey);
    if (prior && (prior.targetMessageId !== targetMessageId || String(prior.targetSwipeId) !== String(targetSwipeId))) throw new Error('本场已绑定其他写回楼层或 Swipe，请先回滚');
    if (!force && receipt?.outcomeDigest === digest && prior && receipt.targetMessageId === targetMessageId && String(receipt.targetSwipeId) === String(targetSwipeId)) return receipt;
    const journal = { targetMessageId, targetSwipeId, baselineValues: {}, finalValues: {}, outcomeDigest: digest };
    const root = { stat_data: target.statData }, initial = { stat_data: opening };
    const desired = new Map(patch.map(op => [op.path, op.op === 'remove' ? missing : present(op.value)]));
    const paths = new Set([...Object.keys(prior?.baselineValues ?? {}), ...desired.keys()]);
    for (const [path, baseline] of Object.entries(prior?.baselineValues ?? {})) {
      const now = at(root, path);
      if (prior.finalValues[path] && !equal(now, prior.finalValues[path]) && !equal(now, baseline)) throw new Error(`战果写回后字段已被修改：${path}`);
    }
    const applied = [];
    const settle = (path, now, baseline, final) => {
      journal.baselineValues[path] = baseline;
      journal.finalValues[path] = final;
      applied.push(...difference(path, now, final));
    };
    // Always journal quantity changes at the item path. Later outcomes can switch
    // between a count update and removal without overlapping journal entries.
    const itemPaths = new Set();
    for (const path of paths) {
      const match = bagPath.exec(path);
      if (match && (match[2] || !desired.get(path)?.exists)) itemPaths.add(match[1]);
    }
    for (const path of itemPaths) {
      const now = at(root, path), old = at(initial, path);
      const baseline = structuredClone(prior?.baselineValues[path] ?? now);
      const children = [...paths].filter(child => child.startsWith(`${path}/`));
      // Upgrade older journals that only captured a quantity or tag leaf.
      for (const child of children) {
        const entry = prior?.baselineValues[child];
        if (entry) setRelative(baseline, segments(child.slice(path.length)), entry);
        paths.delete(child);
      }
      paths.delete(path);
      const end = desired.get(path);
      const countPath = children.find(child => bagPath.test(child) && desired.has(child));
      const final = end?.exists === false ? projectBagItem(old, end, baseline, path, undefined, sameFloor)
        : countPath ? projectBagItem(old, desired.get(countPath), baseline, countPath, bagPath.exec(countPath)[2], sameFloor)
          : projectField(old, end, baseline, path, sameFloor);
      const record = structuredClone(final);
      if (record.exists) for (const child of children) {
        const update = desired.get(child);
        if (!update || bagPath.test(child)) continue;
        const parts = segments(child.slice(path.length));
        const entry = projectField(atParts(old.value, parts), update, atParts(baseline.value, parts), child, sameFloor);
        setRelative(record, parts, entry);
      }
      settle(path, now, baseline, record);
    }
    for (const path of paths) {
      const now = at(root, path), old = at(initial, path);
      const baseline = prior?.baselineValues[path] ?? now;
      const max = path.endsWith('/当前') ? at(root, path.slice(0, -2) + '上限').value : null;
      const cap = typeof max === 'number' ? max : Number.isFinite(max?._基础) ? max._基础 + (Number(max.额外 ?? max._额外) || 0) : Infinity;
      settle(path, now, baseline, projectField(old, desired.get(path), baseline, path, sameFloor, cap));
    }
    assertContext();
    journal.appliedPatch = applied;
    storage.setItem(journalKey, JSON.stringify(journal)); // Persist recovery data before touching the host.
    if (applied.length) {
      try { await guardedWrite(host, journal, applied, target.statData); }
      catch (error) {
        // Leave recovery information if a host failed after mutating variables.
        const check = await readWritebackTarget(host, targetMessageId).catch(() => null);
        if (check && equal(check.statData, target.statData)) {
          if (prior) storage.setItem(journalKey, JSON.stringify(prior)); else storage.removeItem(journalKey);
        }
        throw error;
      }
    }
    const next = { battleKey: key, battleId, outcomeDigest: digest, targetMessageId, targetSwipeId, writtenAt: Date.now() };
    storage.setItem(field(key, 'writeback-receipt'), JSON.stringify(next));
    return next;
  });
}
