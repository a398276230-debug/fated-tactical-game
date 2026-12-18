import { coverDamage, grantStatus, movementBudget, actionSkill, continueStrike, continueRound, continueFlushTelegraphs, handleTelegraphDamage, interruptTelegraphsFor, initializeSummonTurn, getStatusTemplate, statusLogDetail, preview, retargetStrike, mitigation, damageAfterFlatReduction, encounterNonlethal, insufficientHP, paySkillEquipmentCost, needsTarget, isAiControlled } from './combat.js';
import { answerVM, newEvent, newVM, pushFrame, scheduleHooks, stepVM } from './tactical-vm.js';
import { aggregateModifiers, applyStatMod, carrierEffectiveTier, collectRules, carrierScope, eventOwners } from './vm-carriers.js';
import { hasReflectionTag, isStatusImmune } from './vm-immunity.js';
import { authorityFor } from './vm-authority.js';
import { commitOps, continueCommit, continueLethal, scheduleCommit } from './vm-commit.js';
import { continueApplyStatus, continueCheck, continueRemoveStatus, continueEnvironmentalSave, removeStatus, ruleOps } from './vm-rules.js';
import { continueAction, perform, queueVMAction } from './vm-action.js';
import { createPool, getPool, initializeUnitPools, poolNumber, syncClusterCount, syncUnitPools, updatePoolCurrent } from './vm-pools.js';
import { clusterAttackCount, resolveClusterAreaScale } from './combat_protocol.js';
import { spatialOps, spatialContinuations, refreshFollowingZones, expireSpatialEffects } from './vm-spatial-ops.js';
import { elevation } from './spatial.js';
import { evaluateExpr } from './formula.js';
import { ruleAvailability } from './vm-rule-limits.js';
import { validVmSourceSkillId } from './vm-schema.js';
import { vmAttribution, normalizeProse } from './log-attribution.js';
import { actionActor, activeTurnOwnerId, currentTurnSerial, syncLinkedGroupSlots } from './turn-routing.js';
import { continueSpatialImpulse } from './element-impulse.js';

const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;
const values = table => Object.values(table ?? {});
const lookUp = (state, event, ownerId, name) => aggregateModifiers(state, ownerId, event).stats[name];
const mod = (state, event, ownerId, name, base) => applyStatMod(base, lookUp(state, event, ownerId, name));


export function recordVM(state, unit, type, text, detail = {}) {
  const positions = Object.fromEntries(Object.values(state.units).map(unit => [unit.id, { x: unit.x, y: unit.y, z: elevation(state, unit) }]));
  const cause = vmAttribution(state);
  const loggedDetail = cause ? { ...detail, attribution: cause } : detail;
  state.logs.push({ round: state.round, actor: unit?.id ?? null, type, text: normalizeProse(text), detail: loggedDetail, positions });
}

const handlers = {
  action: continueAction, commit: continueCommit, lethal: continueLethal, check: continueCheck,
  apply_status: continueApplyStatus, remove_status: continueRemoveStatus,
  ...spatialContinuations,
  spatial_impulse: continueSpatialImpulse,
  environment_save: continueEnvironmentalSave,
  strike: continueStrike,
  round: continueRound,
  flush_telegraphs: continueFlushTelegraphs,
};

export function initializeVMWorld(state) {
  state.vm ??= newVM();
  state.pools ??= {};
  const units = values(state.units);
  const holders = new Map();
  for (const unit of units) if (!unit.pools?.hp) initializeUnitPools(state, unit.id);
  for (const unit of units) {
    for (const id of [unit.mainHand, unit.weapon, unit.offHand, unit.shield, ...(unit.gear ?? []), ...(unit.bagWeapons ?? [])]) {
      const item = own(state.items, id);
      if (item) holders.set(item.id, unit);
    }
    syncUnitPools(state, unit);
  }
  for (const item of values(state.items)) {
    const context = { state, self: holders.get(item.id) ?? own(state.units, item.ownerId), item };
    for (const [key, definition] of Object.entries(own(state.equipment, item.templateId)?.pools ?? {})) {
      if (!getPool(state, item.id, key, 'item')) createPool(state, {
        ownerKind: 'item', ownerId: item.id, key, max: poolNumber(definition.cap, context),
        current: poolNumber(definition.initial, context), reloadable: definition.reloadable ?? false,
      });
    }
  }
}

