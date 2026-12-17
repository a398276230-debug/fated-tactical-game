import { getPool, linkPools, swapPoolCurrents, syncClusterCount, unlinkPools, updatePoolCurrent, updatePoolMax } from './vm-pools.js';
import { resolveClusterAreaScale } from './combat_protocol.js';
import { newEvent, pushFrame, scheduleHooks } from './tactical-vm.js';
import { evaluateExpr } from './formula.js';
import { removeStatus } from './vm-rules.js';
import { authorityContest, authorityFor, authorityProse, protectionCarrier } from './vm-authority.js';
import { emitSpatialImpulse, makeActionImpulse, movementBudget } from './combat-actions.js';
import { elementTraits } from './elements.js';
import { carrierEffectiveTier } from './vm-carriers.js';
import { currentTurnSerial, syncLinkedGroupSlots } from './turn-routing.js';
import { MAX_SLOT_QUOTA_PER_TURN, MAX_EXTRA_TURNS_PER_UNIT_ROUND, MAX_EXTRA_TURNS_PER_ROUND } from './vm-schema.js';
import { cleanupSourceBoundEntities, hasActiveConcentration } from './vm-lifecycle.js';

const alive = unit => unit?.hp > 0 && !unit.fled;
const entry = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;
const pseudoPool = new Set(['attack', 'action', 'move', 'reaction']);
function pseudoState(state, unit, key) {
  if (key === 'move') { const b = movementBudget(state, unit); return { current: b.remainingCells, max: b.maxBoardSteps }; }
  if (key === 'reaction') return { current: unit.reactionAvailable === false ? 0 : 1, max: 1 };
  const max = unit.turnQuota?.[key] ?? 1;
  return { current: Math.max(0, max - (unit.used?.[key] ?? 0)), max };
}
function applyPseudo(state, unit, key, mode, amount) {
  if (!Number.isInteger(amount)) return false;
  const { current: before, max } = pseudoState(state, unit, key);
  let current = mode === 'set' ? amount : mode === 'add' ? before + amount : mode === 'sub' ? before - amount : NaN;
  if (mode === 'add_max' || mode === 'sub_max' || mode === 'set_max') return false;
  if (!Number.isFinite(current)) return false;
  const canGrow = mode === 'add' && (key === 'attack' || key === 'action');
  current = Math.max(0, Math.min(canGrow ? MAX_SLOT_QUOTA_PER_TURN : max, current));
  if (key === 'move') {
    const delta = (current - before) * 1000;
    if (delta < 0) unit.moveSpentPermille = (unit.moveSpentPermille ?? 0) - delta;
    else if (delta > 0) {
      const refund = Math.min(unit.moveSpentPermille ?? 0, delta);
      unit.moveSpentPermille = (unit.moveSpentPermille ?? 0) - refund;
      unit.moveBonusPermille = (unit.moveBonusPermille ?? 0) + delta - refund;
      if (!unit.moveSpentPermille) delete unit.moveSpentPermille;
      if (!unit.moveBonusPermille) delete unit.moveBonusPermille;
    }
  } else if (key === 'reaction') {
    unit.reactionAvailable = current > 0;
  } else {
    // Refund spent slots first. Only the overflow increases this turn's AP ceiling.
    const quota = Math.max(max, current);
    if (quota > max) {
      (unit.turnQuota ??= { attack: 1, action: 1 })[key] = quota;
      unit.apMax = Math.min(1_000_000_000, (unit.apMax ?? 2) + quota - max);
    }
    unit.used[key] = quota - current;
    unit.ap = Math.max(0, Math.min(unit.apMax ?? 2, unit.ap + current - before));
    syncLinkedGroupSlots(state, unit, key, unit.used[key]);
  }
  return true;
}

export function scheduleCommit(state, parent, data) {
  const noReaction = Boolean(parent.noReaction || data.noReaction);
  return pushFrame(state, { native: 'commit', ownerId: parent.ownerId, sourceId: parent.sourceId,
    rootActionActorId: parent.rootActionActorId ?? state.vm?.events?.[parent.eventRef]?.rootActionActorId ?? null,
    ...(noReaction && { noReaction: true }),
    reactiveChain: parent.reactiveChain === true || parent.reactivePerform === true || data.shared === true,
    ruleId: parent.ruleId, carrier: parent.carrier ?? null, attribution: parent.attribution ?? null,
    callerId: parent.localsRef ?? parent.frameId, data });
}

