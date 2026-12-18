import { atBattleEdge, aoeCells, canStep, cellAt as tileAt, cellStepCost, coverAt, coverBetween, distance3D as distance,
  elevation, canDisplaceStep, facingArc, facingToward as signFacing, gridDistance as near, hasLOS,
  isFlanked as flank, isGround as ground, movementOptions, unitAt, unitsAt, canOccupy, supercoverLine, displacementDrop, displacementBlocker } from './spatial.js';
import { critChance as criticalOdds, rollD20, rollProtocolD20, rollDice, rollDie,
  saveChance as saveOdds } from './rng.js';
import { isRangedMain, stanceFor, stanceLabel, stanceRules, distanceTier, ratingFor, sizeHitModifier, meleeMultiplier, intentCheck, INTENTS, RATING_TABLE, MORALE, moraleModifiers, moraleLabels, moraleResult, initiative as protocolInitiative, typedArmor, damageAttributeReduction, TIER_CELL_M, scaledCells, scaledTemplate, sizeFor, BL_SIZE_TABLE, shapeCoverageFor, clusterAttackCount, resolveClusterAreaScale } from './combat_protocol.js';

import { elementMitigationCategory, elementTraits } from './elements.js';
import { applyMediumEntry, hasIceEntry, isMedium, mediumRank } from './element-media.js';
import { previewSpatialImpulse, resolveSpatialImpulse } from './element-impulse.js';
import { validVmExpiry as validExpiry, normalizeGrantedProgram, MAX_EXTRA_TURNS_PER_ROUND } from './vm-schema.js';
import { evaluateExpr } from './formula.js';
import { zoneContains } from './vm-select.js';
import { aggregateModifiers, applyStatMod, collectRules, itemRules, incomingDistanceOffset, carrierScope, carrierEffectiveTier, carrierSuppressionFor, isHardControlled, unitSkipped, reactionBlocked } from './vm-carriers.js';
import { actionStatuses, getStatusTemplate, STATUSES, PHYSICAL_STATUSES } from '../presets/status-defaults.js';
import { ruleAvailability } from './vm-rule-limits.js';
import { resolveVMAction, dispatchVMHook, initializeVMWorld, removeVMStatus, commitVMEffect, advanceVMSpatial, advanceVMAnchorTurn, advanceVMRound, vmHost } from './vm-runtime.js';
import { askReaction, askEntityChoice, pushFrame, stepVM } from './tactical-vm.js';
import { queueVMAction } from './vm-action.js';
import { refreshFollowingZones } from './vm-spatial-ops.js';
import { getPool, syncClusterCount, updatePoolCurrent } from './vm-pools.js';
import { movementProgressText } from './log-attribution.js';
import { authorityContest, authorityFor, authorityProse, compareAuthority, protectionCarrier } from './vm-authority.js';
import { resolveStatusApplication } from './status-application.js';
import { cleanupSourceBoundEntities, cleanupOwnerHardControlEntities, pruneExtraTurnQueue, clearTurnSchedule } from './vm-lifecycle.js';
import { actionActor, activeTurnOwnerId, currentTurnSerial, linkedTurnMembers, canRouteActor, isLinkedMode, linkedGroupKey, linkedUnitsOf as routedLinkedUnitsOf, manualSharedWindowIndices } from './turn-routing.js';
export { getStatusTemplate, STATUSES };
export const corpses = state => Object.values(state.units).filter(unit => unit.hp <= 0 && !unit.fled && !unit.corpseConsumed);


function randomDie(state, sides) {
  const { rng, value } = rollDie(state.rng, sides);
  state.rng = rng;
  return value;
}

const values = object => Object.values(object ?? {});
const alive = unit => unit && unit.hp > 0;
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
export const living = state => values(state.units).filter(unit => alive(unit) && !unit.fled).sort(byId);
const sameCell = (a, b) => a.x === b.x && a.y === b.y;
const pos = (x, y) => ({ x, y });
const pointAt = (state, at) => ({ x:at.x, y:at.y, z:elevation(state, at) });
const key = (x, y) => `${x},${y}`;
const stat = (unit, id) => Number(unit.stats?.[id] ?? 0);
const clamp = (number, min, max) => Math.max(min, Math.min(max, number));
const vmFlag = (state, unit, name, context = {}) => aggregateModifiers(state, unit.id, modifierEvent(unit, context)).flags[name] === true;
const sightOptions = (state, observer, target) => ({
  ignoreObscure: Boolean(observer?.id && state.elementalPhysics !== 'off'
    && values(state.zones).some(zone => zone.blocksLOS === true)
    && vmFlag(state, observer, 'trueSight', { target })),
});
const clearSight = (state, from, to, observer = from) => hasLOS(state, from, to, sightOptions(state, observer, to));
const statusOf = (unit, id) => Object.hasOwn(unit.statuses ?? {}, id) ? unit.statuses[id] : undefined;
export const currentUnit = state => tableEntry(state.units, activeTurnOwnerId(state));
export function isAiControlled(state, unit) {
  return Boolean(unit && (unit.team === 'red' || aggregateModifiers(state, unit.id).controlPolicy.mindControl));
}

export function canUnitUseItems(state, unit) {
  return Boolean(unit && unit.team === 'blue' && !unit.summoned && !isAiControlled(state, unit));
}

function record(state, unit, type, text, detail = {}) {
  const actor = typeof unit === 'string' ? unit : unit?.id ?? null;
  const positions = Object.fromEntries(values(state.units).map(current => [current.id, pointAt(state, current)]));
  const event = { round: state.round, actor, text, type, detail, positions };
  state.logs.push(event);
  return event;
}

function tableEntry(table, id) { return Object.hasOwn(table ?? {}, id) ? table[id] : undefined; }

function equipmentFor(state, instanceId) {
  const instance = tableEntry(state.items, instanceId);
  const template = tableEntry(state.equipment, instance?.templateId);
  return { instance, template, rules: template?.rules ?? [] };
}
const isWeapon = template => template?.kind === 'weapon' || Boolean(template?.damage && !template.kind);
const gearFor = (state, unit) => (unit.gear ?? []).map(id => equipmentFor(state, id)).filter(({template}) => !isWeapon(template) && template?.kind !== 'shield');
export function loadoutStance(state, unit) {
  const main = equipmentFor(state, unit.mainHand ?? unit.weapon).template;
  const off = equipmentFor(state, unit.offHand).template;
  return stanceFor({ mainHand: main?.boundTo && main.boundTo !== unit.id ? null : main,
    offHand: off?.kind === 'consumable' && unit.attunementCharges === 0 ? null : off,
    shield: equipmentFor(state, unit.shield).template });
}
const effectiveStance = (state, unit) => unit.stance ?? loadoutStance(state, unit);
export function switchableWeapons(state, unit, { includeBag = canUnitUseItems(state, unit) } = {}) {
  const main = unit.mainHand ?? unit.weapon;
  const bag = includeBag ? unit.bagWeapons ?? [] : [];
  return [...new Set([...(isWeapon(equipmentFor(state, main).template) ? [unit.offHand, ...(unit.gear ?? [])] : []), ...bag])].filter(id => {
    if (!id || id === main) return false;
    const { template } = equipmentFor(state, id);
    return isWeapon(template) && (!template.boundTo || template.boundTo === unit.id)
      && !(template.twoHanded && (unit.offHand || unit.shield));
  });
}
const equipped = (state, unit) => [...new Set([unit.mainHand ?? unit.weapon, unit.offHand, unit.shield, ...gearFor(state, unit).map(g => g.instance?.id)].filter(Boolean))].map(id => equipmentFor(state, id)).filter(({ template }) => !template?.boundTo || template.boundTo === unit.id);
const effectiveStat = (state, unit, key) => modStat(state, unit, key, stat(unit, key));
const resolveDC = (state, actor, dc) => evaluateExpr(dc, { state, self: actor, source: actor, round: state.round, turn: state.turn }) ?? 12;

const resourcePool = (state, unit, resource, instance) => {
  for (const item of equipped(state, unit)) {
    if (instance && item.instance !== instance) continue;
    const effect = tableEntry(item.template?.pools, resource);
    const pool = effect && getPool(state, item.instance.id, resource, 'item');
    if (pool) return { item, effect, amount: pool.current };
  }
  return null;
};

export function stealthCheck(state, unit, d20, dc) {
  const bonus = 0;
  return { total: d20 + bonus, bonus, success: d20 + bonus >= dc };
}

export const shieldTotal = unit => values(unit.statuses).reduce((total, status) => total + (status.category === 'shield' ? status.vars?.shieldAmount ?? 0 : 0), 0);

export function grantStatus(state, unit, statusId, options = {}) {
  const template = getStatusTemplate(state, statusId);
  if (!unit || !template) throw new Error(`未知状态：${statusId}`);
  if (!alive(unit) || unit.fled) return null;
  if (unit.invulnerable && Object.hasOwn(PHYSICAL_STATUSES, statusId)) return null;
  unit.statuses ??= {};
  const statusOpts = unit.cluster && options.isArea === undefined ? { ...options, isArea: false } : options;
  const result = resolveStatusApplication({ ...state, statusTemplates: { ...state.statusTemplates, [statusId]: template } }, unit, statusId, statusOpts, { strict: true });
  if (!result) return null;
  const wasControlled = isHardControlled(state, unit);
  if (result.previousKey && result.previousKey !== result.slotKey) delete unit.statuses[result.previousKey];
  unit.statuses[result.slotKey] = result.nextStatus;
  record(state, result.nextStatus.sourceId ?? unit.id, 'status', `${unit.name}获得${template.name} ×${result.nextStatus.stacks}`,
    statusLogDetail(unit, result.nextStatus));
  if (!wasControlled && isHardControlled(state, unit)) {
    const parent = state.vm?.stack?.at(-1) ?? { sourceId: result.nextStatus.sourceId ?? unit.id };
    cleanupOwnerHardControlEntities(state, unit.id, '主控受强控消散', vmHost, parent);
    interruptTelegraphsFor(state, unit.id, 'hard_control', '强控');
  }
  return result.nextStatus;
}

export function statusLogDetail(unit, status) {
  const { id: statusId, category, stacks, remainingTurns, durationType, vars, mods, rules, flags, expireOn } = status;
  const amount = category === 'shield' ? vars?.shieldAmount : undefined;
  return { targetId: unit.id, statusId, ...(category && { category }), stacks, remainingTurns, durationType,
    ...(amount === undefined ? {} : { amount }), ...(vars && Object.keys(vars).length ? { vars: structuredClone(vars) } : {}),
    ...(mods?.length ? { mods: structuredClone(mods) } : {}), ...(rules?.length ? { rules: structuredClone(rules) } : {}),
    ...(flags?.length ? { flags: [...flags] } : {}), ...(expireOn ? { expireOn: structuredClone(expireOn) } : {}) };
}

function grantShield(state, unit, amount, { stack, ...options } = {}) {
  const statusId = actionStatuses.shield;
  const previous = stack ? statusOf(unit, statusId)?.vars?.shieldAmount ?? 0 : 0;
  return grantStatus(state, unit, statusId, { ...options, amount: amount + previous });
}

function concludeObjective(state, outcome, reason) {
  state.battleConclusion = reason;
  state.outcome = outcome;
  record(state, null, 'outcome', `战斗结束：${reason}（${outcome === 'draw' ? '平局' : outcome === 'blue' ? '蓝方获胜' : '红方获胜'}）`, {outcome, reason});
  return outcome;
}
export function encounterNonlethal(state, source) {
  return state.battleType === 'spar' || state.battleType === 'arena';
}
function retireFromContest(state, unit, source) {
  if (unit.fled || unit.hp <= 0) return false;
  const label = state.battleType === 'spar' && unit.hp * 10 < unit.maxHp * 3 ? '生命低于 30%，切磋退场'
    : state.battleType === 'arena' && unit.hp === 1 ? '竞技落败出局'
    : null;
  if (!label) return false;
  unit.fled = true;
  unit.ap = 0;
  record(state, unit, 'yield', `${unit.name}${label}（HP ${unit.hp}/${unit.maxHp}）`, {targetId:unit.id,hp:unit.hp,maxHp:unit.maxHp});
  return true;
}
export function refreshOutcome(state) {
  // A shared phase stays open while its VM continuation can still change the result.
  if ((state.vm?.sharedTurn || state.vm?.activeExtraTurn) && state.vm.pendingAsk) return state.outcome;
  const outcome = evaluateOutcome(state);
  if (outcome && state.vm) {
    const owner = currentUnit(state);
    if (owner && (state.vm.sharedTurn || state.vm.activeExtraTurn)) owner.ap = 0;
    clearTurnSchedule(state);
  }
  return outcome;
}

function evaluateOutcome(state) {
  if (state.battleConclusion) return state.outcome;
  if (['spar','arena'].includes(state.battleType)) for (const unit of living(state)) retireFromContest(state, unit);
  let blue = false, red = false;
  for (const unit of values(state.units)) if (alive(unit) && !unit.fled && !unit.statuses?.downed) {
    blue ||= unit.team === 'blue';
    red ||= unit.team === 'red';
  }
  if (state.battleType === 'suppress') {
    const side = state.suppressingTeam, label = side === 'blue' ? '蓝方' : '红方';
    const defenders = values(state.units).filter(u => u.team !== side);
    const present = defenders.filter(u => alive(u) && !u.fled);
    const dead = defenders.filter(u => !alive(u));
    if (!present.length && defenders.length) return concludeObjective(state,side === 'blue' ? 'red' : 'blue',
      dead.length === defenders.length ? `${label}过失致死，压制失败` : `${label}未能留住目标，压制失败`);
    if ((side === 'blue' ? blue : red) && present.length && present.every(u => u.statuses.suppressed?.vars?.holdTotal != null))
      return concludeObjective(state,side,`${label}压制成功${dead.length ? '，过失致死：'+dead.map(u=>u.name).join('、') : ''}`);
  }
  if (blue && red && state.battleType === 'guard' && state.round > 5) return concludeObjective(state,'blue','守方坚守五轮');
  const result = blue && red ? null : blue ? 'blue' : red ? 'red' : 'draw';
  if (state.outcome !== result) {
    state.outcome = result;
    if (result) record(state, null, 'outcome', result === 'draw' ? '战斗结束：平局' : `战斗结束：${result === 'blue' ? '蓝方' : '红方'}获胜`, { outcome: result });
  }
  return result;
}


function moraleCheck(state) {
  for (const unit of living(state)) {
    if (aggregateModifiers(state, unit.id).controlPolicy.moraleLock === 'steady') {
      if (unit.moraleState && unit.moraleState !== 'steady') {
        unit.moraleState = 'steady';
        record(state, unit, 'morale', `${unit.name}恢复坚守`, { targetId: unit.id, outcome: 'steady', locked: true });
      }
      continue;
    }
    if (unit.protagonist || unit.construct || unit.moraleCheckedRound === state.round) continue;
    const type = unit.moraleType ?? 'standard', rule = MORALE[type];
    const low = unit.hp / unit.maxHp < rule.threshold;
    const impaired = ['shaken','routed'].includes(unit.moraleState);
    if (low === impaired) continue; // Already broken, or healthy and steady.
    const result = moraleResult({type,hp:unit.hp,maxHp:unit.maxHp,d20:low && rule.check ? randomDie(state,20) : undefined});
    unit.moraleCheckedRound = state.round;
    unit.moraleState = result.outcome;
    record(state, unit, 'morale', `${unit.name}${low ? '战意：'+moraleLabels[result.outcome] : '重振战意'}`, {targetId:unit.id,...result,recovered:!low});
  }
}

function restoreHP(state, target, amount, sourceId, label, details = {}) {
  commitVMEffect(state, { op: 'heal', targetId: target.id, amount, sourceId, label, details });
}

function writePoolMirror(state, target, key, current) {
  const pool = target.pools && getPool(state, target.id, key);
  if (pool) updatePoolCurrent(state, pool.id, 'set', current);
  else target[key] = current;
}

function setResourceTotal(state, target, resource, after, sourceUnitId, label) {
  const before = target[resource];
  if (before === after) return;
  writePoolMirror(state, target, resource, after);
  const amount = Math.abs(after - before);
  record(state, sourceUnitId, 'resource', `${target.name}因${label}${after > before ? '恢复' : '消耗'}${amount}点 ${resource.toUpperCase()}`,
    { targetId: target.id, resource, amount, before, after });
}

function baseArmor(state, unit) {
  return (unit.armor ?? 0) + gearFor(state, unit).reduce((sum, g) => sum + (g.template?.defense ?? 0) + (g.template?.armor ?? 0), 0)
    + (unit.shield ? equipmentFor(state, unit.shield).template?.defense ?? 0 : 0);
}

export function unitStandingStats(state, unit) {
  if (!unit) return { armor: 0, dodge: 0 };
  return { armor: Math.max(0, Math.round(modStat(state, unit, 'armor', baseArmor(state, unit)))),
    dodge: Math.round(modStat(state, unit, 'dodge', 0)) };
}

function armorOf(state, unit, damageType, pierce = 0, context = {}) {
  const base = baseArmor(state, unit);
  const ctx = { ...context, target: context.attacker, damageType };
  const armor = Math.max(0, modStat(state, unit, 'armor', base, ctx));
  const flat = typeof pierce === 'object' ? (pierce.flat ?? 0) : pierce;
  const percent = typeof pierce === 'object' ? clamp(pierce.percent ?? 0, -1, 1) : 0;
  const effective = Math.max(0, armor * (1 - percent) - flat);
  return typedArmor(damageType, effective, state.customElements);
}

function damageTarget(state, target, sourceId, amount, damageType, label, options = {}) {
  const source = tableEntry(state.units, sourceId);
  commitVMEffect(state, { op: 'damage', targetId: target.id, sourceId, amount, damageType, label,
    direct: options.direct ?? options.hit ?? false, melee: options.melee ?? false,
    ...(options.areaSpec && { areaSpec: options.areaSpec, isArea: true, isSingle: false, allowIndirectArea: options.allowIndirectArea === true }),
    ...(options.details && { details: options.details }),
    lethal: !(options.preserveLife || target.nonLethal || vmFlag(state, target, 'preserveLife') || encounterNonlethal(state, source)) });
}

export function damageAfterFlatReduction(state, unit, amount, context) {
  const { attacker, damageType } = context;
  if (damageType === 'true') return amount;
  return Math.max(0, Math.floor(amount - modStat(state, unit, 'damageReductionFlat', 0, { ...context, target: attacker })));
}

export function mitigation(state, unit, type, hit, pierce, ctx = {}) {
  const shatter = hit ? modStat(state, unit, 'shatter', 0, { damageType: type }) : 0;
  const vulnerability = modStat(state, unit, 'incomingDamageMult', 1, { ...ctx, damageType: type }) - 1;
  const defensiveContext = { ...ctx, target: ctx.attacker, damageType: type };
  const stanceDR = unit?.greatswordMode === 'defensive' && effectiveStance(state, unit) === 'greatsword'
    ? stanceRules('greatsword').defensiveReduction : 0;
  const reduction = type === 'true' && state.ruleset !== 'protocol' ? 0 : clamp(modStat(state, unit, 'damageReduction', stanceDR, defensiveContext), -1, 1);
  const dr = type === 'true' && state.ruleset !== 'protocol' ? 0 : clamp(modStat(state, unit, 'dr', 0, defensiveContext), -1, 1);
  const category = elementMitigationCategory(type, state.customElements);
  const defense = ctx.ignoreArmor || category === 'true' || category === 'mental' ? 0 : armorOf(state, unit, type, pierce, ctx);
  const armorMultiplier = 2000 / (defense + 2000);
  const attributeReduction = state.ruleset === 'protocol' && type !== 'true'
    ? damageAttributeReduction(type, Object.fromEntries(Object.keys(unit.stats ?? {}).map(key => [key, effectiveStat(state, unit, key)])), state.customElements)
    : 0;
  return { shatter, vulnerability, reduction, dr, attributeReduction, category,
    multiplier: (1 + shatter) * (1 + vulnerability) * (1 - reduction),
    armor: defense, armorMultiplier };
}

const reactionPolicy = (state, unit) => unit.reactionPolicy && !isAiControlled(state, unit) ? unit.reactionPolicy : 'auto';

function guardsFor(state, target) {
  return living(state).filter(u => reactionPolicy(state, u) !== 'hold' && u !== target && u.team === target.team && vmFlag(state, u, 'intercept', { target }) &&
    u.reactionAvailable !== false && !reactionBlocked(state, u) && near(u, target) <= 1 && Math.abs(elevation(state, u) - elevation(state, target)) <= 1 &&
    clearSight(state, u, target));
}

const guardFor = (state, target) => guardsFor(state, target)[0];

// A null result suspends the current native frame until the same candidate is resumed.
function reactionDecision(state, unit, frame, options, key, id, label) {
  const policy = reactionPolicy(state, unit);
  if (policy === 'hold') return false;
  if (policy === 'auto' || options?.dryRun) return true;
  if (frame.vars[key] === undefined) {
    askReaction(state, unit, key, label, id, label);
    return null;
  }
  const accepted = frame.vars[key] === id;
  delete frame.vars[key];
  return accepted;
}

export const linkedUnitsOf = routedLinkedUnitsOf;

function resetUnitTurn(state, unit) {
  delete unit.followupUsed;
  delete unit.movedCellsThisTurn;
  delete unit.usedInspectThisTurn;
  delete unit.usedLocateThisTurn;
  delete unit.moveLockedThisTurn;
  delete unit.hadPrecommitThisTurn;
  unit.turnQuota = { attack: 1, action: 1 };
  unit.used = { attack: 0, action: 0 };
  unit.moved = 0;
  unit.moveCarryInPermille = unit.moveCarryPermille ?? 0;
  delete unit.moveSpentPermille;
  delete unit.moveBonusPermille;
  delete unit.moveBanked;
  unit.reactionAvailable = true;
  unit.ap = unit.apMax = turnAP(state, unit);
  if (!state.vm?.activeExtraTurn && unit.precommittedSlots) {
    const pre = unit.precommittedSlots;
    delete unit.precommittedSlots;
    unit.hadPrecommitThisTurn = true;
    if (pre.attack) {
      unit.used.attack = Math.min(unit.turnQuota.attack, unit.used.attack + 1);
      unit.ap = Math.max(0, unit.ap - 1);
    }
    if (pre.action) {
      unit.used.action = Math.min(unit.turnQuota.action, unit.used.action + 1);
      unit.ap = Math.max(0, unit.ap - 1);
    }
    if (pre.lockMove) unit.moveLockedThisTurn = true;
  }
}

export function grantedActionsForUnit(state, actor) {
  if (!alive(actor) || actor.fled) return [];
  const entries = [];
  for (const [statusKey, status] of Object.entries(actor.statuses ?? {})) {
    const spec = status?.grantedAction;
    if (!spec) continue;
    const who = spec.who ?? 'holder';
    if (who === 'holder' || who === 'both') {
      entries.push({ grantedId: spec.id, holderId: actor.id, statusKey, status, spec });
    }
  }
  for (const ally of living(state)) {
    if (ally.id === actor.id || ally.team !== actor.team) continue;
    for (const [statusKey, status] of Object.entries(ally.statuses ?? {})) {
      const spec = status?.grantedAction;
      if (!spec) continue;
      const who = spec.who ?? 'holder';
      if (who !== 'adjacent_ally' && who !== 'both') continue;
      const maxRange = spec.range && spec.range > 0 ? spec.range : 1;
      if (near(actor, ally) <= maxRange && Math.abs(elevation(state, actor) - elevation(state, ally)) <= 1 && clearSight(state, actor, ally)) {
        entries.push({ grantedId: spec.id, holderId: ally.id, statusKey, status, spec });
      }
    }
  }
  return entries;
}

export function hasExecutableWhileControlledAction(state, unit) {
  if (!alive(unit) || unit.fled || unit.statuses?.downed) return false;
  return grantedActionsForUnit(state, unit).some(entry =>
    entry.spec.allowWhileControlled === true
    && preview(state, { type: 'granted_action', grantedId: entry.grantedId, targetId: entry.holderId, x: state.units[entry.holderId].x, y: state.units[entry.holderId].y }, { actingUnit: unit, simulateRules: false }).ok);
}

function canMemberStillAct(state, member) {
  if (!alive(member) || member.fled) return false;
  if (unitSkipped(state, member)) return hasExecutableWhileControlledAction(state, member);
  if (member.ap > 0) {
    if (!member.hadPrecommitThisTurn) return true;
    const hasAttack = (member.used?.attack ?? 0) < (member.turnQuota?.attack ?? 1);
    const hasAction = (member.used?.action ?? 0) < (member.turnQuota?.action ?? 1);
    if (hasAttack || hasAction) return true;
  }
  if (preview(state, { type: 'move' }, { actingUnit: member }).ok) return true;
  if (preview(state, { type: 'use_item' }, { actingUnit: member }).ok) return true;
  if (grantedActionsForUnit(state, member).some(entry => preview(state, { type: 'granted_action', grantedId: entry.grantedId, targetId: entry.holderId, x: state.units[entry.holderId].x, y: state.units[entry.holderId].y }, { actingUnit: member, simulateRules: false }).ok)) return true;
  const skills = [...(member.skills ?? []), ...equippedActiveSkills(state, member).map(([id]) => id)];
  return skills.some(skillId => actionSkill(state, member, skillId)?.ap === 0 && preview(state, { type: 'skill', skillId }, { actingUnit: member }).ok);
}

function syncInitiativeScores(state) {
  state.initiativeScores ??= {};
  const opening = state.logs?.find(log => log.type === 'initiative')?.detail?.initiative;
  const openingMap = Array.isArray(opening) ? new Map(opening.map(r => [r.unitId, r])) : new Map();
  for (const id of state.order ?? []) {
    const unit = tableEntry(state.units, id);
    if (!unit) continue;
    const row = openingMap.get(id);
    if (row) {
      const baseFlat = Number(row.flatInit ?? 0);
      const currentFlat = alive(unit) && !unit.fled ? modStat(state, unit, 'initiative', Number(unit.flatInitiative ?? 0)) : baseFlat;
      state.initiativeScores[id] = row.total + (currentFlat - baseFlat);
    } else if (state.initiativeScores[id] === undefined) {
      const currentFlat = alive(unit) && !unit.fled ? modStat(state, unit, 'initiative', Number(unit.flatInitiative ?? 0)) : Number(unit.flatInitiative ?? 0);
      state.initiativeScores[id] = effectiveStat(state, unit, 'agi') + 10 + currentFlat;
    }
  }
}

function hasAnyTimingSkill(state) {
  return living(state).some(u => {
    const ids = [...(u.skills ?? []), ...equippedActiveSkills(state, u).map(([id]) => id)];
    return ids.some(id => {
      const mode = tableEntry(state.skills, id)?.timing?.mode ?? actionSkill(state, u, id)?.timing?.mode;
      return mode === 'preempt_stance' || mode === 'telegraph_delayed';
    });
  });
}

function prospectivePreemptUnit(state, unit) {
  const pre = unit.precommittedSlots ?? { attack: false, action: false, lockMove: false };
  const apMax = turnAP(state, unit);
  const used = { attack: pre.attack ? 1 : 0, action: pre.action ? 1 : 0 };
  const ap = Math.max(0, apMax - used.attack - used.action);
  return { ...unit, apMax, ap, turnQuota: { attack: 1, action: 1 }, used, ...(pre.lockMove && { moveLockedThisTurn: true }) };
}

function usablePreemptSkills(state, unit) {
  if (!alive(unit) || unit.fled || unitSkipped(state, unit)) return [];
  const probeUnit = prospectivePreemptUnit(state, unit);
  const probeState = { ...state, pendingPreempt: undefined, units: { ...state.units, [unit.id]: probeUnit } };
  const ids = [...new Set([...(unit.skills ?? []), ...equippedActiveSkills(state, unit).map(([id]) => id)])];
  const baseInit = state.initiativeScores?.[unit.id] ?? (effectiveStat(state, unit, 'agi') + 10);
  const out = [];
  for (const skillId of ids) {
    const skill = actionSkill(state, unit, skillId);
    const mode = skill?.timing?.mode;
    if (!skill || isPassiveSkill(skill) || (mode !== 'preempt_stance' && mode !== 'telegraph_delayed')) continue;
    if (state.telegraphs?.some(tg => tg.actorId === unit.id && tg.skillId === skillId)) continue;
    const query = previewAction(probeState, { type: 'skill', skillId }, { actingUnit: probeUnit, simulateRules: false, limitClock: state });
    if (!query.ok) continue;
    if (skill.target !== 'self' && !skill.itemId && (!query.cells || !query.cells.length)) continue;
    out.push({ skillId, skill, query, preemptScore: baseInit + (skill.timing.preemptOffset ?? 40) });
  }
  return out;
}