export function advanceVMRound(state) {
  initializeVMWorld(state);
  state.vm.stepsRemaining = 2000;
  pushFrame(state, { native: 'round', ownerId: null, sourceId: null });
  stepVM(state, vmHost);
}

export function advanceVMSpatial(state, options = {}) {
  initializeVMWorld(state);
  if (state.vm.pendingAsk) return;
  const idle = !state.vm.stack.length;
  if (idle) state.vm.stepsRemaining = 2000;
  const parent = state.vm.stack.at(-1) ?? { ownerId: null, sourceId: null };
  expireSpatialEffects(state, vmHost, { advance: true, ...options, parent });
  if (idle) stepVM(state, vmHost);
}

export function advanceVMAnchorTurn(state, anchorUnitId) {
  initializeVMWorld(state);
  if (state.vm.pendingAsk) return;
  const idle = !state.vm.stack.length;
  if (idle) state.vm.stepsRemaining = 2000;
  const parent = state.vm.stack.at(-1) ?? { ownerId: anchorUnitId, sourceId: anchorUnitId };
  expireSpatialEffects(state, vmHost, { advance: true, anchorUnitId, parent });
  if (idle) stepVM(state, vmHost);
}

export function dispatchVMHook(state, hook, event) {
  initializeVMWorld(state);
  const parent = state.vm.stack.at(-1) ?? { sourceId: event.actorId };
  const idle = state.vm.stack.length === 0;
  if (idle) state.vm.stepsRemaining = 2000;
  if (hook === 'turn_start' || hook === 'turn_end') {
    const ticket = state.vm.activeExtraTurn;
    event = { ...event, extraTurn: Boolean(ticket), soloTurn: ticket?.solo === true };
  }
  scheduleHooks(state, parent, hook, newEvent(state, event), vmHost);
  if (idle) stepVM(state, vmHost);
}

export function removeVMStatus(state, target, status, reason, actor, detail) {
  initializeVMWorld(state);
  const parent = state.vm.stack.at(-1) ?? { sourceId: actor?.id };
  const idle = state.vm.stack.length === 0;
  if (idle) state.vm.stepsRemaining = 2000;
  const removed = removeStatus(state, target, status, reason, actor, vmHost, parent, detail);
  if (idle) stepVM(state, vmHost);
  return removed;
}

export function commitVMEffect(state, data) {
  initializeVMWorld(state);
  const parent = state.vm.stack.at(-1) ?? { ownerId: data.sourceId ?? data.targetId, sourceId: data.sourceId ?? null };
  const idle = !state.vm.stack.length;
  if (idle) state.vm.stepsRemaining = 2000;
  scheduleCommit(state, parent, { pool: 'hp', ...data });
  if (idle) stepVM(state, vmHost);
}