function commitOp(env) {
  const { state, frame, op, context, select } = env;
  let targets = select(op.target).filter(unit => entry(state.units, unit.id) === unit);
  const reactive = context.event?.reactive === true;
  const incomingNoReaction = Boolean(frame.noReaction || context.event?.noReaction);
  if (reactive && incomingNoReaction && (op.op === 'damage' || (op.op === 'resource' && ['sub', 'sub_max'].includes(op.mode)))) {
    targets = targets.filter(target => target.id === frame.ownerId);
  } else if (reactive && op.op === 'damage') {
    const rootId = frame.rootActionActorId ?? context.event?.rootActionActorId;
    targets = targets.filter(target => target.id === frame.ownerId || target.id === rootId);
  }
  const sourceId = context.self?.id ?? frame.sourceId;
  const emitNoReaction = Boolean(op.noReaction || context.self?.unattributedDamage);
  const poolId = ref => ref?.startsWith('vars.') ? entry(context.vars, ref.slice(5)) : ref;
  const validPoolId = key => typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key);
  const pools = op.op === 'resource' ? [op.pool].flat().map(poolId).reverse() : ['hp'];
  const otherPool = poolId(op.otherPool);
  if (op.mode === 'swap' && !validPoolId(otherPool)) return;
  for (const target of targets.reverse()) {
    for (const pool of pools) {
      if (!validPoolId(pool)) continue;
      const amount = op.amount === undefined ? 0 : evaluateExpr(op.amount, { ...context, target, pool });
      const minRemain = op.minRemain === undefined ? 0 : evaluateExpr(op.minRemain, { ...context, target, pool });
      if (!Number.isFinite(amount) || !Number.isFinite(minRemain)) continue;
      const action = context.event;
      const item = frame.carrier?.type === 'item' ? entry(state.items, frame.carrier.id) : null;
      const label = op.label ?? context.status?.name ?? context.zone?.name
        ?? (frame.carrier?.type === 'skill' ? entry(state.skills, frame.carrier.id)?.name : undefined)
        ?? entry(state.equipment, item?.templateId)?.name ?? entry(state.skills, action?.skillId)?.name;
      let areaSpec = null;
      let allowIndirectArea = false;
      if (op.op === 'damage' && !(frame.reactiveChain === true || frame.reactivePerform === true)) {
        if (frame.carrier?.type === 'zone') {
          const zone = entry(state.zones, frame.carrier.id);
          if (zone?.area && zone.area.shape !== 'single') {
            areaSpec = zone.area;
            allowIndirectArea = true;
          }
        } else if (op.direct !== false) {
          const loopWithArea = [...(state.vm?.stack ?? [])].reverse().find(entryFrame => entryFrame.kind === 'loop' && entryFrame.select?.area?.shape && entryFrame.select.area.shape !== 'single');
          const skill = action?.skillId ? entry(state.skills, action.skillId) : null;
          if (loopWithArea) areaSpec = loopWithArea.select.area;
          else if (skill && (skill.shape ?? 'single') !== 'single') areaSpec = skill;
        }
      }
      scheduleCommit(state, frame, { ...op, ...(emitNoReaction && { noReaction: true }), sourceId, targetId: target.id, pool, amount, minRemain,
        ...(op.mode === 'swap' && { otherPool }),
        ...(areaSpec && { areaSpec, isArea: true, isSingle: false, ...(allowIndirectArea && { allowIndirectArea: true }) }),
        ...(label && { label }), actionType: action?.actionType ?? null, skillId: action?.skillId ?? null,
        ...(sourceId === action?.actorId && typeof action?.intent === 'string' ? { intent: action.intent } : {}),
        ...(frame.carrier?.type === 'item' ? { carrierId: frame.carrier.id } : {}) });
    }
  }
}

function commitGrantTurn({ state, frame, context, op, options, select, host }) {
  if (options.dryRun || state.outcome) return;
  const { vm } = state;
  const sourceId = context.self?.id ?? frame.sourceId;
  if (typeof sourceId !== 'string') return;
  const { timing = 'after_current', solo = false } = op;
  const counts = vm.extraTurnCounts ?? {};
  const started = Object.values(counts).reduce((total, count) => total + count, 0);
  const queue = vm.extraTurnQueue ?? [];
  for (const target of select(op.target)) {
    if (!alive(target) || entry(state.units, target.id) !== target) continue;
    const unitId = target.id;
    const pending = queue.filter(ticket => ticket.unitId === unitId).length;
    let reason;
    if (vm.activeExtraTurn?.unitId === unitId && op.allowChain !== true) reason = '额外回合内禁止再次为自身排队';
    else if ((entry(counts, unitId) ?? 0) + pending >= MAX_EXTRA_TURNS_PER_UNIT_ROUND) reason = '本轮个人额外回合已达上限';
    else if (started + queue.length >= MAX_EXTRA_TURNS_PER_ROUND) reason = '本轮全场额外回合已达上限';
    if (reason) {
      host.log(state, context.self, 'warning', `${target.name}：${reason}`, { unitId, sourceId, ruleId: frame.ruleId });
      continue;
    }
    // Imported tickets may have IDs independent of the VM's frame/event counter.
    const baseId = `extra_${++vm.serial}`;
    let id = baseId;
    for (let suffix = 1; vm.activeExtraTurn?.id === id || queue.some(item => item.id === id); suffix++) {
      id = `${baseId}_${suffix}`;
    }
    const ticket = { id, unitId, sourceId, timing, solo,
      grantedRound: state.round, grantedSerial: currentTurnSerial(state) ?? 0 };
    const boundary = timing === 'after_current' ? queue.findIndex(item => item.timing === 'round_end') : -1;
    queue.splice(boundary < 0 ? queue.length : boundary, 0, ticket);
    vm.extraTurnQueue = queue;
    host.log(state, context.self, 'extra_turn_queued', `${target.name}获得额外回合`,
      { unitId, sourceId, timing, solo, ticketId: ticket.id });
  }
}

