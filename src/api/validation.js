import { getStatusTemplate, isTapeAction } from '../core/combat.js';
import { canOccupy } from '../core/spatial.js';
import { actionStatuses, STATUSES, PHYSICAL_STATUSES, TACTICAL_STATUSES } from '../presets/status-defaults.js';
import { ZONE_LAYERS, zoneMediumFields, zoneMediumLayer } from '../core/element-media.js';
import { carrierFlags, damageTypes, durationTypes, skillShapes, skillTargets, stackModes as vmStackModes, zoneAreaShapes, summonTemplatePanelFields } from '../core/vm-schema.js';
import { validExpr } from '../core/formula.js';
import { validateCustomElements } from '../core/elements.js';

import { INTENTS, MORALE, MORALE_STATES, QUALITY_TIER, STANCES, UNIT_STATS, moraleLabels } from '../core/combat_protocol.js';
import { timeOfDay } from '../core/battle_time.js';
import { validVmOpcode, validVmProgram, normalizeGrantedProgram, vmRuleError, vmStatModError, validVmTag, validVmSourceSkillId, validVmExpiry, validVmPureSelector, carrierFields, validCarrierScalar } from '../core/vm-schema.js';
import { MAX_SLOT_QUOTA_PER_TURN, MAX_EXTRA_TURNS_PER_UNIT_ROUND, MAX_EXTRA_TURNS_PER_ROUND } from '../core/vm-schema.js';
import { vmStateIssue } from '../core/vm-runtime.js';

function validateRules(rules, state) {
  list(rules, 200, () => true, 'VM 规则');
  for (const [index, rule] of rules.entries()) {
    const issue = vmRuleError(rule, {
      statusTemplates: state?.statusTemplates, customElements: state?.customElements,
      declaredStatusTemplatesOnly: state?.declaredStatusTemplatesOnly,
    });
    requireThat(!issue, `VM 规则 rules/${index}${typeof rule?.id === 'string' ? `（${rule.id}）` : ''}/${issue}`);
  }
  requireThat(new Set(rules.map(rule => rule.id)).size === rules.length, 'VM 规则 ID 重复');
  if (state?.units && state.equipment && state.skills) validateSummonReferences(rules, state);
}

export const own = Object.hasOwn;
export const error = message => { throw new Error(message); };
export const requireThat = (yes, name) => { if (!yes) error(`无效字段：${name}`); };
export const plain = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
export const id = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v) && !own(Object.prototype, v) && v !== 'prototype';
export const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
export const num = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;
export const text = (v, max = 100) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
export const team = v => v === 'blue' || v === 'red';
export const inGrid = (state, x, y) => int(y, 0, (state.grid?.length ?? 0) - 1)
  && int(x, 0, (state.grid[y]?.length ?? 0) - 1);
export const attrs = UNIT_STATS;
const statusDurations = durationTypes;
const statusLabels = ['name', 'icon', 'category', 'description'];
const maxStatusStacks = 999999;
export const maxStatusTemplates = 64;
export const has = (record, key) => id(key) && own(record ?? {}, key);
export function fields(v, required, optional = [], entityLabel = '对象') {
  requireThat(plain(v), entityLabel);
  const missing = required.filter(key => !own(v, key));
  const unsupported = Object.keys(v).filter(key => !required.includes(key) && !optional.includes(key));
  if (missing.length) error(`${entityLabel}缺少必填字段：${missing.join('、')}`);
  if (unsupported.length) error(`${entityLabel}包含不支持的字段：${unsupported.join('、')}`);
}
export function checkOptional(o, key, check) { if (own(o, key)) requireThat(check(o[key]), key); }
export function table(v, test, max = 200) {
  requireThat(plain(v) && Object.keys(v).length <= max, '实体表');
  for (const [k, value] of Object.entries(v)) { requireThat(id(k), '实体 ID'); test(value, k); }
}
export function list(v, max, check, key) { requireThat(Array.isArray(v) && v.length <= max && Array.from(v).every(check), key); }
function dice(v, state) {
  fields(v, ['count', 'sides'], ['bonus', 'stat', 'multiplier', 'type']);
  requireThat(int(v.count, 0, 1000000) && int(v.sides, 0, 1000000) && (v.count === 0 || v.sides >= 1), '伤害骰');
  checkOptional(v, 'bonus', x => int(x, -1000000000, 1000000000)); checkOptional(v, 'stat', x => attrs.includes(x));
  checkOptional(v, 'multiplier', x => num(x, 0, 8)); checkOptional(v, 'type', x => damageTypes.includes(x) || own(state?.customElements ?? {}, x));
}
const stackModes = vmStackModes;
const numericExpr = value => Number.isFinite(value) || typeof value === 'string' && validExpr(value);
function carrierFieldsValue(value, state, resolved = false) {
  if (own(value, 'tags')) list(value.tags, 32, resolved ? tag => text(tag) : validVmTag, 'VM 标签');
  if (own(value, 'flags')) list(value.flags, 8, flag => carrierFlags.includes(flag), 'VM 标记');
  checkOptional(value, 'tier', tier => int(tier, 1, 7));
  if (own(value, 'vars')) table(value.vars, entry => requireThat(resolved ? jsonTree(entry)
    : validCarrierScalar(entry), 'VM 变量'));
  if (own(value, 'mods')) list(value.mods, 200, (mod, index) => {
    const error = vmStatModError(mod, { customElements: state?.customElements });
    requireThat(!error, `mods[${index}]：${error}`);
    return true;
  }, 'VM 修饰');
  if (own(value, 'rules')) validateRules(value.rules, state);
  checkOptional(value, 'shareRulesTo', validVmPureSelector);
  if (own(value, 'unitPools')) unitPoolDefinitions(value.unitPools);
}
function unitPoolDefinitions(value) { poolDefinitions(value, true); }
function poolDefinitions(value, unit = false) {
  table(value, definition => {
    fields(definition, ['cap'], ['initial', unit ? 'name' : 'reloadable']);
    requireThat(numericExpr(definition.cap) && (typeof definition.cap !== 'number' || definition.cap >= 0), '资源池上限');
    checkOptional(definition, 'initial', initial => numericExpr(initial) && (typeof initial !== 'number' || initial >= 0
      && (typeof definition.cap !== 'number' || initial <= definition.cap)));
    checkOptional(definition, 'reloadable', flag => typeof flag === 'boolean');
    checkOptional(definition, 'name', name => text(name, 100));
  });
}
const validPoolId = value => typeof value === 'string' && /^pool_[A-Za-z0-9_-]{1,250}$/.test(value);
function poolBindings(value) {
  table(value, poolId => requireThat(validPoolId(poolId), '资源池 ID'));
}
const validStackCap = value => int(value, 1, maxStatusStacks) || typeof value === 'string' && validExpr(value);
const stackCapLimit = template => typeof template.maxStacks === 'string' ? maxStatusStacks : template.maxStacks ?? 1;

const lifecycleFlags = ['bindToSource', 'concentration'];
const lifecycleInstanceFields = [...lifecycleFlags, 'concentrationRef'];
function validateLifecycle(value, instance = false) {
  for (const key of lifecycleFlags) checkOptional(value, key, flag => typeof flag === 'boolean');
  if (instance) checkOptional(value, 'concentrationRef', ref => text(ref, 128));
}

