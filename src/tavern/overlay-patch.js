import { normalizationPath } from './normalization-batches.js';
import { validateState } from '../api/validation.js';
import { syncEquipmentEffects } from '../core/combat.js';
import { reconcileLiveBattlePatch } from './live-battle-patch.js';
import { chatEntryRoot, encodePointer, isPoolScalar, openingEligibility, partitionChatPatch, patchUnitOperations } from './chat-patch-partition.js';
import { auditQualityBudget } from '../core/quality-gates.js';
import { normalizationTransactions } from './normalization-replay.js';
import { parseAIResponse } from './overlay-ai.js';
import { applyJsonPatch, deepClone as clone, deepMerge, isObject, normalizePath, own, safeProperty } from './mvu-utils.js';

export function parseJSONPatch(value) {
  const parsed = parseAIResponse(value).data;
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.patch)) return parsed.patch;
  if (Array.isArray(parsed?.patches)) return parsed.patches;
  if (Array.isArray(parsed?.jsonPatch)) return parsed.jsonPatch;
  if (Array.isArray(parsed?.battle_patch)) return parsed.battle_patch;
  if (Array.isArray(parsed?.unit_patch)) return parsed.unit_patch;
  if (Array.isArray(parsed?.battlePatch)) return parsed.battlePatch;
  if (Array.isArray(parsed?.unitPatch)) return parsed.unitPatch;
  return null;
}

export function fingerprintAt(state, path) {
  const keys = normalizePath(path);
  if (!keys.length) return undefined;
  let value = state;
  for (const key of keys) {
    if (value == null || !own(value, key)) return undefined;
    value = value[key];
  }
  return JSON.stringify(value);
}