export const commitOps = {
  damage: commitOp, heal: commitOp, resource: commitOp, grant_turn: commitGrantTurn,
  link_pool({ state, context, select, op, host }) {
    const selectedUnits = select(op.units).filter(unit => entry(state.units, unit.id) === unit);
    const ids = selectedUnits.map(unit => unit.id);
    if (ids.length < (op.mode === 'link' ? 2 : 1)) return;
    let pools = op.pools;
    if (op.mode === 'link' && pools.includes('hp')) {
      const touchesCluster = selectedUnits.some(unit => unit.cluster || (getPool(state, unit.id, 'hp')?.contributors ?? []).some(c => entry(state.units, c.ownerId)?.cluster));
      if (touchesCluster) {
        host.log(state, context.self, 'warning', '集群单位不支持共享生命池，已跳过 HP 合池');
        pools = pools.filter(kind => kind !== 'hp');
        if (!pools.length) return;
      }
    }
    (op.mode === 'link' ? linkPools : unlinkPools)(state, ids, pools);
    host.log(state, context.self, 'pool_link', `${context.self.name}${op.mode === 'link' ? '连接' : '拆分'}了资源池`);
  },
};

function emitDamageImpulse(state, host, frame, source, target, event) {
  const { data } = frame;
  if (state.elementalPhysics === 'off' || data.direct === false || data.reactionChain === true || data.shared) return;
  const carrier = frame.carrier ?? (data.instanceId ? { type: 'item', id: data.instanceId, ownerId: data.sourceId }
    : data.skillId ? { type: 'skill', id: data.skillId, ownerId: data.sourceId } : null);
  const tags = carrier?.type === 'item' ? entry(state.equipment, entry(state.items, carrier.id)?.templateId)?.tags
    : carrier?.type === 'skill' ? entry(state.skills, carrier.id)?.tags
      : carrier?.type === 'status' ? entry(entry(state.units, carrier.ownerId)?.statuses, carrier.id)?.tags
        : carrier?.type === 'zone' ? entry(state.zones, carrier.id)?.tags : undefined;
  const traits = elementTraits(event.damageType, state.customElements, tags);
  const strike = data.resultEventRef && state.vm.stack.findLast(parent =>
    parent.native === 'strike' && parent.awaitEvent === data.resultEventRef);
  const action = strike && state.vm.stack.findLast(parent => parent.native === 'action' && parent.eventRef === strike.eventRef);
  if (action && !strike.followup && source) {
    const origin = entry(state.vm.events, action.eventRef)?.origin ?? source;
    const planned = makeActionImpulse(state, source, action.data.action, action.plan, origin);
    if (planned) {
      if (traits.includes('shock') || planned.traits.includes('shock') && event.damageType === data.damageType) {
        const targets = action.impulseDirectTargets ??= [];
        if (!targets.includes(target.id)) targets.push(target.id);
      }
      // The action footprint supplies the native strike's traits once after all hits.
      // A before_commit type rewrite can introduce different traits at the actual hit cell.
      const insideFootprint = planned.cells.some(at => at.x === target.x && at.y === target.y);
      if (insideFootprint && (event.damageType === data.damageType || traits.every(trait => planned.traits.includes(trait)))) return;
    }
  }
  if (!traits.length) return;
  const center = { x: target.x, y: target.y };
  const origin = source ? { x: source.x, y: source.y } : center;
  emitSpatialImpulse(state, host, frame, { traits, cells: [center], origin, center, sourceId: data.sourceId,
    tier: carrierEffectiveTier(state, carrier, source), rank: authorityFor(state, carrier, data.sourceId).authorityRank,
    directTargetIds: [target.id] });
}