function validateGrantedAction(ga, state) {
  fields(ga, ['id', 'name', 'costType', 'onSuccess'], ['mpCost', 'spCost', 'hpCost', 'who', 'allowWhileControlled', 'range', 'check', 'onFail'], '状态派生动作');
  requireThat(id(ga.id) && text(ga.name, 64) && ['action', 'attack', 'free'].includes(ga.costType), 'grantedAction 基本字段');
  for (const k of ['mpCost', 'spCost', 'hpCost']) checkOptional(ga, k, x => int(x, 0, 25000));
  checkOptional(ga, 'who', x => ['holder', 'adjacent_ally', 'both'].includes(x));
  checkOptional(ga, 'allowWhileControlled', x => typeof x === 'boolean');
  checkOptional(ga, 'range', x => int(x, 0, 16));
  if (own(ga, 'check') && ga.check !== null) {
    fields(ga.check, [], ['kind', 'stat', 'defenderStat', 'dc'], 'grantedAction.check');
    const kind = ga.check.kind ?? 'd20';
    requireThat(['d20', 'save', 'contest', 'chance'].includes(kind), 'grantedAction.check.kind');
    checkOptional(ga.check, 'stat', x => attrs.includes(x));
    checkOptional(ga.check, 'defenderStat', x => attrs.includes(x));
    if (kind !== 'contest') requireThat(own(ga.check, 'dc') && numericExpr(ga.check.dc), 'grantedAction.check.dc');
    else checkOptional(ga.check, 'dc', numericExpr);
  }
  const progOpts = {
    hook: 'active',
    statusTemplates: state?.statusTemplates,
    customElements: state?.customElements,
    declaredStatusTemplatesOnly: state?.declaredStatusTemplatesOnly,
  };
  requireThat(Array.isArray(ga.onSuccess) && validVmProgram(normalizeGrantedProgram(ga.onSuccess), progOpts), 'grantedAction.onSuccess');
  if (own(ga, 'onFail')) requireThat(Array.isArray(ga.onFail) && validVmProgram(normalizeGrantedProgram(ga.onFail), progOpts), 'grantedAction.onFail');
}

export function statusTemplate(value, key = value?.id, state) {
  fields(value, ['id', 'name'], ['icon', 'category', 'description', 'remainingTurns', 'durationType', 'stackMode', 'maxStacks', 'expireOn', 'originClass', 'sourceScoped', 'grantedAction', ...carrierFields, ...lifecycleFlags]);
  validateLifecycle(value);
  requireThat(!own(value, 'unitPools'), '状态模板不能声明单位池');
  requireThat(id(key) && key === value.id && text(value.name), 'VM 状态 ID/名称');
  checkOptional(value, 'icon', icon => text(icon, 24));
  checkOptional(value, 'description', description => text(description, 300));
  checkOptional(value, 'category', category => text(category, 32));
  checkOptional(value, 'originClass', origin => ['physical','magic','mental','environment','mechanism','other'].includes(origin));
  checkOptional(value, 'sourceScoped', sourceScoped => typeof sourceScoped === 'boolean');
  checkOptional(value, 'remainingTurns', turns => int(turns, 1, 100));
  checkOptional(value, 'durationType', duration => statusDurations.includes(duration));
  checkOptional(value, 'stackMode', mode => stackModes.includes(mode));
  checkOptional(value, 'maxStacks', validStackCap);
  if (value.stackMode === 'stack' && value.category !== 'shield') requireThat(own(value, 'maxStacks') && validStackCap(value.maxStacks), '叠层状态必须声明 maxStacks');
  checkOptional(value, 'expireOn', validVmExpiry);
  if (own(value, 'grantedAction') && value.grantedAction !== null) validateGrantedAction(value.grantedAction, state);
  carrierFieldsValue(value, state);
}
export function statusTemplateTable(v, options = {}) {
  const state = { ...options, statusTemplates: v };
  table(v, (template, key) => {
    requireThat(key !== 'suppressed', '保留状态 ID：suppressed');
    statusTemplate(template, key, state);
  }, maxStatusTemplates);
}

export function defineStatus(state, key, template) {
  requireThat(plain(template) && (!own(template, 'id') || template.id === key), '自定义状态 ID');
  const definition = { ...template, id: key };
  statusTemplate(definition, key, { ...state, statusTemplates: { ...state.statusTemplates, [key]: definition } });
  requireThat(key !== 'suppressed' && !own(state.statusTemplates ?? {}, key), '自定义状态 ID 已存在');
  requireThat(Object.keys(state.statusTemplates ?? {}).length < maxStatusTemplates, '自定义状态模板数量');
  (state.statusTemplates ??= {})[key] = structuredClone(definition);
  return structuredClone(definition);
}

const resourceCost = x => plain(x) && Object.keys(x).length > 0
  && Object.entries(x).every(([key, amount]) => key === 'resource' ? id(amount)
    : key === 'amount' ? int(amount, 1, 1000000)
      : ['hp', 'mp', 'sp'].includes(key) ? int(amount, 0, 25000)
        : ['mpMaxPercent', 'spMaxPercent'].includes(key) ? num(amount, 0, 1) : false)
  && (!own(x, 'resource') || own(x, 'amount') && Object.keys(x).every(key => ['resource', 'amount'].includes(key)));
export function validSaveDC(value) {
  if (int(value, 1, 50)) return true;
  return plain(value) && own(value, 'base') && own(value, 'scaleBy')
    && Object.keys(value).every(key => ['base', 'scaleBy', 'min', 'max'].includes(key))
    && num(value.base, -1e9, 1e9) && plain(value.scaleBy) && Object.keys(value.scaleBy).length === 2
    && own(value.scaleBy, 'stat') && own(value.scaleBy, 'perUnit')
    && attrs.includes(value.scaleBy.stat) && num(value.scaleBy.perUnit, -1e9, 1e9)
    && (!own(value, 'min') || num(value.min, 1, 1e9)) && (!own(value, 'max') || num(value.max, 1, 1e9))
    && (value.min ?? 1) <= (value.max ?? 50);
}
const rawDistanceFields = ['rawRange', 'rawRadius', 'rawInnerRadius', 'rawWidth', 'rawMoveDistance'];
function validateAreaDimensions(v) {
  for (const key of rawDistanceFields) checkOptional(v, key, x => num(x, 0, 1000000));
  for (const key of ['radius', 'innerRadius', 'width']) checkOptional(v, key, x => Number.isFinite(x) && x >= 0 && x <= 30);
  checkOptional(v, 'angle', x => int(x, 1, 360));
}
export function equipmentTemplate(v, state) {
  fields(v, ['name'], ['quality','kind','weaponClass','hand','rangeType','ranged','closeQuarters','heavy','twoHanded','shield','range', 'accuracy', 'attack', 'power', 'hits', 'damage', 'armor', 'defense', 'boundTo', 'weaponType', 'shape', 'target', 'radius', 'innerRadius', 'width', 'angle', ...rawDistanceFields, ...carrierFields, 'pools', 'skills']);
  if (own(v, 'skills')) {
    list(v.skills, 32, skillId => state ? has(state.skills, skillId) : id(skillId), '装备技能');
    requireThat(new Set(v.skills).size === v.skills.length, '重复装备技能');
  }
  checkOptional(v, 'boundTo', id); checkOptional(v, 'weaponType', text);
  requireThat(text(v.name), 'name');
  checkOptional(v, 'quality', x => x === '唯一' || Object.hasOwn(QUALITY_TIER, x));
  checkOptional(v, 'range', x => int(x, 0, 64)); checkOptional(v, 'attack', x => int(x, 0, 1000000000)); checkOptional(v, 'accuracy', x => int(x, -100, 100));
  checkOptional(v, 'armor', x => int(x, 0, 1000000)); checkOptional(v, 'defense', x => int(x, 0, 1000000));
  checkOptional(v, 'kind', x => ['weapon','shield','armor','accessory','consumable'].includes(x));
  checkOptional(v, 'weaponClass', x => ['light_blade','ranged','greatsword','staff','shield','auxiliary'].includes(x));
  checkOptional(v, 'hand', x => ['one_handed','two_handed','off_hand'].includes(x)); checkOptional(v, 'rangeType', x => ['melee','ranged'].includes(x));
  for (const field of ['ranged','closeQuarters','heavy','twoHanded','shield']) checkOptional(v, field, x => typeof x === 'boolean');
  checkOptional(v, 'shape', x => skillShapes.includes(x));
  checkOptional(v, 'target', x => skillTargets.filter(target => target !== 'corpse').includes(x));
  validateAreaDimensions(v);
  checkOptional(v, 'power', numericExpr);
  checkOptional(v, 'hits', numericExpr);
  if (own(v, 'damage')) dice(v.damage, state);
  requireThat(own(v, 'range') === own(v, 'damage'), '武器 range/damage');
  carrierFieldsValue(v, state);
  if (own(v, 'pools')) poolDefinitions(v.pools);
}
function hasForbiddenPreemptOp(program, state) {
  if (!Array.isArray(program)) return false;
  for (const step of program) {
    if (!step || step.enabled === false) continue;
    if (step.op === 'damage') return true;
    if (step.op === 'resource' && ['sub', 'sub_max'].includes(step.mode) && step.target !== 'self') return true;
    if (step.op === 'perform' && step.actionKind === 'attack') return true;
    if (step.op === 'apply_status' && step.target !== 'self') {
      const tpl = getStatusTemplate(state, step.statusId);
      if (['debuff', 'control', 'dot'].includes(tpl?.category)) return true;
    }
    for (const branch of ['then', 'else', 'body', 'onPass', 'onFail', 'onCollide']) {
      if (hasForbiddenPreemptOp(step[branch], state)) return true;
    }
  }
  return false;
}