export { deepMerge, applyPatch };
export function partitionNormalizationPatch({ liveState, baselineState, existingOps = [], rawPatch = [], sentWarnings = [], conflictingDefinitions = [], validate = () => {}, apply = applyPatch, normalize = state => state, allowedUnitIds, expand = operation => [operation] }) {
  const candidates = [], rejected = [], qualityNotices = [];
  const patchList = Array.isArray(rawPatch) ? rawPatch : [];
  const definitionRoot = path => /^\/(?:equipment|skills|statusTemplates|summonTemplates|customElements)\/[^/]+$/.test(path);
  const valueAt = (state, path) => normalizePath(path).reduce((value, key) => value != null && own(value, key) ? value[key] : undefined, state);
  const replaceCounts = new Map();
  for (const operation of patchList) {
    if (operation?.op === 'replace' && typeof operation.path === 'string') {
      replaceCounts.set(operation.path, (replaceCounts.get(operation.path) ?? 0) + 1);
    }
  }
  const preservesArray = (before, after) => {
    if (!Array.isArray(after)) return false;
    let index = 0;
    for (const item of after) if (index < before.length && JSON.stringify(item) === JSON.stringify(before[index])) index++;
    return index === before.length;
  };
  const guardedApply = (initial, operations) => {
    let state = clone(initial);
    for (const operation of operations) {
      const { op, path, value } = operation;
      const current = valueAt(state, path);
      if (definitionRoot(path) && current !== undefined) throw new Error('禁止覆盖或移除已存在的标准化定义根');
      if (op === 'replace' && (Array.isArray(current) || Array.isArray(value)) && (replaceCounts.get(path) ?? 0) > 1) {
        throw new Error('同批禁止重复 replace 同一数组根路径');
      }
      const parent = valueAt(state, path.slice(0, path.lastIndexOf('/')));
      if (Array.isArray(current) && (op !== 'add' || !Array.isArray(parent)) && !preservesArray(current, value)) {
        throw new Error('数组整块写入必须按序保留全部已有元素');
      }
      state = apply(state, [operation], true);
    }
    return state;
  };
  for (const [index, operation] of patchList.entries()) {
    const unitId = typeof operation?.path === 'string' ? operation.path.match(/^\/units\/([^/]+)/)?.[1] : undefined;
    const itemRoot = typeof operation?.path === 'string' ? operation.path.match(/^\/items\/([^/]+)$/)?.[1] : undefined;
    const writesPoolBindings = itemRoot && operation?.op !== 'remove' &&
      (own(operation?.value ?? {}, 'pools') || Boolean(liveState?.items?.[itemRoot]?.pools) || Boolean(baselineState?.items?.[itemRoot]?.pools));
    const current = typeof operation?.path === 'string' ? valueAt(liveState, operation.path) : undefined;
    const existingDefinitionOverwrite = typeof operation?.path === 'string' && definitionRoot(operation.path) && current !== undefined;
    const customElementWrite = typeof operation?.path === 'string' && operation.path.startsWith('/customElements/');
    const freshCustomElementAdd = customElementWrite && /^\/customElements\/[^/]+$/.test(operation.path) && operation.op === 'add' && current === undefined;
    const duplicateArrayReplace = operation?.op === 'replace' && (Array.isArray(current) || Array.isArray(operation.value)) && (replaceCounts.get(operation.path) ?? 0) > 1;
    if (writesPoolBindings || !['add', 'replace', 'remove'].includes(operation?.op) || typeof operation.path !== 'string' ||
        !normalizationPath.test(operation.path) || (operation.op !== 'remove' && !own(operation, 'value')) ||
        (unitId && allowedUnitIds && !allowedUnitIds.includes(unitId)) || existingDefinitionOverwrite ||
        (customElementWrite && !freshCustomElementAdd) || duplicateArrayReplace) {
      const reason = existingDefinitionOverwrite ? '禁止覆盖已存在的标准化定义根'
        : customElementWrite && !freshCustomElementAdd ? 'customElements 仅允许对不存在 ID 执行精确 add'
        : duplicateArrayReplace ? '同批禁止重复 replace 同一数组根路径'
        : '路径或操作不在允许白名单内';
      rejected.push({ index, op: operation, path: typeof operation?.path === 'string' ? operation.path : '', reason });
    } else {
      const zoneId = operation.path.match(/^\/zones\/([^/]+)\//)?.[1];
      if (zoneId && !Object.hasOwn(liveState?.zones ?? {}, zoneId)) {
        rejected.push({ index, op: operation, path: operation.path, reason: '目标战场区域不存在（标准化禁止凭空新建静态 /zones/<id>）' });
      } else candidates.push({ index, op: operation, lastError: '' });
    }
  }
  // Only move creations of absent parents ahead of children; never reorder
  // replacements or array operations relative to each other.
  const declarations = candidates.filter(({ op }) => op.op === 'add' && /^\/(?:customElements|skills|statusTemplates|summonTemplates)\/[^/]+$/.test(op.path) && fingerprintAt(liveState, op.path) === undefined);
  const roots = new Set(), conflicted = new Set(conflictingDefinitions);
  for (const item of declarations) {
    if (roots.has(item.op.path)) {
      if (JSON.stringify(declarations.find(other => other.op.path === item.op.path).op.value) !== JSON.stringify(item.op.value)) conflicted.add(item.op.path);
      rejected.push({ ...item, path: item.op.path, reason: '同批重复创建模板' });
      candidates.splice(candidates.indexOf(item), 1);
    } else roots.add(item.op.path);
  }
  if (conflicted.size) {
    const markers = [...conflicted].map(path => ({ path }));
    const groups = normalizationTransactions({ patch: [...markers, ...candidates.map(i => i.op)], solved: [], verified: [], records: {}, before: liveState, fingerprint: fingerprintAt });
    const blocked = new Set(groups.filter(group => group.patch.some(op => markers.includes(op))).flatMap(group => group.patch));
    for (const item of candidates.slice()) if (blocked.has(item.op)) {
      rejected.push({ index: item.index, op: item.op, path: item.op.path, reason: '补丁依赖存在冲突的模板定义' });
      candidates.splice(candidates.indexOf(item), 1);
    }
  }
  const first = new Set(declarations);
  const declarationRank = item => first.has(item) ? Number(!item.op.path.startsWith('/customElements/')) : 2;
  candidates.sort((a, b) => declarationRank(a) - declarationRank(b));
  const strip = item => { const { resolves, ...operation } = item.op; return operation; };
  const trial = (live, base, items) => {
    const operations = items.flatMap(item => expand(strip(item)));
    const audit = auditQualityBudget(operations, base, sentWarnings);
    if (audit.violations.length) throw new Error(`品质数值超限：${audit.violations.map(item => `${item.path}=${item.actual}`).join('、')}`);
    const nextLive = guardedApply(live, operations);
    const nextBase = guardedApply(base, operations);
    for (const state of [nextLive, nextBase]) { normalize(state); validate(state); }
    return { nextLive, nextBase, auditNotices: audit.notices };
  };
  let workLive = clone(liveState), workBase = apply(clone(baselineState), existingOps, true);
  try {
    const { nextLive, nextBase, auditNotices } = trial(workLive, workBase, candidates);
    qualityNotices.push(...auditNotices);
    return { accepted: candidates, rejected, workLive: nextLive, workBase: nextBase, qualityNotices };
  } catch (_) { /* isolate invalid operations below */ }
  const accepted = [], remaining = candidates.slice();
  while (remaining.length) {
    let progressed = false; const next = [];
    for (const item of remaining) {
      try {
        const result = trial(workLive, workBase, [item]);
        workLive = result.nextLive; workBase = result.nextBase; accepted.push(item); qualityNotices.push(...result.auditNotices); progressed = true;
      } catch (error) { item.lastError = error?.message || '补丁校验失败'; next.push(item); }
    }
    if (!progressed) {
      // Mutually referencing templates can only validate together. Retry each
      // dependency group atomically, isolated from unrelated malformed DSL.
      const groups = normalizationTransactions({ patch: next.map(item => item.op), solved: [], verified: [], records: {}, before: workBase, fingerprint: fingerprintAt });
      for (const group of groups) {
        const items = next.filter(item => group.patch.includes(item.op));
        if (items.length > 1) try {
          const result = trial(workLive, workBase, items);
          workLive = result.nextLive; workBase = result.nextBase; accepted.push(...items); qualityNotices.push(...result.auditNotices); continue;
        } catch { /* report the individual validation errors */ }
        rejected.push(...items.map(item => ({ index: item.index, op: item.op, path: item.op.path, reason: item.lastError })));
      }
      break;
    }
    remaining.splice(0, remaining.length, ...next);
  }
  return { accepted, rejected, workLive, workBase, qualityNotices };
}
export function formatRejectedItem(item, state = {}) {
  const [, table, id] = String(item.path || '').split('/');
  const entity = item.op?.value?.name || state?.[table]?.[id]?.name || id || '未知条目';
  return `[未应用] ${table === 'skills' ? '技能' : table === 'equipment' ? '装备' : table === 'zones' ? '战场效果' : '条目'}「${entity}」(${item.path || '无路径'})：${item.reason || '补丁校验失败'}`;
}
export { normalizationPath };
function patchValue(value, table) {
  if (!Array.isArray(value)) return value;
  return Object.fromEntries(value.filter(item => item && (item.id || item.name)).map((item, index) => {
    const normalized = clone(item);
    if (table === 'covers' || table === 'interactives' || table === 'zones') {
      const xyz = normalized.xyz;
      if (Array.isArray(xyz)) { normalized.x = Number(xyz[0] ?? 0); normalized.y = Number(xyz[1] ?? 0); delete normalized.xyz; }
    }
    if (table === 'covers') {
      normalized.name ??= `掩体${index + 1}`; normalized.material ??= '未知材料'; normalized.maxHp ??= normalized.hp ?? 1; normalized.hp ??= normalized.maxHp; normalized.cover ??= normalized.shielding ?? 2;
      for (const key of Object.keys(normalized)) if (!['id','name','x','y','material','hp','maxHp','cover'].includes(key)) delete normalized[key];
    }
    if (table === 'interactives') { normalized.name ??= '互动点'; normalized.kind ??= 'barrel'; normalized.spent ??= false; for (const key of Object.keys(normalized)) if (!['id','name','x','y','kind','spent'].includes(key)) delete normalized[key]; }
    const key = String(normalized.id || normalized.name || index);
    return [key, normalized];
  }));
}
function normalizeSemanticPatch(patch) {
  if (!isObject(patch)) return patch;
  const result = clone(patch);
  for (const key of ['units', 'covers', 'interactives', 'zones', 'items', 'equipment', 'skills', 'summonTemplates', 'customElements']) if (Array.isArray(result[key])) result[key] = patchValue(result[key], key);
  if (isObject(result.unit_patch)) {
    const unitPatch = result.unit_patch;
    const id = unitPatch.unitId || unitPatch.id;
    if (id && isObject(unitPatch.patch)) result.units = { [id]: unitPatch.patch };
  }
  return result;
}
function applyPatch(target, patch, strict = false) {
  // AI assistants can also return a semantic battle_patch/unit_patch object.
  if (isObject(patch) && !Array.isArray(patch.patch) && !Array.isArray(patch.jsonPatch)) {
    return deepMerge(target, normalizeSemanticPatch(patch.battle_patch || patch));
  }
  let list = Array.isArray(patch) ? patch : patch?.patch || patch?.jsonPatch;
  if (!Array.isArray(list)) list = [];
  if (!own(target, 'customElements')) {
    const index = list.findIndex(op => typeof op?.path === 'string' && /^\/customElements(?:\/|$)/.test(op.path));
    const first = list[index];
    if (first?.op === 'add' && /^\/customElements\/[^/]+$/.test(first.path)) {
      list = [...list.slice(0, index), { op: 'add', path: '/customElements', value: {} }, ...list.slice(index)];
    }
  }
  const result = applyJsonPatch(target, list, { strict });
  if (isObject(result.customElements) && !Object.keys(result.customElements).length) delete result.customElements;
  return result;
}

const chatTables = ['units', 'skills', 'equipment', 'items', 'statusTemplates', 'summonTemplates', 'customElements', 'covers', 'interactives', 'zones', 'pools'];

export function normalizeChatOperations(state, payload) {
  const groups = new Map(), rejected = [];
  let index = 0;
  const invalid = (i, item, path, reason) => rejected.push({ key: `invalid:${i}`, indexes: [i], ops: [clone(item)], path, reason });
  const admit = (operation, i = index++) => {
    const path = operation?.path ?? '';
    const keys = normalizePath(path);
    const [table, , field] = keys;
    const init = path === '/customElements' && operation?.op === 'add' && !own(state, 'customElements')
      && isObject(operation.value) && !Object.keys(operation.value).length;
    const safeTree = value => !value || typeof value !== 'object' || Object.keys(value).every(key => safeProperty(key) && safeTree(value[key]));
    const scalarPool = table !== 'pools' || keys.length === 3 && isPoolScalar(field);
    if (!operation || !['add', 'replace', 'remove'].includes(operation.op) || operation.op !== 'remove' && !own(operation, 'value')
      || !keys.every(key => key && safeProperty(key)) || /~(?![01])/u.test(path) || !chatTables.includes(table)
      || !(keys.length >= 2 || init) || !scalarPool || !safeTree(operation.value)) {
      invalid(i, operation, path, '非法或未授权的补丁操作'); return;
    }
    const key = init ? '/customElements' : chatEntryRoot(path, state);
    if (!groups.has(key)) groups.set(key, { key, indexes: [], ops: [] });
    groups.get(key).indexes.push(i);
    groups.get(key).ops.push(clone(operation));
  };
  const semanticLeaves = (keys, base, extra) => {
    if (isObject(base) && isObject(extra)) {
      for (const [key, next] of Object.entries(extra)) semanticLeaves([...keys, key], own(base, key) ? base[key] : undefined, next);
    } else admit({ op: base === undefined ? 'add' : 'replace', path: encodePointer(keys), value: extra });
  };
  const tableEntries = (table, entries) => {
    if (!Array.isArray(entries) && !isObject(entries)) { invalid(index++, entries, `/${table}`, '表编辑必须为记录或带 ID 的数组'); return; }
    const idCounts = new Map();
    if (Array.isArray(entries)) for (const row of entries) if (row?.id) idCounts.set(row.id, (idCounts.get(row.id) ?? 0) + 1);
    const rows = Array.isArray(entries) ? entries.map(row => [row?.id, row]) : Object.entries(entries);
    for (const [id, record] of rows) {
      if (typeof id !== 'string' || !id || !safeProperty(id) || (idCounts.get(id) ?? 0) > 1) {
        invalid(index++, record, `/${table}`, '实体 ID 缺失或重复'); continue;
      }
      const value = Array.isArray(entries) ? patchValue([record], table)[id] : record;
      semanticLeaves([table, id], own(state[table], id) ? state[table][id] : undefined, value);
    }
  };
  const envelope = value => {
    if (Array.isArray(value)) { value.forEach(op => admit(op)); return; }
    if (value?.op) { admit(value); return; }
    if (!isObject(value)) { invalid(index++, value, '', '未识别的聊天补丁'); return; }
    let recognized = false;
    for (const [key, member] of Object.entries(value)) {
      if (chatTables.includes(key)) { recognized = true; tableEntries(key, member); }
      else if (['patch', 'patches', 'jsonPatch', 'battle_patch'].includes(key)) { recognized = true; envelope(member); }
      else if (key === 'unit_patch') {
        recognized = true;
        if (Array.isArray(member)) envelope(member);
        else {
          const id = member?.unitId ?? member?.id;
          if (!own(state.units, id) || !isObject(member.patch)) invalid(index++, member, '/units', '单位补丁目标无效');
          else semanticLeaves(['units', id], state.units[id], member.patch);
        }
      }
    }
    if (!recognized) {
      try { chatPatch(state, value).forEach(op => admit(op)); }
      catch (error) { invalid(index++, value, '', error.message); }
    }
  };
  envelope(payload);
  return { units: [...groups.values()], rejected };
}

export function trialChatPatch(base, operations, validate = validateState) {
  const draft = applyPatch(base, operations, true);
  const next = reconcileLiveBattlePatch(base, draft, operations);
  syncEquipmentEffects(next);
  validate(next);
  return next;
}

export function prepareChatPatch(current, opening, payload, validate = validateState) {
  const trial = (base, ops) => trialChatPatch(base, ops, validate);
  const parsed = normalizeChatOperations(current, payload);
  const live = partitionChatPatch(current, parsed.units, trial);
  const eligibilities = new Map(live.accepted.map(unit => [unit.key, openingEligibility(unit, current)]));
  const permanent = partitionChatPatch(opening, live.accepted.filter(unit => !eligibilities.get(unit.key)), trial);
  const keys = new Set(permanent.accepted.map(unit => unit.key));
  return {
    live: live.state, opening: permanent.state,
    openingPatch: patchUnitOperations(opening, permanent.accepted),
    liveOnlyPatch: patchUnitOperations(current, live.accepted.filter(unit => !keys.has(unit.key))),
    report: {
      acceptedLive: live.accepted.map(({ key, indexes, ops }) => ({ key, indexes, paths: ops.map(op => op.path) })),
      acceptedOpening: [...keys],
      liveOnly: live.accepted.filter(unit => !keys.has(unit.key)).map(({ key }) => ({ key,
        reason: eligibilities.get(key) ?? permanent.rejected.find(row => row.key === key)?.reason ?? '开场依赖无法应用' })),
      rejected: [...parsed.rejected, ...live.rejected].sort((a, b) => a.indexes[0] - b.indexes[0]),
      undone: false,
    },
  };
}
export function chatPatch(state, payload) {
  const unrecognized = () => new Error('无法识别该 JSON 的目标路径，请让 AI 输出 {"patch":[{"op":"replace","path":"/...","value":...}]} 格式');
  const semantic = payload?.battle_patch ?? payload;
  const list = [payload, payload?.patch, payload?.patches, payload?.jsonPatch, payload?.battle_patch, payload?.unit_patch].find(Array.isArray)
    ?? (payload?.op ? [payload] : null);
  if (list) {
    for (const operation of list) {
      if (!['add', 'replace', 'remove'].includes(operation?.op) || (operation.op !== 'remove' && !own(operation, 'value'))) {
        throw new Error(`不支持的补丁操作：${operation?.path ?? '缺少路径'}`);
      }
      if (typeof operation.path !== 'string' || !operation.path.startsWith('/')) throw new Error('补丁路径必须以 / 开头');
    }
    return list;
  }
  if (!isObject(semantic)) throw unrecognized();
  const slice = Object.fromEntries(chatTables.filter(key => own(semantic, key)).map(key => [key, semantic[key]]));
  if (isObject(semantic.unit_patch)) {
    const { unitId, id = unitId, patch } = semantic.unit_patch;
    if (!id || !safeProperty(id) || !own(state.units, id) || !isObject(patch)) throw unrecognized();
    slice.units = { ...slice.units, [id]: patch };
  }
  if (Object.keys(slice).length) return normalizeSemanticPatch(slice);
  if (typeof semantic.name !== 'string') throw unrecognized();
  const matches = ['skills', 'equipment', 'statusTemplates'].flatMap(table => Object.entries(state[table] ?? {})
    .filter(([id, value]) => semantic.id ? id === semantic.id : value.name === semantic.name)
    .map(([id]) => ({ table, id })));
  const inferred = own(semantic, 'ap') || own(semantic, 'slot') ? 'skills'
    : own(semantic, 'kind') || own(semantic, 'weaponClass') ? 'equipment'
    : own(semantic, 'durationType') || own(semantic, 'maxStacks') || own(semantic, 'category') ? 'statusTemplates' : undefined;
  const scoped = inferred ? matches.filter(match => match.table === inferred) : matches;
  if (scoped.length > 1) throw unrecognized();
  const table = scoped[0]?.table ?? inferred, id = scoped[0]?.id ?? semantic.id;
  if (!table || typeof id !== 'string' || !id || !safeProperty(id)) throw unrecognized();
  const { id: ignored, ...definition } = semantic;
  const path = `/${table}/${id.replaceAll('~', '~0').replaceAll('/', '~1')}`;
  return [{ op: own(state[table], id) ? 'replace' : 'add', path, value: table === 'statusTemplates' ? { ...definition, id } : definition }];
}