export function continueCommit({ state, frame, host, options }) {
  const { data } = frame;
  const { op, pool: key } = data;
  const target = entry(state.units, data.targetId), source = entry(state.units, data.sourceId);
  if (!target) { state.vm.stack.pop(); return; }
  const localOwner = data.local && frame.data.carrierId;
  const pseudo = !localOwner && pseudoPool.has(key);
  const pool = pseudo ? pseudoState(state, target, key) : getPool(state, localOwner || data.targetId, key, localOwner ? 'item' : 'unit');
  const other = op === 'resource' && data.mode === 'swap'
    ? getPool(state, localOwner || data.targetId, data.otherPool, localOwner ? 'item' : 'unit') : null;
  const otherBefore = other?.current ?? 0;
  if (!pool) { state.vm.stack.pop(); return; }
  let event = entry(state.vm.events, frame.eventRef);
  if (frame.pc === 0) {
    const dying = state.vm.stack.some(parent => parent.native === 'lethal' && parent.data.poolId === target.pools?.hp);
    if (!alive(target) && !((op === 'resource' || op === 'heal') && dying && !target.fled)) { state.vm.stack.pop(); return; }
    const areaMetrics = op === 'damage' && !data.redirected && data.areaSpec
      ? resolveClusterAreaScale(state, target, data.areaSpec)
      : null;
    const resolvedNhit = Number.isFinite(data.nHit) && !data.redirected ? data.nHit : (areaMetrics?.nHit ?? 1);
    const effectiveData = areaMetrics && !Number.isFinite(data.areaTotalScale)
      ? { ...data, shapeCoverage: areaMetrics.shapeCoverage, colossusAreaScale: areaMetrics.colossusAreaScale, nHit: areaMetrics.nHit, areaTotalScale: areaMetrics.areaTotalScale }
      : data;
    let amount;
    if (Number.isFinite(data.lockedFinalAmount)) {
      amount = data.lockedFinalAmount;
    } else if (op === 'damage' && data.instantDeath === true) {
      amount = (target.cluster?.count ?? 1) > 1
        ? Math.min(pool.current, Math.ceil(resolvedNhit * target.cluster.unitMaxHp))
        : pool.current;
    } else {
      amount = op === 'damage' ? host.prepareDamage?.(state, source, target, effectiveData) ?? data.amount
        : op === 'heal' ? host.prepareHeal?.(state, source, target, effectiveData) ?? data.amount : data.amount;
    }
    frame.areaMetrics = areaMetrics;
    frame.resolvedNhit = resolvedNhit;
    const authority = authorityFor(state, frame.carrier, data.sourceId);
    const ratingName = typeof data.details?.rating === 'string' ? data.details.rating
      : typeof data.rating === 'string' ? data.rating : null;
    const isNoReaction = Boolean(data.noReaction || frame.noReaction || source?.unattributedDamage);
    frame.eventRef = newEvent(state, { commitKind: op, actorId: data.sourceId, targetId: target.id, pool: key,
      authorityRank: authority.authorityRank, sourceTier: authority.unitTier, redirected: Boolean(data.redirected),
      ...(isNoReaction && { noReaction: true, unattributed: true }),
      ...(op === 'damage' && { nHit: resolvedNhit, casualties: 0 }),
      ...(data.instantDeath === true && { instantDeath: true }), poolId: pool.id, damageType: data.damageType ?? null, rawAmount: data.amount, finalAmount: amount,
      ...(op === 'damage' && { shared: data.shared === true, sharedFromId: data.sharedFromId ?? null }),
      ...(frame.reactiveChain && { reactive: true }),
      direct: data.direct ?? true, isSingle: data.isSingle ?? null, isArea: data.isArea ?? null, isRanged: data.isRanged ?? null,
      sourceRuleId: frame.ruleId, preserveLife: data.lethal === false || Boolean(target.nonLethal || host.flag?.(state, target, 'preserveLife') || host.preserveLife?.(state, source)),
      actionType: data.actionType ?? null, skillId: data.skillId ?? null, weaponTemplateId: data.weaponTemplateId ?? null,
      weaponId: data.weaponId ?? null, melee: data.melee ?? false, backstab: data.backstab ?? false,
      critical: data.critical ?? false, ratingMultiplier: data.ratingMultiplier ?? 1,
      ...(ratingName && { rating: ratingName }),
      ...(typeof data.intent === 'string' && { intent: data.intent }) });
    frame.pc++;
    scheduleHooks(state, frame, 'before_commit', frame.eventRef, host);
    return;
  }
  if (frame.pc === 1) {
    frame.pc++;
    if (event.cancel || !Number.isFinite(event.finalAmount)) { state.vm.stack.pop(); return; }
    if (!data.redirected && !localOwner && event.redirectTarget && event.redirectTarget !== target.id) {
      const newTarget = entry(state.units, event.redirectTarget);
      if (alive(newTarget)) {
        const nextData = {
          ...data,
          targetId: newTarget.id,
          damageType: event.damageType ?? data.damageType,
          redirected: true,
          ...(event.finalAmountLocked ? { lockedFinalAmount: event.finalAmount } : {}),
        };
        if (!event.finalAmountLocked) delete nextData.lockedFinalAmount;
        state.vm.stack.pop();
        pushFrame(state, {
          native: 'commit',
          ownerId: frame.ownerId,
          sourceId: frame.sourceId,
          rootActionActorId: frame.rootActionActorId ?? null,
          reactiveChain: frame.reactiveChain === true,
          ruleId: frame.ruleId,
          carrier: frame.carrier ?? null,
          attribution: frame.attribution ?? null,
          callerId: frame.callerId,
          data: nextData,
        });
        return;
      }
    }
    const conceptProtection = op === 'damage' && event.instantDeath === true ? protectionCarrier(state, target) : null;
    if (conceptProtection) {
      const attacker = authorityFor(state, frame.carrier, data.sourceId);
      const defender = authorityFor(state, conceptProtection, target.id);
      const contest = authorityContest(state, { ...attacker, unitId: data.sourceId }, { ...defender, unitId: target.id }, {
        preview: options,
        checkBonus: (unit, side) => host.checkBonus?.(state, unit, { checkKind: 'authority', targetId: side === 'attacker' ? target.id : data.sourceId }) ?? 0,
      });
      event.authorityContest = contest;
      if (contest.conditional) { state.vm.stack.pop(); return; }
      host.log(state, source, 'authority', `${target.name}的概念保护${contest.result < 0 ? '拦截了即死' : '被即死穿透'}${authorityProse(contest)}`, { targetId: target.id, contest });
      if (contest.result < 0) { state.vm.stack.pop(); return; }
    }
    const protector = op === 'damage' && !data.shared && !event.reactive && entry(state.units, event.shareTo);
    const ratio = Number.isFinite(event.shareRatio) ? Math.max(0, Math.min(1, event.shareRatio)) : 0;
    if (ratio > 0 && alive(protector) && protector !== target) {
      const { resultEventRef, out, ...sharedData } = data;
      frame.sharedDamage = { ...sharedData, targetId: protector.id, amount: data.amount * ratio,
        damageType: event.damageType, shared: true, sharedFromId: target.id };
      event.finalAmount = Math.floor(event.finalAmount * (1 - ratio));
    }
    const before = pool.current, beforeMax = pool.max;
    event.previous = before;
    const convertRatio = op === 'damage' && Number.isFinite(event.convertToHealRatio) && event.convertToHealRatio > 0
      ? Math.min(2, event.convertToHealRatio) : 0;
    const canRestore = op === 'heal' || convertRatio > 0 || (op === 'resource' && !localOwner && !pseudo &&
      (data.mode === 'add' || data.mode === 'set' || data.mode === 'swap'));
    const blockRestore = canRestore && host.flag?.(state, target, 'blockResourceRestore') === true;
    let absorbed = 0;
    if (op === 'damage' && convertRatio > 0) {
      event.convertedToHeal = true;
      event.dealt = 0;
      event.absorbed = 0;
      event.shieldAbsorbed = 0;
      event.shieldBroken = 0;
      event.casualties = 0;
      const baseForHeal = event.finalAmountLocked
        ? Math.max(0, event.finalAmount)
        : Math.max(0, (Number(data.amount) || 0) / Math.max(1, Number(data.ratingMultiplier) || 1));
      const rawConverted = baseForHeal * convertRatio;
      const scaledHeal = blockRestore ? 0 : (host.prepareConvertedHeal?.(state, source, target, rawConverted, data) ?? rawConverted);
      event.finalAmount = blockRestore ? 0 : Math.max(0, Math.floor(scaledHeal));
      const clusterCountBefore = target.cluster ? target.cluster.count : null;
      if (!blockRestore && event.finalAmount > 0) {
        let healAdd = event.finalAmount;
        if (target.cluster) {
          const aliveCap = Math.min(pool.max, target.cluster.count * target.cluster.unitMaxHp);
          healAdd = Math.min(healAdd, Math.max(0, Math.floor(aliveCap - before + 1e-6)));
        }
        updatePoolCurrent(state, pool.id, 'add', healAdd);
      }
      event.healing = target.hp - before;
      if (event.healing > 0 && target.statuses?.downed) {
        removeStatus(state, target, target.statuses.downed, 'healed', source, host, frame);
        host.log(state, source, 'revived', `${target.name}恢复意识`, { targetId: target.id });
      }
      host.log(state, source, 'heal', `${target.name}${data.label ? `将${data.label}转化为治疗，` : ''}恢复${event.healing}点生命`, {
        ...data.details,
        convertedFromDamage: true,
        ...(target.cluster ? { clusterCountBefore, clusterCountAfter: target.cluster.count, clusterMaxCount: target.cluster.maxCount } : {}),
        targetId: target.id, amount: event.healing, hpBefore: before, hpAfter: target.hp,
      });
    } else if (op === 'damage' && target.invulnerable) {
      event.dealt = 0;
      event.absorbed = 0;
      event.shieldAbsorbed = 0;
      event.shieldBroken = 0;
      event.casualties = 0;
      host.log(state, source, 'damage', `${target.name}受到0点${data.label ?? ''}伤害`, {
        ...data.details,
        invulnerable: true,
        targetId: target.id, damageType: event.damageType, amount: 0, absorbed: 0, hpBefore: before, hpAfter: target.hp,
      });
    } else if (op === 'damage') {
      if (event.instantDeath === true && (target.cluster?.count ?? 1) > 1) {
        const cap = Math.ceil((frame.resolvedNhit ?? 1) * target.cluster.unitMaxHp);
        event.finalAmount = Math.min(event.finalAmount, cap);
      }
      const totalShieldOf = unit => Object.values(unit.statuses ?? {}).reduce((sum, st) => sum + (st?.category === 'shield' && st.vars?.shieldAmount > 0 ? st.vars.shieldAmount : 0), 0);
      const shieldBefore = totalShieldOf(target);
      let pending = Math.max(0, Math.floor(event.finalAmount));
      const bypassShield = event.instantDeath === true && !((target.cluster?.count ?? 1) > 1);
      if (!bypassShield) {
        for (const statusKey of Object.keys(target.statuses ?? {}).sort()) {
          const status = target.statuses[statusKey];
          const shield = status.category === 'shield' ? status.vars?.shieldAmount : 0;
          if (!(shield > 0) || !pending) continue;
          const amount = Math.min(shield, pending);
          pending -= amount;
          absorbed += amount;
          status.vars.shieldAmount -= amount;
          host.log(state, target, 'shield', `${target.name}的${status.name}吸收${amount}点伤害`, { targetId: target.id, statusId: status.id ?? status.templateId ?? null });
          if (!status.vars.shieldAmount) removeStatus(state, target, status, 'shield_depleted', source, host, frame);
        }
      }
      const shieldAfter = totalShieldOf(target);
      const shieldAbsorbed = Math.max(0, shieldBefore - shieldAfter);
      const shieldBroken = shieldBefore > 0 && shieldAfter === 0 ? 1 : 0;
      const clusterCountBefore = target.cluster ? target.cluster.count : null;
      updatePoolCurrent(state, pool.id, 'sub', pending, { minRemain: event.preserveLife ? 1 : 0 });
      const casualties = target.cluster ? syncClusterCount(state, target, 'damage', before) : 0;
      const clusterCountAfter = target.cluster ? target.cluster.count : null;
      event.dealt = before - getPool(state, target.id, key).current;
      event.absorbed = absorbed;
      event.shieldAbsorbed = shieldAbsorbed;
      event.shieldBroken = shieldBroken;
      event.casualties = casualties;
      const nHitVal = frame.resolvedNhit ?? data.nHit ?? 1;
      const areaColossus = frame.areaMetrics?.colossusAreaScale ?? data.details?.colossusAreaScale;
      const areaCov = frame.areaMetrics?.shapeCoverage ?? data.details?.shapeCoverage;
      host.log(state, source, 'damage', `${target.name}受到${event.dealt}点${data.label ?? ''}伤害`, {
        ...data.details,
        ...(areaColossus && areaColossus !== 1 ? { colossusAreaScale: areaColossus, shapeCoverage: areaCov } : {}),
        ...(target.cluster ? { clusterCountBefore, clusterCountAfter, clusterMaxCount: target.cluster.maxCount, casualties, ...(nHitVal > 1 || data.isArea ? { nHit: nHitVal } : {}) } : {}),
        targetId: target.id, damageType: event.damageType, amount: event.dealt, absorbed, hpBefore: before, hpAfter: target.hp,
      });
    } else if (op === 'heal') {
      const clusterCountBefore = target.cluster ? target.cluster.count : null;
      if (blockRestore) {
        event.finalAmount = 0;
      } else {
        let healAdd = Math.max(0, Math.floor(event.finalAmount));
        if (target.cluster) {
          const aliveCap = Math.min(pool.max, target.cluster.count * target.cluster.unitMaxHp);
          healAdd = Math.min(healAdd, Math.max(0, Math.floor(aliveCap - before + 1e-6)));
        }
        updatePoolCurrent(state, pool.id, 'add', healAdd);
      }
      event.healing = target.hp - before;
      if (event.healing > 0 && target.statuses?.downed) {
        removeStatus(state, target, target.statuses.downed, 'healed', source, host, frame);
        host.log(state, source, 'revived', `${target.name}恢复意识`, { targetId: target.id });
      }
      host.log(state, source, 'heal', `${target.name}${data.label ? `因${data.label}` : ''}恢复${event.healing}点生命`, {
        ...data.details,
        ...(target.cluster ? { clusterCountBefore, clusterCountAfter: target.cluster.count, clusterMaxCount: target.cluster.maxCount } : {}),
        targetId: target.id, amount: event.healing, hpBefore: before, hpAfter: target.hp,
      });
    } else {
      let applied = true;
      if (pseudo) {
        const amount = event.finalAmount;
        if (data.mode === 'sub' && data.requireFull && before < amount) applied = false;
        else if (!applyPseudo(state, target, key, data.mode, Math.floor(amount))) { state.vm.stack.pop(); return; }
      } else if (data.mode === 'swap') {
        if (other) {
          if (!blockRestore) swapPoolCurrents(state, pool.id, other.id);
          // Both sides belong to the target. Only the side that would fall can change.
          else if (otherBefore < before) updatePoolCurrent(state, pool.id, 'set', otherBefore);
          else if (before < otherBefore) updatePoolCurrent(state, other.id, 'set', before);
        }
      } else {
        if (['add_max', 'sub_max', 'set_max'].includes(data.mode) && !['hp', 'mp', 'sp'].includes(key)) {
          state.vm.stack.pop(); return;
        }
        if (blockRestore && data.mode === 'add') event.finalAmount = Math.min(0, event.finalAmount);
        if (blockRestore && data.mode === 'set') event.finalAmount = Math.min(before, event.finalAmount);
        const amount = data.mode === 'sub' ? Math.max(0, event.finalAmount) : event.finalAmount;
        const reducesMax = data.mode === 'sub_max' && amount > 0 || data.mode === 'set_max' && amount < pool.max;
        const protection = reducesMax ? protectionCarrier(state, target) : null;
        if (protection) {
          const attacker = authorityFor(state, frame.carrier, data.sourceId);
          const defender = authorityFor(state, protection, target.id);
          const contest = authorityContest(state, { ...attacker, unitId: data.sourceId }, { ...defender, unitId: target.id }, {
            preview: options,
            checkBonus: (unit, side) => host.checkBonus?.(state, unit, { checkKind: 'authority', targetId: side === 'attacker' ? target.id : data.sourceId }) ?? 0,
          });
          event.authorityContest = contest;
          if (contest.conditional) { state.vm.stack.pop(); return; }
          host.log(state, source, 'authority', `${target.name}的概念保护${contest.result < 0 ? '拦截了上限削减' : '被上限削减穿透'}${authorityProse(contest)}`, { targetId: target.id, contest });
          if (contest.result < 0) { state.vm.stack.pop(); return; }
        }
        const changed = ['add_max', 'sub_max', 'set_max'].includes(data.mode)
          ? updatePoolMax(state, pool.id, data.mode, amount, { minRemain: Math.max(0, data.minRemain) })
          : updatePoolCurrent(state, pool.id, data.mode, amount, { minRemain: Math.max(0, data.minRemain), requireFull: data.requireFull });
        applied = changed.applied;
      }
      if (!applied) {
        const caller = state.vm.stack.find(parent => parent.frameId === frame.callerId);
        if (caller) caller.pc = caller.program.length;
        // Branches share their rule's registers. A failed pseudo-pool payment
        // must also stop the active branch, e.g. a counter after an ask.
        if (pseudo) for (const branch of state.vm.stack) {
          if (branch.localsRef === frame.callerId) branch.pc = branch.items?.length ?? branch.program.length;
        }
        state.vm.stack.pop();
        return;
      }
      if (!pseudo && !localOwner && key === 'hp') {
        if (target.cluster) syncClusterCount(state, target, 'reinforce', before);
        if (other && data.mode === 'swap' && data.otherPool === 'hp' && target.cluster) syncClusterCount(state, target, 'reinforce', otherBefore);
      }
      const after = pseudo ? pseudoState(state, target, key).current : entry(state.pools, pool.id).current;
      const maxChange = data.mode.endsWith('_max');
      const from = maxChange ? beforeMax : before, to = maxChange ? entry(state.pools, pool.id).max : after;
      const label = ({attack:'攻击槽',action:'动作槽',move:'剩余移动格',reaction:'反应'})[key] ?? key.toUpperCase();
      const field = label + (maxChange ? '上限' : '');
      event.change = to - from;
      host.log(state, source, 'resource', `${target.name}${data.label ? `因${data.label}` : ''}${maxChange ? (to >= from ? '提高' : '降低') : (to >= from ? '恢复' : '消耗')}${Math.abs(event.change)}点 ${field}`, { targetId: target.id, resource: key, resourceLabel: field, before: from, after: to });
    }
    const result = entry(state.vm.events, data.resultEventRef);
    if (result) {
      if (data.redirected) result.targetId = target.id;
      for (const field of ['dealt', 'absorbed', 'healing', 'shieldAbsorbed', 'shieldBroken', 'noReaction', 'unattributed']) {
        if (event[field] !== undefined) result[field] = event[field];
      }
    }
    if (op === 'damage' && !event.convertedToHeal && !target.invulnerable) {
      host.onTelegraphDamage?.(state, target, { dealt: event.dealt ?? 0, shieldAbsorbed: event.shieldAbsorbed ?? 0, shieldBroken: event.shieldBroken === 1 }, frame);
    }
    if (data.out) {
      const caller = state.vm.stack.find(parent => parent.frameId === frame.callerId);
      if (caller) caller.vars[data.out] = event.dealt ?? event.healing ?? event.change;
    }
    const skipLethal = Boolean(event.convertedToHeal || (op === 'damage' && target.invulnerable));
    const depletion = skipLethal ? [] : Object.values(state.pools).filter(candidate => candidate.kind === 'hp' && candidate.current === 0 &&
      (candidate.id === pool.id && before > 0 || other && candidate.id === other.id && otherBefore > 0) &&
      !state.vm.stack.some(parent => parent.native === 'lethal' && parent.data.poolId === candidate.id));
    if (op === 'damage' && !skipLethal && event.dealt > 0 && alive(target) && hasActiveConcentration(state, target.id)) {
      const dc = Math.min(30, 10 + Math.floor(event.dealt / Math.max(1, target.maxHp) * 20));
      pushFrame(state, { native: 'check', ownerId: source?.id ?? target.id, sourceId: source?.id ?? target.id,
        scope: { target: { type: 'unit', id: target.id } }, concentrationSave: true,
        data: { kind: 'save', stat: ['con', 'spi'], mode: 'any', dc, tags: ['concentration'] } });
    }
    for (const depleted of depletion.reverse()) pushFrame(state, { native: 'lethal', ownerId: target.id, sourceId: data.sourceId,
      data: { poolId: depleted.id, damageType: event.damageType, targetId: target.id,
        direct: event.direct, isSingle: event.isSingle, isArea: event.isArea, bleedOut: data.bleedOut === true,
        rawAmount: event.rawAmount ?? 0, finalAmount: event.finalAmount ?? 0, dealt: event.dealt ?? 0, absorbed: absorbed ?? 0,
        overkill: Math.max(0, (event.finalAmount ?? 0) - (absorbed ?? 0) - before),
        ...(typeof event.intent === 'string' && { intent: event.intent }) } });
    return;
  }
  if (frame.pc === 2) {
    frame.pc++;
    const fireResourceHook = op === 'resource' && !localOwner && !pseudo
      && (!data.mode?.endsWith('_max') || (event.change ?? 0) !== 0);
    const hook = op === 'damage' ? (event.convertedToHeal ? 'after_heal' : 'after_damage')
      : op === 'heal' ? 'after_heal'
      : fireResourceHook ? 'after_resource' : null;
    if (hook) scheduleHooks(state, frame, hook, frame.eventRef, host);
    if (op === 'damage' && !event.convertedToHeal) emitDamageImpulse(state, host, frame, source, target, event);
    return;
  }
  if (frame.sharedDamage) {
    const sharedDamage = frame.sharedDamage;
    delete frame.sharedDamage;
    scheduleCommit(state, frame, sharedDamage);
    return;
  }
  state.vm.stack.pop();
}

