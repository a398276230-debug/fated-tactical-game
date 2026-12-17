import { createPool, getPool, setPoolInitialShares, syncClusterCount, unitPoolDefinitions, updatePoolCurrent, updatePoolMax } from '../core/vm-pools.js';
import { refreshOutcome } from '../core/combat.js';
import { stanceFor } from '../core/combat_protocol.js';
import { resolveStatusApplication } from '../core/status-application.js';
import { getStatusTemplate } from '../presets/status-defaults.js';

const own = (obj, key) => obj != null && Object.hasOwn(obj, key);
function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => own(b, key) && equal(a[key], b[key]));
}
const esc = key => key.replaceAll('~', '~0').replaceAll('/', '~1');
const decode = path => path.slice(1).split('/').map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
const fields = { hp: ['hp', 'maxHp', 'initialMaxHp'], mp: ['mp', 'maxMp', 'initialMaxMp'], sp: ['sp', 'maxSp', 'initialMaxSp'] };
const scalarKeys = ['current', 'max', 'initialMax'];
function reject(path, reason) {
  throw Object.assign(new Error(`${path}：${reason}`), { path, reason });
}
function fixedShares(pool, total, specified, path) {
  const shares = pool.contributors.map(row => specified.get(row.ownerId)?.value);
  const open = pool.contributors.map((row, index) => ({ row, index })).filter(({ index }) => shares[index] === undefined);
  const rest = total - shares.reduce((sum, value) => sum + (value ?? 0), 0);
  if (rest < 0 || (!open.length && rest !== 0)) reject(path, '资源池初始份额与总额冲突');
  const weight = open.reduce((sum, { row }) => sum + (row.initialMaxBase ?? row.maxBase), 0);
  let left = rest;
  for (const entry of open) {
    const value = weight ? rest * (entry.row.initialMaxBase ?? entry.row.maxBase) / weight : rest / open.length;
    shares[entry.index] = Math.floor(value);
    entry.fraction = value - shares[entry.index];
    left -= shares[entry.index];
  }
  open.sort((a, b) => b.fraction - a.fraction || (a.row.ownerId < b.row.ownerId ? -1 : 1));
  for (let i = 0; i < left; i++) shares[open[i].index]++;
  return shares;
}
function allBindings(state) {
  return [...Object.values(state.units).flatMap(unit => [unit, ...Object.values(unit.statuses ?? {})]),
    ...Object.values(state.items), ...Object.values(state.zones ?? {})];
}
const fullStatus = value => ['id', 'templateId', 'ownerId', 'name', 'remainingTurns', 'durationType', 'stackMode', 'maxStacks', 'stacks'].every(key => own(value, key));