function validateSkillTiming(v, state) {
  const t = v.timing;
  fields(t, ['mode'], ['preemptOffset', 'resolveOffset', 'lockSpatial', 'grantShieldFormula', 'interruptOn', 'fallbackAction', 'linkedStatusId'], '技能时序');
  requireThat(['normal', 'preempt_stance', 'telegraph_delayed'].includes(t.mode), 'timing.mode');
  checkOptional(t, 'preemptOffset', x => int(x, -200, 200));
  checkOptional(t, 'resolveOffset', x => int(x, -200, 200));
  checkOptional(t, 'lockSpatial', x => typeof x === 'boolean');
  checkOptional(t, 'grantShieldFormula', x => x === null || numericExpr(x));
  checkOptional(t, 'linkedStatusId', x => x === null || id(x));
  if (own(t, 'interruptOn') && t.interruptOn !== null) {
    fields(t.interruptOn, [], ['shieldBreak', 'hardControl', 'damageThresholdFormula'], '预警打断条件');
    checkOptional(t.interruptOn, 'shieldBreak', x => typeof x === 'boolean');
    checkOptional(t.interruptOn, 'hardControl', x => typeof x === 'boolean');
    checkOptional(t.interruptOn, 'damageThresholdFormula', x => x === null || numericExpr(x));
  }
  if (own(t, 'fallbackAction') && t.fallbackAction !== null) {
    const fb = t.fallbackAction;
    fields(fb, [], ['actionKind', 'type', 'skillId', 'range', 'statusId', 'overrides'], '后制保底动作');
    const kind = fb.actionKind ?? fb.type ?? 'attack';
    requireThat(['attack', 'skill'].includes(kind), 'fallbackAction.actionKind');
    if (kind === 'skill') requireThat(id(fb.skillId), 'fallbackAction.skillId');
    else checkOptional(fb, 'skillId', x => x === null || x === undefined);
    checkOptional(fb, 'range', x => int(x, 1, 64));
    checkOptional(fb, 'statusId', id);
    checkOptional(fb, 'overrides', plain);
  }
  if (t.mode === 'preempt_stance') {
    requireThat(!own(v, 'damage') && v.target !== 'enemy', 'preempt_stance 先制姿态严禁直伤或直接指向敌方（C1 禁令）');
    for (const rule of v.rules ?? []) {
      if (rule?.hook === 'active' && rule.enabled !== false) {
        requireThat(!hasForbiddenPreemptOp(rule.program, state), 'preempt_stance 先制姿态 active 规则严禁敌对直伤或减益（C1 禁令）');
      }
    }
  }
}

