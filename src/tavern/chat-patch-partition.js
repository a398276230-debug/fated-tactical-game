import { normalizePath, own } from './mvu-utils.js';

export const encodePointer = keys => `/${keys.map(key => key.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
const resource = new Map([['hp', 'hp'], ['maxHp', 'hp'], ['initialMaxHp', 'hp'], ['mp', 'mp'], ['maxMp', 'mp'], ['initialMaxMp', 'mp'], ['sp', 'sp'], ['maxSp', 'sp'], ['initialMaxSp', 'sp']]);
const poolFields = new Set(['current', 'max', 'initialMax']);

export function chatEntryRoot(path, state) {
  const [table, id, field] = normalizePath(path);
  if (table === 'pools') return encodePointer([table, id]);
  if (table !== 'units' || !own(state.units, id) || !field) return encodePointer(id === undefined ? [table] : [table, id]);
  const kind = resource.get(field);
  if (kind) return state.units[id].pools?.[kind] ? encodePointer(['pools', state.units[id].pools[kind]]) : encodePointer([table, id, kind]);
  if (['mainHand', 'weapon', 'offHand', 'shield', 'stance', 'greatswordMode'].includes(field)) return encodePointer([table, id, 'mainHand']);
  if (['x', 'y', 'altitude'].includes(field)) return encodePointer([table, id, 'position']);
  return encodePointer([table, id, field]);
}

const tableByField = {
  skills: 'skills', skillId: 'skills', equipment: 'equipment', items: 'items', itemId: 'items', statusId: 'statusTemplates',
  mainHand: 'items', offHand: 'items', shield: 'items', weapon: 'items', gear: 'items', bagWeapons: 'items',
  ownerId: 'units', sourceId: 'units', boundTo: 'units', turnAnchorId: 'units', durationAnchorId: 'units',
  damageType: 'customElements', dipType: 'customElements',
};
function references(operation) {
  const refs = new Set();
  const [table, id, ...tail] = normalizePath(operation.path);
  const pathField = tail.findLast(key => !/^\d+$|^-$/u.test(key));
  const add = (table, id) => { if (table && typeof id === 'string') refs.add(encodePointer([table, id])); };
  function visit(value, field, kind) {
    if (typeof value === 'string') {
      const slot = kind === 'summonTemplates' && ['mainHand', 'offHand', 'shield', 'gear'].includes(field) ? 'equipment' : undefined;
      add(slot ?? (field === 'templateId' ? { items: 'equipment', units: 'summonTemplates', statuses: 'statusTemplates' }[kind] : tableByField[field]), value);
    } else if (Array.isArray(value)) value.forEach(item => visit(item, field, kind));
    else if (value && typeof value === 'object') {
      if (value.op === 'spawn' && value.entityKind === 'unit') add('summonTemplates', value.spec?.templateId);
      for (const [key, item] of Object.entries(value)) {
        if (key === 'statuses' && item && typeof item === 'object') {
          for (const [statusId, status] of Object.entries(item)) { add('statusTemplates', status?.templateId ?? statusId); visit(status, null, 'statuses'); }
        } else if (key === 'pools' && (kind === 'units' || kind === 'items' || kind === 'statuses' || kind === 'zones')) {
          for (const pool of Object.values(item ?? {})) add('pools', pool);
        } else visit(item, key, kind);
      }
    }
  }
  if (table === 'units' && tail[0] === 'statuses' && tail[1] && operation.op !== 'remove') add('statusTemplates', operation.value?.templateId ?? tail[1]);
  if (operation.op !== 'remove') visit(operation.value, pathField, table === 'units' && tail[0] === 'statuses' ? 'statuses' : table);
  if (id) refs.delete(encodePointer([table, id]));
  return refs;
}

function components(units) {
  const byEntity = new Map(), byRef = new Map();
  for (const unit of units) {
    for (const op of unit.ops) {
      const [table, id] = normalizePath(op.path);
      if (id !== undefined) {
        const key = encodePointer([table, id]);
        if (!byEntity.has(key)) byEntity.set(key, new Set());
        byEntity.get(key).add(unit);
      }
      for (const ref of references(op)) {
        if (!byRef.has(ref)) byRef.set(ref, new Set());
        byRef.get(ref).add(unit);
      }
    }
  }
  const adjacent = new Map(units.map(unit => [unit, new Set()]));
  for (const [ref, sources] of byRef) for (const target of byEntity.get(ref) ?? []) for (const source of sources) if (source !== target) {
    adjacent.get(source).add(target); adjacent.get(target).add(source);
  }
  const seen = new Set(), result = [];
  for (const first of units) {
    if (seen.has(first)) continue;
    const group = [], pending = [first]; seen.add(first);
    while (pending.length) {
      const unit = pending.pop(); group.push(unit);
      for (const next of adjacent.get(unit)) if (!seen.has(next)) { seen.add(next); pending.push(next); }
    }
    result.push(group);
  }
  return result;
}

function orderedOperations(base, units) {
  const explicitTable = unit => unit.key === '/customElements' ? -2 : 0;
  const declaration = unit => unit.ops.some(({ op, path }) => {
    const [table, id, ...tail] = normalizePath(path);
    return op === 'add' && id && !tail.length && !own(base[table], id) && ['customElements', 'equipment', 'skills', 'statusTemplates', 'summonTemplates'].includes(table);
  }) ? -1 : explicitTable(unit);
  const rows = units.flatMap(unit => unit.ops.map((op, i) => ({ op, index: unit.indexes[i] ?? unit.indexes[0], priority: declaration(unit) })));
  return rows.sort((a, b) => a.priority - b.priority || a.index - b.index).map(row => row.op);
}

export const patchIssue = (unit, error) => ({ ...unit, path: error.path ?? unit.ops[0]?.path ?? '', reason: error.reason ?? error.message });
export function partitionChatPatch(base, units, trial) {
  const sorted = rows => [...rows].sort((a, b) => a.indexes[0] - b.indexes[0]);
  const run = (state, rows) => trial(structuredClone(state), orderedOperations(state, rows));
  const accepted = [], rejected = [];
  const apply = (state, rows) => {
    const result = run(state, rows);
    if (JSON.stringify(result) === JSON.stringify(state)) {
      for (const row of rows) rejected.push(patchIssue(row, new Error('no-op：没有实际变更')));
    } else accepted.push(...rows);
    return result;
  };
  if (!units.length) return { state: structuredClone(base), accepted, rejected };
  let state = structuredClone(base), pending = sorted(units);
  // Fast path still classifies standalone no-ops; otherwise a mixed patch would issue a receipt for a false success.
  try {
    const final = run(base, pending);
    const inert = pending.filter(unit => {
      try { return JSON.stringify(run(base, [unit])) === JSON.stringify(base); } catch { return false; }
    });
    if (!inert.length) return JSON.stringify(final) === JSON.stringify(base)
      ? { state: final, accepted: [], rejected: pending.map(unit => patchIssue(unit, new Error('no-op：没有实际变更'))) }
      : { state: final, accepted: pending, rejected: [] };
    const effective = pending.filter(unit => !inert.includes(unit));
    const without = run(base, effective);
    if (JSON.stringify(without) === JSON.stringify(final)) return { state: without, accepted: effective,
      rejected: inert.map(unit => patchIssue(unit, new Error('no-op：没有实际变更'))) };
  } catch { /* isolate failures below */ }
  const failures = new Map();
  while (pending.length) {
    let progressed = false;
    for (const group of [pending.map(unit => [unit]), components(pending).filter(component => component.length > 1)]) {
      for (const candidate of group) {
        const rows = candidate.filter(unit => pending.includes(unit));
        if (!rows.length) continue;
        try {
          state = apply(state, rows);
          pending = pending.filter(unit => !rows.includes(unit));
          progressed = true;
        } catch (error) {
          if (rows.length === 1) failures.set(rows[0], error);
        }
      }
      if (progressed) break;
    }
    if (!progressed) break;
  }
  return { state, accepted: sorted(accepted), rejected: sorted([...rejected,
    ...pending.map(row => patchIssue(row, failures.get(row) ?? new Error('依赖项无法应用')))]) };
}

export function openingEligibility(unit, state) {
  for (const op of unit.ops) {
    const [table, id, field] = normalizePath(op.path);
    if (table === 'pools' || table === 'interactives' && (field === 'spent' || op.value?.spent === true)) return '运行中资源或已消耗互动';
    if (table === 'units') {
      if (state.units[id]?.summoned || op.value?.summoned) return '战中召唤物';
      if (!field && own(state.units, id)) return '完整现有单位包含即时字段';
      if (field && (['hp', 'mp', 'sp', 'statuses', 'x', 'y', 'altitude', 'ap', 'used', 'pools', 'fled', 'diedAt', 'corpseConsumed', 'reactionAvailable'].includes(field))) return '即时单位字段';
    }
  }
  return null;
}

export function patchUnitOperations(base, units) { return orderedOperations(base, units); }
export function isPoolScalar(field) { return poolFields.has(field); }