/** Coordinate an already strict-applied candidate, without mutating either input. */
export function reconcileLiveBattlePatch(before, draft, operations) {
  const next = structuredClone(draft);
  const paths = operations.map(op => decode(op.path));
  const written = (...keys) => paths.some(path => path.length <= keys.length && path.every((key, index) => key === keys[index]));
  const direct = (...keys) => paths.some(path => path.length === keys.length && path.every((key, index) => key === keys[index]));
  if (paths.some(([table]) => !table || ['vm', 'rng', 'logs', 'tape', 'order', 'turn', 'telegraphs', 'telegraphsSerial', 'initiativeScores', 'pendingPreempt', 'preemptCheckedRound'].includes(table))) reject('/', '不允许编辑运行时账本');
  if (!equal(before.vm, next.vm) || !equal(before.logs, next.logs) || !equal(before.tape, next.tape) || before.rng !== next.rng) reject('/vm', '运行时记录不可修改');
  const intents = new Map(), removedBindings = new Set();
  const intent = id => {
    if (!intents.has(id)) intents.set(id, { initialShares: new Map() });
    return intents.get(id);
  };
  const numeric = (value, path, kind, min = 0) => {
    if (!Number.isFinite(value) || (kind !== 'custom' && (!Number.isInteger(value) || value > 1e9)) || value < min) reject(path, '资源值超出允许范围');
  };
  const specify = (id, field, value, path) => {
    const pool = next.pools[id];
    if (!pool) reject(path, '资源池绑定缺失');
    numeric(value, path, pool.kind, field === 'max' && pool.kind === 'hp' ? 1 : 0);
    const chosen = intent(id);
    if (chosen[field] && chosen[field].value !== value) reject(path, `与 ${chosen[field].path} 的共享资源写入冲突`);
    chosen[field] = { value, path };
  };
  next.pools ??= {};
  for (const [id, pool] of Object.entries(next.pools)) {
    const old = before.pools?.[id];
    const path = `/pools/${esc(id)}`;
    if (!old || !pool || typeof pool !== 'object' || pool.id !== id || old.kind !== pool.kind || old.reloadable !== pool.reloadable
        || !equal(old.contributors, pool.contributors) || Object.keys(pool).some(key => !own(old, key) && key !== 'initialMax')) reject(path, '不允许重建资源池拓扑');
    for (const field of scalarKeys) if (written('pools', id, field)) specify(id, field, pool[field], `${path}/${field}`);
    next.pools[id] = structuredClone(old);
  }
  for (const id of Object.keys(before.pools ?? {})) if (!next.pools[id]) reject(`/pools/${esc(id)}`, '不可直接移除绑定池');
  for (const [id, unit] of Object.entries(next.units)) {
    const previous = before.units[id];
    const uPath = `/units/${esc(id)}`;
    if (unit.id !== id || previous && ['summoned', 'templateId', 'turnMode', 'turnAnchorId', 'sourceId'].some(key => previous[key] !== unit[key])) reject(uPath, '不能变更单位身份');
    if (!equal(previous?.pools, unit.pools)) reject(`${uPath}/pools`, '不允许改资源池绑定');
    if (next.vm?.pendingAsk && (!previous || ['hp', 'cluster', 'x', 'y', 'altitude', 'team', 'weapon', 'mainHand', 'offHand', 'shield', 'statuses', 'skills'].some(key => !equal(unit[key], previous[key])))) {
      reject(uPath, '挂起处理期间不能改变单位的参与状态');
    }
    if (paths.some(path => ['units', id, 'cluster'].every((key, index) => index >= path.length || path[index] === key))) {
      if (!unit.cluster || typeof unit.cluster !== 'object' || Array.isArray(unit.cluster)) {
        if (previous?.cluster) reject(`${uPath}/cluster`, '不能移除已有集群结构');
      } else {
        const { count, maxCount } = unit.cluster;
        if (!Number.isInteger(maxCount) || maxCount < 2 || maxCount > 1000 || !Number.isInteger(count) || count < 0 || count > maxCount) {
          reject(`${uPath}/cluster`, '非法集群人数范围');
        }
        const hpPool = getPool(next, id, 'hp');
        const prevMaxCount = previous?.cluster?.maxCount ?? maxCount;
        const baseUnitMaxHp = Number.isFinite(unit.cluster.unitMaxHp) && unit.cluster.unitMaxHp > 0 && direct('units', id, 'cluster', 'unitMaxHp')
          ? unit.cluster.unitMaxHp
          : (previous?.cluster?.unitMaxHp ?? ((previous?.maxHp ?? unit.maxHp) / prevMaxCount));
        unit.cluster.unitMaxHp = baseUnitMaxHp;
        if (hpPool) {
          if ((written('units', id, 'cluster', 'maxCount') || direct('units', id, 'cluster')) && !written('units', id, 'maxHp') && !written('pools', hpPool.id, 'max')) {
            specify(hpPool.id, 'max', Math.max(1, Math.round(baseUnitMaxHp * maxCount)), `${uPath}/cluster/maxCount`);
          }
          if ((written('units', id, 'cluster', 'count') || direct('units', id, 'cluster')) && !written('units', id, 'hp') && !written('pools', hpPool.id, 'current')) {
            const oldCount = previous?.cluster?.count ?? maxCount;
            const effMax = intent(hpPool.id).max?.value ?? hpPool.max;
            const effUnitHp = effMax / maxCount;
            let targetHp = hpPool.current;
            if (count === 0) targetHp = 0;
            else if (count > oldCount) targetHp = Math.min(Math.round(count * effUnitHp), Math.max(1, Math.round(hpPool.current + (count - oldCount) * effUnitHp)));
            else targetHp = Math.min(hpPool.current, Math.max(1, Math.floor(count * effUnitHp + 1e-6)));
            specify(hpPool.id, 'current', targetHp, `${uPath}/cluster/count`);
          }
        }
      }
    }
    for (const [kind, [current, maximum, initial]] of Object.entries(fields)) {
      const pool = getPool(next, id, kind);
      if (!pool) continue;
      if (written('units', id, current)) specify(pool.id, 'current', unit[current], `${uPath}/${current}`);
      if (written('units', id, maximum)) specify(pool.id, 'max', unit[maximum], `${uPath}/${maximum}`);
      if (direct('units', id, initial) || own(unit, initial) && written('units', id, initial)) {
        numeric(unit[initial], `${uPath}/${initial}`, kind);
        intent(pool.id).initialShares.set(id, { value: unit[initial], path: `${uPath}/${initial}` });
      }
    }
    if (written('units', id, 'weapon') || written('units', id, 'mainHand')) {
      if (direct('units', id, 'weapon') && direct('units', id, 'mainHand') && unit.weapon !== unit.mainHand) reject(uPath, '主手与 weapon 写入冲突');
      const selected = direct('units', id, 'weapon') && !direct('units', id, 'mainHand') ? unit.weapon : unit.mainHand === undefined ? unit.weapon : unit.mainHand;
      unit.mainHand = unit.weapon = selected ?? null;
    }
    if (previous && ['mainHand', 'weapon', 'offHand', 'shield'].some(key => unit[key] !== previous[key]) && !written('units', id, 'stance')) {
      const template = item => next.equipment[next.items[item]?.templateId];
      unit.stance = stanceFor({ mainHand: template(unit.mainHand ?? unit.weapon), offHand: template(unit.offHand), shield: template(unit.shield) });
    }
    for (const [key, status] of Object.entries(unit.statuses ?? {})) {
      const old = previous?.statuses?.[key];
      if (equal(old, status)) continue;
      const path = `${uPath}/statuses/${esc(key)}`;
      if (!status || typeof status !== 'object' || Array.isArray(status) || !equal(old?.pools, status.pools)) reject(path, '非法状态或资源池绑定');
      const templateId = status.templateId ?? old?.templateId ?? key;
      if (!getStatusTemplate(next, templateId)) reject(path, '未知状态模板');
      if (fullStatus(status)) continue;
      if (own(status, 'stacks') && (!Number.isInteger(status.stacks) || status.stacks < 1) || own(status, 'remainingTurns') && (!Number.isInteger(status.remainingTurns) || status.remainingTurns < 0 || status.remainingTurns > 100)) reject(path, '非法状态层数或持续时间');
      const probe = { ...unit, statuses: { ...unit.statuses } };
      delete probe.statuses[key];
      try {
        const defaults = resolveStatusApplication(next, probe, templateId, status, { strict: true })?.nextStatus;
        if (!defaults) reject(path, '状态简写无法解析');
        const { turns, ...overrides } = status;
        unit.statuses[key] = { ...defaults, id: key, ...overrides, vars: defaults.vars };
      } catch (error) { if (error.path) throw error; reject(path, error.message); }
    }
    for (const [key, status] of Object.entries(previous?.statuses ?? {})) if (!own(unit.statuses, key)) {
      for (const poolId of Object.values(status.pools ?? {})) removedBindings.add(poolId);
    }
    const priorDecl = previous ? unitPoolDefinitions(before, previous) : new Map();
    const finalDecl = unitPoolDefinitions(next, unit);
    for (const [key, def] of finalDecl) {
      const old = priorDecl.get(key);
      if (equal(old?.declarations, def.declarations)) continue;
      const pool = getPool(next, id, key);
      if (pool) specify(pool.id, 'max', def.max, `${uPath}/unitPools/${esc(key)}`);
      else createPool(next, { ownerId: id, key, max: def.max, current: Math.min(def.max, def.current) });
    }
    for (const key of priorDecl.keys()) if (!finalDecl.has(key) && own(unit.pools, key)) {
      removedBindings.add(unit.pools[key]);
      delete unit.pools[key];
    }
  }
  for (const id of Object.keys(before.units)) if (!own(next.units, id)) reject(`/units/${esc(id)}`, '不能从运行战局移除单位');
  for (const table of ['items', 'zones']) {
    for (const [id, owner] of Object.entries(next[table] ?? {})) {
      if (!equal(before[table]?.[id]?.pools, owner.pools)) reject(`/${table}/${esc(id)}/pools`, '不允许改资源池绑定');
    }
    for (const [id, previous] of Object.entries(before[table] ?? {})) if (!own(next[table], id)) {
      for (const poolId of Object.values(previous.pools ?? {})) removedBindings.add(poolId);
    }
  }
  const used = new Set(allBindings(next).flatMap(carrier => Object.values(carrier.pools ?? {})));
  for (const id of removedBindings) if (!used.has(id)) {
    if (intents.has(id)) reject(`/pools/${esc(id)}`, '不能同时改写和解绑资源池');
    delete next.pools[id];
  }
  for (const [id, change] of intents) {
    const old = next.pools[id];
    const max = change.max?.value ?? old.max;
    const cur = change.current?.value ?? Math.min(old.current, max);
    if (cur > max) reject(change.current.path, 'current 大于最终 max');
    if (change.max) updatePoolMax(next, id, 'set_max', max);
    if (change.max || change.current) updatePoolCurrent(next, id, 'set', cur);
    if (change.max || change.initialMax || change.initialShares.size) {
      const initial = change.initialMax?.value ?? (change.max ? max : old.initialMax ?? old.max);
      const path = change.initialMax?.path ?? `/pools/${esc(id)}/initialMax`;
      const shares = old.kind === 'custom' ? [initial] : fixedShares(old, initial, change.initialShares, path);
      setPoolInitialShares(next, id, initial, shares);
    }
  }
  for (const [id, unit] of Object.entries(next.units)) {
    if (!unit.cluster) continue;
    unit.cluster.unitMaxHp = unit.maxHp / unit.cluster.maxCount;
    const countExplicit = written('units', id, 'cluster', 'count') || direct('units', id, 'cluster');
    if (!countExplicit) {
      syncClusterCount(next, unit, 'reinforce');
    } else if (unit.hp <= 0 ? unit.cluster.count !== 0 : (unit.cluster.count < Math.ceil(unit.hp / unit.cluster.unitMaxHp - 1e-9) || unit.hp > unit.cluster.count * unit.cluster.unitMaxHp + 1e-4)) {
      reject(`/units/${esc(id)}/cluster/count`, '集群存活人数与当前生命值冲突');
    }
  }
  for (const unit of Object.values(next.units)) {
    if (before.units[unit.id]?.hp !== 0 || unit.hp <= 0) continue;
    if (next.vm?.pendingAsk) reject(`/units/${esc(unit.id)}/hp`, '挂起处理期间不能恢复单位');
    delete unit.diedAt;
    if (!unit.fled && !unit.corpseConsumed && (!unit.summoned || unit.turnMode === 'independent') && !next.order.includes(unit.id)) next.order.push(unit.id);
  }
  // Outcome logic may append prose; a GM transaction is not a combat action.
  const length = next.logs.length;
  refreshOutcome(next);
  next.logs.length = length;
  return next;
}