export const vmHost = {
  grantStatus, coverDamage,
  onTelegraphDamage: handleTelegraphDamage,
  onTelegraphHardControl(state, target, frame) {
    if (target?.id) interruptTelegraphsFor(state, target.id, 'hard_control', '强控', frame);
  },
  onTelegraphUnitDefeated(state, unitId, frame) {
    if (unitId) interruptTelegraphsFor(state, unitId, 'defeated', '阵亡', frame);
  },
  environmentalSave(state, parent, target, options) {
    const sourceId = own(state.units, parent?.sourceId)?.id ?? null;
    pushFrame(state, { native: 'environment_save', ownerId: sourceId ?? target.id, sourceId,
      ruleId: parent?.ruleId ?? null, carrier: parent?.carrier ?? null, attribution: parent?.attribution ?? null,
      scope: { target: { type: 'unit', id: target.id } }, data: { targetId: target.id, ...options } });
  },
  ops: { ...ruleOps, ...commitOps, ...spatialOps, perform },
  log: recordVM,
  isAI: isAiControlled,
  initializeSummonTurn,
  event: newEvent,
  hooks: (state, frame, hook, ref) => scheduleHooks(state, frame, hook, ref, vmHost),
  commit: scheduleCommit,
  opportunity(state, unit, center, profile, weapon) {
    pushFrame(state, { native: 'strike', ownerId: unit.id, sourceId: unit.id,
      data: { type: 'attack', x: center.x, y: center.y }, plan: { center, targets: [profile], hostile: true }, weapon });
  },
  followup(state, frame, weapon, profile) {
    pushFrame(state, { native: 'strike', ownerId: frame.ownerId, sourceId: frame.sourceId,
      eventRef: frame.eventRef, data: frame.data, plan: { center: profile, targets: [profile], hostile: frame.plan.hostile }, weapon, followup: true, started: true });
  },
  expireMatchingStatuses(state, hook, event) {
    const ids = new Set([event.actorId, event.targetId, ...eventOwners(state, hook, event)]);
    for (const id of ids) {
      const unit = own(state.units, id);
      for (const status of Object.values(unit?.statuses ?? {})) {
        const expires = [status.expireOn].flat().some(rule => rule?.hook === hook &&
          (rule.filter === undefined || evaluateExpr(rule.filter, carrierScope(state, {
            entity: status, carrier: { type: 'status', id: status.id, ownerId: id }, nativeOwnerId: id,
          }, id, event))));
        if (!expires) continue;
        removeStatus(state, unit, status, 'expired', unit, vmHost, { sourceId: id }, { hook });
      }
    }
  },
  rules(state, hook, event) {
    const entries = collectRules(state, hook, event);
    const actor = own(state.units, event.actorId);
    const skill = actionSkill(state, actor, event.skillId);
    const isHeld = actor?.skills?.includes(event.skillId);
    const actionRules = hook === 'active' || !isHeld ? skill?.rules : undefined;
    const usedItem = event.actionType === 'use_item' ? event.itemId : null;
    const carrier = usedItem || skill?.itemId ? { type: 'item', id: usedItem ?? skill.itemId }
      : skill ? { type: 'skill', id: event.skillId, ownerId: actor?.id } : null;
    const combined = [...entries, ...(event.rules ?? actionRules ?? []).filter(rule => rule.hook === hook).map(rule => ({
      rule, ownerId: event.actorId, sourceId: event.actorId, carrierOrder: -1, carrier,
      ...(skill && !event.rules && { sourceSkillId: event.skillId }),
      useKey: JSON.stringify([event.actorId, usedItem ?? event.skillId, rule.id]),
    }))];
    if (state.ruleset !== 'protocol') return combined;
    const attacker = own(state.units, event?.rootActionActorId ?? event?.actorId);
    return combined.filter(entryItem => {
      if (!attacker || !entryItem.ownerId || entryItem.ownerId === attacker.id) return true;
      const defender = own(state.units, entryItem.ownerId);
      if (!defender || !attacker.team || !defender.team || attacker.team === defender.team) return true;
      const c = entryItem.carrier;
      const cEntity = c?.type === 'status' ? own(defender.statuses, c.id)
        : c?.type === 'skill' ? own(state.skills, c.id)
        : c?.type === 'item' ? { ...own(state.equipment, own(state.items, c.id)?.templateId), ...own(state.items, c.id) }
        : c?.type === 'zone' ? own(state.zones, c.id)
        : c?.type === 'unit' ? defender : null;
      if (!hasReflectionTag(cEntity)) return true;
      const auth = authorityFor(state, c ?? { type: 'unit', id: defender.id }, defender.id);
      const effTier = carrierEffectiveTier(state, c, defender);
      if (auth.authorityRank < 8 && (attacker.tier ?? 1) - effTier >= 2) {
        recordVM(state, attacker, 'status_immune', `${attacker.name}跨级压制（ΔT≥2），免疫${cEntity?.name ?? '攻击反射'}`,
          { targetId: attacker.id, sourceId: defender.id, tierSuppressed: true, reflectionSuppressed: true });
        return false;
      }
      return true;
    });
  },
  enterRule(state, frame, key) {
    const { rule } = frame;
    const { usesLeft, cooldownRemaining, sameTurn, turnUsed, roundUsed, stamp } = ruleAvailability(state, rule, key);
    if (usesLeft <= 0 || cooldownRemaining > 0) return false;
    if (rule.usesPerBattle !== undefined) (state.vm.uses ??= {})[key] = (own(state.vm.uses, key) ?? 0) + 1;
    if (rule.usesPerTurn !== undefined || rule.usesPerRound !== undefined || rule.cooldownTurns !== undefined) {
      const turnSerial = currentTurnSerial(state);
      const vm = state.vm;
      const shared = vm.sharedTurn ?? vm.suspendedSharedTurn;
      // The first regular phase uses the compact v11 stamp. Independent
      // turns always carry their clock, including after a legacy restore.
      const explicitClock = turnSerial != null && (turnSerial !== 1 || shared || vm.activeExtraTurn);
      let sharedCounts;
      if (shared && rule.usesPerTurn && stamp?.round === state.round) {
        sharedCounts = { ...stamp.sharedCounts };
        const previous = shared.serials?.[state.order[stamp.turn]];
        if (!sameTurn && previous != null && (stamp.turnSerial ?? previous) === previous) sharedCounts[previous] = stamp.count;
        delete sharedCounts[turnSerial];
      }
      (vm.ruleTurns ??= {})[key] = { round: state.round, turn: state.turn,
        ...(explicitClock && { turnSerial }), count: turnUsed + 1,
        ...(sharedCounts && Object.keys(sharedCounts).length && { sharedCounts }),
        ...(rule.usesPerRound !== undefined && { roundCount: roundUsed + 1 }) };
    }
    return true;
  },
  continue(env) {
    const handler = own(handlers, env.frame.native);
    if (!handler) throw new Error(`未知结算阶段 ${env.frame.native}`);
    handler(env);
  },
  resource: (state, unit, key) => {
    if (!unit) return undefined;
    if (key === 'move') return movementBudget(state, unit).remainingCells;
    if (key === 'attack' || key === 'action') return Math.max(0, (unit.turnQuota?.[key] ?? 1) - (unit.used?.[key] ?? 0));
    if (key === 'reaction') return unit.reactionAvailable === false ? 0 : 1;
    return getPool(state, unit.id, key)?.current;
  },
  statusTemplate: getStatusTemplate,
  statusLogDetail,
  flag: (state, unit, flag) => aggregateModifiers(state, unit.id).flags[flag] === true,
  stat: (state, unit, key) => mod(state, {}, unit.id, key, unit.stats?.[key] ?? 0),
  checkBonus: (state, unit, event) => mod(state, event, unit.id, 'checkBonus', 0)
    + (event.checkKind === 'save' ? mod(state, event, unit.id, 'resistBonus', 0) : 0),
  advantage: (state, unit, event) => mod(state, event, unit.id, 'advantage', 0),
  resistBonus: (state, unit, event) => mod(state, event, unit.id, 'resistBonus', 0),
  dcBonus: (state, unit, event) => mod(state, event, unit.id, 'dcBonus', 0),
  isImmune: (state, unit, key, frame) => {
    const event = frame?.eventRef ? state.vm?.events?.[frame.eventRef] : undefined;
    const source = own(state.units, event?.actorId ?? event?.sourceId ?? frame?.sourceId);
    return isStatusImmune(state, unit, key, source, { collectRules, carrierScope });
  },
  prepareDamage(state, source, target, data) {
    const { damageType } = data;
    const event = { damageType, actorId: source?.id ?? null, targetId: target.id, weaponTemplateId: data.weaponTemplateId ?? null,
      weaponId: data.weaponId ?? null, actionType: data.actionType ?? null, skillId: data.skillId ?? null, backstab: data.backstab ?? false,
      melee: data.melee ?? false, critical: data.critical ?? false,
      ratingMultiplier: data.ratingMultiplier ?? 1,
      ...(typeof data.intent === 'string' && { intent: data.intent }) };
    if (source && vmHost.flag(state, source, 'harmless')) return 0;
    let amount = data.amount;
    if (source) {
      amount += mod(state, event, source.id, 'damageFlat', 0);
      amount = mod(state, event, source.id, 'damageMult', amount);
    }
    const pierce = data.armorPierce ?? { flat: source ? mod(state, event, source.id, 'armorPierce', 0) : 0,
      percent: source ? mod(state, event, source.id, 'armorPiercePercent', 0) : 0 };
    const context = { ...event, attacker: source, intercepting: data.intercepted, ignoreArmor: data.ignoreArmor };
    const reduction = mitigation(state, target, damageType, data.direct !== false, pierce, context);
    let areaScale = 1;
    if (Number.isFinite(data.areaTotalScale) && !data.redirected) {
      areaScale = data.areaTotalScale;
    } else if (data.areaSpec && (data.direct !== false || data.allowIndirectArea)) {
      areaScale = resolveClusterAreaScale(state, target, data.areaSpec).areaTotalScale;
    } else if (data.isArea && data.direct !== false && (target.mc ?? 1) >= 2) {
      areaScale = Math.round(target.mc * (data.shapeCoverage ?? 1) * 1000) / 1000;
    }
    const clusterStrikes = Number.isFinite(data.clusterStrikes)
      ? data.clusterStrikes
      : (data.actionType === 'attack' && data.direct !== false && source?.cluster
        ? clusterAttackCount(source, { disrupted: aggregateModifiers(state, source.id, event).clusterDisrupted })
        : 1);
    const postDrScale = areaScale * clusterStrikes;
    if (damageType === 'true' && state.ruleset !== 'protocol') {
      amount = mod(state, event, target.id, 'incomingDamageMult', amount);
      return Math.max(0, (source ? mod(state, event, source.id, 'finalDamageMult', amount) : amount) * postDrScale);
    }
    if (data.direct === false) {
      const reduced = Math.floor(amount * reduction.multiplier * (1 - reduction.attributeReduction));
      amount = Math.max(0, reduced - (reduction.multiplier === 1 ? Math.ceil(reduction.armor) : 0));
    } else {
      amount *= reduction.multiplier * (1 - reduction.attributeReduction);
      amount *= reduction.armorMultiplier;
    }
    amount = damageAfterFlatReduction(state, target, amount, context);
    amount *= 1 - reduction.dr;
    return Math.max(0, (source ? mod(state, event, source.id, 'finalDamageMult', amount) : amount) * postDrScale);
  },
  preserveLife: encounterNonlethal,
  rejectAction(state, actor, action, error) {
    if (error !== insufficientHP) return false;
    recordVM(state, actor, 'skill_rejected', error, { skillId: action.skillId });
    return true;
  },
  prepareHeal(state, source, target, data) {
    if (source && vmHost.flag(state, source, 'harmless')) return 0;
    const event = { actorId: source?.id ?? null, targetId: target.id, actionType: data.actionType ?? null,
      ...(typeof data.intent === 'string' && { intent: data.intent }) };
    const scaled = source ? mod(state, event, source.id, 'healingMult', data.amount) : data.amount;
    return Math.max(0, mod(state, event, target.id, 'incomingHealMult', scaled));
  },
  prepareConvertedHeal(state, source, target, baseAmount, data) {
    if (source && vmHost.flag(state, source, 'harmless')) return 0;
    const event = { actorId: source?.id ?? null, targetId: target.id, actionType: data.actionType ?? null,
      ...(typeof data.intent === 'string' && { intent: data.intent }) };
    return Math.max(0, mod(state, event, target.id, 'incomingHealMult', baseAmount));
  },
  planAction(state, actor, action, overrides) {
    // Preview against the invoking actor, including recursive actions by a different unit.
    const unit = { ...actor };
    if (overrides.free) Object.assign(unit, { hp: unit.maxHp, mp: unit.maxMp, sp: unit.maxSp });
    if (overrides.ignoreSlots) Object.assign(unit, { ap: 2, turnQuota: { attack: Math.max(1, unit.turnQuota?.attack ?? 1), action: Math.max(1, unit.turnQuota?.action ?? 1) }, used: { attack: 0, action: 0 } });
    const skill = actionSkill(state, actor, action.skillId);
    const view = { ...state, ...(overrides.ignoreSlots && { pendingPreempt: undefined }), units: { ...state.units, [actor.id]: unit } };
    const planned = preview(view, action, { actingUnit: unit, simulateRules: false, actionOrigin: overrides.origin,
      ignoreRange: overrides.ignoreRange === true, ignoreLOS: overrides.ignoreLOS === true,
      deferGeometry: overrides.deferGeometry === true,
      allowEmptyAim: overrides.allowEmptyAim === true, ignoreTaunt: overrides.ignoreTaunt === true,
      limitClock: state });
    if (!planned.ok) return planned;
    if (needsTarget(action.type) && action.x === undefined && !planned.center) return { ok: false, error: '缺少目标坐标' };
    if (overrides.interactiveId && planned.interactiveId !== overrides.interactiveId) return { ok: false, error: '原互动点已不可用' };
    const primary = planned.targets?.find(row => row.id === planned.targetId) ?? planned.targets?.[0];
    const basePower = evaluateExpr(skill?.power, { state, self: actor, source: actor, attacker: actor, units: state.units });
    const formationBonus = skill?.formation && actor.cluster
      ? (skill.formation.bonusPower ?? 0) * Math.max(0, (actor.cluster.count ?? 0) - (skill.formation.minCount ?? 0))
      : 0;
    const power = skill?.power == null && !skill?.formation ? 0
      : primary?.power ?? ((Number.isFinite(basePower) ? basePower : 0) + formationBonus);
    return { ...planned, center: planned.center ?? { x: action.x ?? actor.x, y: action.y ?? actor.y }, targetIds: planned.corpseId ? [planned.corpseId] : (planned.targets ?? []).filter(row => row.kind !== 'cover').map(row => row.id),
      costTemplate: skill ?? (planned.poolCostId ? { resourceCost: { resource: planned.poolCostId } } : null),
      power, initiativeBonus: skill?.initiativeBonus ?? 0, isSingle: planned.shape == null || planned.shape === 'single',
      isRanged: planned.actionContext.isRanged, damageType: planned.actionContext.damageType,
      weaponTemplateId: planned.actionContext.weaponTemplateId };
  },
  payAction(state, actor, plan, event, overrides) {
    if (!overrides.ignoreSlots && plan.ap > 0) {
      actor.ap -= plan.ap;
      for (const slot of plan.ap === 2 ? ['attack', 'action'] : plan.slot ? [plan.slot] : []) {
        actor.used[slot]++;
        syncLinkedGroupSlots(state, actor, slot, actor.used[slot]);
      }
    }
    if (overrides.free) return;
    const scaledPoolCost = amount => Math.max(0, Math.floor(amount * (event.costScale ?? 1)));
    const resourceChanges = [];
    const equipChange = paySkillEquipmentCost(state, actor, plan.costTemplate, scaledPoolCost(event.poolCost ?? 0));
    if (equipChange) resourceChanges.push(equipChange);
    for (const [resource, amount] of plan.extraPoolCosts ?? []) {
      const cost = scaledPoolCost(amount);
      const pool = getPool(state, actor.id, resource);
      if (!cost || !pool) continue;
      const { before, after } = updatePoolCurrent(state, pool.id, 'sub', cost);
      recordVM(state, actor, 'resource', `${actor.name} · ${resource} ${before} → ${after}`,
        { targetId: actor.id, resource, amount: before - after, before, after });
      if (after !== before) resourceChanges.push({ pool: resource, previous: before, change: after - before });
    }
    for (const key of ['hp', 'mp', 'sp']) {
      const extra = key === 'mp' ? (plan.aoeExtraMpCost ?? 0) : key === 'sp' ? (plan.aoeExtraSpCost ?? 0) : 0;
      const cost = Math.max(0, Math.floor(((event[`${key}Cost`] ?? 0) + extra) * (event.costScale ?? 1)));
      if (!cost) continue;
      const pool = getPool(state, actor.id, key);
      const { before, after } = updatePoolCurrent(state, pool.id, 'sub', cost, { minRemain: key === 'hp' ? 1 : 0 });
      if (key === 'hp' && actor.cluster) syncClusterCount(state, actor, 'damage', before);
      recordVM(state, actor, 'resource', `${actor.name}因${plan.name}消耗${before - after}点 ${key.toUpperCase()}`,
        { targetId: actor.id, resource: key, amount: before - after, before, after,
          ...(extra > 0 && { aoeDeltaP: plan.aoeDeltaP, aoeExtraCost: Math.floor(extra * (event.costScale ?? 1)) }) });
      if (after !== before) resourceChanges.push({ pool: key, previous: before, change: after - before });
    }
    if (resourceChanges.length) {
      const parent = state.vm.stack.at(-1) ?? { ownerId: actor.id, sourceId: actor.id };
      for (const item of [...resourceChanges].reverse()) {
        const resEventRef = newEvent(state, {
          actorId: actor.id,
          targetId: actor.id,
          pool: item.pool,
          previous: item.previous,
          change: item.change,
          actionType: event.actionType ?? null,
          skillId: event.skillId ?? null,
        });
        scheduleHooks(state, parent, 'after_resource', resEventRef, vmHost);
      }
    }
  },
  runAction({ state, frame, actor, plan, event, overrides }) {
    event.power *= overrides.scale ?? 1;
    event.power *= event.damageScale ?? 1;
    const skill = own(state.skills, event.skillId);
    if (skill?.backpackItem) {
      const before = actor.inventory[event.skillId];
      actor.inventory[event.skillId] = before - 1;
      recordVM(state, actor, 'item_spent', `${actor.name}消耗${skill.name}（数量 ${before} → ${before - 1}）`,
        { itemId: event.skillId, before, after: before - 1 });
    }
    const name = plan.name ?? skill?.name ?? '技能';
    const intent = plan.isSingle ? plan.intent ?? 'normal' : 'normal';
    const covers = !event.redirectTarget && !event.replaceTarget ? (plan.targets ?? []).filter(profile => profile.kind === 'cover') : [];
    recordVM(state, actor, 'action', `${actor.name}：${name}`, {
      action: frame.data.action, targetId: event.targetId, intent, attackSource: name,
      attackTargets: [...event.targets.map(id => ({ unit: id })), ...covers.map(profile => ({ cover: profile.name }))],
      ap: plan.ap, mp: plan.mp, sp: plan.sp,
      ...(plan.aoeDeltaP > 0 && { aoeDeltaP: plan.aoeDeltaP, aoeExtraMpCost: plan.aoeExtraMpCost ?? 0, aoeExtraSpCost: plan.aoeExtraSpCost ?? 0 }),
      remainingAP: actor.ap,
    });
    const targets = event.targets.filter(id => id !== plan.corpseId).map(id => (plan.targets ?? []).find(profile => profile.id === id)
      ?? retargetStrike(state, actor, frame.data.action, state.units[id], plan));
    targets.push(...covers);
    pushFrame(state, { native: 'strike', ownerId: actor.id, sourceId: actor.id, eventRef: frame.eventRef,
      data: frame.data.action, plan: { ...plan, targets }, beforeTargetPosition: frame.beforeTargetPosition, scale: overrides.scale ?? 1 });
    scheduleHooks(state, frame, 'active', frame.eventRef, vmHost);
  },
};