export function skillTemplate(v, state) {
  fields(v, ['name', 'ap', 'slot', 'range', 'shape', 'target'], ['quality','power','hits','mp', 'sp', 'radius', 'innerRadius', 'width', 'angle', 'accuracy', 'save', 'saveDC', 'damage', 'heal', 'resourceCost', 'school', 'damageType','backpackItem', 'initiativeBonus', 'passive', 'usesPerBattle', 'formation', 'timing', ...rawDistanceFields, ...carrierFields, 'pools', ...lifecycleFlags]);
  if (own(v, 'formation')) {
    fields(v.formation, ['minCount', 'bonusPower'], [], '战阵');
    requireThat(int(v.formation.minCount, 2, 1000) && num(v.formation.bonusPower, 0, 1e9), '战阵');
  }
  validateLifecycle(v);
  carrierFieldsValue(v, state);
  if (own(v, 'pools')) poolDefinitions(v.pools);
  checkOptional(v, 'backpackItem', flag => flag === true && v.ap === 1 && v.slot === 'action');
  checkOptional(v, 'damageType', type => damageTypes.includes(type) || own(state?.customElements ?? {}, type));
  checkOptional(v, 'school', text);
  checkOptional(v, 'resourceCost', resourceCost);
  checkOptional(v, 'initiativeBonus', value => int(value, -100, 100));
  checkOptional(v, 'passive', value => typeof value === 'boolean');
  requireThat(text(v.name) && int(v.ap, 0, 2) && ['attack', 'action'].includes(v.slot) && int(v.range, 0, 64)
    && skillShapes.includes(v.shape) && skillTargets.includes(v.target), '技能');
  checkOptional(v, 'power', numericExpr);
  checkOptional(v, 'hits', numericExpr);
  checkOptional(v, 'usesPerBattle', x => int(x, 1, 100));
  for (const k of ['mp', 'sp']) checkOptional(v, k, x => int(x, 0, 25000));
  validateAreaDimensions(v);
  checkOptional(v, 'accuracy', x => int(x, -100, 100)); checkOptional(v, 'save', x => attrs.includes(x));
  checkOptional(v, 'saveDC', dc => validSaveDC(dc) || typeof dc === 'string' && validExpr(dc));
  requireThat(own(v, 'save') === own(v, 'saveDC'), 'save/saveDC');
  for (const k of ['damage', 'heal']) if (own(v, k)) dice(v[k], state);
  if (own(v, 'timing') && v.timing !== null) validateSkillTiming(v, state);
}
const turnSerial = value => int(value, 0, Number.MAX_SAFE_INTEGER);
export function statusValue(v, key, state, ownerId) {
  checkOptional(v, 'appliedTurnSerial', turnSerial);
  if (own(v ?? {}, 'templateId')) {
    fields(v, ['id', 'name', 'templateId', 'ownerId', 'sourceId', 'stacks', 'remainingTurns', 'durationType', 'stackMode'], ['maxStacks', 'sourceCarrier', 'authorityRank', 'sourceTier', 'effectiveTier', 'pools', 'appliedRound', 'appliedTurn', 'appliedTurnSerial', 'concentrationRef', 'originClass', 'vars', 'icon', 'category', 'description', 'expireOn', 'grantedAction', 'flags', 'tags', 'tier', 'mods', 'rules', 'bindToSource', 'concentration', 'sourceScoped']);
    const { templateId, ownerId: owner, sourceId, sourceCarrier, authorityRank, sourceTier, effectiveTier, stacks, pools, appliedRound, appliedTurn, appliedTurnSerial, concentrationRef, originClass, ...rest } = v;
    validateLifecycle(v, true);
    const template = getStatusTemplate(state, templateId);
    const { vars, ...definitionFields } = rest;
    const definition = { ...definitionFields, id: templateId };
    if (sourceCarrier != null) {
      fields(sourceCarrier, ['type', 'id'], ['ownerId']);
      requireThat(['unit', 'skill', 'status', 'item', 'zone'].includes(sourceCarrier.type)
        && validVmSourceSkillId(sourceCarrier.id), '状态来源载体');
      checkOptional(sourceCarrier, 'ownerId', id);
    }
    if (appliedRound !== undefined || appliedTurn !== undefined) requireThat(int(appliedRound, 1, 1000000) && int(appliedTurn, 0, 199), '状态施加回合');
    checkOptional(v, 'effectiveTier', x => int(x, 1, 7));
    if (own(v, 'authorityRank') || own(v, 'sourceTier')) requireThat(num(authorityRank, 1, 8) && int(sourceTier, 1, 7), '状态来源位格');
    statusTemplate(definition, templateId, state);
    const maxStacks = v.maxStacks ?? template?.maxStacks ?? 1;
    const validSlotKey = key === templateId || sourceId != null && key === `${templateId}__${sourceId}`;
    if (originClass !== undefined) requireThat(['physical','magic','mental','environment','mechanism','other'].includes(originClass), '状态来源分类');
    requireThat(v.id === key && validSlotKey && template && id(owner) && (ownerId === undefined || owner === ownerId) && (sourceId === null || id(sourceId))
      && int(maxStacks, 1, stackCapLimit(template)) && int(stacks, 1, maxStacks)
      && int(v.remainingTurns, 1, 100) && statusDurations.includes(v.durationType) && stackModes.includes(v.stackMode), 'VM 状态实例');
    if (own(v, 'vars')) table(vars, entry => requireThat(jsonTree(entry), 'VM 状态变量'));
    if (own(v, 'pools')) poolBindings(pools);
    return;
  }
  const t = getStatusTemplate(state, key);
  requireThat(id(key) && t, '状态 ID');
  fields(v, ['id', 'templateId', 'ownerId', 'name', 'remainingTurns', 'durationType', 'stackMode', 'maxStacks', 'stacks'], ['icon', 'category', 'description', 'sourceId', 'sourceCarrier', 'authorityRank', 'sourceTier', 'effectiveTier', 'appliedRound', 'appliedTurn', 'appliedTurnSerial', 'expireOn', 'grantedAction', ...carrierFields, ...lifecycleInstanceFields]);
  validateLifecycle(v, true);
  carrierFieldsValue(v, state, true);
  checkOptional(v, 'expireOn', x => x === null || validVmExpiry(x));
  if (own(v, 'grantedAction') && v.grantedAction !== null) validateGrantedAction(v.grantedAction, state);
  checkOptional(v, 'authorityRank', x => num(x, 1, 8));
  checkOptional(v, 'sourceTier', x => int(x, 1, 7));
  requireThat(v.id === key && v.templateId === key && v.name === t.name && int(v.maxStacks, 1, stackCapLimit(t))
    && int(v.stacks, 1, v.maxStacks) && int(v.remainingTurns, 1, 100) && statusDurations.includes(v.durationType)
    && stackModes.includes(v.stackMode) && id(v.ownerId) && (ownerId === undefined || v.ownerId === ownerId)
    && (v.sourceId === null || v.sourceId === undefined || id(v.sourceId)), 'VM 状态实例');
  if (own(v, 'vars')) table(v.vars, entry => requireThat(jsonTree(entry), 'VM 状态变量'));
}
export function validateCell(v) {
  fields(v, ['kind', 'z']);
  requireThat(['floor', 'slope', 'wall'].includes(v.kind) && int(v.z, -4, 8), '地形');
}
const unitKeys = ['id','name','team','x','y','facing','hp','maxHp','mp','maxMp','sp','maxSp','ap','used','stats','armor','size','move','weapon','gear','skills','statuses'];
const protocolUnitKeys = ['followupUsed','level','mainHand','offHand','shield','bodyLengthM','tier','mc','nonLethal','intent','bonusDice','penaltyDice','stance','protagonist','moraleType','moraleState','greatswordMode','attunementCharges','initiativePercent','attackInit','actionInit','flatInitiative','lockedTargetId','moraleCheckedRound'];
function turnBudget(v) {
  fields(v.used, ['action', 'attack']);
  if (own(v, 'turnQuota')) fields(v.turnQuota, ['action', 'attack'], [], 'turnQuota');
  for (const slot of ['action', 'attack']) {
    const quota = v.turnQuota?.[slot];
    if (v.turnQuota) requireThat(int(quota, 1, MAX_SLOT_QUOTA_PER_TURN), `turnQuota.${slot}`);
    // Pre-quota v11 units allowed up to two spent slots.
    requireThat(int(v.used[slot], 0, quota ?? 2), `used.${slot}`);
  }
  checkOptional(v, 'apMax', x => int(x, 0, 1000000000));
  requireThat(int(v.ap, 0, v.apMax ?? 2), 'ap');
  for (const key of ['moved', 'movedCellsThisTurn', 'moveSpentPermille', 'moveBonusPermille']) checkOptional(v, key, x => int(x, 0, 1000000000));
  for (const key of ['usedInspectThisTurn', 'usedLocateThisTurn']) checkOptional(v, key, x => x === 0 || x === 1 || typeof x === 'boolean');
  checkOptional(v, 'moveCarryInPermille', x => int(x, 0, 999));
  for (const key of ['moveBanked', 'moveLockedThisTurn', 'hadPrecommitThisTurn', 'followupUsed', 'reactionAvailable']) checkOptional(v, key, x => typeof x === 'boolean');
}
export function unitValue(v, key, state) {
  fields(v, unitKeys, ['cluster', 'construct', 'invulnerable', 'noCellCost', 'unattributedDamage', 'removeOnOwnerHardControl', 'precommittedSlots', 'hadPrecommitThisTurn', 'moveLockedThisTurn', 'movedCellsThisTurn', 'usedInspectThisTurn', 'usedLocateThisTurn', 'initialMaxHp','initialMaxMp','initialMaxSp','apMax','turnQuota','moved','rawMove','moveM','moveCarryPermille','moveCarryInPermille','moveSpentPermille','moveBonusPermille','moveBanked','lastMoveDir','remainingTurns','reactionAvailable', ...protocolUnitKeys, 'surprised', 'reactionPolicy', 'fled', 'diedAt', 'corpseOf', 'corpseConsumed', 'creatureType', 'resources', 'inventory', 'bagWeapons', 'altitude', ...carrierFields.filter(field => field !== 'ascensionTier'), 'pools', 'templateId', 'sourceId', 'sourceSkillId', 'summonGroup', 'summoned', 'turnMode', 'turnAnchorId', 'durationUnit', 'durationAnchorId', ...lifecycleInstanceFields]);
  validateLifecycle(v, true);
  carrierFieldsValue(v, state, true);
  if (own(v, 'pools')) poolBindings(v.pools);
  for (const k of ['templateId', 'sourceId']) checkOptional(v, k, id);
  checkOptional(v, 'sourceSkillId', skillId => v.summoned === true && validVmSourceSkillId(skillId));
  checkOptional(v, 'summonGroup', group => text(group, 512));
  checkOptional(v, 'turnMode', mode => ['independent', 'linked_group', 'linked_each', 'none'].includes(mode));
  checkOptional(v, 'turnAnchorId', id);
  checkOptional(v, 'durationUnit', unit => ['rounds', 'anchor_turns'].includes(unit));
  checkOptional(v, 'durationAnchorId', id);
  if (own(v, 'altitude')) requireThat(int(v.altitude, 0, 12), '离地高度');
  checkOptional(v, 'summoned', x => x === true);
  for (const key of ['initialMaxHp', 'initialMaxMp', 'initialMaxSp']) checkOptional(v, key, x => int(x, 0, 1000000000));
  turnBudget(v);
  checkOptional(v, 'rawMove', x => num(x, 0, 1000));
  checkOptional(v, 'moveM', x => num(x, 0, 1000000));
  checkOptional(v, 'moveCarryPermille', x => int(x, 0, 999));
  checkOptional(v, 'lastMoveDir', x => x === null || ['N', 'S', 'E', 'W'].includes(x));
  checkOptional(v, 'remainingTurns', x => int(x, 1, 100));
  checkOptional(v, 'durationUnit', x => v.summoned === true && v.remainingTurns !== undefined
    && (x === 'rounds' && v.durationAnchorId === undefined || x === 'anchor_turns' && id(v.durationAnchorId)));
  checkOptional(v, 'durationAnchorId', x => v.durationUnit === 'anchor_turns' && id(x));
  for (const k of ['fled','corpseConsumed','construct','invulnerable','noCellCost','unattributedDamage','removeOnOwnerHardControl']) checkOptional(v, k, x => typeof x === 'boolean');
  if (own(v, 'precommittedSlots')) {
    fields(v.precommittedSlots, ['attack', 'action', 'lockMove'], [], 'precommittedSlots');
    for (const k of ['attack', 'action', 'lockMove']) requireThat(typeof v.precommittedSlots[k] === 'boolean', `precommittedSlots.${k}`);
  }
  checkOptional(v, 'corpseOf', id);
  checkOptional(v, 'diedAt', x => plain(x) && Object.keys(x).length === 2 && int(x.round, 1, state.round) && int(x.turn, 0, 199));
  checkOptional(v, 'creatureType', creatureTypeValue);
  for (const k of ['resources','inventory']) if (own(v, k)) table(v[k], x => requireThat(int(x, 0, 1e9), k));
  checkOptional(v, 'surprised', x => typeof x === 'boolean');
  checkOptional(v, 'reactionPolicy', x => ['ask', 'hold'].includes(x));
  requireThat(v.id === key && text(v.name) && team(v.team) && inGrid(state, v.x, v.y), '棋子');
  list(v.facing, 2, x => int(x, -1, 1), '朝向');
  requireThat(v.facing.length === 2 && v.facing.some(Boolean), '朝向');
  for (const [r, max] of [['hp','maxHp'], ['mp','maxMp'], ['sp','maxSp']]) requireThat((v.pools ? num : int)(v[max], r === 'hp' ? 1 : 0, 1000000000) && (v.pools ? num : int)(v[r], 0, v[max]), r);
  if (own(v, 'cluster')) {
    fields(v.cluster, ['count', 'maxCount', 'unitMaxHp'], ['unitMaxMp', 'unitMaxSp'], 'cluster');
    const { count, maxCount, unitMaxHp, unitMaxMp, unitMaxSp } = v.cluster;
    requireThat(int(maxCount, 2, 1000) && int(count, 0, maxCount) && num(unitMaxHp, 1e-4, 1e9)
      && (unitMaxMp === undefined || num(unitMaxMp, 0, 1e9))
      && (unitMaxSp === undefined || num(unitMaxSp, 0, 1e9)), 'cluster');
    if (v.hp <= 0) requireThat(count === 0, 'cluster.count(hp=0)');
    else {
      const minAlive = Math.ceil(v.hp / unitMaxHp - 1e-9);
      requireThat(count >= Math.max(1, minAlive) && count <= maxCount && v.hp <= count * unitMaxHp + 1e-4, 'cluster.count');
    }
  }
  fields(v.stats, attrs);
  requireThat(attrs.every(k => int(v.stats[k], -20, 50))
    && int(v.armor, 0, 1000000) && int(v.size, 1, 5) && int(v.move, 0, 1000000), '单位数值');
  requireThat(v.weapon === null || id(v.weapon), 'weapon');
  for (const slot of ['mainHand','offHand','shield']) checkOptional(v, slot, x => x === null || id(x));
  checkOptional(v, 'bodyLengthM', x => num(x, .01, 1e9)); checkOptional(v, 'tier', x => int(x, 1, 7));
  checkOptional(v, 'mc', x => int(x, 1, 64)); checkOptional(v, 'nonLethal', x => typeof x === 'boolean');
  checkOptional(v, 'moraleCheckedRound', x => int(x, 1, 1000000));
  checkOptional(v, 'initiativePercent', x => num(x, -1, 10)); checkOptional(v, 'flatInitiative', x => int(x, -1000, 1000));
  for (const field of ['attackInit','actionInit']) checkOptional(v, field, x => Array.isArray(x) && x.length <= 16 && x.every(n => int(n, -1000, 1000)));
  checkOptional(v, 'level', x => Number.isSafeInteger(x) && x >= 1);
  checkOptional(v, 'lockedTargetId', x => x === null || id(x));
  checkOptional(v, 'intent', x => typeof x === 'string' && Object.hasOwn(INTENTS, x));
  checkOptional(v, 'bonusDice', x => int(x, 0, 2)); checkOptional(v, 'penaltyDice', x => int(x, 0, 1));
  checkOptional(v, 'stance', x => STANCES.includes(x)); checkOptional(v, 'protagonist', x => x === true); checkOptional(v, 'moraleType', x => typeof x === 'string' && Object.hasOwn(MORALE,x)); checkOptional(v, 'moraleState', x => MORALE_STATES.includes(x));
  checkOptional(v, 'greatswordMode', x => ['offensive','defensive'].includes(x)); checkOptional(v, 'attunementCharges', x => int(x, 0, 2));
  if (own(v,'bagWeapons')) list(v.bagWeapons, 200, id, '背包武器');
  list(v.gear, 12, id, 'gear'); list(v.skills, 32, id, 'skills');
  table(v.statuses, (status, statusId) => statusValue(status, statusId, state, key), maxStatusTemplates + Object.keys(STATUSES).length + Object.keys(PHYSICAL_STATUSES).length + Object.keys(TACTICAL_STATUSES).length);
}
function jsonTree(v, depth = 0) {
  if (depth > 12) return false;
  if (v === null || ['string','boolean'].includes(typeof v) || Number.isFinite(v)) return true;
  if (Array.isArray(v)) return v.length <= 500 && Array.from(v).every(x => jsonTree(x, depth + 1));
  return plain(v) && Object.keys(v).length <= 250 && Object.entries(v).every(([key, x]) => !own(Object.prototype, key) && jsonTree(x, depth + 1));
}
function pointValue(state, value) {
  return plain(value) && Object.keys(value).length === 2 && inGrid(state, value.x, value.y);
}
export function zoneValue(value, key, state) {
  fields(value, ['id', 'name', 'area', 'follow', 'persistent', 'remainingTurns'], ['templateId', 'sourceId', 'team', 'anchorPosition', 'pools', ...zoneMediumFields, ...carrierFields, ...lifecycleInstanceFields]);
  validateLifecycle(value, true);
  checkOptional(value, 'layer', layer => ZONE_LAYERS.includes(layer));
  checkOptional(value, 'medium', medium => zoneMediumLayer(medium) !== undefined && zoneMediumLayer(medium) === value.layer);
  checkOptional(value, 'blocksLOS', blocks => typeof blocks === 'boolean');
  checkOptional(value, 'moveCost', cost => int(cost, 1, 4));
  checkOptional(value, 'team', value => value === null || team(value));
  requireThat(id(key) && value.id === key && text(value.name), 'VM 区域 ID/名称');
  checkOptional(value, 'templateId', id);
  checkOptional(value, 'sourceId', source => source === null || id(source));
  requireThat(!own(value, 'unitPools'), '区域不能声明单位池');
  carrierFieldsValue(value, state, true);
  if (own(value, 'pools')) poolBindings(value.pools);
  const { area, follow, persistent, remainingTurns } = value;
  requireThat(zoneAreaShapes.includes(area.shape), 'VM 区域形状');
  checkOptional(area, 'z1', z => int(z, -4, 20));
  checkOptional(area, 'z2', z => int(z, -4, 20));
  if (own(area, 'z1') && own(area, 'z2')) requireThat(area.z1 <= area.z2, 'VM 区域高度区间');
  requireThat(validVmOpcode({ op: 'spawn', entityKind: 'zone', spec: { area, follow, persistent, remainingTurns,
    ...Object.fromEntries(zoneMediumFields.filter(key => own(value, key)).map(key => [key, value[key]])) } }), 'VM 区域');
  requireThat(int(remainingTurns, 1, 100), 'VM 区域持续回合');
  const validPoint = point => pointValue(state, point);
  if (['single', 'circle', 'ring'].includes(area.shape)) requireThat(validPoint(area.center), 'VM 区域中心');
  else checkOptional(area, 'center', validPoint);
  if (['circle', 'ring'].includes(area.shape)) requireThat(Number.isFinite(area.radius) && area.radius >= 0, 'VM 区域半径');
  else checkOptional(area, 'radius', radius => Number.isFinite(radius) && radius >= 0);
  if (area.cells) requireThat(area.cells.length <= 400 && area.cells.every(validPoint), 'VM 区域格');
  if (area.rect) requireThat(inGrid(state, area.rect.x1, area.rect.y1) && inGrid(state, area.rect.x2, area.rect.y2), 'VM 区域矩形');
  requireThat(follow ? id(area.anchorUnitId) && validPoint(value.anchorPosition) : !own(area, 'anchorUnitId') && !own(value, 'anchorPosition'), 'VM 区域锚点');
}
function tapeValue(tape, state) {
  let seq = 0;
  let round = 1;
  list(tape, 100000, record => {
    fields(record, ['seq', 'round', 'turn', 'actorId', 'team', 'actionType', 'skillId', 'targetSpec', 'origin'],
      ['aimed', 'interactiveId', 'parameters', 'turnSerial']);
    checkOptional(record, 'turnSerial', turnSerial);
    requireThat(Number.isSafeInteger(record.seq) && record.seq === seq + 1 && int(record.round, round, state.round)
      && int(record.turn, 0, 199) && id(record.actorId) && team(record.team)
      && isTapeAction(record.actionType)
      && (record.actionType === 'skill' ? validVmSourceSkillId(record.skillId) : record.skillId === null), 'VM 磁带记录');
    checkOptional(record, 'aimed', value => value === false);
    checkOptional(record, 'interactiveId', value => id(value) && ['attack', 'interact'].includes(record.actionType));
    if (own(record, 'parameters')) {
      const { parameters } = record;
      fields(parameters, [], ['itemId', 'grantedId', 'maneuver', 'intent', 'nonLethal', 'bonusDice']);
      checkOptional(parameters, 'itemId', value => record.actionType === 'switch_weapon' && id(value));
      checkOptional(parameters, 'grantedId', value => record.actionType === 'granted_action' && id(value));
      checkOptional(parameters, 'maneuver', value => typeof value === 'string');
      checkOptional(parameters, 'intent', value => ['normal', 'function', 'core', 'kill', 'concept'].includes(value));
      checkOptional(parameters, 'nonLethal', value => typeof value === 'boolean');
      checkOptional(parameters, 'bonusDice', value => int(value, 0, 2));
    }
    const { targetSpec } = record;
    fields(targetSpec, ['x', 'y', 'targetId', 'answers'], ['z']);
    requireThat(inGrid(state, targetSpec.x, targetSpec.y) && (targetSpec.targetId === null || id(targetSpec.targetId)), 'VM 磁带目标');
    checkOptional(targetSpec, 'z', z => int(z, -4, 20));
    list(targetSpec.answers, 2000, answer => id(answer) || Number.isFinite(answer) || pointValue(state, answer)
      || Array.isArray(answer) && answer.length > 0 && answer.length <= 200 && answer.every(id), 'VM 磁带答案');
    requireThat(pointValue(state, record.origin), 'VM 磁带起点');
    seq = record.seq;
    round = record.round;
    return true;
  }, 'VM 磁带');
}
export function validatePools(state) {
  const bindings = new Map();
  const add = (ownerKind, owner) => {
    for (const [key, poolId] of Object.entries(owner.pools ?? {})) {
      const kind = ownerKind === 'unit' && ['hp', 'mp', 'sp'].includes(key) ? key : 'custom';
      const owners = bindings.get(poolId) ?? new Map();
      const ownerKey = `${ownerKind}/${owner.id}`;
      requireThat(!owners.has(ownerKey), '资源池重复绑定');
      owners.set(ownerKey, kind);
      bindings.set(poolId, owners);
    }
  };
  for (const unit of Object.values(state.units)) {
    add('unit', unit);
    for (const status of Object.values(unit.statuses)) add('status', status);
  }
  for (const [kind, collection] of [['item', state.items], ['zone', state.zones ?? {}]]) {
    for (const owner of Object.values(collection)) add(kind, owner);
  }
  const pools = own(state, 'pools') ? state.pools : {};
  requireThat(plain(pools) && Object.keys(pools).length <= 10000, '资源池表');
  for (const [key, pool] of Object.entries(pools)) {
    fields(pool, ['id', 'kind', 'contributors', 'current', 'max', 'reloadable'], ['initialMax']);
    requireThat(validPoolId(key) && pool.id === key && ['hp', 'mp', 'sp', 'custom'].includes(pool.kind)
      && num(pool.max, 0, Number.MAX_VALUE) && (!own(pool, 'initialMax') || num(pool.initialMax, 0, Number.MAX_VALUE))
      && num(pool.current, 0, pool.max) && typeof pool.reloadable === 'boolean', '资源池');
    const owners = bindings.get(key);
    if (!owners?.size) error(`资源池 ${key} 是无人引用的孤儿池`);
    if (pool.kind === 'custom' && owners.size > 1) {
      error(`自定义资源池 ${key} 被多个实体重复绑定（${[...owners.keys()].join('、')}）。请在模板 /equipment/<id>/pools 或 /skills/<id>/pools 声明自定义池，实例 /units/.../pools 或 /items/.../pools 只保存绑定。`);
    }
    list(pool.contributors, 200, contribution => {
      fields(contribution, ['ownerKind', 'ownerId', 'maxBase'], ['initialMaxBase']);
      const ownerKey = `${contribution.ownerKind}/${contribution.ownerId}`;
      return id(contribution.ownerId) && owners.get(ownerKey) === pool.kind
        && num(contribution.maxBase, 0, Number.MAX_VALUE)
        && (!own(contribution, 'initialMaxBase') || num(contribution.initialMaxBase, 0, Number.MAX_VALUE)) && owners.delete(ownerKey);
    }, '资源池贡献者');
    if (owners.size) error(`资源池 ${key} 的贡献者未完整匹配：${[...owners.keys()].join('、')}`);
    if (own(pool, 'initialMax')) {
      const initialTotal = pool.contributors.reduce((sum, contribution) => sum + (contribution.initialMaxBase ?? contribution.maxBase), 0);
      requireThat(pool.initialMax === initialTotal, '资源池初始上限');
    }
    bindings.delete(key);
  }
  if (bindings.size) error(`资源池引用错误：${[...bindings.keys()].join('、')} 未在资源池表中声明（或存在无效 poolId）`);
  for (const unit of Object.values(state.units)) {
    for (const [kind, maxKey] of [['hp', 'maxHp'], ['mp', 'maxMp'], ['sp', 'maxSp']]) {
      const pool = pools[unit.pools?.[kind]];
      if (pool) {
        const initialKey = `initialMax${kind[0].toUpperCase()}${kind.slice(1)}`;
        const contributor = pool.contributors.find(row => row.ownerKind === 'unit' && row.ownerId === unit.id);
        requireThat(pool.current === unit[kind] && pool.max === unit[maxKey]
          && (!own(unit, initialKey) || unit[initialKey] === (contributor?.initialMaxBase ?? pool.initialMax ?? pool.max)), '原生资源镜像');
      }
    }
  }
}
function validateSummonLoadout(panel, state) {
  for (const skill of panel.skills ?? []) requireThat(has(state.skills, skill), `召唤技能引用 ${skill}`);
  for (const item of [panel.mainHand, panel.offHand, panel.shield, ...(panel.gear ?? [])].filter(Boolean)) {
    requireThat(has(state.equipment, item), `召唤装备引用 ${item}`);
  }
}