export function continueLethal({ state, frame, host }) {
  const { data } = frame;
  const pool = entry(state.pools, data.poolId);
  if (!pool) { state.vm.stack.pop(); return; }
  if (frame.pc === 0) {
    frame.eventRef = newEvent(state, { ...data, actorId: frame.sourceId, killer: frame.sourceId,
      units: pool.contributors.filter(c => c.ownerKind === 'unit').map(c => c.ownerId).sort() });
    frame.pc++;
    scheduleHooks(state, frame, 'on_lethal_p1', frame.eventRef, host);
    return;
  }
  if (frame.pc === 1) {
    frame.pc++;
    if (pool.current <= 0) scheduleHooks(state, frame, 'on_lethal_p2', frame.eventRef, host);
    return;
  }
  if (frame.pc === 2) {
    frame.pc++;
    const event = state.vm.events[frame.eventRef];
    if (pool.current > 0) return;
    if (event.preventDeath) { updatePoolCurrent(state, pool.id, 'set', 1); return; }
    const downed = event.units.map(id => entry(state.units, id)).find(unit => unit && !unit.cluster && state.heroicDowned
      && unit.team === 'blue' && !unit.summoned && !unit.statuses?.downed && !unit.statuses?.wounded
      && !['spar', 'arena', 'suppress'].includes(state.battleType)
      && Object.values(state.units).some(other => other.id !== unit.id && other.team === 'blue' && alive(other) && !other.fled && !other.statuses?.downed));
    if (downed) {
      updatePoolCurrent(state, pool.id, 'set', 1);
      host.grantStatus(state, downed, 'downed', { sourceId: frame.sourceId, remainingTurns: 3 });
      host.grantStatus(state, downed, 'wounded', { sourceId: frame.sourceId, remainingTurns: 100 });
      host.log(state, downed, 'downed', `${downed.name}重伤倒地（3轮内需救援）`, { targetId: downed.id });
      return;
    }
    for (const unitId of event.units) {
      const unit = entry(state.units, unitId);
      if (!unit || unit.pools?.hp !== pool.id) continue;
      const injury = unit.statuses?.downed;
      if (injury) {
        const source = entry(state.units, frame.sourceId);
        const finishingHit = source && source.team !== unit.team && event.direct && event.isSingle !== false && !event.isArea;
        if (!event.bleedOut && !finishingHit && injury.remainingTurns > 1) {
          injury.remainingTurns--;
          updatePoolCurrent(state, pool.id, 'set', 1);
          host.log(state, source, 'downed', `${unit.name}伤势恶化`, { targetId: unit.id, remainingTurns: injury.remainingTurns });
          return;
        }
        removeStatus(state, unit, injury, 'expired', source, host, frame);
      }
      unit.diedAt = { round: state.round, turn: state.turn };
      unit.corpseOf ??= unit.id;
      if (unit.construct) unit.corpseConsumed = true;
      host.log(state, entry(state.units, frame.sourceId), 'defeat', `${unit.name}倒下`, { targetId: unit.id });
    }
    data.victims = event.units.filter(id => entry(state.units, id)?.pools?.hp === pool.id);
    for (const id of data.victims) {
      cleanupSourceBoundEntities(state, id, '来源离场', host, frame);
      host.onTelegraphUnitDefeated?.(state, id, frame);
    }
    scheduleHooks(state, frame, 'on_death', frame.eventRef, host);
    return;
  }
  // One phase at a time: an ally's pending choice must finish before kill credit.
  const index = Math.floor((frame.pc - 3) / 2), deadId = data.victims?.[index];
  if (!deadId) { state.vm.stack.pop(); return; }
  const allyPhase = frame.pc++ % 2 === 1, killerId = frame.sourceId;
  if (allyPhase || (killerId !== deadId && entry(state.units, killerId))) {
    const ref = newEvent(state, { ...state.vm.events[frame.eventRef], targetId: deadId, deadId, killerId });
    scheduleHooks(state, frame, allyPhase ? 'on_ally_death' : 'on_kill', ref, host);
  }
}