export function vmStateIssue(state) {
  const { vm, pools } = state;
  const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
  const issue = (path, reason) => ({ path, reason });
  if (!plain(vm)) return issue('/vm', 'VM 必须为对象');
  if (!Array.isArray(vm.stack) || vm.stack.length > 64) return issue('/vm/stack', '栈必须为至多 64 帧的数组');
  if (!plain(vm.events)) return issue('/vm/events', '事件表必须为对象');
  if (!Number.isSafeInteger(vm.serial) || vm.serial < 0) return issue('/vm/serial', '序列必须为非负安全整数');
  if (!Number.isInteger(vm.stepsRemaining)) return issue('/vm/stepsRemaining', '步数必须为整数');
  if (Boolean(vm.stack.length) !== Boolean(vm.pendingAsk)) return issue('/vm/pendingAsk', '必须与非空 VM 栈成对存在');
  if (!plain(pools)) return issue('/pools', '资源池表必须为对象');
  const shared = vm.sharedTurn;
  if (shared !== undefined) {
    if (!plain(shared)) return issue('/vm/sharedTurn', '共享回合必须为对象');
    if (!Number.isInteger(shared.start) || shared.start < 0) return issue('/vm/sharedTurn/start', '起点超出队列');
    if (!Number.isInteger(shared.end) || shared.end < shared.start || shared.end >= (state.order?.length ?? 0)) return issue('/vm/sharedTurn/end', '终点超出共享窗口');
    for (const key of ['started', 'ended']) if (!Array.isArray(shared[key]) || !shared[key].every(id => typeof id === 'string')) return issue(`/vm/sharedTurn/${key}`, '必须为单位 ID 数组');
  }
  for (const key of ['startingTurn', 'endingTurn']) {
    const id = vm[key];
    if (id === undefined) continue;
    const closingMember = key === 'endingTurn' && !vm.activeExtraTurn && shared?.started.includes(id)
      && !shared.ended.includes(id) && state.order.slice(shared.start, shared.end + 1).includes(id);
    if (!vm.pendingAsk || typeof id !== 'string' || !own(state.units, id)
        || (id !== activeTurnOwnerId(state) && !closingMember) || (key === 'startingTurn' && vm.endingTurn !== undefined)) {
      return issue(`/vm/${key}`, '挂起回合与当前单位不一致');
    }
  }
  const remaining = vm.endingStatuses;
  if (remaining !== undefined && (!vm.endingTurn || !Array.isArray(remaining)
      || !remaining.every(id => typeof id === 'string'))) return issue('/vm/endingStatuses', '回合结束状态列表无效');
  for (const key of ['stack', 'events']) for (const [id, record] of Object.entries(vm[key])) {
    if (!plain(record)) return issue(`/vm/${key}/${id}`, '记录必须为对象');
    if (Object.hasOwn(record, 'sourceSkillId') && !validVmSourceSkillId(record.sourceSkillId)) return issue(`/vm/${key}/${id}/sourceSkillId`, '技能 ID 无效');
  }
  for (const [id, pool] of Object.entries(pools)) {
    if (!plain(pool) || !['hp', 'mp', 'sp', 'custom'].includes(pool.kind)) return issue(`/pools/${id}/kind`, '资源池种类无效');
    if (!Number.isFinite(pool.max) || pool.max < (pool.kind === 'hp' ? 1 : 0)) return issue(`/pools/${id}/max`, '资源池上限无效');
    if (!Number.isFinite(pool.current) || pool.current < 0 || pool.current > pool.max) return issue(`/pools/${id}/current`, '资源池余额超出上限');
  }
  for (const unit of Object.values(state.units ?? {})) {
    for (const [key, maximum] of [['hp', 'maxHp'], ['mp', 'maxMp'], ['sp', 'maxSp']]) {
      const id = own(unit.pools, key), pool = own(pools, id);
      if (!pool || pool.kind !== key) return issue(`/units/${unit.id}/pools/${key}`, `缺失或不匹配的资源池 ${id}`);
      if (!Array.isArray(pool.contributors) || !pool.contributors.some(c => c?.ownerKind === 'unit' && c.ownerId === unit.id)) return issue(`/pools/${id}/contributors`, `缺失单位 ${unit.id} 的贡献份额`);
      for (const [field, ledger] of [[key, 'current'], [maximum, 'max']]) if (unit[field] !== pool[ledger]) {
        return issue(`/units/${unit.id}/${field}`, `${unit[field]} 与 /pools/${id}/${ledger}=${pool[ledger]} 不一致`);
      }
    }
  }
  return state.tape === undefined || Array.isArray(state.tape) ? null : issue('/tape', '磁带必须为数组');
}

export const validVmState = state => vmStateIssue(state) === null;

export function resolveVMAction(state, action, { actor = actionActor(state, action), dryRun = false, overrides = {} } = {}) {
  if (dryRun) {
    state = structuredClone(state);
    actor = own(state.units, actor?.id);
  }
  initializeVMWorld(state);
  if (action.type === 'answer') answerVM(state, action, vmHost);
  else {
    if (state.vm.stack.length || state.vm.pendingAsk) throw new Error('请先回答当前战斗选择');
    if (!actor) throw new Error('没有行动者');
    state.vm.stepsRemaining = 2000;
    queueVMAction(state, { actorId: actor.id, action, overrides, record: true });
  }
  const runOptions = { dryRun, onCancel(event) {
    this.canceled = true;
    this.cancelReason = event.cancelReason || '行动被规则拦截';
  } };
  const result = stepVM(state, vmHost, runOptions);
  refreshFollowingZones(state, vmHost);
  return { ...result, canceled: Boolean(runOptions.canceled), cancelReason: runOptions.cancelReason ?? null,
    ...(dryRun && { state }) };
}