function validateSummonReferences(node, state) {
  if (!node || typeof node !== 'object') return;
  if (node.op === 'spawn' && node.entityKind === 'unit') {
    const { templateId, spawnPanel } = node.spec;
    if (templateId !== undefined) requireThat(has(state.summonTemplates, templateId), `召唤模板引用 ${templateId}`);
    if (spawnPanel) validateSummonLoadout(spawnPanel, state);
  }
  for (const child of Object.values(node)) validateSummonReferences(child, state);
}

const creatureTypeValue = value => text(value) || Array.isArray(value) && value.length <= 12 && Array.from(value).every(token => text(token));

function summonTemplateValue(v, state) {
  fields(v, ['name'], [...new Set([...carrierFields, ...summonTemplatePanelFields]), 'creatureType', 'ownerId', 'level', 'group', 'maxActive', 'stackPolicy', 'turnMode', 'durationUnit', 'remainingTurns', 'clusterCount', 'summonCount', ...lifecycleInstanceFields]);
  checkOptional(v, 'clusterCount', x => int(x, 2, 1000));
  checkOptional(v, 'summonCount', x => int(x, 1, 1000));
  for (const k of ['construct', 'invulnerable', 'noCellCost', 'unattributedDamage', 'removeOnOwnerHardControl']) checkOptional(v, k, x => typeof x === 'boolean');
  validateLifecycle(v, true);
  requireThat(text(v.name), '召唤模板名称');
  checkOptional(v, 'ownerId', owner => id(owner) && has(state.units, owner));
  checkOptional(v, 'level', x => int(x, 1, 100));
  checkOptional(v, 'group', id);
  checkOptional(v, 'maxActive', x => int(x, 1, 50));
  checkOptional(v, 'stackPolicy', x => ['replace', 'fifo', 'cap'].includes(x));
  checkOptional(v, 'remainingTurns', x => int(x, 1, 100));
  checkOptional(v, 'creatureType', creatureTypeValue);
  const spawnPanel = Object.fromEntries(summonTemplatePanelFields.filter(key => own(v, key)).map(key => [key, v[key]]));
  requireThat(validVmOpcode({ op: 'spawn', entityKind: 'unit', spec: { spawnPanel } }), '召唤模板面板');
  carrierFieldsValue(v, state);
  checkOptional(v, 'turnMode', x => ['independent', 'linked_group', 'linked_each', 'none'].includes(x));
  checkOptional(v, 'durationUnit', x => ['rounds', 'anchor_turns'].includes(x));
  validateSummonLoadout(spawnPanel, state);
}
function suspendedWindow(state, window) {
  const label = '/vm/suspendedSharedTurn';
  fields(window, ['start', 'end', 'started', 'ended', 'savedBudgets'], ['serials'], label);
  const { start, end, started, ended, savedBudgets } = window;
  requireThat(state.vm.activeExtraTurn && !state.vm.sharedTurn && int(start, 0, end)
    && int(end, start, state.order.length - 1), label);
  const members = new Set(state.order.slice(start, end + 1));
  list(started, members.size, key => members.has(key), `${label}/started`);
  const opened = new Set(started);
  list(ended, opened.size, key => opened.has(key), `${label}/ended`);
  requireThat(opened.size === started.length && new Set(ended).size === ended.length, label);
  if (own(window, 'serials')) table(window.serials, (value, key) => {
    requireThat(opened.has(key) && turnSerial(value), `${label}/serials`);
  });
  const saved = new Set();
  list(savedBudgets, 200, budget => {
    fields(budget, ['id', 'ap', 'used'],
      ['apMax', 'turnQuota', 'moved', 'movedCellsThisTurn', 'usedInspectThisTurn', 'usedLocateThisTurn', 'moveLockedThisTurn', 'hadPrecommitThisTurn', 'reactionAvailable', 'moveSpentPermille', 'moveBonusPermille', 'moveCarryInPermille', 'moveBanked', 'followupUsed'], `${label}/savedBudgets`);
    turnBudget(budget);
    if (!has(state.units, budget.id) || saved.has(budget.id)) return false;
    saved.add(budget.id);
    return true;
  }, `${label}/savedBudgets`);
}