function chooseAiPreemptDeclaration(state, unit, usable) {
  const sorted = [...usable].sort((a, b) => b.preemptScore - a.preemptScore || (b.skill.ap ?? 0) - (a.skill.ap ?? 0));
  const probeUnit = prospectivePreemptUnit(state, unit);
  const probeState = { ...state, pendingPreempt: undefined, units: { ...state.units, [unit.id]: probeUnit } };
  const enemies = living(state).filter(e => isHostilePair(state, unit, e) && visibleUnit(state, unit, e));
  for (const { skillId, skill, query } of sorted) {
    if (skill.timing.mode === 'preempt_stance') {
      if (!enemies.length) continue;
      if (skill.target === 'self' || skill.range === 0) return { skillId, x: unit.x, y: unit.y, targetId: unit.id };
      const cell = query.cells?.[0];
      if (cell) return { skillId, x: cell.x, y: cell.y };
      continue;
    }
    if (!enemies.length) continue;
    const isSingleEnemy = (skill.shape ?? 'single') === 'single' && skill.target === 'enemy';
    const candidatePoints = isSingleEnemy
      ? enemies.map(e => ({ x: e.x, y: e.y, targetId: e.id }))
      : [
        ...enemies.map(e => ({ x: e.x, y: e.y })),
        ...(query.cells ?? []).slice().sort((a, b) =>
          Math.min(...enemies.map(e => near(a, e))) - Math.min(...enemies.map(e => near(b, e)))).slice(0, 20),
      ];
    const seen = new Set();
    let best = null, bestScore = 0;
    for (const pt of candidatePoints) {
      const k = `${pt.x},${pt.y},${pt.targetId ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const plan = previewAction(probeState, { type: 'skill', skillId, x: pt.x, y: pt.y, ...(pt.targetId && { targetId: pt.targetId }) },
        { actingUnit: probeUnit, simulateRules: false, limitClock: state });
      if (!plan.ok) continue;
      let enemyHits = 0, allyHits = 0, dmgSum = 0;
      for (const prof of plan.targets ?? []) {
        if (prof.kind === 'cover') continue;
        const tUnit = tableEntry(state.units, prof.recipientId ?? prof.id);
        if (!tUnit) continue;
        if (isHostilePair(state, unit, tUnit)) {
          enemyHits++;
          dmgSum += prof.expectedDamage ?? prof.damageMax ?? 10;
        } else allyHits++;
      }
      if (enemyHits <= 0) continue;
      const sc = enemyHits * 100 - allyHits * 150 + dmgSum;
      if (sc > bestScore) { bestScore = sc; best = { skillId, x: pt.x, y: pt.y }; }
    }
    if (best) return best;
  }
  return null;
}

function stampSkillActiveRules(state, actor, skillId, skill) {
  for (const rule of skill?.rules ?? []) {
    if (rule.hook === 'active' && rule.enabled !== false) {
      vmHost.enterRule(state, { rule, ownerId: actor.id, sourceId: actor.id }, JSON.stringify([actor.id, skillId, rule.id]));
    }
  }
}

function declarePreemptSkill(state, unit, { skillId, x, y, targetId }) {
  initializeVMWorld(state);
  const skill = actionSkill(state, unit, skillId);
  if (!skill?.timing || !['preempt_stance', 'telegraph_delayed'].includes(skill.timing.mode)) {
    throw new Error('该技能不支持先制宣告');
  }
  const probeUnit = prospectivePreemptUnit(state, unit);
  const probeState = { ...state, pendingPreempt: undefined, units: { ...state.units, [unit.id]: probeUnit } };
  const aimX = x ?? (skill.target === 'self' || skill.range === 0 ? unit.x : undefined);
  const aimY = y ?? (skill.target === 'self' || skill.range === 0 ? unit.y : undefined);
  const plan = previewAction(probeState, { type: 'skill', skillId, ...(aimX !== undefined && { x: aimX, y: aimY }), ...(targetId && { targetId }) },
    { actingUnit: probeUnit, simulateRules: false, limitClock: state });
  if (!plan.ok) throw new Error(plan.error);

  const payEvent = { ...plan.actionContext, actorId: unit.id, actionType: 'skill', skillId, costScale: 1 };
  vmHost.payAction(state, unit, plan, payEvent, { ignoreSlots: true });
  if (state.vm.stack.length) stepVM(state, vmHost);

  const pre = unit.precommittedSlots ??= { attack: false, action: false, lockMove: false };
  if (plan.ap === 2) { pre.attack = true; pre.action = true; }
  else if (plan.ap > 0 && plan.slot === 'attack') pre.attack = true;
  else if (plan.ap > 0 && plan.slot === 'action') pre.action = true;
  const lockSpatial = skill.timing.lockSpatial ?? (skill.timing.mode === 'telegraph_delayed');
  if (lockSpatial) pre.lockMove = true;

  const timing = skill.timing;
  const evalScope = { state, self: unit, source: unit, round: state.round, turn: state.turn };
  if (timing.grantShieldFormula != null) {
    const shieldAmt = Math.floor(Number(evaluateExpr(timing.grantShieldFormula, evalScope) ?? 0));
    if (shieldAmt > 0) grantShield(state, unit, shieldAmt, { sourceId: unit.id, stack: true });
  }

  const lockedOrigin = { x: unit.x, y: unit.y, ...(unit.altitude ? { altitude: unit.altitude } : {}) };
  const lockedAim = { x: plan.center?.x ?? aimX ?? unit.x, y: plan.center?.y ?? aimY ?? unit.y };
  if (!sameCell(unit, lockedAim)) unit.facing = signFacing(unit, lockedAim);
  const actorInit = state.initiativeScores?.[unit.id] ?? (effectiveStat(state, unit, 'agi') + 10);
  const resolveInitiative = actorInit + (timing.resolveOffset ?? -40);
  const damageThreshold = timing.interruptOn?.damageThresholdFormula != null
    ? Math.max(0, Number(evaluateExpr(timing.interruptOn.damageThresholdFormula, evalScope) ?? 0))
    : 0;
  const interruptOn = {
    shieldBreak: Boolean(timing.interruptOn?.shieldBreak),
    hardControl: timing.interruptOn?.hardControl !== false,
    damageThreshold,
  };

  state.telegraphsSerial = (state.telegraphsSerial ?? 0) + 1;
  const id = `tg_${state.telegraphsSerial}`;

  if (timing.mode === 'telegraph_delayed') {
    const previewCells = (plan.cells?.length ? plan.cells : [lockedAim]).map(c => ({ x: c.x, y: c.y }));
    if (timing.linkedStatusId && getStatusTemplate(state, timing.linkedStatusId) && !unit.statuses?.[timing.linkedStatusId]) {
      grantStatus(state, unit, timing.linkedStatusId, { sourceId: unit.id });
    }
    (state.telegraphs ??= []).push({
      id,
      seq: state.telegraphsSerial,
      actorId: unit.id,
      skillId,
      skillName: skill.name,
      createdRound: state.round,
      resolveInitiative,
      lockedOrigin,
      lockedAim,
      previewCells,
      cumDamageTaken: 0,
      ...(timing.linkedStatusId ? { linkedStatusId: timing.linkedStatusId } : {}),
      interruptOn,
      isFallbackOnly: false,
    });
    record(state, unit, 'telegraph_declared',
      `${unit.name}宣告先制预警：${skill.name}（锁定 (${lockedAim.x}, ${lockedAim.y})，结算刻度 ${resolveInitiative}）`,
      { telegraphId: id, mode: timing.mode, skillId, skillName: skill.name, lockedOrigin, lockedAim, previewCells, resolveInitiative, interruptOn });
  } else {
    const beforeKeys = new Set(Object.keys(unit.statuses ?? {}));
    resolveVMAction(state, { type: 'skill', skillId, x: lockedAim.x, y: lockedAim.y, ...(targetId && { targetId }) },
      { actor: unit, overrides: { free: true, ignoreSlots: true } });
    const detectedStatusId = timing.linkedStatusId ?? timing.fallbackAction?.statusId
      ?? Object.keys(unit.statuses ?? {}).find(k => !beforeKeys.has(k) && k !== actionStatuses.shield);
    record(state, unit, 'telegraph_declared',
      `${unit.name}开启先制姿态：${skill.name}${timing.fallbackAction ? `（后制保底刻度 ${resolveInitiative}）` : ''}`,
      { telegraphId: id, mode: timing.mode, skillId, skillName: skill.name, lockedOrigin, lockedAim, previewCells: [], resolveInitiative, interruptOn,
        ...(detectedStatusId && { linkedStatusId: detectedStatusId }) });
    if (timing.fallbackAction) {
      (state.telegraphs ??= []).push({
        id,
        seq: state.telegraphsSerial,
        actorId: unit.id,
        skillId,
        skillName: skill.name,
        createdRound: state.round,
        resolveInitiative,
        lockedOrigin,
        lockedAim,
        previewCells: [],
        cumDamageTaken: 0,
        ...(detectedStatusId ? { linkedStatusId: detectedStatusId } : {}),
        fallbackAction: structuredClone(timing.fallbackAction),
        interruptOn,
        isFallbackOnly: true,
      });
    }
  }
}

function processPreemptQueue(state, queue) {
  delete state.pendingPreempt;
  const remaining = [...queue];
  while (remaining.length) {
    if (state.outcome || state.vm?.pendingAsk) return;
    const unitId = remaining.shift();
    const unit = tableEntry(state.units, unitId);
    if (!alive(unit) || unit.fled || unitSkipped(state, unit)) continue;
    const usable = usablePreemptSkills(state, unit);
    if (!usable.length) continue;
    if (isAiControlled(state, unit)) {
      const choice = chooseAiPreemptDeclaration(state, unit, usable);
      if (choice) declarePreemptSkill(state, unit, choice);
      if (refreshOutcome(state) || state.vm?.pendingAsk) return;
      continue;
    }
    state.pendingPreempt = {
      unitId: unit.id,
      skillIds: usable.map(e => e.skillId),
      queue: remaining,
    };
    return;
  }
}

function openPreemptWindow(state) {
  syncInitiativeScores(state);
  const candidates = [];
  for (const id of state.order ?? []) {
    const unit = tableEntry(state.units, id);
    const usable = usablePreemptSkills(state, unit);
    if (!usable.length) continue;
    const maxScore = Math.max(...usable.map(e => e.preemptScore));
    candidates.push({ id, maxScore, orderIdx: state.order.indexOf(id) });
  }
  if (!candidates.length) return;
  candidates.sort((a, b) => b.maxScore - a.maxScore || a.orderIdx - b.orderIdx);
  processPreemptQueue(state, candidates.map(c => c.id));
}

export function interruptTelegraphsFor(state, unitId, reason, reasonLabel, frame) {
  if (!Array.isArray(state.telegraphs) || !state.telegraphs.length) return false;
  const unit = tableEntry(state.units, unitId);
  const matched = state.telegraphs.filter(tg => {
    if (tg.actorId !== unitId) return false;
    if (reason === 'defeated') return true;
    if (reason === 'hard_control') return tg.interruptOn?.hardControl !== false;
    if (reason === 'shield_break') return tg.interruptOn?.shieldBreak === true;
    return false;
  });
  if (!matched.length) return false;
  const matchedIds = new Set(matched.map(tg => tg.id));
  state.telegraphs = state.telegraphs.filter(tg => !matchedIds.has(tg.id));
  for (const tg of matched) {
    const skill = unit ? actionSkill(state, unit, tg.skillId) : tableEntry(state.skills, tg.skillId);
    if (!tg.isFallbackOnly && unit && skill) stampSkillActiveRules(state, unit, tg.skillId, skill);
    if (tg.linkedStatusId && unit?.statuses) {
      const sKey = Object.keys(unit.statuses).find(k => k === tg.linkedStatusId || unit.statuses[k]?.templateId === tg.linkedStatusId);
      if (sKey) removeVMStatus(state, unit, unit.statuses[sKey], 'interrupted', unit);
    }
    record(state, unit ?? unitId, 'telegraph_interrupted',
      `${unit?.name ?? unitId}的预警「${tg.skillName ?? tg.skillId}」因${reasonLabel}中止`,
      { telegraphId: tg.id, skillId: tg.skillId, skillName: tg.skillName ?? tg.skillId, reason });
  }
  return true;
}

export function handleTelegraphDamage(state, target, { dealt = 0, shieldAbsorbed = 0, shieldBroken = false } = {}, frame) {
  if (!target || !Array.isArray(state.telegraphs) || !state.telegraphs.length) return;
  const totalHit = Math.max(0, dealt + shieldAbsorbed);
  const toInterrupt = [];
  for (const tg of state.telegraphs) {
    if (tg.actorId !== target.id) continue;
    tg.cumDamageTaken = (tg.cumDamageTaken ?? 0) + totalHit;
    if (shieldBroken && tg.interruptOn?.shieldBreak) {
      toInterrupt.push({ tg, reason: 'shield_break', label: '护盾击破' });
    } else if (tg.interruptOn?.damageThreshold > 0 && tg.cumDamageTaken >= tg.interruptOn.damageThreshold) {
      toInterrupt.push({ tg, reason: 'damage_threshold', label: '受击超阈值' });
    }
  }
  if (!toInterrupt.length) return;
  const ids = new Set(toInterrupt.map(x => x.tg.id));
  state.telegraphs = state.telegraphs.filter(tg => !ids.has(tg.id));
  for (const { tg, reason, label } of toInterrupt) {
    const skill = actionSkill(state, target, tg.skillId);
    if (!tg.isFallbackOnly && skill) stampSkillActiveRules(state, target, tg.skillId, skill);
    if (tg.linkedStatusId && target.statuses) {
      const sKey = Object.keys(target.statuses).find(k => k === tg.linkedStatusId || target.statuses[k]?.templateId === tg.linkedStatusId);
      if (sKey) removeVMStatus(state, target, target.statuses[sKey], 'interrupted', target);
    }
    record(state, target, 'telegraph_interrupted',
      `${target.name}的预警「${tg.skillName ?? tg.skillId}」因${label}中止`,
      { telegraphId: tg.id, skillId: tg.skillId, skillName: tg.skillName ?? tg.skillId, reason, cumDamageTaken: tg.cumDamageTaken });
  }
}

function hasDueTelegraphs(state, threshold) {
  return Array.isArray(state.telegraphs) && state.telegraphs.some(tg => tg.resolveInitiative > threshold);
}

export function flushDueTelegraphs(state, threshold = -Infinity) {
  if (!hasDueTelegraphs(state, threshold)) return false;
  initializeVMWorld(state);
  const idle = !state.vm.stack.length;
  if (idle) state.vm.stepsRemaining = 2000;
  pushFrame(state, { native: 'flush_telegraphs', ownerId: null, sourceId: null, data: { threshold } });
  if (idle) stepVM(state, vmHost);
  return true;
}

export function continueFlushTelegraphs({ state, frame, host, options }) {
  const threshold = frame.data?.threshold ?? -Infinity;
  if (frame.pendingFallback) {
    const { tg, actionKind, fbSkillId, fbOverrides } = frame.pendingFallback;
    const actor = tableEntry(state.units, tg.actorId);
    const chosenRef = frame.vars.__fallbackTarget;
    delete frame.vars.__fallbackTarget;
    delete frame.pendingFallback;
    const chosenId = typeof chosenRef === 'string' ? chosenRef : chosenRef?.id;
    const chosen = tableEntry(state.units, chosenId);
    if (alive(actor) && !actor.fled && alive(chosen) && !chosen.fled) {
      record(state, actor, 'telegraph_resolved',
        `${actor.name}触发后制保底：${tg.skillName ?? tg.skillId} → ${chosen.name}`,
        { telegraphId: tg.id, skillId: tg.skillId, fallback: true, targetId: chosen.id, resolveInitiative: tg.resolveInitiative });
      queueVMAction(state, {
        actorId: actor.id,
        action: { type: actionKind, ...(fbSkillId && { skillId: fbSkillId }), x: chosen.x, y: chosen.y, targetId: chosen.id },
        overrides: { free: true, ignoreSlots: true, ...fbOverrides },
        record: false,
      });
    }
    return;
  }

  if (refreshOutcome(state)) { state.vm.stack.pop(); return; }
  if (!Array.isArray(state.telegraphs) || !state.telegraphs.length) { state.vm.stack.pop(); return; }
  const due = state.telegraphs
    .filter(tg => tg.resolveInitiative > threshold)
    .sort((a, b) => b.resolveInitiative - a.resolveInitiative || (a.seq ?? 0) - (b.seq ?? 0) || (a.id < b.id ? -1 : 1));
  if (!due.length) { state.vm.stack.pop(); return; }
  const tg = due[0];
  state.telegraphs = state.telegraphs.filter(item => item.id !== tg.id);
  const actor = tableEntry(state.units, tg.actorId);
  if (!alive(actor) || actor.fled) return;
  if (tg.interruptOn?.hardControl !== false && isHardControlled(state, actor)) {
    record(state, actor, 'telegraph_interrupted',
      `${actor.name}的预警「${tg.skillName ?? tg.skillId}」因强控中止`,
      { telegraphId: tg.id, skillId: tg.skillId, reason: 'hard_control' });
    return;
  }

  if (tg.isFallbackOnly) {
    if (tg.linkedStatusId) {
      const sKey = Object.keys(actor.statuses ?? {}).find(k => k === tg.linkedStatusId || actor.statuses[k]?.templateId === tg.linkedStatusId);
      if (!sKey) return;
      removeVMStatus(state, actor, actor.statuses[sKey], 'expired', actor);
    }
    const fb = tg.fallbackAction ?? {};
    const actionKind = fb.actionKind ?? fb.type ?? 'attack';
    const fbSkillId = actionKind === 'skill' ? fb.skillId : undefined;
    const fbOverrides = fb.overrides ?? {};
    const candidates = living(state).filter(u => {
      if (!isHostilePair(state, actor, u) || !visibleEnemy(state, actor, u)) return false;
      if (fb.range != null && distance(state, actor, u) > fb.range + 1e-9) return false;
      const check = host.planAction(state, actor,
        { type: actionKind, ...(fbSkillId && { skillId: fbSkillId }), x: u.x, y: u.y, targetId: u.id },
        { free: true, ignoreSlots: true, ...fbOverrides });
      return Boolean(check?.ok);
    }).sort((a, b) => distance(state, actor, a) - distance(state, actor, b) || a.hp - b.hp || byId(a, b));

    if (!candidates.length) {
      record(state, actor, 'telegraph_resolved',
        `${actor.name}的「${tg.skillName ?? tg.skillId}」后制保底到期，射程内无合法目标`,
        { telegraphId: tg.id, skillId: tg.skillId, fallback: true, dissipated: true, resolveInitiative: tg.resolveInitiative });
      return;
    }
    if (isAiControlled(state, actor) || options?.dryRun) {
      const chosen = candidates[0];
      record(state, actor, 'telegraph_resolved',
        `${actor.name}触发后制保底：${tg.skillName ?? tg.skillId} → ${chosen.name}`,
        { telegraphId: tg.id, skillId: tg.skillId, fallback: true, targetId: chosen.id, resolveInitiative: tg.resolveInitiative });
      queueVMAction(state, {
        actorId: actor.id,
        action: { type: actionKind, ...(fbSkillId && { skillId: fbSkillId }), x: chosen.x, y: chosen.y, targetId: chosen.id },
        overrides: { free: true, ignoreSlots: true, ...fbOverrides },
        record: false,
      });
      return;
    }
    frame.pendingFallback = { tg, actionKind, fbSkillId, fbOverrides };
    askEntityChoice(state, frame, actor, '__fallbackTarget', `${tg.skillName ?? '守望'}保底射击：选择目标`, candidates);
    return;
  }

  if (tg.linkedStatusId && actor.statuses) {
    const sKey = Object.keys(actor.statuses).find(k => k === tg.linkedStatusId || actor.statuses[k]?.templateId === tg.linkedStatusId);
    if (sKey) removeVMStatus(state, actor, actor.statuses[sKey], 'expired', actor);
  }
  record(state, actor, 'telegraph_resolved',
    `${actor.name}结算延迟预警：${tg.skillName ?? tg.skillId} → (${tg.lockedAim.x}, ${tg.lockedAim.y})`,
    { telegraphId: tg.id, skillId: tg.skillId, lockedOrigin: tg.lockedOrigin, lockedAim: tg.lockedAim, resolveInitiative: tg.resolveInitiative });
  queueVMAction(state, {
    actorId: actor.id,
    action: { type: 'skill', skillId: tg.skillId, x: tg.lockedAim.x, y: tg.lockedAim.y },
    overrides: {
      origin: tg.lockedOrigin,
      free: true,
      ignoreSlots: true,
      ignoreRange: true,
      allowEmptyAim: true,
      ignoreTaunt: true,
    },
    record: false,
  });
}

export function initializeSummonTurn(state, unit) {
  if (unit.turnMode === 'independent') return;
  unit.ap = 0;
  unit.apMax = unit.turnMode === 'none' ? 0 : turnAP(state, unit);
  if (isLinkedMode(unit) && !state.vm?.activeExtraTurn?.solo && state.vm?.activePhaseId === unit.turnAnchorId) {
    resetUnitTurn(state, unit);
    const key = linkedGroupKey(unit);
    const peer = key && routedLinkedUnitsOf(state, unit.turnAnchorId).find(other => other !== unit && linkedGroupKey(other) === key);
    if (peer?.turnQuota) {
      unit.turnQuota = { ...peer.turnQuota };
      unit.apMax = Math.min(1_000_000_000, unit.apMax + unit.turnQuota.attack + unit.turnQuota.action - 2);
    }
    Object.assign(unit.used, state.vm.linkedGroupUsed?.[key]);
    unit.ap = Math.max(0, unit.apMax - unit.used.attack - unit.used.action);
    if (state.vm.startingMembers) state.vm.startingMembers.push(unit.id);
  }
}

function endTurn(state, unit) {
  if (!unit) return;
  initializeVMWorld(state);
  delete state.vm.activePhaseId;
  const members = [...linkedTurnMembers(state, unit.id), unit];
  for (const member of members) {
    member.ap = 0;
    if (member.surprised) delete member.surprised;
  }
  for (const key of Object.keys(state.vm.linkedGroupUsed ?? {})) {
    if (!state.vm.activeExtraTurn?.solo && key.startsWith(`${unit.id}:`)) delete state.vm.linkedGroupUsed[key];
  }
  state.vm.endingTurn = unit.id;
  state.vm.endingPhase = { members: members.map(member => member.id), stage: 0 };
  continueTurnEnd(state);
}

function continueTurnEnd(state) {
  const phase = state.vm.endingPhase;
  while (phase.members.length) {
    const id = phase.members[0];
    const member = tableEntry(state.units, id);
    if (member && phase.stage === 0) {
      phase.stage++;
      dispatchVMHook(state, 'turn_end', { actorId: id, targetId: id });
      if (state.vm.pendingAsk) return;
    }
    if (member && phase.stage === 1) {
      completeTurnEnd(state, member, phase.statuses);
      if (state.vm.pendingAsk) return;
    }
    if (phase.stage < 2) {
      phase.stage = 2;
      if (!state.vm.activeExtraTurn?.solo) advanceVMAnchorTurn(state, id);
      if (state.vm.pendingAsk) return;
    }
    phase.members.shift();
    phase.stage = 0;
    delete phase.statuses;
  }
  delete state.vm.endingPhase;
  delete state.vm.endingTurn;
}

function completeTurnEnd(state, unit, remaining = Object.keys(unit.statuses)) {
  for (const [index, id] of remaining.entries()) {
    const status = statusOf(unit, id);
    if (!status) continue;
    if (status.durationType !== 'battle_turns') continue;
    if (Array.isArray(state.telegraphs) && state.telegraphs.some(tg =>
      tg.actorId === unit.id && tg.createdRound === state.round
      && (tg.linkedStatusId === id || tg.linkedStatusId === status.templateId))) continue;
    if (status.appliedTurnSerial != null && currentTurnSerial(state) != null
      ? status.appliedTurnSerial === currentTurnSerial(state)
      : status.appliedRound === state.round && status.appliedTurn === state.turn) continue;
    if (--status.remainingTurns > 0) continue;
    if (id === 'downed' && state.heroicDowned && alive(unit)) {
      commitVMEffect(state, { op: 'damage', targetId: unit.id, sourceId: status.sourceId ?? unit.id,
        damageType: 'true', amount: unit.hp, direct: false, lethal: true, bleedOut: true, label: '重伤到期' });
    } else removeVMStatus(state, unit, status, 'expired', unit);
    if (state.vm.pendingAsk) {
      state.vm.endingPhase.statuses = remaining.slice(index + 1);
      return;
    }
  }
  record(state, unit, 'end', `${unit.name}结束回合`);
}

// Automatic skips are bounded even if sandbox commands make every living unit permanently stunned.
export function settleTurn(state) {
  if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; }
  if (state.pendingPreempt) return;
  if (state.vm) delete state.vm.settlingTurn;
  if (!state.outcome && !state.vm?.activeExtraTurn && !state.vm?.startingTurn && !state.vm?.endingTurn
      && state.turn === 0 && state.preemptCheckedRound !== state.round
      && !state.logs?.some(log => log.round === state.round && log.type === 'turn')) {
    if (hasAnyTimingSkill(state)) {
      state.preemptCheckedRound = state.round;
      openPreemptWindow(state);
      if (state.pendingPreempt || state.outcome) return;
      if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; }
    }
  }
  let regular = 0;
  for (let checked = 0; checked < state.order.length + MAX_EXTRA_TURNS_PER_ROUND; checked++) {
    if (!state.vm?.activeExtraTurn && regular++ >= state.order.length) break;
    const unit = currentUnit(state);
    if (state.outcome) return;
    if (unit && !state.vm?.activeExtraTurn && state.vm?.startingTurn !== unit.id && alive(unit) && !unit.fled && Array.isArray(state.telegraphs) && state.telegraphs.length) {
      syncInitiativeScores(state);
      const nextInit = state.initiativeScores?.[unit.id] ?? (effectiveStat(state, unit, 'agi') + 10);
      if (hasDueTelegraphs(state, nextInit)) {
        flushDueTelegraphs(state, nextInit);
        if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; }
        if (refreshOutcome(state)) return;
      }
    }
    if (unit && (state.vm?.startingTurn === unit.id || (alive(unit) && !unit.fled))) {
      if (state.vm?.startingTurn !== unit.id) {
        beginUnitTurn(state, unit);
        if (state.vm.pendingAsk) {
          state.vm.startingTurn = unit.id;
          return;
        }
      }
      if (state.vm.startingTurn === unit.id) continueUnitTurnStart(state);
      if (state.vm.pendingAsk) return;
      if (refreshOutcome(state)) { unit.ap = 0; return; }
      if (unit.fled) { if (!advanceCursor(state)) return; if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; } continue; }
      if (alive(unit) && !unitSkipped(state, unit)) {
        const linked = linkedTurnMembers(state, unit.id).filter(member => member.team === unit.team);
        if (unit.hadPrecommitThisTurn && ![unit, ...linked].some(member => canMemberStillAct(state, member))) {
          endTurn(state, unit);
          if (state.vm?.pendingAsk || refreshOutcome(state)) return;
          if (!advanceCursor(state)) return;
          if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; }
          continue;
        }
        return;
      }
      if (alive(unit) && hasExecutableWhileControlledAction(state, unit)) return;
      if (alive(unit)) record(state, unit, 'skip', `${unit.name}${unit.surprised && state.round === 1 ? '因受惊' : '因控制'}跳过行动`);
      endTurn(state, unit);
      if (state.vm?.pendingAsk || refreshOutcome(state)) return;
    }
    const prevRound = state.round;
    if (!advanceCursor(state)) return;
    if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; }
    if (state.round !== prevRound && !state.outcome && state.preemptCheckedRound !== state.round && hasAnyTimingSkill(state)) {
      state.preemptCheckedRound = state.round;
      openPreemptWindow(state);
      if (state.pendingPreempt || state.outcome) return;
      if (state.vm?.pendingAsk) { state.vm.settlingTurn = true; return; }
    }
  }
  const stalled = currentUnit(state);
  if (stalled) stalled.ap = 0;
}

function beginUnitTurn(state, unit) {
  initializeVMWorld(state);
  const vm = state.vm;
  vm.turnSerial = (vm.turnSerial ?? 0) + 1;
  if (vm.sharedTurn) (vm.sharedTurn.serials ??= {})[unit.id] = vm.turnSerial;
  resetUnitTurn(state, unit);
  const linked = linkedTurnMembers(state, unit.id);
  state.vm.activePhaseId = unit.id;
  for (const member of linked) resetUnitTurn(state, member);
  state.vm.startingTurn = unit.id;
  state.vm.startingMembers = [unit.id, ...linked.map(member => member.id)];
  const ticket = vm.activeExtraTurn;
  record(state, unit, 'turn', `${unit.name}开始${ticket ? '额外' : ''}回合`, { turn: state.turn,
    ...(ticket && { extraTurn: true, solo: ticket.solo, ticketId: ticket.id, turnSerial: vm.turnSerial }) });
  continueUnitTurnStart(state);
}

function continueUnitTurnStart(state) {
  while (state.vm.startingMembers.length && !state.vm.pendingAsk) {
    const id = state.vm.startingMembers[0];
    const unit = tableEntry(state.units, id);
    if (!alive(unit) || unit.fled) { state.vm.startingMembers.shift(); continue; }
    if (!state.vm.startingHoldChecked) {
      state.vm.startingHoldChecked = true;
      tryBreakHold(state, unit);
      if (state.vm.pendingAsk) return;
    }
    state.vm.startingMembers.shift();
    delete state.vm.startingHoldChecked;
    dispatchVMHook(state, 'turn_start', { actorId: id, targetId: id });
  }
  if (state.vm.pendingAsk) return;
  delete state.vm.startingMembers;
  delete state.vm.startingTurn;
}

function tryBreakHold(state, unit) {
  const hold = unit.statuses.suppressed;
  if (hold?.vars?.holdTotal != null) {
    const roll = randomDie(state, 20);
    const total = roll + Math.floor(effectiveStat(state, unit, 'str') * unit.hp / unit.maxHp);
    const success = total > hold.vars.holdTotal;
    if (success) removeVMStatus(state, unit, hold, 'escaped', unit);
    record(state, unit, 'break_hold', `${unit.name}挣脱检定${success ? '成功，解除被压制' : '失败，仍被压制'}（${total} 对 ${hold.vars.holdTotal}）`,
      { roll, total, threshold: hold.vars.holdTotal, success });
  }
}

function turnAP(state, unit) {
  return clamp(Math.floor(modStat(state, unit, 'apMax', 2)), 0, 1000000000);
}

function resetFacing(state) {
  for (const unit of living(state)) {
    const target = unit.statuses[actionStatuses.lock_on] ? state.units[unit.lockedTargetId] : null;
    if (target && alive(target)) unit.facing = signFacing(unit, target);
  }
}
// Save only turn-local resources. HP, positions, statuses and round limits keep evolving.
const budgetKeys = ['ap', 'apMax', 'used', 'turnQuota', 'moved', 'movedCellsThisTurn', 'usedInspectThisTurn',
  'usedLocateThisTurn', 'moveLockedThisTurn', 'hadPrecommitThisTurn', 'reactionAvailable', 'moveSpentPermille',
  'moveBonusPermille', 'moveCarryInPermille', 'moveBanked', 'followupUsed'];

function suspendBudget(state, ticket) {
  const vm = state.vm;
  if (vm.sharedTurn) {
    vm.suspendedSharedTurn = vm.sharedTurn;
    delete vm.sharedTurn;
  }
  const shared = vm.suspendedSharedTurn;
  if (!shared) return;
  shared.savedBudgets ??= [];
  const members = [state.units[ticket.unitId], ...(ticket.solo ? [] : routedLinkedUnitsOf(state, ticket.unitId))];
  for (const unit of members) {
    const owner = isLinkedMode(unit) ? unit.turnAnchorId : unit.id;
    if (!shared.started.includes(owner) || shared.ended.includes(owner) || shared.savedBudgets.some(row => row.id === unit.id)) continue;
    const budget = { id: unit.id };
    for (const key of budgetKeys) if (unit[key] !== undefined) budget[key] = structuredClone(unit[key]);
    shared.savedBudgets.push(budget);
  }
}

function popNextExtraTurn(state, roundEnd) {
  const vm = state.vm;
  if (state.outcome || !vm?.extraTurnQueue?.length) return false;
  pruneExtraTurnQueue(state);
  const ticket = vm.extraTurnQueue[0];
  if (!ticket || (!roundEnd && ticket.timing === 'round_end')) return false;
  vm.extraTurnQueue.shift();
  suspendBudget(state, ticket);
  vm.activeExtraTurn = ticket;
  const counts = vm.extraTurnCounts ??= {};
  counts[ticket.unitId] = (tableEntry(counts, ticket.unitId) ?? 0) + 1;
  return true;
}

// True means the selected phase still needs settleTurn. A resumed phase is already open.
function advanceCursor(state) {
  const vm = state.vm;
  delete vm.activeExtraTurn;
  if (popNextExtraTurn(state, !vm.suspendedSharedTurn && state.turn + 1 >= state.order.length)) return true;
  if (vm.suspendedSharedTurn) {
    const shared = vm.sharedTurn = vm.suspendedSharedTurn;
    delete vm.suspendedSharedTurn;
    for (const budget of shared.savedBudgets) {
      const unit = tableEntry(state.units, budget.id);
      if (!alive(unit) || unit.fled) continue;
      for (const key of budgetKeys) {
        if (Object.hasOwn(budget, key)) unit[key] = budget[key];
        else delete unit[key];
      }
      const group = linkedGroupKey(unit);
      if (group) (vm.linkedGroupUsed ??= {})[group] = { ...unit.used };
    }
    delete shared.savedBudgets;
    refreshInitiativeOrder(state, { midRound: true });
    resumeSharedTurn(state);
    return false;
  }
  refreshInitiativeOrder(state, { midRound: true });
  if (state.turn + 1 < state.order.length) state.turn++;
  else advanceVMRound(state);
  return true;
}

export function continueRound({ state, frame, host }) {
  if (frame.pc === 0 && !state.vm.roundEndDispatched && Array.isArray(state.telegraphs) && state.telegraphs.length) {
    pushFrame(state, { native: 'flush_telegraphs', ownerId: null, sourceId: null, data: { threshold: -Infinity } });
    return;
  }
  if (frame.pc++ === 0 && !state.vm.roundEndDispatched) {
    if (refreshOutcome(state)) { state.vm.stack.pop(); return; }
    host.hooks(state, frame, 'round_end', host.event(state, { round: state.round }));
    return;
  }
  if (state.vm.roundEndDispatched) {
    delete state.vm.roundEndDispatched;
    frame.pc = 2;
  }
  if (frame.pc === 2) {
    if (refreshOutcome(state)) { state.vm.stack.pop(); return; }
    // A grant emitted by round_end itself still belongs to the closing round.
    if (popNextExtraTurn(state, true)) {
      state.vm.roundEndDispatched = true;
      state.vm.stack.pop();
      return;
    }
    state.turn = 0; state.round++;
    state.vm.extraTurnCounts = {};
    if (state.spatialTerrain || values(state.zones).length || values(state.units).some(unit => unit.summoned && unit.remainingTurns != null)) advanceVMSpatial(state);
    return;
  }
  state.vm.stack.pop();
  for (const unit of Object.values(state.units)) {
    delete unit.precommittedSlots;
    delete unit.hadPrecommitThisTurn;
    delete unit.moveLockedThisTurn;
  }
  refreshInitiativeOrder(state, { midRound: false });
  for (const unit of Object.values(state.units)) if (unit.surprised) delete unit.surprised;
  resetFacing(state);
  moraleCheck(state);
  if (!refreshOutcome(state)) host.hooks(state, frame, 'round_start', host.event(state, { round: state.round }));
}

function remapSameRoundRuleStamps(state, prevOrder, nextOrder) {
  const stamps = state.vm?.ruleTurns;
  if (!stamps) return;
  for (const stamp of Object.values(stamps)) {
    if (!stamp || stamp.round !== state.round || !Number.isInteger(stamp.turn)) continue;
    const unitId = prevOrder[stamp.turn];
    if (!unitId) continue;
    const nextIdx = nextOrder.indexOf(unitId);
    if (nextIdx !== -1) stamp.turn = nextIdx;
  }
}

export function refreshInitiativeOrder(state, { midRound = false } = {}) {
  if (!Array.isArray(state.order) || state.order.length <= 1) return false;
  if (midRound && (state.vm?.activeExtraTurn || state.vm?.pendingAsk || state.outcome)) return false;
  const opening = state.logs?.find(log => log.type === 'initiative')?.detail?.initiative;
  if (!Array.isArray(opening) || !opening.length) return false;
  const openingMap = new Map(opening.map((row, index) => [row.unitId, { ...row, index }]));
  const rows = state.order.map((id, idx) => {
    const unit = tableEntry(state.units, id);
    const row = openingMap.get(id);
    if (row) {
      const baseFlat = Number(row.flatInit ?? 0);
      const currentFlat = unit && alive(unit) && !unit.fled
        ? modStat(state, unit, 'initiative', Number(unit.flatInitiative ?? 0))
        : baseFlat;
      const delta = currentFlat - baseFlat;
      return { id, total: row.total + delta, delta, baseIndex: row.index, inOpening: true };
    }
    const baseFlat = Number(unit?.flatInitiative ?? 0);
    const currentFlat = unit && alive(unit) && !unit.fled
      ? modStat(state, unit, 'initiative', baseFlat)
      : baseFlat;
    const delta = currentFlat - baseFlat;
    const agiBase = unit ? effectiveStat(state, unit, 'agi') + 10 : 0;
    return { id, total: agiBase + currentFlat, delta, baseIndex: opening.length + idx, inOpening: false };
  });
  const hasDynamicModifier = rows.some(row => {
    const unit = tableEntry(state.units, row.id);
    if (!unit || !alive(unit) || unit.fled) return false;
    if (row.delta !== 0) return true;
    return !row.inOpening && Boolean(aggregateModifiers(state, unit.id).stats.initiativeFlat);
  });
  const hasAnyModifier = hasDynamicModifier || (!midRound && living(state).some(unit => {
    const row = openingMap.get(unit.id);
    const baseFlat = row ? Number(row.flatInit ?? 0) : Number(unit.flatInitiative ?? 0);
    return Boolean(aggregateModifiers(state, unit.id).stats.initiativeFlat) && baseFlat === Number(unit.flatInitiative ?? 0);
  }));
  if (state.initiativeScores) {
    for (const row of rows) state.initiativeScores[row.id] = row.total;
  }
  const lastChange = state.logs.findLast(log => log.type === 'initiative_order');
  if (!hasAnyModifier && !lastChange?.detail?.modified) return false;

  const rowById = new Map(rows.map(r => [r.id, r]));
  const rankSubset = ids => {
    const crossPool = ids.some(id => {
      const r = rowById.get(id);
      return r && (!r.inOpening ? r.delta !== 0 : r.delta < 0);
    });
    if (!crossPool) {
      const openingSub = ids.filter(id => openingMap.has(id))
        .map(id => rowById.get(id))
        .sort((a, b) => b.total - a.total || a.baseIndex - b.baseIndex)
        .map(r => r.id);
      const extraSub = ids.filter(id => !openingMap.has(id));
      return [...openingSub, ...extraSub];
    }
    return ids.map(id => rowById.get(id))
      .sort((a, b) => b.total - a.total || a.baseIndex - b.baseIndex)
      .map(r => r.id);
  };

  if (!midRound) {
    const nextOrder = rankSubset(state.order);
    if (nextOrder.some((id, index) => id !== state.order[index])) {
      state.order = nextOrder;
      record(state, null, 'initiative_order', '先攻修正改变行动顺序', { order: nextOrder, modified: hasAnyModifier });
      return true;
    }
    if (!hasAnyModifier && lastChange?.detail?.modified) {
      record(state, null, 'initiative_order', '先攻修正结束', { order: nextOrder, modified: false });
    }
    return false;
  }

  const prevOrder = state.order;
  const shared = state.vm?.sharedTurn;
  if (shared) {
    const currentOwnerId = state.vm.activePhaseId ?? prevOrder[state.turn];
    const beforeShared = prevOrder.slice(0, shared.start);
    const windowSlice = prevOrder.slice(shared.start, shared.end + 1);
    const startedIds = windowSlice.filter(id => shared.started.includes(id));
    const unactedIds = [
      ...windowSlice.filter(id => !shared.started.includes(id)),
      ...prevOrder.slice(shared.end + 1),
    ];
    if (!unactedIds.length) return false;
    const sortedUnacted = rankSubset(unactedIds);
    const nextOrder = [...beforeShared, ...startedIds, ...sortedUnacted];
    const changed = nextOrder.some((id, index) => id !== prevOrder[index]);
    let nextSharedEnd = Math.max(shared.start, shared.start + startedIds.length - 1);
    for (let idx = shared.start + startedIds.length; idx < nextOrder.length; idx++) {
      const u = tableEntry(state.units, nextOrder[idx]);
      if (!u || !alive(u) || u.fled) continue;
      if (!u.summoned && u.team === 'blue' && !isAiControlled(state, u)) nextSharedEnd = idx;
      else break;
    }
    if (!changed && nextSharedEnd === shared.end) return false;
    state.order = nextOrder;
    shared.end = nextSharedEnd;
    const ownerIdx = currentOwnerId ? nextOrder.indexOf(currentOwnerId) : -1;
    state.turn = ownerIdx >= shared.start && ownerIdx <= shared.end
      ? ownerIdx
      : Math.max(shared.start, shared.start + startedIds.length - 1);
    if (changed) {
      remapSameRoundRuleStamps(state, prevOrder, nextOrder);
      record(state, null, 'initiative_order', '先攻变化调整本轮未行动顺序',
        { order: nextOrder, modified: hasDynamicModifier, midRound: true });
    }
    return changed;
  }

  const pivot = Math.max(0, Math.min(state.turn, prevOrder.length - 1));
  const frozenPrefix = prevOrder.slice(0, pivot + 1);
  const unactedIds = prevOrder.slice(pivot + 1);
  if (unactedIds.length <= 1) return false;
  const sortedUnacted = rankSubset(unactedIds);
  const nextOrder = [...frozenPrefix, ...sortedUnacted];
  if (!nextOrder.some((id, index) => id !== prevOrder[index])) return false;
  state.order = nextOrder;
  remapSameRoundRuleStamps(state, prevOrder, nextOrder);
  record(state, null, 'initiative_order', '先攻变化调整本轮未行动顺序',
    { order: nextOrder, modified: hasDynamicModifier, midRound: true });
  return true;
}

export function beginBattle(state, openingRolls) {
  state.logs ??= [];
  state.round = 1;
  state.turn = 0;
  state.outcome = null;
  initializeVMWorld(state);
  syncEquipmentEffects(state);
  const initiative = initiativeOrder(state, unit => openingRolls?.get(unit.id) ?? randomDie(state, 20));
  clearTurnSchedule(state);
  delete state.vm.linkedGroupUsed;
  state.vm.turnSerial = 0;
  state.vm.extraTurnQueue = [];
  state.vm.extraTurnCounts = {};
  state.order = initiative.map(entry => entry.unitId);
  state.initiativeScores = Object.fromEntries(initiative.map(entry => [entry.unitId, entry.total]));
  delete state.pendingPreempt;
  delete state.preemptCheckedRound;
  if (Array.isArray(state.telegraphs)) state.telegraphs = [];
  for (const unit of values(state.units)) {
    delete unit.precommittedSlots;
    delete unit.hadPrecommitThisTurn;
    delete unit.moveLockedThisTurn;
    delete unit.movedCellsThisTurn;
    delete unit.usedInspectThisTurn;
    delete unit.usedLocateThisTurn;
    unit.stance ??= loadoutStance(state, unit);
    if (unit.stance === 'attunement') unit.attunementCharges ??= stanceRules('attunement').itemCharges;
    unit.ap = 0;
    delete unit.followupUsed;
    unit.used = { attack: 0, action: 0 };
    unit.turnQuota = { attack: 1, action: 1 };
    unit.moved = 0;
    delete unit.moveCarryInPermille;
    delete unit.moveSpentPermille;
    delete unit.moveBonusPermille;
    delete unit.moveBanked;
    unit.reactionAvailable = true;
    for (const status of values(unit.statuses)) {
      delete status.appliedRound;
      delete status.appliedTurn;
      delete status.appliedTurnSerial;
    }
  }
  record(state, null, 'initiative', '敏捷 + d20：确定先攻次序', { initiative, openingRng: state.rng });
  for (const unit of living(state)) for (const status of values(unit.statuses)) {
    record(state, status.sourceId ?? unit.id, 'status', `${unit.name}开场已有${status.name} ×${status.stacks}`,
      { ...statusLogDetail(unit, status), initial: true });
  }
  if (!refreshOutcome(state)) {
    dispatchVMHook(state, 'round_start', { round: state.round });
    if (!refreshOutcome(state)) settleTurn(state);
  }
  return state;
}

function initiativeOrder(state, rollFor) {
  return living(state).filter(unit => !unit.summoned || (unit.turnMode ?? 'independent') === 'independent').map(unit => {
    const roll = rollFor(unit), agility = effectiveStat(state, unit, 'agi');
    const agilityPercent = Number(unit.initiativePercent ?? 0);
    const attackInit = [...(unit.attackInit ?? [])];
    const actionInit = [...(unit.actionInit ?? [])];
    const skills = [...unit.skills.map(id => tableEntry(state.skills, id)), ...equippedActiveSkills(state, unit).map(([, skill]) => skill)];
    for (const skill of skills) {
      if (skill?.initiativeBonus === undefined) continue;
      (skill.slot === 'attack' ? attackInit : actionInit).push(skill.initiativeBonus);
    }
    const flatInit = modStat(state, unit, 'initiative', Number(unit.flatInitiative ?? 0));
    const total = protocolInitiative({ agility, percent: agilityPercent, d20: roll, attack: attackInit, action: actionInit, flat: flatInit });
    return { unitId: unit.id, roll, agility, agilityPercent, attackInit:Math.max(0,...attackInit,0), actionInit:Math.max(0,...actionInit,0), flatInit, total };
  }).sort((a, b) => b.total - a.total || b.agility - a.agility ||
    (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0));
}

export function isUntouchedOpening(state) {
  return state.round === 1 && state.turn === 0 && !state.tape?.length && !state.vm?.pendingAsk
    && state.logs[0]?.type === 'initiative'
    && state.logs.every(log => log.type === 'initiative' || (log.type === 'status' && log.detail?.initial)
      || log.type === 'telegraph_declared'
      || (log.type === 'turn' && log.detail?.turn === 0));
}

export function replayOpeningBattle(state) {
  if (!isUntouchedOpening(state)) return state;
  const { initiative, openingRng } = state.logs[0].detail;
  if (!Array.isArray(initiative)) return state;
  const rolls = new Map(initiative.map(row => [row.unitId, row.roll]));
  state.rng = openingRng ?? state.rng;
  state.logs = [];
  return beginBattle(state, rolls);
}

// Reuse the opening dice when normalization changes check bonuses before play.
export function refreshOpeningInitiative(state) {
  const [entry, ...following] = state.logs;
  const turn = following.pop();
  if (state.round !== 1 || state.turn !== 0 || entry?.type !== 'initiative' || turn?.type !== 'turn'
    || following.some(log => log.type !== 'status' || !log.detail.initial)) return;
  const previous = entry.detail.initiative;
  if (!Array.isArray(previous) || !currentUnit(state)) return;
  const rolls = new Map(previous.filter(row => row && Number.isInteger(row.roll)).map(row => [row.unitId, row.roll]));
  if (living(state).some(unit => !rolls.has(unit.id) || unitSkipped(state, unit))) return;
  const initiative = initiativeOrder(state, unit => rolls.get(unit.id));
  if (initiative.every((row, i) => row.unitId === previous[i]?.unitId && row.total === previous[i]?.total
      && row.attackInit === previous[i]?.attackInit && row.actionInit === previous[i]?.actionInit)) return;
  currentUnit(state).ap = 0;
  state.order = initiative.map(row => row.unitId);
  state.initiativeScores = Object.fromEntries(initiative.map(row => [row.unitId, row.total]));
  entry.detail.initiative = initiative;
  const first = currentUnit(state);
  first.ap = first.apMax = turnAP(state, first);
  state.logs.pop();
  record(state, first, 'turn', `${first.name}开始回合`, { turn: 0 });
}

const locateUnit = (state, { x, y }, targetId, match) => targetId
  ? tableEntry(state.units, targetId)
  : (match ? unitsAt(state, x, y).find(match) : undefined) ?? unitAt(state, x, y);
const locateCover = (state, { x, y }) => coverAt(state, x, y);
const emptyGround = (state, at) => ground(state, at) && !locateUnit(state, at)
  && ((state.scale?.cellM ?? 2) >= 10 || !locateCover(state, at));
const allCells = state => state.grid.flatMap((row, y) => row.map((_, x) => pos(x, y)));

const modifierEvent = (unit, context) => {
  const { target, attacker, ...rest } = context;
  return { ...rest, actorId: attacker?.id ?? rest.actorId ?? unit?.id, targetId: rest.targetId ?? target?.id ?? unit?.id };
};
function modStat(state, unit, name, base, context = {}) {
  const statName = { damage: 'damageMult', healing: 'healingMult', accuracy: 'checkBonus', initiative: 'initiativeFlat' }[name] ?? name;
  return applyStatMod(base, aggregateModifiers(state, unit?.id, modifierEvent(unit, context)).stats[statName]);
}

const activeRule = rule => rule.hook === 'active' && rule.enabled !== false;
export function isPassiveSkill(skill) {
  if (!skill || skill.rules?.some(activeRule)) return false;
  if (skill.passive !== undefined) return skill.passive;
  // Previously exported skills did not carry a mode. Infer only from hooks,
  // never from an empty rules array (unstandardized active placeholders).
  return skill.damage == null && skill.heal == null && Boolean(skill.rules?.some(rule => rule.hook !== 'active'));
}

export function equippedActiveSkills(state, unit) {
  if (!unit) return [];
  const ids = new Set([unit.mainHand, unit.weapon, unit.offHand, unit.shield, ...(unit.gear ?? [])].filter(Boolean));
  const suppression = carrierSuppressionFor(state, unit.id);
  const result = new Map();
  for (const id of ids) {
    const { instance, template } = equipmentFor(state, id);
    if (!template || (template.boundTo && template.boundTo !== unit.id)) continue;
    if (suppression.equipment && compareAuthority(authorityFor(state, { type: 'item', id }, unit.id), suppression.equipment) < 0) continue;
    for (const skillId of template.skills ?? []) {
      const skill = tableEntry(state.skills, skillId);
      if (skill && !isPassiveSkill(skill) && !result.has(skillId)) {
        result.set(skillId, { ...skill, quality: template.quality ?? skill.quality, itemInstance: instance });
      }
    }
    // Held consumables activate through use_item, which pays the battle-wide charge.
    if (template.kind === 'consumable') continue;
    for (const rule of itemRules(template, instance).filter(activeRule)) {
      result.set(`equip:${id}:${rule.id}`, { name: rule.label || `${template.name}·${rule.id}`, ap: 0,
        slot: 'action', range: 0, shape: 'single', target: 'self', rules: [rule], itemId: id,
        ...Object.fromEntries(['usesPerBattle', 'usesPerTurn', 'cooldownTurns']
          .filter(key => rule[key] !== undefined).map(key => [key, rule[key]])) });
    }
  }
  return [...result];
}

export function actionSkill(state, unit, id) {
  const equipped = new Map(equippedActiveSkills(state, unit)).get(id);
  const template = equipped ?? tableEntry(state.skills, id);
  return scaledTemplate(state, unit, template, equipped || template?.backpackItem ? 'item' : 'skill');
}
export const syncEquipmentEffects = initializeVMWorld;

export function movementBudget(state, unit, { prospectiveSprint = false } = {}) {
  if (unit?.moveLockedThisTurn) {
    const maxBoardSteps = (state.scale?.width ?? 10) + (state.scale?.height ?? 10);
    return { effectiveMoveM: 0, stepPermille: 0, carryInPermille: 0, bonusPermille: 0, spentPermille: 0, grossPermille: 0,
      remainingPermille: 0, maxBoardSteps, maxCells: 0, remainingCells: 0, currentCarryPermille: 0, subCell: false,
      scaleSuppressed: false, canBankSubcell: false, bankedProgress: null, exhausted: true };
  }
  const tier = Math.max(1, Math.min(7, Math.trunc(Number(unit?.tier) || 1)));
  const cellM = Math.max(1e-9, Number(state.scale?.cellM) || 2);
  const tierM = TIER_CELL_M[tier];
  const maxBoardSteps = (state.scale?.width ?? 10) + (state.scale?.height ?? 10);
  const base = unit.moveM != null ? unit.moveM / tierM : (unit.rawMove ?? ((unit.move ?? 3) * cellM / tierM));
  const effectiveMoveM = Math.max(0, modStat(state, unit, 'movement', base)) * tierM;
  const stepPermille = Math.round(effectiveMoveM / cellM * 1000);
  const carryInPermille = Math.max(0, Math.min(999, Math.trunc(Number(unit.moveCarryInPermille ?? unit.moveCarryPermille) || 0)));
  const bonusPermille = (unit.moveBonusPermille ?? 0) + (prospectiveSprint ? stepPermille : 0);
  const spentPermille = unit.moveSpentPermille ?? 0;
  const grossPermille = Math.max(0, carryInPermille + stepPermille + bonusPermille);
  const remainingPermille = Math.max(0, grossPermille - spentPermille);
  const maxCells = Math.min(maxBoardSteps, Math.floor(grossPermille / 1000));
  const remainingCells = Math.min(maxBoardSteps, Math.floor(remainingPermille / 1000));
  const currentCarryPermille = Math.max(0, Math.min(999, Math.trunc(Number(unit.moveCarryPermille) || 0)));
  const subCell = (unit.moveM != null && effectiveMoveM < cellM) || (stepPermille > 0 && stepPermille < 1000);
  const scaleSuppressed = (state.scale?.anchorTier ?? 1) >= 5;
  const canBankSubcell = remainingCells === 0 && !scaleSuppressed && !unit.moveBanked && (unit.moved ?? 0) === 0
    && (prospectiveSprint ? remainingPermille > currentCarryPermille : spentPermille === 0 && remainingPermille > carryInPermille);
  return { effectiveMoveM, stepPermille, carryInPermille, bonusPermille, spentPermille, grossPermille,
    remainingPermille, maxBoardSteps, maxCells, remainingCells, currentCarryPermille, subCell, scaleSuppressed,
    canBankSubcell, bankedProgress: canBankSubcell ? remainingPermille : null,
    exhausted: remainingCells === 0 && !canBankSubcell && (spentPermille > 0 || Boolean(unit.moveBanked)) };
}
export function reachable(state, type = 'move', unit = currentUnit(state), distanceLimit = undefined) {
  if (!alive(unit) || unit.moveLockedThisTurn || aggregateModifiers(state, unit.id).locks.move) return [];
  const budget = movementBudget(state, unit, { prospectiveSprint: type === 'sprint' });
  const limit = distanceLimit ?? budget.remainingCells;
  const routes = movementOptions(state, unit, limit, { ignoreZoc: type === 'disengage' });
  if (!routes.length && type !== 'disengage' && distanceLimit === undefined && budget.canBankSubcell) {
    return [{ x: unit.x, y: unit.y, z: elevation(state, unit), steps: 0, path: [], opportunities: [], bankedProgress: budget.bankedProgress }];
  }
  const sources = type === 'disengage' ? [] : opportunitySources(state, unit).filter(source => canReact(state, source, unit));
  const routeCell = ({ cost, ...cell }, opportunities = []) => ({ ...cell, steps: cell.path.length,
    ...(cost !== cell.path.length && { costPermille: cost * 1000 }), opportunities });
  if (!sources.length || !routes.length) return routes.map(route => routeCell(route));

  const threatCache = new Map();
  const threatAt = at => {
    const id = key(at.x, at.y);
    if (!threatCache.has(id)) threatCache.set(id, sources.filter(source => threatens(state, source, unit, at)));
    return threatCache.get(id);
  };
  const exits = (from, to) => threatAt(from).filter(source => sameCell(from, source.unit) || !threatAt(to).includes(source));
  const safe = new Map(movementOptions(state, unit, limit, {
    allowsStep: (from, to) => !exits(from, to).length,
  }).map(route => [key(route.x, route.y), route]));
  return routes.map(route => {
    const alternate = safe.get(key(route.x, route.y));
    if (alternate) return routeCell(alternate);
    const spent = new Set(), opportunities = [];
    let from = unit;
    for (const to of route.path) {
      for (const { unit: source } of exits(from, to)) {
        if (spent.has(source.id)) continue;
        spent.add(source.id);
        opportunities.push(opportunityDetail(source, from, to));
      }
      from = to;
    }
    return routeCell(route, opportunities);
  });
}

export function skillAvailability(state, actor, skill, id) {
  let usesLeft = Infinity, cooldownRemaining = 0;
  for (const rule of skill?.rules ?? []) if (rule.hook === 'active' && rule.enabled !== false) {
    const limits = ruleAvailability(state, rule, JSON.stringify([actor.id, id, rule.id]));
    usesLeft = Math.min(usesLeft, limits.usesLeft);
    cooldownRemaining = Math.max(cooldownRemaining, limits.cooldownRemaining);
  }
  return { usesLeft: Number.isFinite(usesLeft) ? usesLeft : null, cooldownRemaining };
}
const vitalPools = ['hp', 'mp', 'sp'];
const costFields = ({ hp, mp, sp, poolCost, poolCostId }) => ({ hpCost: hp, mpCost: mp, spCost: sp, poolCost, poolCostId });

function programHasOp(program, targetOp) {
  if (!Array.isArray(program)) return false;
  return program.some(step => step && step.enabled !== false && (
    step.op === targetOp
    || programHasOp(step.then, targetOp)
    || programHasOp(step.else, targetOp)
    || programHasOp(step.body, targetOp)
    || programHasOp(step.onPass, targetOp)
    || programHasOp(step.onFail, targetOp)
    || programHasOp(step.onCollide, targetOp)
  ));
}

function buildActionContext(state, unit, action, { skill, weapon, ap, slot, detonate, costs }) {
  const type = action.type;
  const usesWeapon = type === 'attack' || type === 'reload';
  const itemId = skill?.itemId ?? skill?.itemInstance?.id ?? (type === 'shield_bash' ? unit.shield
    : type === 'use_item' ? unit.offHand : type === 'switch_weapon' ? action.itemId : null) ?? null;
  const itemEntry = usesWeapon ? weapon : equipmentFor(state, itemId);
  const itemTemplate = itemEntry.template;
  const activeCandidateRules = skill?.rules ?? (itemTemplate ? itemRules(itemTemplate, itemEntry.instance) : []);
  const hasHeal = Boolean(skill?.heal != null || type === 'help'
    || activeCandidateRules.some(r => r.hook === 'active' && r.enabled !== false && programHasOp(r.program, 'heal')));
  const hasDamage = Boolean(hasStrikeDamage(skill ?? (usesWeapon ? weapon.template : null) ?? {})
    || type === 'shield_bash' || detonate
    || activeCandidateRules.some(r => r.hook === 'active' && r.enabled !== false && programHasOp(r.program, 'damage')));
  const range = skill?.rawRange ?? skill?.range ?? 0;
  return {
    actionType: type, actorId: unit.id, targetId: action.targetId ?? unit.id, skillId: type === 'skill' ? action.skillId : null,
    itemId, weaponId: usesWeapon ? weapon.instance?.id ?? null : null,
    weaponTemplateId: usesWeapon ? weapon.instance?.templateId ?? null : null,
    slot, apCost: ap, ...costFields(costs), centerX: action.x ?? null, centerY: action.y ?? null,
    hasHeal, hasDamage, redirected: false,
    damageType: skill ? skill.damage?.type ?? skill.damageType ?? null
      : type === 'attack' ? (detonate ? 'energy' : weapon.template.damage?.type ?? weapon.template.damageType ?? 'physical')
        : type === 'shield_bash' ? 'physical' : null,
    melee: type === 'attack' ? isMelee(weapon.template) && !weapon.ammo
      : skill ? Boolean((skill.damage || skill.target === 'enemy') && isMelee(skill) && range > 0)
        : ['shield_bash', 'grapple', 'disarm', 'trip', 'push', 'suppress'].includes(type),
    isRanged: usesWeapon ? Boolean(weapon.ammo) || !isMelee(weapon.template) : Boolean(skill && !isMelee(skill) && range > 0),
    school: skill?.school ?? null, tags: [...new Set([...(skill?.tags ?? []), ...(itemTemplate?.tags ?? [])])],
    ...(usesWeapon && weapon.instance && { infiniteAmmo: weapon.infiniteAmmo }),
  };
}

function actorCost(state, unit, base, context) {
  const scale = (key, amount) => {
    const { stats, pooledCostFlat } = aggregateModifiers(state, unit.id, modifierEvent(unit, { ...context, pool: key }));
    const flat = amount > 0 ? stats.costFlat?.flat ?? 0 : pooledCostFlat;
    return Math.max(0, Math.floor((amount + flat) * Math.max(0, applyStatMod(1, stats.costMult))));
  };
  const { poolCostId } = base;
  const bills = new Map(vitalPools.map(key => [key, scale(key, base[key])]));
  const poolCost = poolCostId ? scale(poolCostId, base.poolCost) : 0;
  if (poolCostId) bills.set(poolCostId, (bills.get(poolCostId) ?? 0) + poolCost);
  const snapshot = new Map(bills);
  const { costRedirects } = aggregateModifiers(state, unit.id, modifierEvent(unit, { ...context,
    ...costFields({ ...Object.fromEntries(bills), poolCost, poolCostId }) }));
  const redirected = new Set();
  for (const { from, to, ratio = 1 } of costRedirects) {
    const amount = snapshot.get(from) ?? 0;
    if (!amount || from === to || redirected.has(from) || (!bills.has(to) && !getPool(state, unit.id, to))) continue;
    redirected.add(from);
    bills.set(from, bills.get(from) - amount);
    bills.set(to, (bills.get(to) ?? 0) + Math.ceil(amount * ratio));
  }
  const extraPoolCosts = [...bills].filter(([key, amount]) => amount > 0 && key !== poolCostId && !vitalPools.includes(key));
  return { hp: bills.get('hp'), mp: bills.get('mp'), sp: bills.get('sp'), poolCostId,
    poolCost: poolCostId && !vitalPools.includes(poolCostId) ? bills.get(poolCostId) : 0, ...(extraPoolCosts.length && { extraPoolCosts }) };
}
export const insufficientHP = 'HP 不足，无法施放';

// Split mode assigns an AP to each slot. Two-AP actions occupy both slots.
function paymentError(state, unit, ap, slot, template, { hp, mp, sp, poolCost, poolCostId, extraPoolCosts }, skill, actionContext) {
  const { locks, forbid, forbidReason } = aggregateModifiers(state, unit.id, modifierEvent(unit, actionContext));
  if (forbid) return { error: forbidReason, forbidden: true };
  if ((ap === 2 && (locks.attack || locks.action)) || locks[slot] || (skill && (locks.cast || (ap === 0 && locks.action)))) return { error: '对应行动槽已锁定', forbidden: skill };
  if (ap > 0 && unit.ap < ap) return `需要 ${ap} AP`;
  const exhausted = key => unit.used[key] >= (unit.turnQuota?.[key] ?? 1);
  if (ap > 0 && (ap === 2 ? exhausted('attack') || exhausted('action') : exhausted(slot))) {
    return '本回合对应的行动槽已使用';
  }
  if (hp > 0 && hp >= unit.hp) return insufficientHP;
  if (unit.mp < mp) return '魔力不足';
  if (unit.sp < sp) return '体力不足';
  if (poolCost > 0) {
    const item = resourcePool(state, unit, poolCostId, template.itemInstance);
    const pool = !item && !template.itemInstance && getPool(state, unit.id, poolCostId);
    if ((item?.amount ?? pool?.current ?? 0) < poolCost) return item || template.itemInstance ? '装备资源不足' : '自定义资源不足';
  }
  for (const [key, amount] of extraPoolCosts ?? []) if ((getPool(state, unit.id, key)?.current ?? 0) < amount) return '自定义资源不足';
  return null;
}

const normalAttack = Object.freeze({ name: '徒手', range: 1.5, rawRange: 1.5, accuracy: 0, damage: { count: 1, sides: 4, stat: 'str', type: 'physical' } });
const shieldBashRules = [{ id: 'shield-bash-hit', hook: 'after_hit', program: [
  { op: 'move', target: 'target', mode: 'push', distance: 1 },
  { op: 'apply_status', target: 'target', statusId: actionStatuses.shield_bash, turns: 1 },
] }];
const shieldBashTemplate = { name: '盾击', range: 1, accuracy: 0, damage: { count: 1, sides: 4, stat: 'str', type: 'physical' }, rules: shieldBashRules };
const isMelee = template => template.rangeType !== 'ranged' && !isRangedMain(template) && (template.rawRange ?? template.range ?? 1.5) <= 2;

const weaponAmmo = template => {
  const pools = Object.entries(template?.pools ?? {}).map(([resource, pool]) => ({ resource, ...pool }));
  return pools.find(pool => pool.resource === 'ammo') ?? pools.find(pool => pool.reloadable);
};
const emptyAmmoMessage = ammo => ammo.reloadable ? '弹仓已空，请装填' : '弹药已耗尽';

export function weaponInfo(state, unit) {
  const mainId = unit.mainHand ?? unit.weapon;
  const candidate = equipmentFor(state, mainId);
  const weapon = candidate.template?.boundTo && candidate.template.boundTo !== unit.id ? equipmentFor(state, null) : candidate;
  weapon.template = scaledTemplate(state, unit, weapon.template, 'weapon');
  const ammo = weaponAmmo(weapon.template);
  const ammoCount = ammo ? resourcePool(state, unit, ammo.resource, weapon.instance)?.amount : null;
  const infiniteAmmo = vmFlag(state, unit, 'infiniteAmmo');
  const offHand = equipmentFor(state, unit.offHand);
  offHand.template = scaledTemplate(state, unit, offHand.template, 'weapon');
  const stance = effectiveStance(state, unit);
  const template = weapon.template ?? (() => {
    const unarmed = scaledTemplate(state, unit, normalAttack, 'weapon');
    unarmed.range = Math.min(1, unarmed.range);
    return unarmed;
  })();
  return { ...weapon, ammo, ammoCount, infiniteAmmo, offHand, stance, template };
}

function reaches(state, actor, at, template, ammo) {
  const dz = elevation(state, actor) - elevation(state, at);
  const melee = isMelee(template) && !ammo;
  const baseRange = template.range ?? 1.5;
  const range = baseRange + (baseRange === 0 || melee || !dz ? 0 : dz > 0 ? (template.vars?.highGroundRange ?? 1) : -1);
  const offset = incomingDistanceOffset(state, actor, at, { checkKind: 'attack' });
  const attackOffset = modStat(state, actor, 'attackDistanceOffset', 0, { checkKind: 'attack', target: at });
  return { distance: Math.max(0, distance(state, actor, at) + offset + attackOffset), dz, range: Math.max(0, range), melee };
}

function validReach(state, actor, at, template, ammo) {
  const geometry = reaches(state, actor, at, template, ammo);
  return ground(state, at) && geometry.distance <= geometry.range + 1e-9 && clearSight(state, actor, at);
}

export function visibleUnit(state, actor, target) {
  return !vmFlag(state, target, 'hidden', { attacker: actor }) || vmFlag(state, actor, 'trueSight', { target })
    || (near(actor, target) <= 1 && Math.abs(elevation(state, actor) - elevation(state, target)) <= 1);
}

export function visibleEnemy(state, actor, target) {
  return target.team !== actor.team && visibleUnit(state, actor, target);
}

export function isHostilePair(state, source, target) {
  return Boolean(source && target && source.id !== target.id && source.team != null && target.team != null && source.team !== target.team);
}

export function templateHasTauntFlag(template) {
  return Boolean(template?.mods?.some(mod => mod.flags?.includes('taunted')));
}

export function resolveTauntState(state, actor, origin = actor) {
  const modifiers = aggregateModifiers(state, actor.id, { actor, origin });
  const forbidden = modifiers.forbiddenTargetIds;
  const liveVisibleTaunters = [...new Set((modifiers.flagSources?.taunted ?? []).map(source => source.sourceId)
    .filter(sourceId => sourceId && !forbidden.has(sourceId)).map(sourceId => tableEntry(state.units, sourceId)))]
    .filter(source => alive(source) && !source.fled && isHostilePair(state, source, actor) && visibleEnemy(state, actor, source)).sort(byId);
  const mandatoryTaunterIds = new Set();
  for (const source of liveVisibleTaunters) {
    const weapon = weaponInfo(state, actor);
    const weaponCanReach = weapon.template && validReach(state, origin, source, weapon.template, weapon.ammo);
    const skillCanReach = values(state.skills).some(skill => skill.ownerId === actor.id && skill.target !== 'self' && skill.damage != null
      && skill.cooldown <= 0 && validReach(state, origin, source, scaledTemplate(state, actor, skill, 'skill'), null));
    if (weaponCanReach || skillCanReach) mandatoryTaunterIds.add(source.id);
  }
  return { liveVisibleTaunters, mandatoryTaunterIds };
}

// Threat is the limited melee reach around the reactor used for opportunity attacks.
// Root does not prevent attacking; stun and freeze do. A missing charge means ready
// for snapshots written before opportunity attacks existed.
function opportunitySources(state, mover) {
  return living(state).filter(unit => unit.team !== mover.team && unit.reactionAvailable !== false && !reactionBlocked(state, unit))
    .map(unit => ({ unit, weapon: weaponInfo(state, unit) }))
    .filter(({ weapon }) => !weapon.ammo && isMelee(weapon.template) && weapon.template.damage != null);
}

function canReact(state, { unit, weapon }, mover) {
  if (!alive(unit) || unit.fled || unit.reactionAvailable === false || reactionBlocked(state, unit) || reactionPolicy(state, unit) === 'hold') return false;
  const { liveVisibleTaunters } = resolveTauntState(state, unit);
  const reachableTaunters = liveVisibleTaunters.filter(source => validReach(state, unit, source, weapon.template, weapon.ammo));
  return !reachableTaunters.length || reachableTaunters.some(taunter => taunter.id === mover.id);
}

function eligibleWatcher(state, unit, mover) {
  const status = unit?.statuses?.overwatch;
  if (!status || !alive(mover) || mover.fled || unit.team === mover.team
      || near(unit, mover) > (status.vars?.watchRange ?? 0) || !visibleEnemy(state, unit, mover)) return null;
  const weapon = weaponInfo(state, unit);
  if (!weapon.instance || !weapon.template?.damage || weapon.ammo && !weapon.infiniteAmmo && weapon.ammoCount <= 0
      || !canReact(state, { unit, weapon }, mover) || !validReach(state, unit, mover, weapon.template, weapon.ammo)) return null;
  return { unit, weapon, status };
}

function armLandingWatches(state, mover, progress) {
  const ids = living(state).filter(unit => eligibleWatcher(state, unit, mover)).sort(byId).map(unit => unit.id);
  if (!ids.length) return false;
  progress.watchIds = ids;
  progress.watchIndex = 0;
  progress.watchCell = pointAt(state, mover);
  return true;
}

function continueLandingWatches(state, mover, progress, host, frame, options) {
  while (progress.watchIndex < (progress.watchIds?.length ?? 0)) {
    const current = pointAt(state, mover);
    if (!sameCell(current, progress.watchCell) || current.z !== progress.watchCell.z) break;
    const watcher = eligibleWatcher(state, tableEntry(state.units, progress.watchIds[progress.watchIndex]), mover);
    if (!watcher) { progress.watchIndex++; delete frame.vars.__watchDecision; continue; }
    const { unit, weapon, status } = watcher;
    const decision = reactionDecision(state, unit, frame, options, '__watchDecision', 'react', '发动守望射击');
    if (decision === null) return false;
    progress.watchIndex++;
    if (!decision) continue;
    unit.reactionAvailable = false;
    if (weapon.ammo && !weapon.infiniteAmmo) spendAmmo(state, unit, weapon, weapon.ammo);
    const center = pos(mover.x, mover.y);
    record(state, unit, 'overwatch', `${unit.name}对${mover.name}发动守望射击`, { targetId: mover.id, ...center });
    host.opportunity(state, unit, center, targetProfile(state, unit, mover, mover, weapon.template, { weapon }), weapon);
    removeVMStatus(state, unit, status, 'triggered', mover);
    return false;
  }
  delete progress.watchIds;
  delete progress.watchIndex;
  delete progress.watchCell;
  delete frame.vars.__watchDecision;
  return true;
}

function threatens(state, source, mover, at) {
  const template = source.weapon.template;
  const rawReach = template.rawRange ?? 1;
  const zocRange = Math.min(template.range ?? 0, Math.max(1, Math.floor(rawReach + 1e-9)));
  return visibleEnemy(state, source.unit, { ...mover, x: at.x, y: at.y }) &&
    validReach(state, source.unit, { ...at, altitude:mover.altitude }, { ...template, range: zocRange });
}

const opportunityDetail = (source, from, to) => ({ unitId: source.id, name: source.name,
  from: pos(from.x, from.y), to: pos(to.x, to.y) });

function area(state, actor, center, template, ammo, { ignoreRange, ignoreLOS, deferGeometry }) {
  const selfCentered = template.range === 0 && sameCell(actor, center);
  return aoeCells(state, actor, center, {
    ...template,
    radius: selfCentered ? template.radius ?? 1.5 : template.radius,
    range: at => {
      if (ignoreRange || deferGeometry) return Infinity;
      const effective = reaches(state, actor, at, template, ammo);
      return effective.range + distance(state, actor, at) - effective.distance;
    },
    // preview has already checked the aim using effective distance. The
    // range callback supplies the equivalent geometric limit for ray cells.
    ignoreAimRange: true,
    ignoreLOS: ignoreLOS || deferGeometry,
    ...sightOptions(state, actor, center),
  });
}

function selectionAllows(state, template, actor, unit, { allowFriendlyTarget, allyTeam = actor.team } = {}) {
  if (!unit) return false;
  if ((template.shape ?? 'single') === 'single' && unit.team !== actor.team &&
    aggregateModifiers(state, unit.id, modifierEvent(unit, { attacker: actor, target: unit })).flags.untargetableSingle) return false;
  switch (template.target ?? 'enemy') {
    case 'enemy': return allowFriendlyTarget || actor.team !== unit.team;
    case 'ally': return actor.id === unit.id || allyTeam === unit.team;
    case 'self': return actor.id === unit.id;
    case 'cell': return false;
    default: return true;
  }
}

function diceFormula(state, spec, actor) {
  if (typeof spec === 'number') return { count: 0, sides: 0, bonus: spec };
  const count = spec?.count ?? 1, sides = spec?.sides ?? 1;
  return { count, sides, bonus: Math.floor((spec?.bonus ?? 0) + effectiveStat(state, actor, spec?.stat) * (spec?.multiplier ?? 1)) };
}
function diceBounds(dice, critical = false) {
  const count = critical ? dice.count * 2 : dice.count;
  return [Math.max(0, count + dice.bonus), Math.max(0, count * dice.sides + dice.bonus)];
}
// Cache distributions by die shape only. Bonuses, mitigation and target state stay live.
const oddsCache = new Map();
function diceAverage(dice, map, critical = false) {
  const count = critical ? dice.count * 2 : dice.count;
  const key = `${count}d${dice.sides}`;
  let probabilities = oddsCache.get(key);
  if (!probabilities) {
    probabilities = [1];
    for (let die = 0; die < count; die++) {
      const next = Array(probabilities.length + dice.sides).fill(0);
      let window = 0;
      for (let i = 1; i < next.length; i++) {
        window += (probabilities[i - 1] ?? 0) - (probabilities[i - dice.sides - 1] ?? 0);
        next[i] = Math.max(0, window / dice.sides);
      }
      probabilities = next;
    }
    if (oddsCache.size >= 64) oddsCache.delete(oddsCache.keys().next().value);
    oddsCache.set(key, probabilities);
  }
  return probabilities.reduce((sum, probability, raw) => sum + probability * map(Math.max(0, raw + dice.bonus)), 0);
}
function diceRoll(state, formula, critical = false) {
  const count = critical ? formula.count * 2 : formula.count;
  const { rng, rolls, total } = rollDice(state.rng, count, formula.sides);
  state.rng = rng;
  return { rolls, ...formula, value: Math.max(0, total + formula.bonus) };
}

const hasStrikeDamage = template => template.damage != null;
const flatDice = value => ({ rolls: [], count: 0, sides: 0, bonus: value, value });

function resolveArmorPierce(state, actor, template, weapon, strike) {
  const rules = stanceRules(weapon?.stance ?? actor.stance ?? 'unarmed');
  return { flat: modStat(state, actor, 'armorPierce', template.armorPierce ?? 0, strike),
    percent: clamp(modStat(state, actor, 'armorPiercePercent', rules.armorPenetration ?? 0, strike), -1, 1) };
}

function strikeOrigin(state, actor, point) {
  return point ? { ...actor, x: point.x, y: point.y,
    altitude: point.altitude ?? (point.z === undefined ? 0 : point.z - elevation(state, point)) } : actor;
}

function targetProfile(state, actor, target, at, template, context = {}) {
  const { weapon, origin = actor, teleport, cover = false } = context;
  const geometry = reaches(state, origin, at, template, weapon?.ammo);
  const arrow = Boolean(weapon?.ammo);
  const arc = target && !cover ? facingArc(target, origin) : 'front';
  const backstab = !cover && arc !== 'front' && geometry.melee;
  const clusterTarget = !cover && (target?.cluster?.count ?? 1) > 1;
  const requestedIntent = context.intent ?? 'normal';
  const intent = clusterTarget && (context.hostile ?? Boolean(weapon)) ? 'normal' : requestedIntent;
  const intentSuppressedByCluster = Boolean(clusterTarget && (context.hostile ?? Boolean(weapon)) && requestedIntent !== 'normal');
  const saveStat = !cover && target ? template.save : null;
  const areaStrike = hasStrikeDamage(template) && (template.shape ?? 'single') !== 'single';
  const automatic = Boolean(areaStrike || !weapon && (!hasStrikeDamage(template) || saveStat || template.autoHit));
  const skipHitCheck = !saveStat && (areaStrike || !weapon && !hasStrikeDamage(template));
  const strike = { target, automatic, followup: Boolean(context.followup), hostile: context.hostile ?? Boolean(weapon),
    distance: geometry.distance, melee: geometry.melee, arrow, backstab, highGround: geometry.dz > 0,
    weaponId: weapon?.instance?.id, actionType: weapon ? 'attack' : 'skill', skillId: context.skillId, school: template.school,
    damageType: template.damage?.type ?? template.damageType, weaponTemplateId: weapon?.instance?.templateId,
    checkKind: 'attack', intent, stat: template.damage?.stat ?? template.stat ?? (geometry.melee ? 'str' : 'agi') };
  const flags = aggregateModifiers(state, actor.id, modifierEvent(actor, strike)).flags;
  const targetFlags = target && !cover ? aggregateModifiers(state, target.id, { ...strike, attacker: actor }).flags : {};
  const guaranteeCrit = hasStrikeDamage(template) && Boolean(flags.guaranteed_crit);
  const guaranteeHit = hasStrikeDamage(template) && Boolean(guaranteeCrit || flags.guaranteed_hit);
  const guaranteeMiss = Boolean(targetFlags.guaranteed_miss);
  const execution = !cover && !clusterTarget && target?.team !== actor.team && ['shaken','routed'].includes(target?.moraleState) && ['kill','concept'].includes(intent) && hasStrikeDamage(template);
  const rawDodge = execution || cover || !target ? 0 : modStat(state, target, 'dodge', 0, { ...strike, attacker: actor })
    - (target?.surprised && state.round === 1 ? 2 : 0);
  const targetMods = target ? aggregateModifiers(state, target.id, { actorId: actor.id, targetId: target.id, checkKind: 'attack' }) : null;
  const targetLocks = targetMods?.locks ?? {};
  const incapacitated = Boolean(targetMods?.unconditionalForbid || (targetLocks.attack && targetLocks.action && targetLocks.move));
  const tierDiff = state.ruleset === 'protocol' && !cover && target ? (actor.tier ?? 1) - (target.tier ?? 1) : 0;
  const ignorePositiveDodge = incapacitated || tierDiff >= 2;
  const dodge = ignorePositiveDodge ? Math.min(0, rawDodge) : rawDodge;
  const highGroundBonus = equipmentFor(state, strike.weaponId ?? actor.mainHand ?? actor.weapon).template?.vars?.highGroundAccuracy ?? 0;
  const high = Math.sign(geometry.dz) * 2 + (geometry.dz > 0 ? highGroundBonus : 0);
  const flanked = target && !cover ? flank(state, origin, target) : false;
  const protectedBy = target && !cover && !geometry.melee ? coverBetween(state, origin, target, sightOptions(state, actor, target)) : null;
  const penalty = protectedBy?.cover ?? 0;
  const size = cover ? 0 : typeof target?.size === 'number' ? Math.max(0, target.size - 1) : target?.size === 'large' ? 2 : target?.size === 'small' ? -1 : 0;
  const sizeModifier = cover || !target ? 0 : sizeHitModifier(actor, target);
  const sizeAccuracy = size + sizeModifier;
  // A pure ranged weapon suffers the point-blank penalty in a shared cell;
  // close-quarters weapons keep the normal melee bonus. Spells use their
  // effective range tiers for distance lookup, but point-blank spells remain
  // ordinary close combat rather than inheriting a bow's penalty.
  const rangedWeapon = Boolean(weapon && (isRangedMain(template) || weapon.ammo));
  const rangedCarrier = Boolean(!weapon && !geometry.melee && (template.range ?? 0) > 0);
  const pointBlank = geometry.distance === 0 && rangedWeapon;
  const lookupDistance = (weapon || rangedCarrier) && template.rawRange != null
    ? (geometry.distance / Math.max(6, geometry.range)) * 6 : geometry.distance;
  const distanceModifier = pointBlank ? (template.closeQuarters ? 0 : -4) : distanceTier(lookupDistance).hit;
  const weaponRangeModifier = distanceTier(Math.max(geometry.distance, geometry.range)).range;
  const stance = weapon?.stance ?? effectiveStance(state, actor);
  const rules = stanceRules(stance);
  const rangedDistance = weapon && !geometry.melee && geometry.distance > 0 && distanceModifier < 0
    ? Math.min(0, distanceModifier + (rules.rangedPenaltyOffset ?? 0)) : distanceModifier;
  const closeRange = rules.closeRange && geometry.melee && geometry.distance <= 2 ? 4 : rangedDistance;
  // The protocol does not grant an implicit STR/AGI-to-hit bonus. Associated attributes
  // belong in the damage formula; hit comes from explicit weapon/skill and combat modifiers.
  const sandboxStat = state.ruleset === 'sandbox' ? effectiveStat(state, actor, geometry.melee ? 'str' : 'agi') : 0;
  const morale = moraleModifiers[actor.moraleState]?.accuracy ?? 0;
  const incomingAccuracy = execution || cover || !target ? 0 : modStat(state, target, 'incomingAccuracy', 0, { attacker: actor });
  const flankedBonus = flanked ? 2 : 0;
  const baseAccuracy = (template.accuracy ?? 0) + sandboxStat + high + sizeAccuracy + closeRange
    + (state.ruleset === 'sandbox' ? 0 : weaponRangeModifier) + morale + incomingAccuracy + flankedBonus - penalty;
  const attackAccuracy = modStat(state, actor, 'accuracy', baseAccuracy, strike);
  const checkBonus = attackAccuracy - baseAccuracy;
  const accuracy = attackAccuracy - dodge;
  const equipmentDefense = gearFor(state, target).reduce((d, g) => d + (g.template?.defense ?? 0), 0)
    + (target.shield ? equipmentFor(state, target.shield).template?.defense ?? 0 : 0);
  // Protocol mode has no implicit AGI-to-defense; sandbox keeps its legacy balance only for regression fixtures.
  const defense = cover ? 8 : state.ruleset === 'sandbox'
    ? 10 + Math.floor(effectiveStat(state, target, 'agi') / 2) + equipmentDefense
    : 4;
  const delta = modStat(state, actor, 'advantage', 0, strike);
  const tierDice = state.ruleset === 'protocol' && !cover && target ? Math.sign(tierDiff) : 0;
  const advantages = Math.max(0, delta) + Number(Boolean(teleport)) + (template.advantage ?? 0) + Math.max(0, tierDice);
  const disadvantages = Math.max(0, -delta) + (template.disadvantage ?? 0) + Math.max(0, -tierDice);
  const advantage = Math.sign(advantages - disadvantages);
  const saveDC = saveStat ? (resolveDC(state, actor, template.saveDC ?? 12 + Math.floor(effectiveStat(state, actor, 'int') / 2))
    + modStat(state, actor, 'dcBonus', 0, { target, checkKind: 'save', stat: saveStat })) : null;
  const saveContext = { attacker: actor, target, checkKind: 'save', stat: saveStat };
  const saveCarrier = saveStat ? (weapon?.instance ? { type: 'item', id: weapon.instance.id, ownerId: actor.id }
    : context.skillId ? { type: 'skill', id: context.skillId, ownerId: actor.id } : { type: 'unit', id: actor.id }) : null;
  const saveAuthorityRank = saveCarrier ? authorityFor(state, saveCarrier, actor.id).authorityRank : 0;
  const saveEffectiveTier = saveCarrier ? carrierEffectiveTier(state, saveCarrier, actor) : (actor.tier ?? 1);
  const hostileSave = Boolean(strike.hostile || (target && actor.team && target.team && actor.team !== target.team));
  const saveDeltaT = saveStat && state.ruleset === 'protocol' && hostileSave && target && !cover && saveAuthorityRank < 8
    ? Math.max(0, (target.tier ?? 1) - saveEffectiveTier) : 0;
  const crossTierSaveBonus = saveDeltaT > 0 ? saveDeltaT * 4 : 0;
  const saveBonus = saveStat ? effectiveStat(state, target, saveStat)
    + modStat(state, target, 'resistBonus', 0, saveContext)
    + modStat(state, target, 'checkBonus', 0, saveContext)
    + crossTierSaveBonus : 0;
  const saveChance = saveStat ? saveOdds(saveDC, saveBonus) : 0;
  const critThresholdShift = Math.trunc(modStat(state, actor, 'critThresholdFlat', 0, strike));
  const critNaturalThreshold = clamp(20 - critThresholdShift, 2, 20);
  const hitChance = automatic || guaranteeHit ? 1 : saveOdds(4, accuracy, advantages, disadvantages)
    - (accuracy + 1 >= 4 ? 1 - saveOdds(2, 0, advantages, disadvantages) : 0);
  const critChance = saveStat ? 0 : guaranteeCrit ? 1 : automatic ? 0 : criticalOdds(advantages, disadvantages, critNaturalThreshold);
  const loadout = weapon ?? (context.skillId && template.damage && actor.stance === 'dual_wield' ? weaponInfo(state, actor) : null);
  const off = loadout?.offHand;
  const combo = template.tags?.some(tag => /多段|连击/.test(tag));
  const offAttack = loadout?.stance === 'dual_wield' && off?.template?.damage && validReach(state, actor, at, off.template, weaponAmmo(off.template))
    ? (off.template.attack ?? 0) * (combo ? rules.comboOffHandDamage : rules.offHandDamage) : 0;
  const mainAttack = Number(loadout?.template?.attack ?? 0);
  const weaponAttack = mainAttack * (stance === 'greatsword' ? (actor.greatswordMode === 'defensive' ? rules.defensiveDamage : rules.offensiveDamage) : 1) + offAttack;
  const intentSpec = INTENTS[intent] ?? INTENTS.normal;
  // Intent is applied once in applyStrike after the intent contest; do not fold it into this preview multiplier.
  const damageType = template.damage?.type ?? template.damageType ?? 'physical';
  const sandboxDual = state.ruleset === 'sandbox' && weapon?.stance === 'dual_wield' && off?.template?.damage;
  const multiplier = (sandboxDual ? 0.75 : 1) * (teleport ? 1 + (teleport.bonusMultiplier ?? .5) : 1);
  const tierPower = ({1:2, 2:2.8, 3:4, 4:8, 5:15, 6:35, 7:80})[actor.tier ?? 1] ?? 2;
  const attributeBase = () => state.ruleset === 'protocol'
    ? effectiveStat(state, actor, template.damage.stat ?? (geometry.melee ? 'str' : 'int')) * 10 * tierPower
    : Math.floor(effectiveStat(state, actor, template.damage.stat) * (template.damage.multiplier ?? 1));
  const carrier = weapon?.instance ? { type: 'item', id: weapon.instance.id }
    : context.skillId ? { type: 'skill', id: context.skillId } : { type: 'unit', id: actor.id };
  const scope = { ...carrierScope(state, { entity: template, carrier, nativeOwnerId: actor.id }, actor.id,
    modifierEvent(actor, strike)), self: actor, target };
  const resolve = (stat, fallback) => {
    const base = evaluateExpr(template[stat] ?? fallback, scope);
    const value = modStat(state, actor, stat, Number.isFinite(base) ? base : fallback, strike);
    return Number.isFinite(value) ? value : fallback;
  };
  const formationBonus = template.formation && actor.cluster
    ? (template.formation.bonusPower ?? 0) * Math.max(0, (actor.cluster.count ?? 0) - (template.formation.minCount ?? 0))
    : 0;
  const basePower = template.power != null || template.damage || template.formation ? Math.max(0, resolve('power', template.damage ? 20 : 0)) : null;
  const power = basePower === null ? null : basePower + formationBonus;
  const hits = template.damage ? clamp(Math.floor(resolve('hits', 1)), 1, 20) : 1;
  const protocolInitial = state.ruleset === 'protocol' && template.damage
    ? (attributeBase() + power + weaponAttack) / hits : null;
  const armorPierce = resolveArmorPierce(state, actor, template, weapon, strike);
  const recipient = cover || !hasStrikeDamage(template) ? target : guardFor(state, target) ?? target;
  const reduction = cover ? { multiplier: 1, armor: target.armor ?? 0 }
    : mitigation(state, recipient, damageType, true, armorPierce,
      { ...strike, attacker: actor, targetId: recipient.id, intercepting: recipient !== target });
  const absorb = cover ? 0 : shieldTotal(recipient);
  const dice = template.damage == null ? null : diceFormula(state, template.damage, actor);
  const strikeEvent = { ...strike, damageType };
  const actorAgg = aggregateModifiers(state, actor.id, modifierEvent(actor, strikeEvent));
  const outgoing = actorAgg.stats;
  const clusterStrikes = strike.actionType === 'attack' && actor.cluster
    ? clusterAttackCount(actor, { disrupted: actorAgg.clusterDisrupted })
    : 1;
  const flatDamage = applyStatMod(0, outgoing.damageFlat);
  const flatReduction = cover || damageType === 'true' ? 0 : modStat(state, recipient, 'damageReductionFlat', 0,
    { ...strikeEvent, attacker: actor, target: recipient, intercepting: recipient !== target });
  const areaInfo = !cover && areaStrike ? resolveClusterAreaScale(state, recipient, template) : null;
  const shapeCoverage = areaInfo ? areaInfo.shapeCoverage : null;
  const isColossusArea = Boolean(areaInfo && (recipient?.mc ?? 1) >= 2);
  const colossusAreaScale = areaInfo ? areaInfo.colossusAreaScale : 1;
  const nHit = areaInfo ? areaInfo.nHit : 1;
  const areaTotalScale = areaInfo ? areaInfo.areaTotalScale : 1;
  const shownBeforeShield = (raw, factor = 1) => {
    const base = raw * multiplier * factor;
    const scaled = Math.floor(applyStatMod(base + (base > 0 ? flatDamage : 0), outgoing.damageMult));
    if (cover) return Math.max(0, scaled - (target.armor ?? 0)) * hits;
    const modified = Math.max(0, Math.floor(scaled * reduction.multiplier * reduction.armorMultiplier * (1 - reduction.attributeReduction)));
    const mitigated = Math.max(0, Math.floor(modified - flatReduction)) * (1 - reduction.dr);
    return Math.max(0, Math.floor(applyStatMod(mitigated, outgoing.finalDamageMult) * areaTotalScale * clusterStrikes) * hits);
  };
  const shown = (raw, factor = 1) => Math.max(0, shownBeforeShield(raw, factor) - absorb);
  const flat = protocolInitial !== null;
  const bounds = (critical = false, factor = 1) => (flat ? [protocolInitial, protocolInitial] : diceBounds(dice, critical)).map(n => shown(n, factor));
  const average = (critical = false, factor = 1) => flat ? shown(protocolInitial, factor) : diceAverage(dice, n => shown(n, factor), critical);
  const minFactor = execution ? 1.3 : 1;
  const damage = dice ? (protocolInitial == null ? bounds(false,minFactor) : [shown(protocolInitial,minFactor), shown(protocolInitial,minFactor)]) : [0, 0];
  const criticalDamage = dice && critChance > 0 ? bounds(true) : null;
  const savedDamage = dice && saveStat ? bounds(false, .5) : null;
  const expectedDamage = !dice ? 0 : Math.max(0, hitChance - critChance - saveChance) * average()
    + (criticalDamage ? critChance * average(true) : 0)
    + (savedDamage ? saveChance * average(false, .5) : 0);
  const expectedRawDamage = !dice ? 0 : Math.max(0, hitChance - critChance - saveChance) * (flat ? shownBeforeShield(protocolInitial) : diceAverage(dice, n => shownBeforeShield(n), false))
    + (criticalDamage ? critChance * (flat ? shownBeforeShield(protocolInitial) : diceAverage(dice, n => shownBeforeShield(n), true)) : 0)
    + (savedDamage ? saveChance * (flat ? shownBeforeShield(protocolInitial, .5) : diceAverage(dice, n => shownBeforeShield(n, .5), false)) : 0);
  const preserveLife = Boolean(context.nonLethal || target?.nonLethal || vmFlag(state, target, 'preserveLife') || encounterNonlethal(state, actor));
  const expectedShieldDamage = Math.min(absorb, Math.max(0, expectedRawDamage));
  const expectedD20 = saveStat ? 10.5 : automatic ? null : advantage > 0 ? 13.825 : advantage < 0 ? 7.175 : 10.5;
  return { id: target.id, targetId: target.id, name: target.name, x: at.x, y: at.y, ...geometry,
    ruleset: state.ruleset ?? 'protocol', kind: cover ? 'cover' : 'unit', attackAccuracy,
    recipientId: recipient.id, arc, backstab: Boolean(backstab), flanked, accuracy, defense, highGround: high,
    sizeModifier, distanceModifier: closeRange, weaponRangeModifier, stance, stanceRules: rules,
    accuracySources: { explicit: template.accuracy ?? 0, highGround: high, size: sizeAccuracy, distance: closeRange, weaponRange: weaponRangeModifier, status: checkBonus + morale,
      checkBonus, morale, incomingAccuracy, flanked: flankedBonus, cover: 0 - penalty, ...(sandboxStat && { statBonus: sandboxStat }) },
    ...(context.skillId && { skillId: context.skillId }), ...(weapon?.instance?.id && { weaponId: weapon.instance.id }),
    stat: template.damage?.stat ?? template.stat ?? (geometry.melee ? 'str' : 'agi'), intent, intentDifficulty: intentSpec.difficulty, intentMultiplier: intentSpec.multiplier,
    cover: penalty, coverId: protectedBy?.id ?? null, advantage, advantages, disadvantages, hitChance, critChance, expectedD20,
    automatic, ...(skipHitCheck && { skipHitCheck }), execution, incapacitated, tierDiff, tierDice, ignoreDodge: ignorePositiveDodge, guaranteeHit, guaranteeCrit, guaranteeMiss, arrow, saveStat, saveDC, saveBonus, ...(crossTierSaveBonus > 0 && { crossTierSaveBonus }), saveChance, critThresholdShift, critNaturalThreshold, multiplier, damageType, armorPierce, protocolInitial, power, hits,
    dodgeBonus: dodge, rawDodgeBonus: rawDodge,
    damageMultiplier: modStat(state, actor, 'damage', multiplier, { ...strike, damageType }),
    offHand: Boolean(weapon?.offHand?.template), armor: reduction.armor, damagePipeline: reduction.armorMultiplier,
    ...(isColossusArea && { colossusAreaScale }),
    ...(areaInfo && (isColossusArea || recipient?.cluster) && { shapeCoverage, nHit, areaTotalScale }),
    ...(actor.cluster && strike.actionType === 'attack' && { clusterStrikes, clusterDisrupted: actorAgg.clusterDisrupted }),
    ...(intentSuppressedByCluster && { intentSuppressedByCluster: true }),
    shield: absorb, expectedShieldDamage, preserveLife, downed: Boolean(target?.statuses?.downed), lethalPrevented: false,
    damage, damageMin: damage[0], damageMax: damage[1], fixedDamage: false, criticalDamage,
    savedDamage, expectedDamage, dice };
}

const ACTIONS = Object.freeze({
  move: { ap: 0, slot: null }, sprint: { ap: 1, slot: 'action' }, disengage: { ap: 1, slot: 'action' },
  end_encounter: {ap:0,slot:null}, switch_weapon: { ap: 0, slot: null }, attack: { ap: 1, slot: 'attack' }, reload: { ap: 1, slot: 'action' },
  stance_mode: { ap: 0, slot: null }, brace: { ap: 1, slot: 'action' }, block: { ap: 1, slot: 'action' }, shield_bash: { ap: 1, slot: 'attack', sp: 2 }, use_item: { ap: 0, slot: null },
  jump: { ap: 1, slot: 'action' }, dip: { ap: 1, slot: 'action' },
  charge: { ap: 1, slot: 'action' }, help: { ap: 1, slot: 'action' }, reaction_policy: { ap: 0, slot: null }, overwatch: { ap: 1, slot: 'action' }, lock_on: { ap: 1, slot: 'action' }, scan: { ap: 1, slot: 'action' },
  free_ally: { ap: 1, slot: 'attack' }, suppress: { ap: 1, slot: 'attack' }, grapple: { ap: 1, slot: 'attack' }, disarm: { ap: 1, slot: 'attack' }, trip: { ap: 1, slot: 'attack' }, push: { ap: 1, slot: 'attack' },
  flee: { ap: 1, slot: 'action' }, interact: { ap: 1, slot: 'action' },
  granted_action: { ap: 0, slot: null }, skip_preempt: { ap: 0, slot: null }, end: { ap: 0, slot: null },
});
const movementNames = Object.freeze({ move: '移动', sprint: '疾跑', disengage: '撤离' });
const isMovement = type => Object.hasOwn(movementNames, type);
export const isTapeAction = type => type === 'skill' || (Object.hasOwn(ACTIONS, type) && !['end', 'end_encounter', 'skip_preempt'].includes(type));
export const isStrikeAction = (action, plan) => ['attack', 'skill', 'shield_bash'].includes(action.type) && !plan.interactiveId;

const DIP_SOURCES = {
  fire: ['fire', '烈焰', 4], acid: ['acid', '强酸', 4], poison_cloud: ['poison', '毒瘴', 4, 'flammable'],
  electrified_water: ['lightning', '雷电', 4], electrified_steam: ['lightning', '雷电', 4],
  oil: ['physical', '火油', 2, 'flammable'], ice: ['cold', '寒霜', 3], barrel: ['fire', '余烬火油', 4],
};

function dipSource(state, unit, center) {
  const zones = values(state.zones).filter(isMedium).sort((a, b) => mediumRank(b) - mediumRank(a) || byId(a, b));
  const cells = center ? [center] : state.grid.flatMap((row, y) => row.map((_, x) => pos(x, y)))
    .sort((a, b) => near(unit, a) - near(unit, b));
  for (const at of cells) {
    if (near(unit, at) > 1 || Math.abs(elevation(state, unit) - elevation(state, at)) > 1) continue;
    const zone = zones.find(zone => DIP_SOURCES[zone.medium] && zoneContains(state, zone, at));
    const barrel = values(state.interactives).some(item => item.kind === 'barrel' && !item.spent && sameCell(item, at));
    const source = zone ? DIP_SOURCES[zone.medium] : barrel ? DIP_SOURCES.barrel : null;
    if (source) {
      const [dipType, label, dipBonus, dipTrait] = source;
      return { label, dipType, dipBonus, ...(dipTrait && { dipTrait }) };
    }
  }
  return null;
}

export function makeActionImpulse(state, actor, action, plan, origin, targetIds = []) {
  if (state.elementalPhysics === 'off' || !plan.cells?.length) return null;
  const barrel = plan.kind === 'barrel';
  if (!barrel && !isStrikeAction(action, plan)) return null;
  const weapon = !barrel && action.type === 'attack' ? weaponInfo(state, actor) : null;
  const skill = action.type === 'skill' ? actionSkill(state, actor, action.skillId) : null;
  const itemId = weapon?.instance?.id ?? skill?.itemId ?? skill?.itemInstance?.id;
  const carrier = itemId ? { type: 'item', id: itemId, ownerId: actor.id }
    : skill ? { type: 'skill', id: action.skillId, ownerId: actor.id } : null;
  const traits = barrel ? ['heat', 'ignite', 'gust'] : elementTraits(
    plan.damageType ?? plan.actionContext?.damageType, state.customElements, plan.actionContext?.tags ?? []);
  const extra = new Set(traits);
  const dip = weapon?.instance && actor.statuses?.dipped?.vars;
  if (dip) for (const trait of elementTraits(dip.dipType, state.customElements, dip.dipTrait ? [dip.dipTrait] : [])) extra.add(trait);
  if (weapon && (isRangedMain(weapon.template) || weapon.ammo) && origin && plan.center) {
    const fromZ = elevation(state, origin), toZ = elevation(state, plan.center);
    const zones = values(state.zones).filter(isMedium);
    for (const at of supercoverLine(origin, plan.center).slice(1)) {
      const progress = near(origin, at) / Math.max(1, near(origin, plan.center));
      const lineZ = fromZ + (toZ - fromZ) * progress;
      for (const zone of zones) {
        if (!zoneContains(state, zone, { ...at, altitude: lineZ - elevation(state, at) }, { ignoreZ: zone.medium === 'fire' })) continue;
        if (zone.layer === 'cloud') {
          if (zone.medium === 'electrified_steam') extra.add('shock');
          if (zone.medium === 'poison_cloud') extra.add('flammable');
          if (zone.medium === 'steam') extra.add('wet');
        } else if (zone.medium === 'fire' && Math.abs(lineZ - elevation(state, at)) <= 1) {
          extra.add('heat');
          extra.add('ignite');
        }
      }
    }
  }
  if (!extra.size) return null;
  return { traits: [...extra], cells: plan.cells, origin: barrel ? plan.center : origin, center: plan.center,
    sourceId: actor.id, tier: carrierEffectiveTier(state, carrier, actor), rank: authorityFor(state, carrier, actor.id).authorityRank,
    directTargetIds: targetIds, ...(barrel && { ambient: true }) };
}

function withSurfaceImpact(state, actor, action, plan, origin) {
  const impulse = makeActionImpulse(state, actor, action, plan, origin,
    (plan.targets ?? []).filter(target => target.kind !== 'cover').map(target => target.id));
  if (!impulse) return plan;
  const barrel = impulse.ambient && tableEntry(state.interactives, plan.interactiveId);
  const view = barrel ? { ...state, interactives: { ...state.interactives, [barrel.id]: { ...barrel, spent: true } } } : state;
  const surfaceImpact = previewSpatialImpulse(view, impulse);
  return surfaceImpact.reactions.length ? { ...plan, surfaceImpact } : plan;
}

export function emitSpatialImpulse(state, host, frame, impulse) {
  if (impulse) resolveSpatialImpulse(state, host, frame, impulse);
}
export const needsTarget = type => isMovement(type) || ['jump', 'help', 'attack', 'skill', 'shield_bash', 'interact', 'lock_on', 'free_ally', 'suppress', 'grapple', 'disarm', 'trip', 'push'].includes(type);
const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
const healMultiplier = (state, actor) => modStat(state, actor, 'healing', 1, { actionType: 'skill' });
function inInteractionRange(state, actor, at) {
  return near(actor, at) <= 1 && Math.abs(elevation(state, actor) - elevation(state, at)) <= 1 && clearSight(state, actor, at);
}
function nearbyCovers(state, at) {
  return values(state.covers).filter(c => c.hp > 0 && inInteractionRange(state, at, c)).sort(byId);
}

function shapeSelectionAllows(state, template, actor, unit, targeting) {
  const areaDamage = (template.shape ?? 'single') !== 'single' && hasStrikeDamage(template);
  const areaTargeting = areaDamage ? { ...targeting, allowFriendlyTarget: targeting.mindControlled && unit.id !== actor.id } : targeting;
  return selectionAllows(state, areaDamage && template.target == null ? { ...template, target: 'any' } : template, actor, unit, areaTargeting);
}

function needsAimDirection(state, actor, origin, center, template, range, targeting) {
  return range > 0 && ['fan', 'cone', 'line'].includes(template.shape) && sameCell(origin, center)
    && !living(state).some(unit => unit.id !== actor.id && sameCell(unit, center)
      && shapeSelectionAllows(state, template, actor, unit, targeting));
}

function usableTiles(state, actor, template, weapon, targeting) {
  return allCells(state).filter(at => {
    const aim = template.target === 'cell' || (template.shape ?? 'single') !== 'single' ? at
      : locateUnit(state, at, null, u => selectionAllows(state, template, actor, u, targeting)) ?? at;
    if (sameCell(actor, at) && needsAimDirection(state, actor, actor, at, template,
      reaches(state, actor, aim, template, weapon?.ammo).range, targeting)) return false;
    return validReach(state, actor, aim, template, weapon?.ammo);
  });
}
function shapeTargets(state, actor, cells, template, aim, origin, ammo, ignoreRange, ignoreLOS, targeting, targetId) {
  const keys = new Set(cells.map(at => key(at.x, at.y)));
  if (template.target === 'cell') return [];
  const shape = template.shape ?? 'single';
  const matched = living(state).filter(unit => {
    if (!shapeSelectionAllows(state, template, actor, unit, targeting)) return false;
    if (shape === 'single') return targetId ? unit.id === targetId : sameCell(unit, aim);
    if (shape === 'circle' || template.shape === 'ring') {
      const distanceFromCenter = distance(state, aim, unit) + incomingDistanceOffset(state, actor, unit, { checkKind: 'attack' });
      return distanceFromCenter <= (template.radius ?? 1.5) + 1e-9 && (ignoreLOS || clearSight(state, aim, unit, actor))
        && (shape !== 'ring' || (!sameCell(unit, aim) && distanceFromCenter >= (template.innerRadius ?? 0) - 1e-9));
    }
    const radius = template.radius ?? (template.range === 0 ? 1.5 : null);
    const geometry = reaches(state, origin, unit, template, ammo);
    return keys.has(key(unit.x, unit.y)) && (ignoreLOS || clearSight(state, origin, unit))
      && (radius == null ? ignoreRange || geometry.distance <= geometry.range + 1e-9 : geometry.distance <= radius + 1e-9);
  });
  if (shape === 'single') return matched;
  const sortOrigin = shape === 'circle' || shape === 'ring' ? aim : origin;
  return matched.sort((a, b) => {
    const diff = distance(state, sortOrigin, a) - distance(state, sortOrigin, b);
    return Math.abs(diff) > 1e-9 ? diff : byId(a, b);
  });
}

/** With no x/y, queries highlighting. With both coordinates, validates one executable action. */
export function preview(state, action, options = {}) {
  const index = action?.actorId === undefined ? undefined : manualSharedWindowIndices(state)
    .find(value => state.order[value] === action.actorId);
  const peer = index === undefined ? undefined : state.units?.[action.actorId];
  if (peer && index !== state.turn && !state.vm?.sharedTurn?.started?.includes(peer.id)) {
    const working = structuredClone(state);
    working.turn = index;
    resetUnitTurn(working, working.units[peer.id]);
    for (const member of routedLinkedUnitsOf(working, peer.id)) resetUnitTurn(working, member);
    return preview(working, action, options);
  }
  const plan = previewAction(state, action, options);
  if (!plan.ok || options.simulateRules === false || !plan.actionContext || isStrikeAction(action, plan)
    || (needsTarget(action.type) && action.x === undefined) || state.vm?.stack.length) return plan;
  const context = { ...plan.actionContext, targetId: plan.targetId ?? plan.actionContext.targetId };
  if (!collectRules(state, 'before_action', context).length) return plan;
  const result = resolveVMAction(state, action, { dryRun: true, actor: options.actingUnit ?? actionActor(state, action) });
  return result.canceled && !result.conditional ? { ...plan, ...fail(result.cancelReason, { forbidden: true }) } : plan;
}

function previewAction(state, action, { simulateRules = true, actionOrigin, actingUnit, ignoreRange = false, ignoreLOS = false, deferGeometry = false, allowEmptyAim = false, ignoreTaunt = false, limitClock = state } = {}) {
  if (state.outcome) return fail('战斗已经结束');
  const unit = actingUnit ?? actionActor(state, action);
  if (!unit && action?.actorId != null) return fail('该单位不能在当前阶段行动');
  if (!alive(unit) && action?.type !== 'end' && action?.type !== 'skip_preempt') return fail('当前单位不能行动');
  if (!action || typeof action !== 'object' || Array.isArray(action)) return fail('动作格式错误');
  const { type, skillId } = action;
  let { x, y } = action;
  if (!Object.keys(action).every(field => (type === 'switch_weapon' && field === 'itemId')
    || (type === 'granted_action' && (field === 'grantedId' || field === 'statusId'))
    || ['type', 'x', 'y', 'targetId', 'skillId', 'actorId', 'bonusDice', 'intent', 'nonLethal', 'maneuver', 'policy'].includes(field))) return fail('动作含未知字段');
  if (state.pendingPreempt) {
    if (unit?.id !== state.pendingPreempt.unitId) return fail('该单位不能在当前先制阶段行动');
    if (type === 'skip_preempt' || type === 'end') return { ok: true, ap: 0, cost: 0, slot: null, hp: 0, mp: 0, sp: 0, name: '跳过先制 (+40)' };
    if (type !== 'skill' || !state.pendingPreempt.skillIds.includes(skillId)) {
      return fail('当前处于先制宣告窗口 (+40)，仅可宣告先制技能或跳过先制');
    }
    const probeUnit = prospectivePreemptUnit(state, unit);
    const probeState = { ...state, pendingPreempt: undefined, units: { ...state.units, [unit.id]: probeUnit } };
    return previewAction(probeState, action, { simulateRules: false, actingUnit: probeUnit, limitClock: state });
  }
  if (type === 'skip_preempt') return fail('当前不在先制宣告窗口');
  if (action.bonusDice !== undefined && (!Number.isInteger(action.bonusDice) || action.bonusDice < 0 || action.bonusDice > Math.min(2, unit?.bonusDice ?? 0))) return fail('奖励骰储备不足');
  if (action.intent !== undefined && !['normal','function','core','kill','concept'].includes(action.intent)) return fail('意图类型无效');
  const equipmentSkill = type === 'skill' ? new Map(equippedActiveSkills(state, unit)).get(skillId) : null;
  const skill = type === 'skill' ? actionSkill(state, unit, skillId) : null;
  const drawFromBag = type === 'switch_weapon' && unit.bagWeapons?.includes(action.itemId);
  if ((skill?.backpackItem || drawFromBag || type === 'use_item') && !canUnitUseItems(state, unit)) return fail('当前单位不能使用道具或从背包换装');
  if (skill?.backpackItem) {
    if (!(unit.inventory?.[skillId] > 0)) return fail('背包物品数量不足');
    if (!skill.damage && !skill.heal && !skill.rules?.some(rule => rule.hook === 'active' && rule.enabled !== false && rule.program.length)) return fail('背包物品尚无可执行效果，请先标准化');
  } else if (type === 'skill' && (!skill || (!equipmentSkill && !unit.skills.includes(skillId)))) return fail('单位没有此技能');
  if (isPassiveSkill(skill)) return fail('被动技能不能主动施放');
  if (type === 'skill' && skillId && state.telegraphs?.some(tg => tg.actorId === unit.id && tg.skillId === skillId) && !allowEmptyAim) {
    return fail('该技能已在本回合先制预警中');
  }
  if (type === 'skill' && skill && (skill.formation || skill.tags?.includes('formation'))) {
    if (!unit?.cluster) return fail('仅集群单位可施放战阵技能');
    const minCount = skill.formation?.minCount ?? 2;
    const curCount = unit.cluster.count ?? 0;
    if (curCount < minCount) return fail(`战阵人数不足（当前 ${curCount} / 需 ${minCount}）`);
  }
  if (skill?.itemId && x === undefined && y === undefined) ({ x, y } = unit);
  const availability = skill ? skillAvailability(limitClock, unit, skill, skillId) : {};
  if (availability.usesLeft === 0) return fail('技能次数已用尽', availability);
  if (availability.cooldownRemaining > 0) return fail(`技能冷却中，还需 ${availability.cooldownRemaining} 轮`, availability);
  if (type === 'flee' && !atBattleEdge(state,unit)) return fail('须先移动到战场边界才能逃跑');
  const cost = skill ?? tableEntry(ACTIONS, type);
  if (!cost) return fail('未知动作');
  const aimed = needsTarget(type);
  const unplaced = x === undefined && y === undefined;
  if (type !== 'skill' && skillId !== undefined || (!unplaced && !aimed && type !== 'dip' && type !== 'reaction_policy' && type !== 'granted_action')) return fail('动作带有不适用的参数');
  if (!unplaced && (!Number.isInteger(x) || !Number.isInteger(y) || !tileAt(state, x, y))) return fail('目标坐标超出棋盘');
  if (type === 'interact' && unplaced) {
    const cells = values(state.interactives).filter(v => !v.spent && preview(state, {type, x:v.x, y:v.y}, { actingUnit: unit }).ok).sort(byId).map(v => pos(v.x,v.y));
    return cells.length ? {ok:true, ap:1, cost:1, cells} : fail('没有可用的互动点', {cells});
  }
  const item = !unplaced && (type === 'interact' || type === 'attack') ? values(state.interactives).find(v => !v.spent && v.x === x && v.y === y) : null;
  const detonate = item?.kind === 'barrel';
  const ap = drawFromBag ? 1 : cost.ap;
  const slot = ap === 0 ? null : drawFromBag ? 'action' : detonate ? 'attack' : cost.slot;
  const opening = { ok: true, ap, cost: ap, slot, ...availability };
  if (type === 'end') return { ...opening, hp: 0, mp: 0, sp: 0 };
  if (type === 'end_encounter') return ['spar','arena'].includes(state.battleType)
    ? {...opening,hp:0,mp:0,sp:0,name:state.battleType === 'spar' ? '叫停切磋（平局）' : '全队认输'} : fail('本场不能直接叫停或认输');
  if (type === 'granted_action') {
    if (!action.grantedId) return fail('缺少状态派生动作 ID');
    const allEntries = grantedActionsForUnit(state, unit).filter(e => e.grantedId === action.grantedId
      && (!action.statusId || e.statusKey === action.statusId || e.status.templateId === action.statusId));
    if (!allEntries.length) return fail('当前没有可用的状态交互动作');
    const centerPt = unplaced ? null : pos(x, y);
    const entry = centerPt
      ? allEntries.find(e => (!action.targetId || e.holderId === action.targetId) && sameCell(state.units[e.holderId], centerPt))
      : (action.targetId ? allEntries.find(e => e.holderId === action.targetId) : allEntries[0]);
    if (centerPt && !entry) return fail('目标格没有持有该状态的友方单位');
    if (!entry) return fail('当前没有可用的状态交互动作');
    const controlled = unitSkipped(state, unit);
    if (controlled && entry.spec.allowWhileControlled !== true) return fail('当前单位受控制，无法执行该动作');
    const gaCostType = entry.spec.costType ?? 'action';
    const gaAp = gaCostType === 'free' ? 0 : 1;
    const gaSlot = gaCostType === 'free' ? null : gaCostType;
    const gaBase = { hp: entry.spec.hpCost ?? 0, mp: entry.spec.mpCost ?? 0, sp: entry.spec.spCost ?? 0, poolCostId: null, poolCost: 0 };
    const holder = state.units[entry.holderId];
    const gaContext = buildActionContext(state, unit, { ...action, x: holder.x, y: holder.y, targetId: holder.id },
      { skill: null, weapon: weaponInfo(state, unit), ap: gaAp, slot: gaSlot, detonate: false, costs: gaBase });
    const gaCosts = actorCost(state, unit, gaBase, gaContext);
    if (entry.spec.allowWhileControlled === true) {
      if (gaAp > 0 && unit.ap < gaAp) return fail(`需要 ${gaAp} AP`);
      if (gaSlot && (unit.used[gaSlot] ?? 0) >= (unit.turnQuota?.[gaSlot] ?? 1)) return fail('本回合对应的行动槽已使用');
      if (gaCosts.hp > 0 && gaCosts.hp >= unit.hp) return fail(insufficientHP);
      if (unit.mp < gaCosts.mp) return fail('魔力不足');
      if (unit.sp < gaCosts.sp) return fail('体力不足');
    } else {
      const err = paymentError(state, unit, gaAp, gaSlot, entry.spec, gaCosts, false, { ...gaContext, ...costFields(gaCosts) });
      if (err) return typeof err === 'string' ? fail(err) : { ok: false, ...err };
    }
    const cells = allEntries.map(e => pos(state.units[e.holderId].x, state.units[e.holderId].y));
    return {
      ok: true, ap: gaAp, cost: gaAp, slot: gaSlot, ...gaCosts,
      actionContext: { ...gaContext, ...costFields(gaCosts) },
      name: entry.spec.name,
      grantedId: entry.grantedId,
      holderId: entry.holderId,
      targetId: entry.holderId,
      statusKey: entry.statusKey,
      statusName: entry.status.name ?? entry.statusKey,
      grantedSpec: entry.spec,
      cells,
      center: pos(holder.x, holder.y),
    };
  }
  if (unitSkipped(state, unit)) return fail('当前单位受控制，只能结束回合');
  const center = unplaced ? undefined : pos(x, y);
  const weapon = weaponInfo(state, unit);
  const rc = cost.resourceCost;
  const base = { hp: rc?.hp ?? 0, mp: rc?.mp ?? cost.mp ?? 0, sp: rc?.sp ?? cost.sp ?? 0,
    poolCostId: rc?.resource ?? null, poolCost: rc?.amount ?? 0 };
  const targetAtCell = center && type !== 'interact' && !isMovement(type) && !detonate
    ? (skill?.target === 'self' ? unit : locateUnit(state, center, action.targetId, skill ? u => selectionAllows(state, skill, unit, u) : u => u.team !== unit.team))
    : undefined;
  const baseContext = buildActionContext(state, unit, { ...action, x, y, targetId: action.targetId ?? targetAtCell?.id }, { skill, weapon, ap, slot, detonate, costs: base });
  const resourceCosts = actorCost(state, unit, base, baseContext);
  const actionContext = { ...baseContext, ...costFields(resourceCosts) };
  const common = { ...opening, ...resourceCosts, actionContext };
  const cannotPay = paymentError(state, unit, ap, slot, cost, resourceCosts, type === 'skill', actionContext);
  if (cannotPay) return typeof cannotPay === 'string' ? fail(cannotPay, { ap, ...availability })
    : { ...common, ...cannotPay, ok: false };
  if (type === 'switch_weapon') {
    if (!switchableWeapons(state, unit).includes(action.itemId)) return fail('没有可切换的武器');
    return { ...common, itemId: action.itemId, name: `${unit.bagWeapons?.includes(action.itemId) ? '从背包换装' : '切换武器'}：${equipmentFor(state, action.itemId).template.name}` };
  }
  if (type === 'shield_bash' && !unit.shield) return fail('没有盾牌');
  if (type === 'reload') {
    if (!weapon.ammo?.reloadable || weapon.infiniteAmmo) return fail('当前武器不需要装填');
    if (weapon.ammoCount >= weapon.ammo.cap) return fail('弹仓已满');
    return { ...common, ammo: weapon.ammoCount, capacity: weapon.ammo.cap };
  }
  if (type === 'stance_mode') {
    if (weapon.stance !== 'greatsword' || !['offensive','defensive'].includes(action.maneuver) || action.maneuver === (unit.greatswordMode ?? 'offensive')) return fail('当前不能切换该重剑态势');
    if (unit.used.attack || unit.used.action || unit.moved || unit.moveBanked || unit.hadPrecommitThisTurn) return fail('只能在回合开始行动前切换重剑态势');
    return { ...common, name: action.maneuver === 'defensive' ? '转为沉势' : '转为攻势' };
  }
  if (type === 'block') {
    const stance = effectiveStance(state, unit);
    if (stance !== 'sword_shield') return fail('只有剑盾姿态可格挡');
    const rules = stanceRules(stance);
    return { ...common, name: '格挡', reduction: action.maneuver === 'heavy' ? rules.heavyBlockReduction : rules.blockReduction, turns: 1 };
  }
  if (type === 'brace') {
    const [nearbyCover] = nearbyCovers(state, unit);
    return { ...common, name: '架势防御', coverId: nearbyCover?.id ?? null, reduction: getStatusTemplate(state, actionStatuses.brace).vars?.reduction ?? 0,
      turns: nearbyCover ? 2 : 1 };
  }
  if (type === 'use_item') {
    const item = equipmentFor(state, unit.offHand);
    if (unit.stance !== 'attunement' || item.template?.kind !== 'consumable') return fail('只有同调姿态可以免费使用副手道具');
    if ((unit.attunementCharges ?? 0) <= 0) return fail('同调道具次数已用尽');
    const rules = itemRules(item.template, item.instance).filter(activeRule);
    if (!rules.some(rule => {
      const { usesLeft, cooldownRemaining } = ruleAvailability(state, rule, JSON.stringify([unit.id, unit.offHand, rule.id]));
      return rule.program.length && usesLeft > 0 && !cooldownRemaining;
    })) return fail('副手道具没有可执行的主动效果');
    return { ...common, name: `使用${item.template.name}`, maneuver: 'use_item', itemId: unit.offHand, rules };
  }
  if (type === 'dip') {
    if (!weapon.instance || state.elementalPhysics === 'off') return fail('当前武器无法蘸取');
    const source = dipSource(state, unit, action.x === undefined ? null : pos(action.x, action.y));
    return source ? { ...common, name: `蘸取${source.label}`, dip: source } : fail('附近没有可蘸取的元素媒介');
  }
  if (type === 'jump') {
    if (unit.moveLockedThisTurn) return fail('本回合因先制空间锁定，无法主动移动');
    if (aggregateModifiers(state, unit.id).locks.move) return fail('当前不能纵跃');
    const range = clamp(2 + Math.floor(Math.max(effectiveStat(state, unit, 'str'), effectiveStat(state, unit, 'agi')) / 6), 2, 6);
    const eligible = to => {
      const dz = elevation(state, to) - elevation(state, unit);
      return !sameCell(unit, to) && near(unit, to) <= range && dz >= -3 && dz <= 2
        && canOccupy(state, to.x, to.y, unit)
        && supercoverLine(unit, to).slice(1, -1).every(at => tileAt(state, at.x, at.y)?.kind !== 'wall');
    };
    const cells = state.grid.flatMap((row, y) => row.map((_, x) => pos(x, y))).filter(eligible);
    if (center && !eligible(center)) return fail('无法纵跃至该落点', { cells });
    if (!cells.length) return fail('没有可用纵跃落点');
    const opportunities = opportunitySources(state, unit).filter(source => canReact(state, source, unit) && threatens(state, source, unit, unit))
      .map(({ unit: reactor }) => opportunityDetail(reactor, unit, center ?? unit));
    return { ...common, name: '纵跃', cells, opportunities, ...(center && { center, steps: near(unit, center), path: [center] }) };
  }
  if (type === 'help') {
    const allies = living(state).filter(candidate => candidate.id !== unit.id && candidate.team === unit.team
      && candidate.statuses?.downed && near(unit, candidate) <= 1 && clearSight(state, unit, candidate));
    if (!center) return allies.length ? { ...common, name: '急救拉起', cells: allies.map(ally => pos(ally.x, ally.y)) } : fail('附近没有倒地队友');
    const target = allies.find(candidate => sameCell(candidate, center) && (!action.targetId || candidate.id === action.targetId));
    if (!target) return fail('需要贴身且可见的倒地队友');
    return { ...common, name: '急救拉起', targetId: target.id };
  }
  if (type === 'overwatch') {
    if (!weapon.instance || weapon.ammo && !weapon.infiniteAmmo && weapon.ammoCount <= 0) return fail('当前武器无法守望');
    const watchRange = weapon.template.range ?? weapon.template.rawRange ?? 1;
    return { ...common, name: '守望', watchRange };
  }
  if (type === 'reaction_policy') {
    if (!['auto', 'ask', 'hold'].includes(action.policy)) return fail('反应策略无效');
    if (action.policy === 'auto') return { ...common, name: '恢复自动反应', policy: action.policy };
    return { ...common, name: action.policy === 'ask' ? '反应改为询问' : '反应改为保留', policy: action.policy };
  }
  if (type === 'charge') return { ...common, name: '蓄力', maneuver: 'charge' };
  if (type === 'scan') return { ...common, name: '探察', maneuver: 'scan' };

  if (type === 'flee') return { ...common, name: '逃跑', maneuver: 'flee' };
  const { controlPolicy, forbiddenTargetIds, charmTeam } = aggregateModifiers(state, unit.id);
  const targeting = { allowFriendlyTarget: Boolean(controlPolicy.allowFriendlyTarget || controlPolicy.mindControl),
    mindControlled: Boolean(controlPolicy.mindControl), allyTeam: controlPolicy.mindControl === 'charm' ? charmTeam ?? unit.team : unit.team };
  const forbidden = target => alive(target) && !target.fled && forbiddenTargetIds.has(target.id);
  const forbiddenTargetError = '受魅惑影响，无法攻击施术者';
  if (type === 'lock_on') {
    if (!center) {
      const cells = living(state).filter(t => t.team !== unit.team && visibleUnit(state, unit, t)).map(t => pos(t.x, t.y));
      return cells.length ? { ...common, name: '定位', cells } : fail('没有可定位的敌方单位', { cells });
    }
    const target = locateUnit(state, center, action.targetId, u => u.team !== unit.team);
    if (!target || target.team === unit.team || !sameCell(target, center)) return fail('定位必须指定敌方单位');
    return { ...common, name: '定位', maneuver: 'lock_on', targetId: target.id };
  }
  if (type === 'free_ally') {
    if (state.battleType !== 'suppress' || unit.team === state.suppressingTeam || unit.statuses.suppressed || unit.fled) return fail('仅未被压制的抵抗方可以救援');
    const allies = living(state).filter(t => t !== unit && t.team === unit.team && t.statuses.suppressed && distance(state,unit,t)<=1 && clearSight(state,unit,t));
    if (!center) return {...common,cells:allies.map(t=>pos(t.x,t.y))};
    const ally = allies.find(t=>t.id === action.targetId && sameCell(t,center)) ?? allies.find(t=>sameCell(t,center));
    return ally ? {...common,name:'解除压制',targetId:ally.id} : fail('需要贴近一格内被压制的队友');
  }
  if (type === 'suppress') {
    if (state.battleType !== 'suppress' || unit.team !== state.suppressingTeam) return fail('仅压制方可以使用压制');
    const available = living(state).filter(t => t.id !== unit.id && (targeting.allowFriendlyTarget || t.team !== unit.team)
      && t.statuses.suppressed?.vars?.holdTotal == null && distance(state,unit,t)<=1 && visibleUnit(state,unit,t) && clearSight(state,unit,t));
    if (!center) return {...common,cells:available.filter(t => !forbidden(t)).map(t=>pos(t.x,t.y))};
    const target = available.find(t=>t.id === action.targetId && sameCell(t,center)) ?? available.find(t=>sameCell(t,center));
    if (!target) return fail('压制需要一格内可见且未被压制的敌人');
    if (forbidden(target)) return fail(forbiddenTargetError);
    const profile = targetProfile(state,unit,target,target,normalAttack);
    return {...common,name:'压制',targetId:target.id,targets:[{...profile,damage:null,expectedDamage:0}]};
  }
  if (['grapple','disarm','trip','push'].includes(type)) {
    const allowed = t => t.id !== unit.id && (targeting.allowFriendlyTarget || t.team !== unit.team);
    if (!center) {
      const cells = living(state).filter(t => allowed(t) && near(unit, t) <= 1 && clearSight(state, unit, t)
        && (type !== 'disarm' || (t.mainHand ?? t.weapon))).map(t => pos(t.x, t.y));
      return cells.length ? { ...common, name: ({ grapple:'擒抱', disarm:'缴械', trip:'绊摔', push:'推撞' })[type], cells } : fail('没有可进行战术对抗的目标', { cells });
    }
    const target = locateUnit(state, center, action.targetId, allowed);
    if (target && sameCell(target, center) && forbidden(target)) return fail(forbiddenTargetError);
    if (!target || !allowed(target) || !sameCell(target, center)) return fail('战术对抗必须指定敌方单位');
    if (type === 'disarm' && !(target.mainHand ?? target.weapon)) return fail('目标没有可缴械的主手武器');
    if (near(unit, target) > 1 || !clearSight(state, unit, target)) return fail('战术对抗需要贴身且视线畅通');
    return { ...common, name: ({ grapple:'擒抱', disarm:'缴械', trip:'绊摔', push:'推撞' })[type], maneuver: type, targetId: target.id };
  }
  if (isMovement(type)) {
    if (unit.moveLockedThisTurn) return fail('本回合因先制空间锁定，无法主动移动');
    if (aggregateModifiers(state, unit.id).locks.move) return fail('定身时不能移动');
    const cells = reachable(state, type, unit);
    const budget = movementBudget(state, unit, { prospectiveSprint: type === 'sprint' });
    if (unplaced) return cells.length ? { ...common, cells, moveRemaining: budget.remainingCells, moveMax: budget.maxCells }
      : fail(budget.exhausted ? '本回合移动力已耗尽' : '当前无法移动', { cells, moveRemaining: budget.remainingCells, moveMax: budget.maxCells });
    const choice = cells.find(at => sameCell(at, center));
    if (!choice) return fail(budget.exhausted ? '本回合移动力已耗尽' : '无法到达：距离、占位、墙体或陡崖阻挡', { cells });
    return { ...common, cells, path: choice.path, steps: choice.steps, opportunities: choice.opportunities,
      ...(choice.costPermille !== undefined && { costPermille: choice.costPermille }),
      moveRemaining: budget.remainingCells, moveMax: budget.maxCells,
      remainingCellsAfter: choice.bankedProgress != null ? 0 : Math.max(0, Math.min(budget.maxBoardSteps,
        Math.floor((budget.remainingPermille - (choice.costPermille ?? choice.steps * 1000)) / 1000))),
      ...(choice.bankedProgress != null && { bankedProgress: choice.bankedProgress }),
      dz: elevation(state, center) - elevation(state, unit) };
  }
  if (type === 'interact' || detonate) {
    if (!item) return fail('没有可用的互动点');
    if (detonate) {
      if (weapon.ammo && !weapon.infiniteAmmo && weapon.ammoCount <= 0) return fail(emptyAmmoMessage(weapon.ammo));
      if (!validReach(state, unit, item, weapon.template, weapon.ammo)) return fail('爆桶超出武器射程或被墙体阻挡');
    } else if (distance(state,unit,item) > 1.5 || !clearSight(state,unit,item)) return fail('需要靠近互动点');
    const cells = detonate ? aoeCells(state, center, center, { shape: 'circle', radius: item.radius ?? 1.5,
      ...sightOptions(state, unit, item) }) : [center];
    const keyset = new Set(cells.map(at => key(at.x, at.y)));
    const targets = item.kind === 'altar' ? [{ id: unit.id, targetId: unit.id, name: unit.name, x: unit.x, y: unit.y,
      heal: item.effect === 'shield' && item.healAmount ? [item.healAmount, item.healAmount] : [0, 0] }]
      : living(state).filter(u => keyset.has(key(u.x, u.y)) && distance(state, center, u) + incomingDistanceOffset(state, unit, u, { checkKind: 'attack' }) <= (item.radius ?? 1.5) + 1e-9).map(u => {
        const guard = guardFor(state, u) ?? u;
        const context = { attacker: unit, targetId: guard.id, damageType: 'energy', intercepting: guard !== u };
        const formula = mitigation(state, guard, 'energy', true, 0, context);
        const barrelArea = resolveClusterAreaScale(state, guard, { shape: 'circle', radius: item.radius ?? 1.5 });
        const modified = Math.floor((item.damage ?? 12) * formula.multiplier * formula.armorMultiplier
          * (1 - formula.attributeReduction));
        const mitigated = damageAfterFlatReduction(state, guard, modified, context) * (1 - formula.dr);
        const scaled = Math.floor(modStat(state, unit, 'finalDamageMult', mitigated, { target: guard, damageType: 'energy' }) * barrelArea.areaTotalScale);
        const damage = Math.max(0, scaled - shieldTotal(guard));
        return { id: u.id, targetId: u.id, recipientId: guard.id, name: u.name, x: u.x, y: u.y,
          ...(guard.cluster || (guard.mc ?? 1) >= 2 ? { nHit: barrelArea.nHit, colossusAreaScale: barrelArea.colossusAreaScale, shapeCoverage: barrelArea.shapeCoverage, areaTotalScale: barrelArea.areaTotalScale } : {}),
          damage:[damage, damage], expectedDamage:damage, damageMax:damage, hitChance:1, automatic:true };
      });
    if (detonate && targets.some(profile => forbidden(state.units[profile.id]) || forbidden(state.units[profile.recipientId]))) return fail(forbiddenTargetError);
    const plan = { ...common, ...(detonate ? { ...reaches(state, unit, item, weapon.template, weapon.ammo), ammo: weapon.ammoCount } : {}),
      name: `${detonate ? '引爆' : '激活'}${item.name}`, interactiveId: item.id, kind: item.kind, cells, targets, center };
    return simulateRules ? withSurfaceImpact(state, unit, action, plan, unit) : plan;
  }
  const attack = type === 'attack' || type === 'shield_bash';
  const shieldBash = type === 'shield_bash';
  const template = shieldBash ? shieldBashTemplate : attack ? weapon.template : skill;
  if (attack && !shieldBash && weapon.ammo && !weapon.infiniteAmmo && weapon.ammoCount <= 0) return fail(emptyAmmoMessage(weapon.ammo));
  const triggers = template.rules ?? [];
  const stance = weapon.stance;
  const tuning = { name: template.name, shape: template.shape ?? 'single', stance, rules: triggers,
    ...(attack && !shieldBash ? { ammo: weapon.ammoCount, infiniteAmmo: weapon.infiniteAmmo,
      instanceId: weapon.instance?.id ?? null } : {}) };
  const corpseSkill = template.target === 'corpse';
  if (corpseSkill && unplaced) {
    return { ...common, ...tuning, cells: corpses(state).filter(c => validReach(state, unit, c, template)).map(c => pos(c.x, c.y)) };
  }
  if (unplaced) {
    return { ...common, ...tuning, cells: usableTiles(state, unit, template, attack && !shieldBash ? weapon : null, targeting) };
  }
  const aoe = (template.shape ?? 'single') !== 'single';
  const hostile = attack || template.target === 'enemy' || (hasStrikeDamage(template) && template.target !== 'ally' && template.target !== 'self');
  const aimedUnit = locateUnit(state, center, action.targetId, !aoe ? u => selectionAllows(state, template, unit, u, targeting) : null);
  if (hostile && (!aoe || action.targetId) && aimedUnit && sameCell(aimedUnit, center) && forbidden(aimedUnit)) return fail(forbiddenTargetError);
  if (action.targetId && (!aimedUnit || !sameCell(aimedUnit, center))) return fail('目标单位不在指定格');
  const aim = template.target === 'cell' || aoe ? center : aimedUnit ?? center;
  const origin = strikeOrigin(state, unit, actionOrigin);
  const ammo = attack && !shieldBash ? weapon.ammo : null;
  const geometry = reaches(state, origin, aim, template, ammo);
  if (needsAimDirection(state, unit, origin, center, template, geometry.range, targeting)) {
    return fail('有向技能需要选择方向', { ...geometry, originSensitive: true });
  }
  if (!ground(state, center)) return fail('墙体无法指定', geometry);
  if (!deferGeometry) {
    if (!ground(state, origin)) return fail('动作起点无效', { ...geometry, originSensitive: true });
    if (!ignoreRange && geometry.distance > geometry.range + 1e-9) return fail('目标超出射程', { ...geometry, originSensitive: true });
    if (!ignoreLOS && !clearSight(state, origin, center)) return fail('墙体阻断视线', { ...geometry, originSensitive: true });
  }
  if (corpseSkill) {
    const corpse = corpses(state).find(c => sameCell(c, center));
    return corpse ? { ...common, ...geometry, ...tuning, cells: [center], targets: [], center, corpseId: corpse.id } : fail('目标格没有可用尸体');
  }
  const solid = locateCover(state, center);
  const coverTarget = Boolean(solid && template.target !== 'cell' && (attack || hasStrikeDamage(template)));
  const cells = area(state, origin, aim, template, ammo, { ignoreRange, ignoreLOS, deferGeometry });
  if (!cells.length && !deferGeometry) return fail('请选择一个方向', { ...geometry, originSensitive: true });
  if (!aoe && !allowEmptyAim) {
    if (!selectionAllows(state, template, unit, aimedUnit, targeting) && !coverTarget && template.target !== 'cell') {
      return fail('该格没有合适的目标', geometry);
    }
    if (!deferGeometry && aimedUnit && (aimedUnit.team !== unit.team || hostile && aimedUnit.id !== unit.id)
      && !visibleUnit(state, origin, aimedUnit)) return fail('目标正在隐身', { ...geometry, originSensitive: true });
  }
  const tauntState = hostile && !deferGeometry && !ignoreTaunt ? resolveTauntState(state, unit, origin) : { liveVisibleTaunters: [], mandatoryTaunterIds: new Set() };
  const templateForHit = template;
  const targetUnits = shapeTargets(state, unit, cells, template, aim, origin, ammo,
    ignoreRange || deferGeometry, ignoreLOS || deferGeometry, targeting, action.targetId ?? (!aoe ? aimedUnit?.id : undefined));
  if (hostile && targetUnits.some(forbidden)) return fail(forbiddenTargetError);
  const taunterIds = [...tauntState.mandatoryTaunterIds].sort();
  const tauntBlocked = taunterIds.length > 0 && !targetUnits.some(target => tauntState.mandatoryTaunterIds.has(target.id));
  if (tauntBlocked) return fail(`受嘲讽，必须使敌对行动覆盖${taunterIds.map(id => tableEntry(state.units, id)?.name ?? id).join('或')}`, {
    ...geometry, tauntBlocked: true, taunterIds, mandatoryTaunterIds: taunterIds, cells,
  });
  const areaAttack = (template.shape ?? 'single') !== 'single';
  const declaredIntent = action.intent ?? unit.intent ?? 'normal';
  const intentLock = controlPolicy.intentLock;
  const resolvedIntent = areaAttack || !hostile ? 'normal' : intentLock ?? declaredIntent;
  const targets = targetUnits.map(t => ({ ...targetProfile(state, unit, t, t, templateForHit, { weapon: attack && !shieldBash ? weapon : null, origin, hostile, intent: resolvedIntent, skillId: action.skillId }),
    bonusDice: action.bonusDice ?? 0, nonLethal: action.nonLethal ?? unit.nonLethal ?? false }));
  if (template.target !== 'cell' && hasStrikeDamage(template)) {
    for (const c of values(state.covers).filter(c => c.hp > 0 && cells.some(at => sameCell(at, c))).sort(byId)) {
      targets.push({ ...targetProfile(state, unit, c, c, templateForHit, { weapon: attack && !shieldBash ? weapon : null, origin, hostile, cover: true, intent: resolvedIntent, skillId: action.skillId }), kind: 'cover' });
    }
  }
  if (template.heal != null) {
    const healing = diceBounds(diceFormula(state, template.heal, unit)).map(n => Math.floor(n * healMultiplier(state, unit)));
    for (const target of targets) if (target.kind !== 'cover') {
      target.heal = healing;
      target.healMin = healing[0]; target.healMax = healing[1];
      if (equipped(state, unit).some(({ template }) => template?.mods?.some(mod => mod.stat === 'healingMult'))) {
        target.healingShield = [Math.floor(healing[1] / 2) - 1, Math.floor(healing[1] / 2) - 1];
      }
    }
  }
  let support, ruleImpact;
  const activeRules = type === 'skill' && template.rules?.some(rule => rule.hook === 'active' && rule.enabled !== false);
  if (simulateRules && !state.vm?.stack.length && (activeRules || collectRules(state, 'before_action', actionContext).length)) {
    const result = resolveVMAction(state, action, { dryRun: true, actor: unit });
    if (result.canceled && !result.conditional) return { ...common, ...fail(result.cancelReason, { forbidden: true }) };
    const logs = result.state.logs.slice(state.logs.length);
    // Report actual recipients too: an active VM program may select units outside
    // the native template footprint, including when the target is an empty cell.
    ruleImpact = { conditional: Boolean(result.conditional), units: [], summons: 0 };
    const strikeDamage = new Map();
    for (const log of logs) {
      const { targetId, amount, dice } = log.detail;
      if (log.type === 'damage' && log.actor === unit.id && dice) {
        strikeDamage.set(targetId, (strikeDamage.get(targetId) ?? 0) + amount);
      }
    }
    for (const [id, before] of Object.entries(state.units)) {
      const after = result.state.units[id];
      if (!after) continue;
      const categoryCount = category => Object.entries(after.statuses ?? {}).filter(([key, status]) => {
        const template = getStatusTemplate(state, key);
        return !before.statuses?.[key] && (status.category ?? template?.category) === category;
      }).length;
      const control = categoryCount('control');
      const buff = categoryCount('buff');
      const debuff = categoryCount('debuff');
      const dot = categoryCount('dot');
      const hot = categoryCount('hot');
      const cleared = Object.entries(before.statuses ?? {}).filter(([key, status]) =>
        !after.statuses?.[key] && ['control', 'buff', 'debuff', 'dot', 'hot'].includes(status.category ?? getStatusTemplate(state, key)?.category)).length;
      const hp = after.hp - before.hp, shield = shieldTotal(after) - shieldTotal(before);
      const preserveLife = Boolean(after.nonLethal || vmFlag(state, after, 'preserveLife') || encounterNonlethal(state, unit));
      const downed = !before.statuses?.downed && Boolean(after.statuses?.downed);
      const lethalPrevented = before.hp > 0 && before.hp + (strikeDamage.get(id) ?? 0) <= 0 && after.hp > 0;
      if (hp || shield || control || buff || debuff || dot || hot || cleared || downed) {
        ruleImpact.units.push({ id, hp, strikeDamage: strikeDamage.get(id) ?? 0, shield, control, cleared, buff, debuff, dot, hot,
          expectedStatusProb: 0, downed, preserveLife, lethalPrevented });
      }
    }
    ruleImpact.summons = Object.values(result.state.units).filter(other => !Object.hasOwn(state.units, other.id) && other.team === unit.team && alive(other)).length;
    const heals = new Map();
    for (const log of logs) {
      const { targetId, amount } = log.detail;
      if (log.type === 'heal' && log.actor === unit.id) heals.set(targetId, (heals.get(targetId) ?? 0) + amount);
    }
    support = [...heals].map(([id, heal]) => ({ id, heal, shieldGain: 0 }));
    for (const profile of targets) {
      if (profile.heal && profile.kind !== 'cover') {
        const shieldOps = template.rules.flatMap(rule => rule.program ?? [])
          .filter(op => op.op === 'apply_status' && getStatusTemplate(state, op.statusId)?.category === 'shield');
        if (shieldOps.length) profile.healingShield = [Math.floor(profile.heal[1] / 2), Math.floor(profile.heal[1] / 2)];
      }
      if (profile.dice) continue;
      const dealt = logs.filter(log => log.type === 'damage' && log.actor === unit.id && log.detail.targetId === profile.id)
        .reduce((sum, log) => sum + log.detail.amount, 0);
      profile.damage = [dealt, dealt];
      profile.damageMin = profile.damageMax = profile.expectedDamage = dealt;
      if (result.conditional) profile.conditionalDamage = true;
    }
  }
  const first = targets.find(t => sameCell(t, center)) ?? targets[0];
  const plan = { ...first, ...common, ...geometry, ...tuning, ...(first ? { damageMultiplier: first.damageMultiplier } : {}),
    bonusDice: action.bonusDice ?? 0, intent: resolvedIntent, nonLethal: action.nonLethal ?? unit.nonLethal ?? false,
    dXYZ: geometry.distance, cells, targets, center, ...(support?.length ? { support } : {}), ...(ruleImpact ? { ruleImpact } : {}), hostile,
    tauntBlocked: false, taunterIds: tauntState.liveVisibleTaunters.map(source => source.id), mandatoryTaunterIds: taunterIds,
    ...(() => {
      const hasColossus = targetUnits.some(u => (u.mc ?? 1) >= 2);
      const hasCluster = targetUnits.some(u => (u.cluster?.count ?? 1) > 1);
      if (!areaAttack || !targetUnits.length || (targetUnits.length < 2 && !hasColossus && !hasCluster)) {
        return { aoeDeltaP: 0, aoeExtraMpCost: 0, aoeExtraSpCost: 0 };
      }
      const xs = targetUnits.map(u => u.x), ys = targetUnits.map(u => u.y);
      const aoeDeltaP = (Math.max(...xs) - Math.min(...xs)) + (Math.max(...ys) - Math.min(...ys))
        + (hasCluster ? 1 : 0) + (hasColossus ? 1 : 0);
      return {
        aoeDeltaP,
        aoeExtraMpCost: Math.floor((resourceCosts.mp ?? 0) * aoeDeltaP / 10),
        aoeExtraSpCost: Math.floor((resourceCosts.sp ?? 0) * aoeDeltaP / 10),
      };
    })(),
    statuses: unit.statuses ?? {}, sprinting: unit.sprinting === true };
  return simulateRules ? withSurfaceImpact(state, unit, action, plan, origin) : plan;
}

const martialSize = unit => Number.isFinite(unit.bodyLengthM)
  ? sizeFor(unit.bodyLengthM)
  : BL_SIZE_TABLE.find(entry => entry.id === (unit.sizeId ?? unit.size)) ?? BL_SIZE_TABLE[2];

function maneuverContest(state, actor, target, maneuver) {
  const attackStat = maneuver === 'grapple' ? 'str' : 'agi';
  const defenseStat = maneuver === 'trip' ? 'agi' : 'str';
  const attackerRoll = randomDie(state, 20), defenderRoll = randomDie(state, 20);
  const attackerSize = martialSize(actor);
  const targetSize = martialSize(target);
  const event = { actorId: actor.id, targetId: target.id, checkKind: 'contest' };
  const attackerTotal = effectiveStat(state, actor, attackStat) + attackerSize.martial + attackerRoll
    + modStat(state, actor, 'checkBonus', 0, { ...event, stat: attackStat });
  const defenderTotal = effectiveStat(state, target, defenseStat) + targetSize.martial + defenderRoll
    + modStat(state, target, 'checkBonus', 0, { ...event, stat: defenseStat });
  const sizeDelta = attackerSize.martial - targetSize.martial;
  const clusterBlocked = ['push', 'grapple', 'trip', 'disarm'].includes(maneuver) && (target.cluster?.count ?? 1) >= 3;
  const sizeBlocked = clusterBlocked || (['push', 'grapple', 'trip'].includes(maneuver) && sizeDelta <= -8);
  const success = !sizeBlocked && attackerTotal >= defenderTotal;
  record(state, actor, 'contest', `${actor.name}${success ? '成功' : '未能'}${({ grapple:'擒抱', disarm:'缴械', trip:'绊摔', push:'推撞' })[maneuver]}`, {
    maneuver, targetId: target.id, attackerRoll, defenderRoll, attackerTotal, defenderTotal, sizeDelta, sizeBlocked, success });
  return success;
}
function changeCounter(state, actor, weapon, effect, resource, after) {
  const pool = getPool(state, weapon.instance.id, resource, 'item');
  if (!pool) return;
  const before = pool.current;
  after = updatePoolCurrent(state, pool.id, 'set', after).after;
  record(state, actor, 'counter', `${weapon.template.name} · ${resource} ${before} → ${after}`,
    { instanceId: weapon.instance.id, counterKey: resource, before, after });
}

export function paySkillEquipmentCost(state, actor, template, cost) {
  const resource = template?.resourceCost?.resource;
  if (!resource || !cost) return null;
  const item = resourcePool(state, actor, resource, template.itemInstance);
  if (item) {
    changeCounter(state, actor, item.item, item.effect, resource, item.amount - cost);
    return null;
  }
  if (!template.itemInstance) {
    const pool = getPool(state, actor.id, resource);
    if (!pool) return null;
    const { before, after } = updatePoolCurrent(state, pool.id, 'sub', cost);
    record(state, actor, 'resource', `${actor.name} · ${resource} ${before} → ${after}`,
      { targetId: actor.id, resource, amount: before - after, before, after });
    return after !== before ? { pool: resource, previous: before, change: after - before } : null;
  }
  return null;
}

function spendAmmo(state, actor, weapon, ammo) {
  const pool = getPool(state, weapon.instance.id, ammo.resource, 'item');
  if (pool && pool.current > 0) changeCounter(state, actor, weapon, ammo, ammo.resource, pool.current - 1);
}

function higherRating(a, b) {
  const left = RATING_TABLE.find(row => row.name === a);
  const right = RATING_TABLE.find(row => row.name === b);
  return !left || right?.multiplier > left.multiplier ? b : a;
}

function adjustedRating(base, event) {
  const delta = Number.isFinite(event.ratingDelta) ? Math.trunc(event.ratingDelta) : 0;
  const rating = RATING_TABLE[clamp(RATING_TABLE.indexOf(base) - delta, 0, RATING_TABLE.length - 1)];
  const floor = event.minRating && RATING_TABLE.find(row => row.name === event.minRating);
  return floor && floor.multiplier > rating.multiplier ? floor : rating;
}

function resolveCheck(state, actor, profile, event = {}) {
  const intentContext = { ...event, actorId: actor.id, targetId: profile.id, attacker: actor,
    target: state.units[profile.id], actionType: profile.actionType, skillId: profile.skillId ?? null,
    weaponId: profile.weaponId ?? null, weaponTemplateId: profile.weaponTemplateId ?? null,
    damageType: profile.damageType, checkKind: 'intent', stat: 'intent', intent: profile.intent ?? 'normal' };
  const cover = profile.kind === 'cover' ? { targetKind: 'cover', targetName: profile.name } : {};
  if (profile.saveStat) {
    const saveRoll = event.replaceNaturalRoll ?? event.naturalRoll ?? randomDie(state, 20);
    const saveTotal = saveRoll + profile.saveBonus;
    const saved = saveTotal >= profile.saveDC;
    record(state, actor, 'save', `${profile.name}${saved ? '通过' : '未通过'}豁免 (${saveTotal}/${profile.saveDC})`,
      { targetId: profile.id, ...cover, saveStat: profile.saveStat, saveRoll, saveBonus: profile.saveBonus, ...(profile.crossTierSaveBonus > 0 && { crossTierSaveBonus: profile.crossTierSaveBonus }), saveTotal, saveDC: profile.saveDC, saved });
    return { hit: true, critical: false, saved, roll: saveRoll, total: saveTotal };
  }
  if (profile.guaranteeMiss && !profile.incapacitated && !profile.guaranteeHit && event.forceOutcome !== 'hit' && event.forceOutcome !== 'crit') {
    return { hit: false, critical: false, rating: ratingFor(1), intent: { required: false, success: true, multiplier: 1 }, saved: false, guaranteedMiss: true };
  }
  if (profile.automatic) {
    if (event.forceOutcome === 'miss') return { hit: false, critical: false, rating: ratingFor(1), intent: { required: false, success: true, multiplier: 1 }, saved: false };
    const automaticEvent = profile.incapacitated ? { ...event, minRating: higherRating(event.minRating, '勉强') } : event;
    const rating = adjustedRating(ratingFor(profile.guaranteeCrit || profile.execution ? 20 : 11), automaticEvent);
    if (profile.dice) record(state, actor, 'hit_result', `${profile.name}：自动命中`, {
      targetId: profile.id, ...cover, automatic: true, hit: true, critical: Boolean(profile.guaranteeCrit), ...(profile.execution && {execution:true}), rating,
    });
    return { hit: true, critical: profile.guaranteeCrit, rating, intent: { success: true, multiplier: 1 }, saved: false };
  }
  const requestedBonus = profile.bonusDice ?? 0;
  const rolled = event.preRolled ?? (requestedBonus || actor.penaltyDice
    ? rollProtocolD20(state.rng, { bonus: requestedBonus, penalty: actor.penaltyDice ?? 0 })
    : rollD20(state.rng, profile.advantages, profile.disadvantages));
  const dice = rolled.rolls;
  const rawNatural = event.rawNatural ?? rolled.value;
  const selected = event.replaceNaturalRoll ?? rawNatural;
  if (!event.preRolled) {
    actor.bonusDice = Math.max(0, (actor.bonusDice ?? 0) - requestedBonus); actor.penaltyDice = 0;
    state.rng = rolled.rng;
  }
  const total = selected + profile.accuracy;
  const critShift = profile.critThresholdShift ?? 0;
  const critNaturalThreshold = profile.critNaturalThreshold ?? clamp(20 - critShift, 2, 20);
  const naturalCrit = selected !== 1 && selected >= critNaturalThreshold;
  const checkEvent = profile.incapacitated ? { ...event, minRating: higherRating(event.minRating, '勉强') } : event;
  let rating = ratingFor(total, critShift);
  if (selected !== 1 || profile.guaranteeHit || profile.incapacitated) rating = adjustedRating(rating, checkEvent);
  if (profile.guaranteeHit && (!rating.multiplier || selected === 1 && rating.multiplier < 1)) rating = ratingFor(11);
  if ((profile.guaranteeCrit || naturalCrit) && rating.multiplier < 1.3) rating = ratingFor(20);
  const critical = Boolean(profile.guaranteeCrit || naturalCrit);
  const hit = Boolean(event.forceOutcome === 'hit' || event.forceOutcome === 'crit' || profile.incapacitated && event.forceOutcome !== 'miss' || profile.guaranteeHit || selected !== 1 && rating.multiplier > 0);
  if (event.forceOutcome === 'miss') rating = ratingFor(1);
  if (profile.execution && hit && rating.multiplier < 1.3) rating = ratingFor(20);
  let intent = { required: false, success: true, multiplier: 1 };
  let intentDetail;
  const defender = state.units[profile.id];
  if (hit && defender && profile.intent && profile.intent !== 'normal') {
    const protection = ['kill', 'concept'].includes(profile.intent) ? protectionCarrier(state, defender) : null;
    if (protection) {
      const attackCarrier = profile.skillId ? { type: 'skill', id: profile.skillId, ownerId: actor.id }
        : profile.weaponId ? { type: 'item', id: profile.weaponId, ownerId: actor.id } : null;
      const contest = authorityContest(state, { ...authorityFor(state, attackCarrier, actor.id), unitId: actor.id },
        { ...authorityFor(state, protection, defender.id), unitId: defender.id }, {
          checkBonus: unit => modStat(state, unit, 'checkBonus', 0, { checkKind: 'authority' }),
        });
      record(state, actor, 'authority', `${defender.name}的概念保护${contest.result < 0 ? '拦截了意图' : '被意图穿透'}${authorityProse(contest)}`, { targetId: defender.id, contest });
      if (contest.result < 0) {
        return { hit, critical, rating, roll: selected, total, intent: { required: false, success: false, multiplier: 1 }, saved: false };
      }
    }
    const defenderD20 = randomDie(state, 20);
    const intentBonus = modStat(state, actor, 'intentBonus', 0, intentContext);
    const weakness = modStat(state, defender, 'intentDifficulty', 0, intentContext);
    const baseIntent = INTENTS[profile.intent] ?? INTENTS.normal;
    const intentSpec = { ...baseIntent, difficulty: Math.max(0, baseIntent.difficulty + weakness) };
    const ratingBonus = { 平暴击: 10, 强暴击: 20, 超暴击: 30 }[rating.name] ?? 0;
    const attackerTier = actor.tier ?? 1, defenderTier = defender.tier ?? 1;
    const attackerBase = attackerTier * 5, defenderBase = defenderTier * 5;
    const attackerTotal = attackerBase + selected + ratingBonus + intentBonus;
    const defenderTotal = defenderBase + defenderD20 + intentSpec.difficulty;
    intent = intentCheck(intentSpec, attackerTier, defenderTier, selected, defenderD20, ratingBonus + intentBonus);
    intentDetail = {
      targetId: profile.id, intent: profile.intent, attackerTier, defenderTier, attackerBase, attackerD20: selected,
      rating: rating.name, ratingBonus, ...(intentBonus ? { intentBonus } : {}), attackerTotal, defenderBase, defenderD20, intentDifficulty: intentSpec.difficulty,
      ...(weakness ? { intentDifficultyBonus: weakness } : {}), defenderTotal, ...intent };
  }
  // Failed intent falls back to an ordinary landed hit; it does not erase the attack.
  const effectiveHit = hit;
  const summary = state.ruleset === 'sandbox' || profile.kind === 'cover' ? ` (${total}/${profile.defense})`
    : `（合计 ${total}，${rating.name}${profile.dodgeBonus ? `，守方闪避 ${profile.dodgeBonus > 0 ? '+' : ''}${profile.dodgeBonus}` : ''}）`;
  record(state, actor, 'roll', `${profile.name}：${critical ? '暴击' : hit ? '命中' : '未命中'}${summary}`, {
    ruleset: state.ruleset ?? 'protocol', targetKind: profile.kind === 'cover' ? 'cover' : 'unit',
    attackAccuracy: profile.attackAccuracy ?? profile.accuracy, dodgeBonus: profile.dodgeBonus ?? 0,
    ...(profile.rawDodgeBonus && { rawDodgeBonus: profile.rawDodgeBonus }), ...(profile.ignoreDodge && { ignoreDodge: true }),
    ...(profile.bonusDelta && { bonusDelta: profile.bonusDelta }), ...(profile.accuracySources && { accuracySources: profile.accuracySources }),
    targetId: profile.id, ...cover, dice, selected, total, accuracy: profile.accuracy, defense: profile.defense, advantage: profile.advantage,
    advantages: profile.advantages, disadvantages: profile.disadvantages, highGround: profile.highGround, cover: profile.cover,
    ...(profile.coverId ? { coverId: profile.coverId } : {}),
    ...(profile.execution && {execution:true}), rating, distanceTier: distanceTier(profile.distance), bonusDice: requestedBonus,
    distance: profile.distance, dz: profile.dz, flanked: profile.flanked, arc: profile.arc, hit: effectiveHit, critical,
    intent,
  });
  if (intent.required) record(state, actor, 'intent', `${profile.name}${intent.success ? '意图成立' : '意图受阻'}`, intentDetail);
  return { hit: effectiveHit, critical, rating, roll: selected, total, intent, saved: false };
}

export function coverDamage(state, actor, cover, amount, details) {
  const before = cover.hp;
  cover.hp = Math.max(0, before - Math.max(0, amount - (cover.armor ?? 0)));
  record(state, actor, 'cover_damage', `${cover.name}受到${before - cover.hp}点伤害`,
    { ...details, coverId: cover.id, amount: before - cover.hp, hpBefore: before, hpAfter: cover.hp });
  if (!cover.hp) record(state, actor, 'cover_break', `${cover.name}坍塌`, { coverId: cover.id });
}

function knockback(state, actor, target, effect) {
  const [dx, dy] = signFacing(actor, target);
  if (!dx && !dy) return;
  const from = pointAt(state, target);
  const traversedCells = [];
  let cliffDrop = 0;
  for (let i = 0; i < (effect.distance ?? 1); i++) {
    const at = pos(target.x + dx, target.y + dy);
    if (!canDisplaceStep(state, target, at)) {
      damageTarget(state, target, actor.id, effect.collisionDamage ?? 5, 'true', '撞击');
      if (alive(target)) grantStatus(state, target, effect.statusId ?? actionStatuses.collision, { sourceId: actor.id });
      const blocker = displacementBlocker(state, target, at);
      if (blocker.cover) coverDamage(state, actor, blocker.cover, effect.collisionDamage ?? 5, { label: '撞击' });
      if (blocker.unit) damageTarget(state, blocker.unit, actor.id, effect.collisionDamage ?? 5, 'true', '连环撞击');
      break;
    }
    cliffDrop += displacementDrop(state, target, at);
    Object.assign(target, at);
    traversedCells.push(pointAt(state, target));
  }
  if (cliffDrop >= 2 && alive(target)) {
    damageTarget(state, target, actor.id, Math.max(4, cliffDrop * 5), 'true', '坠落');
    if (alive(target)) grantStatus(state, target, 'prone', { sourceId: actor.id, remainingTurns: 1 });
  }
  const to = pointAt(state, target), steps = traversedCells.length;
  if (steps > 0) {
    refreshFollowingZones(state, vmHost);
    target.moved = steps;
    target.movedCellsThisTurn = (target.movedCellsThisTurn ?? 0) + steps;
    target.lastMoveDir = movementDirection(from, to, target.lastMoveDir);
    dispatchVMHook(state, 'after_move', { actorId: target.id, targetId: target.id,
      fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, steps, moveKind: 'push', traversedCells });
  }
  record(state, actor, 'knockback', `${target.name}遭到击退`, { targetId: target.id, from, to });
  if (steps && alive(target)) applyMediumEntry(state, vmHost, null, target, to);
}

export function retargetStrike(state, actor, action, target, plan, previous = {}, context = {}) {
  const weapon = context.weapon ?? (action.type === 'attack' ? weaponInfo(state, actor) : null);
  const template = action.type === 'shield_bash' ? shieldBashTemplate : weapon?.template ?? actionSkill(state, actor, action.skillId) ?? normalAttack;
  return { ...previous, ...targetProfile(state, actor, target, target, template, { ...context, weapon, hostile: plan.hostile, skillId: action.skillId, cover: previous.kind === 'cover', intent: previous.intent ?? plan.intent }),
    bonusDice: previous.bonusDice ?? action.bonusDice ?? 0, nonLethal: previous.nonLethal ?? action.nonLethal ?? actor.nonLethal ?? false };
}

export function continueStrike({ state, frame, host, options }) {
  const { data: action, plan } = frame;
  const actor = tableEntry(state.units, frame.ownerId);
  const actionEvent = state.vm.events[frame.eventRef];
  const weapon = frame.weapon ?? (action.type === 'attack' ? weaponInfo(state, actor) : null);
  const template = action.type === 'shield_bash'
    ? shieldBashTemplate
    : weapon ? weapon.template : actionSkill(state, actor, action.skillId);
  if (!alive(actor) || !template) { state.vm.stack.pop(); return; }
  if (!frame.started) {
    frame.started = true;
    if (!sameCell(actor, plan.center)) actor.facing = signFacing(actor, plan.center);
  }
  let profile = frame.profile ?? plan.targets?.[frame.pc];
  if (!profile) { state.vm.stack.pop(); return; }
  const target = tableEntry(profile.kind === 'cover' ? state.covers : state.units, profile.id);
  const beforeTargetPosition = frame.beforeTargetPosition;
  if (!frame.phase && target) {
    const origin = beforeTargetPosition && sameCell(actor, beforeTargetPosition)
      ? strikeOrigin(state, actor, actionEvent?.origin) : actor;
    const refreshed = retargetStrike(state, actor, action, target, plan, profile, { origin, weapon, followup: frame.followup });
    // The main-hand rating sets the follow-up disadvantage before this frame starts.
    if (frame.followup) refreshed.disadvantages = profile.disadvantages;
    frame.profile = profile = refreshed;
  }
  const next = () => { frame.pc++; delete frame.phase; delete frame.profile; delete frame.awaitEvent; delete frame.preRolled; delete frame.intentOutcome; delete frame.hitIndex; };
  const detail = { actorId: actor.id, targetId: target?.id ?? null, skillId: action.skillId ?? null, actionType: action.type,
    automatic: profile.automatic, followup: Boolean(frame.followup), hostile: Boolean(plan.hostile),
    melee: profile.melee, backstab: profile.backstab, arrow: profile.arrow, opportunityAttack: Boolean(frame.weapon && !frame.followup),
    weaponTemplateId: weapon?.instance?.templateId ?? null, instanceId: weapon?.instance?.id ?? null, weaponId: weapon?.instance?.id ?? null, damageType: profile.damageType,
    intent: profile.intent ?? 'normal', isSingle: plan.isSingle ?? true, isArea: !(plan.isSingle ?? true), isRanged: profile.arrow || !profile.melee,
    ...((actor.unattributedDamage || frame.noReaction) && { noReaction: true, unattributed: true }) };
  if (!frame.phase) {
    if (!alive(target) || target.fled) { next(); return; }
    frame.hitIndex ??= 0;
    if (profile.skipHitCheck) {
      const result = resolveCheck(state, actor, profile);
      frame.intentOutcome = result.intent;
      frame.awaitEvent = host.event(state, { ...detail, ...result, intent: result.intent?.success === false ? 'normal' : detail.intent, passed: result.hit });
      frame.phase = 'guard';
      return;
    }
    frame.phase = 'check';
    frame.awaitEvent = host.event(state, { ...detail, checkKind: profile.saveStat ? 'save' : 'attack',
      stat: profile.saveStat ?? profile.stat ?? null, dc: profile.saveDC ?? profile.defense });
    host.hooks(state, frame, 'before_check', frame.awaitEvent);
    return;
  }
  const event = state.vm.events[frame.awaitEvent];
  if (frame.phase === 'check') {
    frame.phase = 'natural';
    if (profile.automatic && !profile.saveStat) return;
    if (profile.saveStat) event.naturalRoll = randomDie(state, 20);
    else {
      const bonus = profile.bonusDice ?? 0;
      const penalty = actor.penaltyDice ?? 0;
      const rolled = bonus || penalty ? rollProtocolD20(state.rng, { bonus, penalty })
        : rollD20(state.rng, profile.advantages, profile.disadvantages);
      state.rng = rolled.rng;
      actor.bonusDice = Math.max(0, (actor.bonusDice ?? 0) - bonus);
      actor.penaltyDice = 0;
      frame.preRolled = rolled;
      event.naturalRoll = rolled.value;
    }
    host.hooks(state, frame, 'after_natural_roll', frame.awaitEvent);
    return;
  }
  if (frame.phase === 'natural') {
    const bonusDelta = event.bonusDelta ?? 0, ignoreDodge = Boolean(event.ignoreDodge);
    const rawDodgeBonus = profile.dodgeBonus ?? 0, dodgeBonus = ignoreDodge ? 0 : rawDodgeBonus;
    const attackAccuracy = (profile.attackAccuracy ?? (profile.accuracy + rawDodgeBonus)) + bonusDelta;
    const adjusted = { ...profile, attackAccuracy, dodgeBonus, rawDodgeBonus, ignoreDodge, bonusDelta, accuracy: attackAccuracy - dodgeBonus,
      advantage: profile.advantage + (event.advantageDelta ?? 0), saveDC: (profile.saveDC ?? 0) + (event.dcDelta ?? 0),
      guaranteeHit: profile.guaranteeHit || ['hit', 'crit'].includes(event.forceOutcome), guaranteeCrit: profile.guaranteeCrit || event.forceOutcome === 'crit' };
    const replacement = Number.isFinite(event.replaceNaturalRoll) ? clamp(Math.trunc(event.replaceNaturalRoll), 1, 20) : undefined;
    const result = resolveCheck(state, actor, adjusted, { ...event, replaceNaturalRoll: replacement,
      preRolled: frame.preRolled, rawNatural: event.naturalRoll });
    if (event.forceOutcome === 'miss') result.hit = false;
    if (event.forceOutcome === 'pass') result.saved = true;
    if (event.forceOutcome === 'fail') result.saved = false;
    frame.intentOutcome = result.intent;
    Object.assign(event, { ...result, intent: result.intent?.success === false ? 'normal' : detail.intent, passed: profile.saveStat ? result.saved : result.hit });
    frame.phase = 'guard';
    host.hooks(state, frame, 'after_check', frame.awaitEvent);
    return;
  }
  if (frame.phase === 'guard') {
    if (event.hit && alive(target) && !target.fled && profile.kind !== 'cover' && profile.dice) {
      frame.guardCandidates ??= guardsFor(state, target).map(unit => unit.id);
      while (frame.guardCandidates.length) {
        const guard = state.units[frame.guardCandidates[0]];
        const decision = reactionDecision(state, guard, frame, options, '__guardDecision', 'guard', '援护替伤');
        if (decision === null) return;
        frame.guardCandidates.shift();
        if (decision) { frame.guardId = guard.id; break; }
      }
      delete frame.guardCandidates;
    }
    frame.phase = 'damage';
  }
  if (frame.phase === 'damage') {
    if (!event.hit || !alive(target) || target.fled) { next(); return; }
    delete event.dealt;
    delete event.absorbed;
    event.targetId = target.id;
    frame.phase = 'dip_damage';
    const { critical, rating, saved } = event;
    const intent = frame.intentOutcome;
    if (!profile.dice) return;
    const dice = profile.protocolInitial != null ? flatDice(profile.protocolInitial) : diceRoll(state, profile.dice, critical);
    const baseScale = rating?.multiplier ?? (critical ? 2 : 1);
    const isCritical = Boolean(critical) || baseScale > 1;
    const ratingScale = isCritical ? Math.max(0, baseScale + modStat(state, actor, 'critDamageBonus', 0,
      { ...detail, intent: event.intent, target, critical: true, ratingMultiplier: baseScale })) : baseScale;
    // Sandbox dice do not have a separate weapon attack term. Keep its heavy-weapon balance.
    const stanceScale = state.ruleset === 'sandbox' && profile.stance === 'greatsword'
      ? (actor.greatswordMode === 'defensive' ? profile.stanceRules.defensiveDamage : profile.stanceRules.offensiveDamage) : 1;
    const amount = dice.value * profile.multiplier * meleeMultiplier(actor) * ratingScale * (intent?.success ? intent.multiplier ?? 1 : 1)
      * stanceScale * (saved ? .5 : 1) * (actionEvent?.damageScale ?? 1) * (frame.scale ?? 1);
    const recipient = profile.kind === 'cover' ? null : (state.units[frame.guardId] ?? target);
    const areaInfo = recipient && !detail.isSingle ? resolveClusterAreaScale(state, recipient, template) : null;
    const shapeCoverage = areaInfo ? areaInfo.shapeCoverage : null;
    const colossusAreaScale = areaInfo ? areaInfo.colossusAreaScale : 1;
    const nHit = areaInfo ? areaInfo.nHit : 1;
    const areaTotalScale = areaInfo ? areaInfo.areaTotalScale : 1;
    const actorAgg = detail.actionType === 'attack' && actor.cluster
      ? aggregateModifiers(state, actor.id, modifierEvent(actor, { ...detail, damageType: profile.damageType }))
      : null;
    const clusterStrikes = actorAgg ? clusterAttackCount(actor, { disrupted: actorAgg.clusterDisrupted }) : 1;
    const details = { dice, critical, saved, rating: rating?.name ?? '有效', ratingMultiplier: ratingScale,
      intent: intent ?? { success: true, multiplier: 1 }, attackMultiplier: profile.multiplier, stanceScale,
      ...(actor.cluster && detail.actionType === 'attack' && { clusterStrikes }),
      ...(colossusAreaScale !== 1 && { colossusAreaScale, shapeCoverage }),
      ...(recipient?.cluster && !detail.isSingle && { nHit, shapeCoverage }) };
    if (profile.kind === 'cover') {
      coverDamage(state, actor, target, Math.floor(amount), details);
      frame.phase = 'next_hit';
      return;
    }
    delete frame.guardId;
    if (recipient !== target) recipient.reactionAvailable = false;
    event.targetId = recipient.id;
    host.commit(state, frame, { ...detail, intent: event.intent, op: 'damage', pool: 'hp', targetId: recipient.id, sourceId: actor.id,
      amount, label: template.name, direct: true, intercepted: recipient !== target, armorPierce: profile.armorPierce,
      ...(shapeCoverage != null && { shapeCoverage }),
      ...(nHit > 1 && { nHit }),
      ...(areaTotalScale !== 1 && { areaTotalScale }),
      ...(actor.cluster && detail.actionType === 'attack' && { clusterStrikes }),
      critical: isCritical, ratingMultiplier: ratingScale, details, resultEventRef: frame.awaitEvent,
      lethal: !(profile.nonLethal || recipient.nonLethal || vmFlag(state, recipient, 'preserveLife') || encounterNonlethal(state, actor)) });
    return;
  }
  if (frame.phase === 'dip_damage') {
    frame.phase = 'heal';
    const dipped = action.type === 'attack' && weapon?.instance && actor.statuses?.dipped;
    const recipient = tableEntry(state.units, event.targetId);
    if (dipped && state.elementalPhysics !== 'off') {
      const { dipType, dipBonus } = dipped.vars ?? {};
      removeVMStatus(state, actor, dipped, 'consumed', actor);
      if (dipType && dipBonus > 0 && (event.dealt ?? 0) > 0 && alive(recipient)) {
        host.commit(state, frame, { op: 'damage', pool: 'hp', targetId: recipient.id,
          sourceId: actor.id, amount: dipBonus, damageType: dipType, direct: false, reactionChain: true, label: '蘸取附伤' });
      }
      return;
    }
  }
  if (frame.phase === 'heal') {
    frame.phase = 'after_hit';
    const recipient = tableEntry(state.units, event.targetId);
    if (frame.hitIndex === 0 && template.heal != null && alive(recipient)) host.commit(state, frame, { ...detail, intent: event.intent, op: 'heal', pool: 'hp',
      sourceId: actor.id, targetId: recipient.id, amount: diceRoll(state, diceFormula(state, template.heal, actor)).value,
      actionType: action.type, skillId: action.skillId ?? null, label: template.name });
    return;
  }
  if (frame.phase === 'after_hit') {
    frame.phase = 'next_hit';
    if (action.type === 'shield_bash') event.rules = shieldBashRules;
    host.hooks(state, frame, 'after_hit', frame.awaitEvent);
    return;
  }
  if (frame.phase === 'next_hit') {
    if (frame.hitIndex + 1 < (profile.hits ?? 1) && alive(target) && !target.fled) {
      frame.hitIndex++;
      frame.phase = 'guard';
      return;
    }
    if (profile.kind === 'cover') { next(); return; }
    frame.phase = 'followup';
  }
  if (frame.phase === 'followup' && action.type === 'attack' && !frame.weapon && !actor.followupUsed && stanceRules(weapon?.stance).followUp) {
    const recipient = tableEntry(state.units, event.targetId);
    const off = weapon.offHand;
    const ammo = weaponAmmo(off?.template);
    const level = actor.level ?? actor.tier ?? 1;
    const cost = level * 10;
    if (alive(recipient) && recipient.team !== actor.team && off?.template?.damage && off.template.hand === 'off_hand' && actor.sp >= cost
      && (event.rating?.multiplier ?? 0) >= .8 && validReach(state, actor, recipient, off.template, ammo)
      && (!ammo || weapon.infiniteAmmo || resourcePool(state, actor, ammo.resource, off.instance)?.amount > 0)) {
      actor.followupUsed = true;
      const followWeapon = { ...off, template: { ...off.template, power: off.template.power ?? level * 15 }, ammo, stance: 'dual_wield' };
      const follow = targetProfile(state, actor, recipient, recipient, followWeapon.template, { weapon: followWeapon, followup: true });
      follow.disadvantages = event.rating.multiplier >= 1.3 ? 0 : Math.max(1, follow.disadvantages);
      record(state, actor, 'followup', `${actor.name}使用${off.template.name}追击${recipient.name}`, { targetId: recipient.id, cost, weaponId: off.instance.id });
      setResourceTotal(state, actor, 'sp', actor.sp - cost, actor.id, '副手追击');
      if (ammo && !weapon.infiniteAmmo) spendAmmo(state, actor, off, ammo);
      host.followup(state, frame, followWeapon, follow);
    }
  }
  next();
}

function movementDirection(from, to, previous) {
  const dx = to.x - from.x, dy = to.y - from.y;
  if (!dx && !dy) return previous ?? null;
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'W' : 'E';
  return dy < 0 ? 'N' : 'S';
}

function flushMoveSegment(state, actor, type, progress, { final = false, interrupted = false, carryText, budget } = {}) {
  const cursor = progress.loggedSteps ?? 0;
  const path = progress.path.slice(cursor).map(point => ({ ...point }));
  if (!path.length && !(final && (carryText || !progress.segmentFrom))) return;
  const from = { ...(progress.segmentFrom ?? progress.from) };
  const to = path.at(-1) ?? pointAt(state, actor);
  const split = !final || Boolean(progress.segmentFrom);
  if (path.length) {
    progress.loggedSteps = cursor + path.length;
    if (split) progress.segmentFrom = { ...to };
  }
  const text = type === 'jump' ? '纵跃' : movementNames[type];
  record(state, actor, type, carryText ?? `${actor.name}${text}${interrupted ? '受阻，停在' : '至'} (${to.x}, ${to.y}, z=${to.z})`,
    { from, to: { ...to }, path, steps: type === 'jump' ? progress.jumpSteps : path.length, interrupted,
      ...(split && { segment: true }), facing: structuredClone(actor.facing), altitude: actor.altitude ?? 0,
      ...(final && actor.moveCarryPermille != null && { moveCarryPermille: actor.moveCarryPermille }),
      ...(carryText && { moveM: budget.effectiveMoveM, progressPermille: budget.remainingPermille }) });
}

function continueMovement(state, actor, type, plan, progress, host, frame, options) {
  if (type === 'sprint' && !progress.sprintCharged) {
    actor.moveBonusPermille = (actor.moveBonusPermille ?? 0) + movementBudget(state, actor).stepPermille;
    progress.sprintCharged = true;
  }
  actor.moveCarryInPermille ??= actor.moveCarryPermille ?? 0;
  progress.from ??= pointAt(state, actor);
  progress.path ??= [];
  progress.initialCover ??= nearbyCovers(state, actor).map(c => c.id);
  const path = progress.path;
  if (progress.watchIds && !continueLandingWatches(state, actor, progress, host, frame, options)) return false;
  const to = plan.path[path.length];
  const at = pointAt(state, actor), expected = path.at(-1) ?? progress.from;
  if (to && sameCell(at, expected) && at.z === expected.z && alive(actor) && !actor.fled && !actor.statuses?.downed
      && !aggregateModifiers(state, actor.id).locks.move) {
    progress.reactors ??= type === 'disengage' ? [] : opportunitySources(state, actor).map(({ unit }) => unit.id);
    while (progress.reactors.length) {
      const unit = tableEntry(state.units, progress.reactors[0]);
      if (!alive(unit)) { progress.reactors.shift(); continue; }
      const weapon = weaponInfo(state, unit);
      const source = { unit, weapon };
      if (!canReact(state, source, actor) || !threatens(state, source, actor, actor)
        || (!sameCell(actor, unit) && threatens(state, source, actor, to))) { progress.reactors.shift(); continue; }
      flushMoveSegment(state, actor, type, progress, { interrupted: true });
      const decision = reactionDecision(state, unit, frame, options, '__oaDecision', 'react', '发动借机攻击');
      if (decision === null) return false;
      progress.reactors.shift();
      if (!decision) continue;
      launchOpportunity(state, source, actor, to, host);
      return false;
    }
    const stepCost = cellStepCost(state, actor, to) * 1000;
    const actualCost = progress.costPermille ?? path.length * 1000;
    if (canStep(state, actor, to) && actualCost + stepCost <= movementBudget(state, actor).remainingPermille) {
      if (!Object.hasOwn(frame, 'mediumResult') && hasIceEntry(state, actor, to)) flushMoveSegment(state, actor, type, progress, { interrupted: true });
      const slipped = applyMediumEntry(state, host, frame, actor, to);
      if (slipped === null) return false;
      if (!slipped) {
        actor.facing = signFacing(actor, to);
        Object.assign(actor, pos(to.x, to.y));
        refreshFollowingZones(state, vmHost);
        path.push(pointAt(state, actor));
        if (actualCost + stepCost !== path.length * 1000) progress.costPermille = actualCost + stepCost;
        delete progress.reactors;
        if (armLandingWatches(state, actor, progress)) flushMoveSegment(state, actor, type, progress, { interrupted: path.length < plan.path.length });
        return false;
      }
    }
  }
  const landing = pointAt(state, actor), interrupted = path.length !== plan.path.length;
  const budget = movementBudget(state, actor);
  const banking = plan.bankedProgress != null && path.length === 0;
  const consumed = banking ? budget.remainingPermille : progress.costPermille ?? path.length * 1000;
  actor.moveSpentPermille = (actor.moveSpentPermille ?? 0) + consumed;
  if (banking || path.length) actor.moveCarryPermille = banking ? budget.remainingPermille % 1000 : (budget.remainingPermille - consumed) % 1000;
  if (banking) actor.moveBanked = true;
  const carryText = banking ? `在广袤战区中奋力蓄步推进（跨区进度${movementProgressText(budget.remainingPermille)}）` : null;
  const movedCells = path.length;
  const movedBefore = actor.moved ?? 0;
  actor.moved = movedBefore + movedCells;
  if (movedCells > 0) actor.movedCellsThisTurn = (actor.movedCellsThisTurn ?? 0) + movedCells;
  if (movedCells || progress.from.z !== landing.z) {
    actor.lastMoveDir = movementDirection(progress.from, landing, actor.lastMoveDir);
    progress.moveEvent = { actorId: actor.id, targetId: actor.id,
      fromX: progress.from.x, fromY: progress.from.y, toX: landing.x, toY: landing.y,
      steps: movedCells, moveKind: type, traversedCells: path };
  }
  flushMoveSegment(state, actor, type, progress, { final: true, interrupted, carryText, budget });
  if (alive(actor)) {
    if (type === 'move' && movedBefore === 0 && movedCells > 0 && actor.stance === 'light_blade') actor.bonusDice = Math.min(2, (actor.bonusDice ?? 0) + 1);
    const coverIds = nearbyCovers(state, actor).filter(c => !progress.initialCover.includes(c.id)).map(c => c.id);
    if (coverIds.length) record(state, actor, 'cover_approach', `${actor.name}移至掩体 ${coverIds.join('、')} 旁`, { coverIds });
  }
  return true;
}

function continueJump(state, actor, plan, progress, host, frame, options) {
  if (progress.phase === 'watch') return continueLandingWatches(state, actor, progress, host, frame, options);
  if (progress.phase === 'after_move') {
    progress.phase = 'watch';
    if (sameCell(actor, progress.path[0]) && elevation(state, actor) === progress.path[0].z) armLandingWatches(state, actor, progress);
    return continueLandingWatches(state, actor, progress, host, frame, options);
  }
  const to = plan.center;
  progress.from ??= pointAt(state, actor);
  progress.reactors ??= plan.opportunities.map(source => source.unitId);
  while (alive(actor) && !actor.fled && !aggregateModifiers(state, actor.id).locks.move && progress.reactors.length) {
    const unit = tableEntry(state.units, progress.reactors[0]);
    if (!alive(unit)) { progress.reactors.shift(); continue; }
    const weapon = weaponInfo(state, unit);
    const source = { unit, weapon };
    if (!canReact(state, source, actor) || !threatens(state, source, actor, actor)) { progress.reactors.shift(); continue; }
    const decision = reactionDecision(state, unit, frame, options, '__oaDecision', 'react', '发动借机攻击');
    if (decision === null) return false;
    progress.reactors.shift();
    if (!decision) continue;
    launchOpportunity(state, source, actor, to, host);
    return false;
  }
  if (!alive(actor) || actor.fled || actor.statuses?.downed || !sameCell(actor, progress.from)
      || aggregateModifiers(state, actor.id).locks.move || !canOccupy(state, to.x, to.y, actor)) return true;
  const from = pointAt(state, actor);
  actor.facing = signFacing(actor, to);
  actor.lastMoveDir = movementDirection(from, to, actor.lastMoveDir);
  Object.assign(actor, pos(to.x, to.y));
  refreshFollowingZones(state, vmHost);
  const landing = pointAt(state, actor);
  progress.path = [landing];
  progress.jumpSteps = plan.steps;
  if (plan.steps > 0) actor.movedCellsThisTurn = (actor.movedCellsThisTurn ?? 0) + plan.steps;
  progress.phase = 'after_move';
  flushMoveSegment(state, actor, 'jump', progress, { final: true });
  dispatchVMHook(state, 'after_move', { actorId: actor.id, targetId: actor.id, fromX: from.x, fromY: from.y,
    toX: landing.x, toY: landing.y, moveKind: 'jump', steps: plan.steps, traversedCells: [landing] });
  applyMediumEntry(state, host, null, actor, landing);
  return false;
}

function launchOpportunity(state, { unit, weapon }, mover, to, host) {
  unit.reactionAvailable = false;
  const center = pos(mover.x, mover.y);
  record(state, unit, 'opportunity', `${unit.name}对${mover.name}发动借机攻击（${weapon.template.name}）`,
    { ...opportunityDetail(unit, center, to), targetId: mover.id });
  host.opportunity(state, unit, center, targetProfile(state, unit, mover, mover, weapon.template, { weapon }), weapon);
}

function continueInteraction(state, actor, plan, progress, ammoBefore) {
  const item = state.interactives[plan.interactiveId];
  const effect = item.effect ?? (item.kind === 'barrel' ? 'explode' : null);
  if (!progress.started) {
    progress.started = true;
    item.spent = true;
    if (!sameCell(actor, item)) actor.facing = signFacing(actor, item);
    record(state, actor, 'interact', `${actor.name}${item.kind === 'barrel' ? '引爆' : '激活'}${item.name}`, { interactiveId: item.id });
    if (effect === 'explode') {
      const weapon = weaponInfo(state, actor);
      if (weapon.ammo && !weapon.infiniteAmmo && (ammoBefore == null || weapon.ammoCount === ammoBefore)) spendAmmo(state, actor, weapon, weapon.ammo);
      progress.targets = plan.targets.map(profile => profile.id);
    } else if (effect !== 'shield') {
      if (effect) restoreHP(state, actor, item.damage ?? 8, actor.id, item.name);
      if (item.statusId) grantStatus(state, actor, item.statusId, { sourceId: actor.id });
      return false;
    }
  }
  if (effect === 'explode') {
    while (progress.targets.length) {
      const target = state.units[progress.targets.shift()];
      if (!alive(target)) continue;
      damageTarget(state, target, actor.id, item.damage ?? 12, 'energy', item.name, {
        direct: false,
        areaSpec: { shape: 'circle', radius: item.radius ?? 1.5 },
        allowIndirectArea: true,
      });
      return false;
    }
    for (const cover of values(state.covers).filter(c => c.hp > 0 && plan.cells.some(at => sameCell(at, c))).sort(byId)) {
      coverDamage(state, actor, cover, item.damage ?? 12, { interactiveId: item.id });
    }
  } else if (effect === 'restore' && !vmFlag(state, actor, 'blockResourceRestore')) {
    const amount = item.damage ?? 8;
    setResourceTotal(state, actor, 'mp', Math.min(actor.maxMp, actor.mp + amount), actor.id, item.name);
    setResourceTotal(state, actor, 'sp', Math.min(actor.maxSp, actor.sp + amount), actor.id, item.name);
  } else if (effect === 'shield') {
    if (item.healAmount) restoreHP(state, actor, item.healAmount, actor.id, item.name);
    grantShield(state, actor, item.damage ?? 10, { sourceId: actor.id });
    if (item.statusId) grantStatus(state, actor, item.statusId, { sourceId: actor.id });
  }
  return true;
}

export function applyAction(state, action) {
  if (state.pendingPreempt && action?.type !== 'answer') {
    const before = state.logs.length;
    const preemptActor = tableEntry(state.units, state.pendingPreempt.unitId);
    if (action?.actorId !== undefined && action.actorId !== state.pendingPreempt.unitId) throw new Error('该单位不能在当前先制阶段行动');
    if (action?.type === 'skip_preempt' || action?.type === 'end') {
      const queue = state.pendingPreempt.queue ?? [];
      processPreemptQueue(state, queue);
      if (!state.pendingPreempt && !state.vm?.pendingAsk && !refreshOutcome(state)) settleTurn(state);
      return state.logs.slice(before);
    }
    if (action?.type !== 'skill' || !state.pendingPreempt.skillIds.includes(action.skillId)) {
      throw new Error('当前处于先制宣告窗口 (+40)，仅可宣告先制技能或跳过先制');
    }
    declarePreemptSkill(state, preemptActor, action);
    if (state.vm?.pendingAsk || refreshOutcome(state)) return state.logs.slice(before);
    const more = usablePreemptSkills(state, preemptActor);
    if (more.length) {
      state.pendingPreempt = { ...state.pendingPreempt, skillIds: more.map(e => e.skillId) };
    } else {
      const queue = state.pendingPreempt.queue ?? [];
      processPreemptQueue(state, queue);
      if (!state.pendingPreempt && !state.vm?.pendingAsk && !refreshOutcome(state)) settleTurn(state);
    }
    return state.logs.slice(before);
  }
  if (action?.type !== 'answer' && action?.actorId !== undefined && !canRouteActor(state, action.actorId)) throw new Error('该单位不能在当前阶段行动');
  if (action?.type !== 'answer' && action?.actorId !== undefined) {
    const indices = manualSharedWindowIndices(state);
    const index = indices.find(value => state.order[value] === action.actorId);
    if (index !== undefined && index !== state.turn && !state.units[action.actorId].summoned) {
      state.vm ??= {};
      state.vm.sharedTurn ??= { start: indices[0], end: indices.at(-1), started: [state.order[state.turn]], ended: [],
        serials: { [state.order[state.turn]]: state.vm.turnSerial ?? 0 } };
      state.turn = index;
      state.vm.activePhaseId = action.actorId;
      if (!state.vm.sharedTurn.started.includes(action.actorId)) {
        state.vm.sharedTurn.started.push(action.actorId);
        const before = state.logs.length;
        beginUnitTurn(state, state.units[action.actorId]);
        if (state.vm.pendingAsk || refreshOutcome(state)) return state.logs.slice(before);
      }
    }
  }
  if (action?.type === 'answer' || state.vm?.pendingAsk || action?.type && !['end', 'end_encounter'].includes(action.type)) {
    if (state.vm?.pendingAsk && action.type === 'end_encounter') {
      const concession = preview(state, action);
      if (!concession.ok) throw new Error(concession.error);
      state.vm.pendingAsk = null;
      state.vm.stack.length = 0;
      state.vm.events = {};
      delete state.vm.endingTurn;
      delete state.vm.endingPhase;
      delete state.vm.startingMembers;
      delete state.vm.startingHoldChecked;
      delete state.vm.startingTurn;
      delete state.vm.settlingTurn;
    } else {
      const before = state.logs.length;
      const actor = actionActor(state, action) ?? currentUnit(state);
      const result = resolveVMAction(state, action);
      if (!result.pendingAsk && state.vm.endingTurn) {
        const ending = state.units[state.vm.endingTurn];
        continueTurnEnd(state);
        if (state.vm.sharedTurn) finishSharedTurnEnd(state, ending);
        else if (!state.vm.pendingAsk && !refreshOutcome(state) && advanceCursor(state)) settleTurn(state);
      } else if (!result.pendingAsk && state.vm.startingTurn) {
        settleTurn(state);
      } else if (!result.pendingAsk && state.vm.settlingTurn) {
        if (!refreshOutcome(state)) settleTurn(state);
        else delete state.vm.settlingTurn;
      } else if (!result.pendingAsk) finishAction(state, actor, action.type);
      return state.logs.slice(before);
    }
  }
  const plan = preview(state, action);
  if (!plan.ok) {
    // The API simulates on a copy: throwing after record() would discard the rejection log.
    if (plan.error === insufficientHP) {
      record(state, currentUnit(state), 'skill_rejected', insufficientHP, {skillId:action.skillId});
      return state.logs.slice(-1);
    }
    throw new Error(plan.error);
  }
  const actor = actionActor(state, action) ?? currentUnit(state);
  const before = state.logs.length;
  if (action.type === 'end_encounter') {
    record(state, actor, 'action', `${actor.name}：${plan.name}`,
      { action: { type: action.type }, intent: 'normal', targetId: null, ap: plan.ap, mp: plan.mp, sp: plan.sp, remainingAP: actor.ap });
    concludeObjective(state,state.battleType === 'spar' ? 'draw' : actor.team === 'blue' ? 'red' : 'blue', state.battleType === 'spar' ? '双方点到为止' : `${actor.name}代表本队认输`);
  }
  finishAction(state, actor, action.type);
  return state.logs.slice(before);
}

export function continueNativeAction({ state, frame, actor, plan, event, overrides, host, options }) {
  const { action } = frame.data;
  const { type, x, y } = action;
  if (!frame.nativeProgress) {
    frame.nativeProgress = {};
    const stackTop = state.vm.stack.at(-1);
    host.payAction(state, actor, plan, event, overrides);
    const label = plan.name ?? movementNames[type] ?? (type === 'reload' ? '装填' : '互动');
    record(state, actor, 'action', `${actor.name}：${label}`,
      { action: { type, ...(x === undefined ? {} : { x, y }), ...(action.targetId ? { targetId: action.targetId } : {}) }, intent: 'normal',
        targetId: action.targetId ?? plan.targets?.find(target => target.kind !== 'cover')?.id ?? null,
        ap: plan.ap, mp: plan.mp, sp: plan.sp, ...(plan.hp > 0 && { hp: plan.hp }), remainingAP: actor.ap });
    if (state.vm.stack.at(-1) !== stackTop) return false;
  }
  if (type === 'jump') return continueJump(state, actor, plan, frame.nativeProgress, host, frame, options);
  if (isMovement(type)) {
    const progress = frame.nativeProgress;
    if (progress.movementSettled) return true;
    if (!continueMovement(state, actor, type, plan, progress, host, frame, options)) return false;
    progress.movementSettled = true;
    if (!progress.moveEvent) return true;
    dispatchVMHook(state, 'after_move', progress.moveEvent);
    return false;
  }
  if (plan.interactiveId) return continueInteraction(state, actor, plan, frame.nativeProgress, frame.ammoBefore);
  switch (type) {
    case 'help': {
      const target = state.units[plan.targetId];
      if (target?.statuses?.downed) {
        removeVMStatus(state, target, target.statuses.downed, 'helped', actor, { targetId: target.id });
        updatePoolCurrent(state, target.pools.hp, 'add', Math.max(1, Math.floor(target.maxHp * .1)));
        record(state, actor, 'help', `${actor.name}拉起${target.name}`, { targetId: target.id });
      }
      break;
    }
    case 'overwatch':
      grantStatus(state, actor, 'overwatch', { sourceId: actor.id, remainingTurns: 1, vars: { watchRange: plan.watchRange } });
      record(state, actor, 'overwatch', `${actor.name}进入守望`, { watchRange: plan.watchRange });
      break;
    case 'reaction_policy':
      if (plan.policy === 'auto') delete actor.reactionPolicy;
      else actor.reactionPolicy = plan.policy;
      record(state, actor, 'reaction_policy', `${actor.name}反应策略改为${plan.policy === 'auto' ? '自动' : plan.policy === 'ask' ? '询问' : '保留'}`, { policy: plan.policy });
      break;
    case 'stance_mode': actor.greatswordMode = action.maneuver; break;
    case 'switch_weapon': {
      const old = actor.mainHand ?? actor.weapon;
      const fromOff = plan.itemId === actor.offHand;
      if (fromOff) actor.offHand = old;
      else if (actor.bagWeapons?.includes(plan.itemId)) actor.bagWeapons.splice(actor.bagWeapons.indexOf(plan.itemId), 1, ...(old ? [old] : []));
      else actor.gear[actor.gear.indexOf(plan.itemId)] = old;
      actor.mainHand = actor.weapon = plan.itemId;
      actor.stance = loadoutStance(state, actor);
      break;
    }
    case 'use_item': {
      if (frame.nativeProgress.itemUsed) return true;
      frame.nativeProgress.itemUsed = true;
      actor.attunementCharges--;
      record(state, actor, 'item', `${actor.name}使用同调副手道具`, { itemId: plan.itemId, remaining: actor.attunementCharges });
      if (!actor.attunementCharges) actor.stance = loadoutStance(state, actor);
      Object.assign(event, { targetId: actor.id, targets: [actor.id], itemId: plan.itemId, rules: plan.rules });
      host.hooks(state, frame, 'active', frame.eventRef);
      return false;
    }
    case 'dip': {
      const { label, ...vars } = plan.dip;
      grantStatus(state, actor, 'dipped', { sourceId: actor.id, remainingTurns: 2, vars });
      break;
    }
    case 'granted_action': {
      if (frame.nativeProgress.grantedDispatched) return true;
      frame.nativeProgress.grantedDispatched = true;
      const holder = tableEntry(state.units, plan.holderId);
      const status = holder?.statuses?.[plan.statusKey];
      const spec = plan.grantedSpec;
      if (!holder || !status || !spec) break;
      const onPass = normalizeGrantedProgram(spec.onSuccess ?? []);
      const onFail = normalizeGrantedProgram(spec.onFail ?? []);
      const program = spec.check
        ? [{
          op: 'check',
          kind: spec.check.kind ?? 'd20',
          ...(spec.check.stat && { stat: spec.check.stat }),
          ...(spec.check.defenderStat && { defenderStat: spec.check.defenderStat }),
          ...(spec.check.dc !== undefined && { dc: spec.check.dc }),
          onPass,
          ...(onFail.length ? { onFail } : {}),
        }]
        : onPass;
      if (program.length) {
        const sourceId = status.sourceId && tableEntry(state.units, status.sourceId) ? status.sourceId : actor.id;
        pushFrame(state, {
          kind: 'action',
          ownerId: actor.id,
          sourceId: actor.id,
          carrier: { type: 'status', id: plan.statusKey, ownerId: holder.id },
          grantedStatusKey: plan.statusKey,
          eventRef: frame.eventRef,
          scope: {
            target: { type: 'unit', id: holder.id },
            status: { type: 'status', id: plan.statusKey, ownerId: holder.id },
            source: { type: 'unit', id: sourceId },
          },
          program,
        });
        return false;
      }
      break;
    }
    case 'charge': grantStatus(state, actor, actionStatuses.charge, { sourceId: actor.id }); break;
    case 'lock_on': actor.usedLocateThisTurn = 1; actor.lockedTargetId = plan.targetId; grantStatus(state, actor, actionStatuses.lock_on, { sourceId: actor.id, vars: { targetId: plan.targetId } }); record(state, actor, 'maneuver', `${actor.name}锁定${state.units[plan.targetId].name}`, { targetId: plan.targetId }); break;
    case 'scan': actor.usedInspectThisTurn = 1; grantStatus(state, actor, actionStatuses.scan, { sourceId: actor.id, stacks: 3 }); break;
    case 'flee': {
      if (actor.fled) break;
      const enemies = living(state).filter(u => u.team !== actor.team).sort((a,b) => effectiveStat(state, b, 'agi') - effectiveStat(state, a, 'agi') || byId(a,b));
      const target = enemies[0];
      const actorCheck = { checkKind: 'flee', stat: 'agi' };
      const chaseCheck = { checkKind: 'flee_chase', stat: 'agi' };
      const attackerRoll = rollD20(state.rng, modStat(state, actor, 'advantage', 0, actorCheck));
      state.rng = attackerRoll.rng;
      const defenderRoll = target ? rollD20(state.rng, modStat(state, target, 'advantage', 0, chaseCheck)) : { value: 0, rng: state.rng };
      state.rng = defenderRoll.rng;
      const success = target ? effectiveStat(state, actor, 'agi') + attackerRoll.value + modStat(state, actor, 'checkBonus', 0, actorCheck)
        >= effectiveStat(state, target, 'agi') + defenderRoll.value + modStat(state, target, 'checkBonus', 0, chaseCheck) : true;
      record(state, actor, 'flee', `${actor.name}${success ? '逃跑成功' : '逃跑失败'}`, {
        targetId: target?.id ?? null, attackerRoll: attackerRoll.value, defenderRoll: defenderRoll.value,
        attackerRolls: attackerRoll.rolls, defenderRolls: defenderRoll.rolls ?? [], success });
      if (success) {
        actor.fled = true;
        actor.ap = 0;
        cleanupSourceBoundEntities(state, actor.id, '来源离场', host, frame);
        if (state.vm.stack.at(-1) !== frame) return false;
      }
      break;
    }
    case 'free_ally': {
      const ally = state.units[plan.targetId];
      removeVMStatus(state, ally, ally.statuses.suppressed, 'freed', actor);
      record(state,actor,'free_ally',`${actor.name}为${ally.name}解除压制`,{targetId:ally.id});
      break;
    }
    case 'suppress': {
      const target = state.units[plan.targetId];
      record(state,actor,'suppress_attack',`${actor.name}尝试压制${target.name}`,{targetId:target.id});
      if (!resolveCheck(state, actor, plan.targets[0]).hit) break;
      const attackerRoll=randomDie(state,20), defenderRoll=randomDie(state,20);
      const attackerTotal=attackerRoll+effectiveStat(state,actor,'str'), defenderTotal=defenderRoll+effectiveStat(state,target,'str');
      const success=attackerTotal>defenderTotal;
      record(state,actor,'suppress_check',`${actor.name}对${target.name}力量对抗${success?'成功':'失败'}（${attackerTotal} 对 ${defenderTotal}）`,{targetId:target.id,attackerRoll,defenderRoll,attackerTotal,defenderTotal,success});
      if (success) grantStatus(state, target, 'suppressed', { sourceId: actor.id, vars: { holdTotal: attackerTotal } });
      else if (defenderTotal > attackerTotal) grantStatus(state,actor,'stun',{sourceId:target.id,turns:1});
      break;
    }
    case 'grapple': case 'disarm': case 'trip': case 'push': {
      if (frame.nativeProgress.contestResolved) return true;
      frame.nativeProgress.contestResolved = true;
      const target = state.units[plan.targetId];
      if (target && maneuverContest(state, actor, target, type)) {
        if (type === 'grapple') grantStatus(state, target, actionStatuses.grapple, { sourceId: actor.id });
        if (type === 'disarm') {
          const lost = state.items[target.mainHand ?? target.weapon];
          if (lost?.ownerId === target.id) lost.ownerId = null;
          target.mainHand = target.weapon = null;
          target.stance = loadoutStance(state, target);
        }
        if (type === 'trip') grantStatus(state, target, actionStatuses.trip, { sourceId: actor.id });
        if (type === 'push') {
          knockback(state, actor, target, { distance: 1, collisionDamage: 3 });
          return false;
        }
      }
      break;
    }
    case 'block': {
      const heavy = action.maneuver === 'heavy';
      grantStatus(state, actor, actionStatuses.block, { sourceId: actor.id, remainingTurns: 1,
        vars: { reduction: plan.reduction } });
      record(state, actor, 'block', `${actor.name}${heavy ? '重' : ''}格挡`, { reduction: plan.reduction });
      break;
    }
    case 'reload': {
      const weapon = weaponInfo(state, actor);
      changeCounter(state, actor, weapon, weapon.ammo, weapon.ammo.resource, weapon.ammo.cap);
      break;
    }
    case 'brace':
      record(state, actor, 'brace', `${actor.name}${plan.coverId ? `借 ${plan.coverId} ` : '原地'}架势防御（减伤 ${Math.round(plan.reduction * 100)}%，${plan.turns} 回合）`,
        { coverId: plan.coverId, reduction: plan.reduction, turns: plan.turns });
      grantStatus(state, actor, actionStatuses.brace, { sourceId: actor.id, turns: plan.turns });
      break;
  }
  return true;
}

function finishSharedTurnEnd(state, actor) {
  if (state.vm.pendingAsk || refreshOutcome(state)) return;
  state.vm.sharedTurn.ended.push(actor.id);
  if (!state.vm.activeExtraTurn) refreshInitiativeOrder(state, { midRound: true });
  resumeSharedTurn(state);
}

function resumeSharedTurn(state) {
  const shared = state.vm.sharedTurn;
  const indices = manualSharedWindowIndices(state);
  const next = [state.turn, ...indices].find(index => {
    const unit = state.units[state.order[index]];
    return unit && !unit.fled && !shared.ended.includes(unit.id) && alive(unit) && !isAiControlled(state, unit);
  });
  if (next === undefined) {
    delete state.vm.sharedTurn;
    state.turn = shared.end;
    if (advanceCursor(state)) settleTurn(state);
  } else if (popNextExtraTurn(state, false)) {
    settleTurn(state);
  } else {
    state.turn = next;
    const nextUnit = state.units[state.order[next]];
    state.vm.activePhaseId = nextUnit.id;
    if (!shared.started.includes(nextUnit.id)) {
      shared.started.push(nextUnit.id);
      beginUnitTurn(state, nextUnit);
      if (!state.vm.pendingAsk) refreshOutcome(state);
    }
  }
}

function finishAction(state, actor, type) {
  if (state.vm?.pendingAsk) return;
  if (type === 'reaction_policy' && !state.vm?.sharedTurn) return;
  if (refreshOutcome(state)) { if (actor) actor.ap = 0; return; }
  if (type === 'reaction_policy') return;
  if (!state.vm?.activeExtraTurn) refreshInitiativeOrder(state, { midRound: true });
  const shared = state.vm?.sharedTurn;
  if (shared && actor && shared.started.includes(actor.id)) {
    if (type === 'end' || !canMemberStillAct(state, actor)) {
      endTurn(state, actor);
      finishSharedTurnEnd(state, actor);
    } else if (popNextExtraTurn(state, false)) settleTurn(state);
    return;
  }
  const turnOwner = currentUnit(state) ?? actor;
  if (!turnOwner) return;
  const linked = linkedTurnMembers(state, turnOwner.id).filter(member => member.team === turnOwner.team);
  if (type === 'end' || !alive(turnOwner) || turnOwner.fled || ![turnOwner, ...linked].some(member => canMemberStillAct(state, member))) {
    if (!turnOwner.fled || linked.length) endTurn(state, turnOwner);
    if (!state.vm?.pendingAsk && !refreshOutcome(state) && advanceCursor(state)) settleTurn(state);
  }
}