function turnSchedule(state) {
  const { vm } = state;
  checkOptional(vm, 'turnSerial', turnSerial);
  checkOptional(vm, 'roundEndDispatched', value => value === true && !!vm.activeExtraTurn);
  if (vm.sharedTurn?.serials) table(vm.sharedTurn.serials, (value, id) => {
    requireThat(vm.sharedTurn.started.includes(id) && int(value, 0, vm.turnSerial ?? 0), '/vm/sharedTurn/serials');
  });
  const ids = new Set();
  function ticket(value, label) {
    fields(value, ['id', 'unitId', 'sourceId', 'timing', 'solo', 'grantedRound', 'grantedSerial'], [], label);
    requireThat(text(value.id, 256) && !ids.has(value.id) && has(state.units, value.unitId) && text(value.sourceId, 256)
      && ['after_current', 'round_end'].includes(value.timing) && typeof value.solo === 'boolean'
      && value.grantedRound === state.round && int(value.grantedSerial, 0, vm.turnSerial ?? 0), label);
    ids.add(value.id);
  }
  // Counts already include the active ticket. Only pending tickets consume additional room.
  const totals = new Map();
  let starts = 0;
  if (own(vm, 'extraTurnCounts')) table(vm.extraTurnCounts, (count, key) => {
    requireThat(int(count, 0, MAX_EXTRA_TURNS_PER_UNIT_ROUND), `/vm/extraTurnCounts/${key}`);
    totals.set(key, count);
    starts += count;
  });
  requireThat(starts <= MAX_EXTRA_TURNS_PER_ROUND, '/vm/extraTurnCounts');
  if (vm.activeExtraTurn != null) {
    ticket(vm.activeExtraTurn, '/vm/activeExtraTurn');
    requireThat(!vm.sharedTurn && totals.get(vm.activeExtraTurn.unitId) > 0, '/vm/activeExtraTurn');
  }
  let roundEnd = false;
  if (own(vm, 'extraTurnQueue')) list(vm.extraTurnQueue, MAX_EXTRA_TURNS_PER_ROUND - starts, (item, index) => {
    ticket(item, `/vm/extraTurnQueue/${index}`);
    if (item.timing === 'round_end') roundEnd = true;
    else if (roundEnd) return false;
    const count = (totals.get(item.unitId) ?? 0) + 1;
    totals.set(item.unitId, count);
    return count <= MAX_EXTRA_TURNS_PER_UNIT_ROUND;
  }, '/vm/extraTurnQueue');
  if (vm.suspendedSharedTurn != null) suspendedWindow(state, vm.suspendedSharedTurn);
}

export function validateState(s) {
  fields(s, ['scenarioId','title','mode','ruleset','round','turn','order','units','items','equipment','skills','grid','covers','interactives','rng','logs','outcome'], ['statusTemplates','zones','time','summonTemplates','spatialTerrain','spatialSerial','battleType','battleConclusion','heroicDowned','suppressingTeam','vm','pools','tape','scale','customElements','elementalPhysics','telegraphs','telegraphsSerial','initiativeScores','pendingPreempt','preemptCheckedRound']);
  checkOptional(s, 'elementalPhysics', value => ['off', 'standard'].includes(value));
  checkOptional(s, 'heroicDowned', value => typeof value === 'boolean');
  if (own(s, 'customElements')) validateCustomElements(s.customElements);
  requireThat(s.battleType === 'suppress' ? ['blue','red'].includes(s.suppressingTeam) : s.suppressingTeam === undefined, '压制方');
  checkOptional(s,'battleType',x=>typeof x==='string' && Object.hasOwn(MORALE,x));
  checkOptional(s,'battleConclusion',x=>typeof x==='string' && x.trim().length>0 && s.outcome != null);
  if (own(s, 'time')) {
    fields(s.time, ['raw','hour','minute','timeOfDay','calendar']);
    requireThat(text(s.time.raw, 500) && typeof s.time.calendar === 'string' && s.time.calendar.length <= 500 && int(s.time.hour, 0, 23)
      && int(s.time.minute, 0, 59) && s.time.timeOfDay === timeOfDay(s.time.hour, s.time.minute), 'time');
  }
  if (own(s, 'summonTemplates')) table(s.summonTemplates, u => summonTemplateValue(u, s));
  if (own(s, 'statusTemplates')) {
    statusTemplateTable(s.statusTemplates, s);
    for (const template of Object.values(s.statusTemplates)) validateSummonReferences(template.rules, s);
  }
  requireThat(id(s.scenarioId) && text(s.title) && s.mode === 'split' && ['protocol','sandbox'].includes(s.ruleset) && int(s.round, 1, 1000000) && int(s.rng, 0, 0xffffffff)
    && [null,'blue','red','draw'].includes(s.outcome), '战局');
  requireThat(Array.isArray(s.grid) && int(s.grid.length, 8, 20), '棋盘');
  const width = s.grid[0]?.length;
  requireThat(int(width, 8, 20), '棋盘宽度');
  if (own(s, 'scale')) {
    fields(s.scale, ['cellM', 'width', 'height', 'anchorTier'], ['explicit']);
    requireThat(num(s.scale.cellM, 1, 10000) && int(s.scale.anchorTier, 1, 7)
      && s.scale.width === width && s.scale.height === s.grid.length, '战场比例尺');
    checkOptional(s.scale, 'explicit', value => typeof value === 'boolean');
  } else requireThat(width === 10 && s.grid.length === 10, '棋盘比例尺');
  for (const row of s.grid) {
    requireThat(Array.isArray(row) && row.length === width, '棋盘行');
    for (const c of row) validateCell(c);
  }
  table(s.equipment, v => equipmentTemplate(v, s)); table(s.skills, v => skillTemplate(v, s));
  table(s.items, (v, k) => {
    fields(v, ['id','templateId'], ['name', 'sourceId', 'ownerId', 'counters', 'pools', ...carrierFields]);
    requireThat(v.id === k && has(s.equipment, v.templateId), '装备实例');
    checkOptional(v, 'name', text);
    checkOptional(v, 'sourceId', source => source === null || id(source));
    checkOptional(v, 'ownerId', owner => owner === null || id(owner));
    carrierFieldsValue(v, s, true);
    if (own(v, 'counters')) table(v.counters, value => requireThat(int(value, 0, 1e9), '原生计数器'));
    if (own(v, 'pools')) poolBindings(v.pools);
  });
  table(s.covers, (v, k) => {
    fields(v, ['id','name','x','y','material','hp','maxHp','cover'], ['z']);
    requireThat(!own(v,'z') || int(v.z,-4,8), '掩体高度');
    requireThat(v.id === k && text(v.name) && text(v.material) && inGrid(s, v.x, v.y) && s.grid[v.y][v.x].kind !== 'wall'
      && int(v.maxHp, 1, 1000000000) && int(v.hp, 0, v.maxHp) && int(v.cover, 0, 12), '掩体');
  });
  if (own(s, 'zones')) table(s.zones, (v, k) => zoneValue(v, k, s), 200);
  if (own(s, 'spatialSerial')) {
    fields(s.spatialSerial, [], ['item', 'summon', 'zone', 'terrain', 'cover']);
    requireThat(Object.values(s.spatialSerial).every(serial => int(serial, 0, Number.MAX_SAFE_INTEGER)), '空间实例编号');
  }
  if (own(s, 'spatialTerrain')) table(s.spatialTerrain, (v, k) => {
    fields(v, ['id', 'spec', 'cells', 'coverIds', 'persistent', 'remainingTurns']);
    requireThat(v.id === k && typeof v.persistent === 'boolean' && int(v.remainingTurns, 1, 100), '地形效果');
    list(v.cells, 400, cell => {
      fields(cell, ['x', 'y', 'before']);
      validateCell(cell.before);
      return inGrid(s, cell.x, cell.y);
    }, '地形变更');
    list(v.coverIds, 100, id, '临时掩体');
    requireThat(!(v.cells.length && v.coverIds.length) && validVmOpcode({ op: 'spawn', entityKind: v.coverIds.length ? 'cover' : 'terrain', spec: v.spec }), '地形声明');
  }, 64);
  table(s.interactives, (v, k) => {
    fields(v, ['id','name','x','y','kind','spent'], ['z','effect','radius','damage','statusId','healAmount']);
    requireThat(v.id === k && text(v.name) && inGrid(s, v.x, v.y) && (!own(v,'z') || int(v.z, -4, 8)) && s.grid[v.y][v.x].kind !== 'wall'
      && ['barrel','altar'].includes(v.kind) && (!own(v,'effect') || ['explode','heal','shield','restore'].includes(v.effect))
      && (!own(v,'radius') || int(v.radius, 0, 10)) && (!own(v,'damage') || int(v.damage, 0, 100000))
      && (!own(v,'healAmount') || v.effect === 'shield' && int(v.healAmount, 0, 100000))
      && (!own(v,'statusId') || v.effect !== 'explode' && typeof v.statusId === 'string' && !!getStatusTemplate(s, v.statusId))
      && typeof v.spent === 'boolean', '互动点');
  });
  const equipped = new Set();
  table(s.units, (v, k) => {
    unitValue(v, k, s);
    if (v.hp > 0 && !v.fled) requireThat(canOccupy(s, v.x, v.y, v), '棋子位置超容量或阻挡');
    const slots = [v.weapon, v.mainHand, v.offHand, v.shield, ...v.gear].filter(Boolean);
    for (const i of v.bagWeapons ?? []) {
      const t = s.equipment[s.items[i]?.templateId];
      requireThat(t?.damage && !slots.includes(i) && !equipped.has(i), '背包武器引用或归属');
      equipped.add(i);
    }
    for (const i of new Set(slots)) {
      const template = has(s.items, i) ? s.equipment[s.items[i].templateId] : null;
      const weaponSlot = i === v.weapon || i === v.mainHand || i === v.offHand;
      const isShieldSlot = i === v.shield;
      const isDamageItem = Boolean(template && own(template, 'damage'));
      requireThat(has(s.items, i) && !equipped.has(i) && (weaponSlot ? (isDamageItem || template?.kind === 'consumable') : isShieldSlot ? template?.kind === 'shield' : true), '装备引用或归属');
      equipped.add(i);
    }
    requireThat(v.skills.every(i => has(s.skills, i)) && new Set(v.skills).size === v.skills.length, '技能引用');
  });
  if (own(s, 'vm')) {
    const issue = vmStateIssue(s);
    if (issue) error(`${issue.path}：${issue.reason}`);
  }
  if (own(s, 'tape')) tapeValue(s.tape, s);
  validatePools(s);
  list(s.order, 200, x => has(s.units, x), '先攻队列');
  requireThat(new Set(s.order).size === s.order.length && int(s.turn, 0, Math.max(0, s.order.length - 1))
    && Object.values(s.units).every(u => u.summoned && ['linked_group', 'linked_each', 'none'].includes(u.turnMode)
      ? !s.order.includes(u.id) : u.hp <= 0 || s.order.includes(u.id)), '先攻索引');
  if (own(s, 'vm')) turnSchedule(s);
  checkOptional(s, 'telegraphsSerial', x => int(x, 0, Number.MAX_SAFE_INTEGER));
  checkOptional(s, 'preemptCheckedRound', x => int(x, 1, 1000000));
  if (own(s, 'initiativeScores')) {
    table(s.initiativeScores, (score) => requireThat(Number.isFinite(score), 'initiativeScores'));
  }
  if (own(s, 'pendingPreempt') && s.pendingPreempt !== null) {
    fields(s.pendingPreempt, ['unitId', 'skillIds', 'queue'], [], 'pendingPreempt');
    requireThat(has(s.units, s.pendingPreempt.unitId), 'pendingPreempt.unitId');
    list(s.pendingPreempt.skillIds, 64, id, 'pendingPreempt.skillIds');
    list(s.pendingPreempt.queue, 200, id, 'pendingPreempt.queue');
  }
  if (own(s, 'telegraphs')) {
    list(s.telegraphs, 200, tg => {
      fields(tg, ['id', 'actorId', 'skillId', 'createdRound', 'resolveInitiative', 'lockedOrigin', 'lockedAim', 'previewCells', 'cumDamageTaken', 'interruptOn', 'isFallbackOnly'],
        ['seq', 'skillName', 'linkedStatusId', 'fallbackAction'], 'telegraphs');
      requireThat(text(tg.id, 64) && has(s.units, tg.actorId) && validVmSourceSkillId(tg.skillId)
        && int(tg.createdRound, 1, s.round) && Number.isFinite(tg.resolveInitiative)
        && plain(tg.lockedOrigin) && inGrid(s, tg.lockedOrigin.x, tg.lockedOrigin.y)
        && pointValue(s, tg.lockedAim) && num(tg.cumDamageTaken, 0, 1e12)
        && plain(tg.interruptOn) && typeof tg.isFallbackOnly === 'boolean', 'telegraphs entry');
      list(tg.previewCells, 400, pt => pointValue(s, pt), 'telegraphs.previewCells');
      return true;
    }, 'telegraphs');
  }
  requireThat(Array.isArray(s.logs) && s.logs.length <= 100000, '日志');
  for (const log of s.logs) {
    fields(log, ['round','actor','type','text','detail'], ['positions']);
    requireThat(int(log.round, 1, s.round) && (log.actor === null || id(log.actor)) && text(log.type, 64) && text(log.text, 1000) && jsonTree(log.detail)
      && (!log.positions || plain(log.positions) && Object.values(log.positions).every(point => plain(point) && inGrid(s, point.x, point.y) && (!own(point,'z') || int(point.z,-4,20)))), '日志事件');
  }
  return s;
}
