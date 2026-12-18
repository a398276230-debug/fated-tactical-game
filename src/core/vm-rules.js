import { evaluateExpr, validExpr } from './formula.js';
import { rollDie } from './rng.js';
import { newEvent, pushFrame, scheduleHooks } from './tactical-vm.js';
import { validVmOpcode } from './vm-schema.js';
import { resolvePoint } from './vm-select.js';
import { deleteOwnedPools, getPool, syncClusterCount, updatePoolCurrent } from './vm-pools.js';
import { authorityContest, authorityFor, compareAuthority, authorityProse } from './vm-authority.js';
import { PHYSICAL_STATUSES } from '../presets/status-defaults.js';
import { isTierSuppressedControlTemplate } from './vm-immunity.js';
import { resolveStatusApplication } from './status-application.js';
import { isHardControlled, unitSkipped } from './vm-carriers.js';
import { breakConcentration, canPlaceBoundEffect, cleanupOwnerHardControlEntities, effectLifecycle, hasActiveConcentration, switchConcentration } from './vm-lifecycle.js';

const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;
const CHECK_TIERS = ['miss', 'hit', 'crit'];
const ratingFloor = new Map([['miss',0],['失手',0],['hit',1],['擦伤',1],['勉强',1],['有效',1],['crit',2],['平暴击',2],['强暴击',2],['超暴击',2]]);
const bounded = (value, min, max) => Math.min(max, Math.max(min, Math.floor(value)));
const evaluate = (expression, context, fallback) => expression === undefined ? fallback : evaluateExpr(expression, context);
const live = unit => unit?.hp > 0 && !unit.fled;

function operation({ state, frame, op, context, select }, native, selector) {
  const targets = selector === undefined ? [context.target ?? context.self] : select(selector);
  for (const target of targets.reverse()) {
    if (!target || own(state.units, target.id) !== target) continue;
    pushFrame(state, { native, ownerId: frame.ownerId, sourceId: frame.sourceId, ruleId: frame.ruleId,
      carrier: frame.carrier ?? null, attribution: frame.attribution ?? null,
      scope: { ...frame.scope, target: { type: 'unit', id: target.id } },
      ...(frame.noReaction && { noReaction: true }),
      ...(frame.grantedStatusKey && { grantedStatusKey: frame.grantedStatusKey }),
      eventRef: frame.eventRef, localsRef: frame.localsRef ?? frame.frameId,
      callerId: frame.localsRef ?? frame.frameId, branchFrameId: frame.frameId, data: op });
  }
}

function output(state, frame, key, value) {
  if (key === undefined) return;
  const caller = state.vm.stack.find(entry => entry.frameId === frame.callerId);
  if (caller) caller.vars[key] = value;
}

function dice(state, sides) {
  const result = rollDie(state.rng, sides);
  state.rng = result.rng;
  return result.value;
}

export const ruleOps = {
  check(env) { operation(env, 'check'); },
  apply_status(env) {
    if ((env.context.event?.reactive === true || env.frame.reactive === true)
        && (env.context.event?.noReaction === true || env.frame.noReaction === true)) {
      const targets = (env.op.target === undefined ? [env.context.target ?? env.context.self] : env.select(env.op.target))
        .filter(target => target && own(env.state.units, target.id) === target && (target.id === env.frame.ownerId || target.team === env.context.self?.team));
      for (const target of targets.reverse()) {
        pushFrame(env.state, { native: 'apply_status', ownerId: env.frame.ownerId, sourceId: env.frame.sourceId, ruleId: env.frame.ruleId,
          carrier: env.frame.carrier ?? null, attribution: env.frame.attribution ?? null,
          scope: { ...env.frame.scope, target: { type: 'unit', id: target.id } },
          eventRef: env.frame.eventRef, localsRef: env.frame.localsRef ?? env.frame.frameId,
          callerId: env.frame.localsRef ?? env.frame.frameId, branchFrameId: env.frame.frameId, data: env.op });
      }
      return;
    }
    operation(env, 'apply_status', env.op.target);
  },
  remove_status(env) { operation(env, 'remove_status', env.op.target); },
  revive({ state, op, select, context, host }) {
    for (const target of select(op.target)) {
      const hp = getPool(state, target.id, 'hp');
      if (!hp || live(target) || target.fled || target.corpseConsumed || host.flag?.(state, target, 'blockRevive')) continue;
      if (hp.contributors.length !== 1) continue;
      const values = ['hp', 'mp', 'sp'].map(key => {
        const pool = getPool(state, target.id, key);
        const fraction = evaluate(op[`${key}Percent`], { ...context, target }, key === 'hp' ? 1 : 0);
        const flat = key === 'hp' && op.hpFlat !== undefined ? evaluateExpr(op.hpFlat, { ...context, target }) : fraction * pool.max;
        return { pool, flat };
      });
      if (values.some(({ flat }) => !Number.isFinite(flat))) continue;
      for (const { pool, flat } of values) updatePoolCurrent(state, pool.id, 'set', bounded(flat, pool.kind === 'hp' ? 1 : 0, pool.max));
      if (target.cluster) syncClusterCount(state, target, 'reinforce');
      delete target.diedAt;
      if (!state.order.includes(target.id)) state.order.push(target.id);
      host.log(state, context.self, 'revive', `${target.name}复活，恢复至${target.hp}点生命`, { targetId: target.id });
    }
  },
  mutate_event({ state, frame, op, context, host }) {
    const event = own(state.vm.events, frame.eventRef);
    if (!event || !frame.hook || !validVmOpcode(op, { hook: frame.hook, customElements: state.customElements })) throw new Error('事件改写不符合当前拦截钩子');
    for (const [key, expression] of Object.entries(op.patch)) {
      const resolveId = id => {
        if (['self', 'source', 'target', 'attacker'].includes(id)) return context[id]?.id;
        if (id.startsWith('vars.')) {
          const value = own(context.vars, id.slice(5));
          return context.resolveEntity(value, 'unit')?.id ?? (typeof value === 'string' ? value : undefined);
        }
        return own(state.units, id)?.id ?? evaluateExpr(id, context);
      };
      let value;
      if (key === 'redirectTarget' || key === 'shareTo') value = resolveId(expression);
      else if (key === 'replaceTarget') value = { from: resolveId(expression.from), to: resolveId(expression.to) };
      else if (key === 'origin') {
        const point = resolvePoint(expression, context);
        if (point) value = { x: point.x, y: point.y, ...(Number.isFinite(point.z) && { z: point.z }) };
      } else if (typeof expression === 'object' || ['minRating', 'forceOutcome', 'damageType'].includes(key)) value = expression;
      else value = evaluateExpr(expression, context);
      if (value == null || (key === 'replaceTarget' && (!value.from || !value.to))) continue;
      event[key] = value;
      if (frame.hook === 'before_commit' && key === 'finalAmount') event.finalAmountLocked = true;
      if (key === 'cancel' && ['before_action', 'before_target'].includes(frame.hook)) {
        if (value) event.cancelReason = `${context.self.name}拦截了本次结算`;
        else delete event.cancelReason;
      }
      if (frame.hook === 'before_commit' && key === 'damageType' && event.commitKind === 'damage'
        && !Object.hasOwn(op.patch, 'finalAmount') && typeof host.prepareDamage === 'function') {
        const target = state.units?.[event.targetId];
        const source = state.units?.[event.actorId];
        if (source && target) event.finalAmount = host.prepareDamage(state, source, target, { ...frame.data, damageType: value });
      }
      if (frame.hook === 'before_status' && key === 'cancel') {
        if (!value) { delete event.immunityCarrier; delete event.immunityOwnerId; }
        else {
          const carrier = frame.carrier ?? { type: 'unit', id: frame.ownerId };
          if (!event.immunityCarrier || compareAuthority(authorityFor(state, carrier, frame.ownerId),
            authorityFor(state, event.immunityCarrier, event.immunityOwnerId)) > 0) {
            event.immunityCarrier = carrier;
            event.immunityOwnerId = frame.ownerId;
          }
        }
      }
      if (key === 'redirectTarget') host.log(state, context.self, 'redirect', `${context.self.name}重定向了目标`, { targetId: value });
      else if (key === 'cancel' && value) host.log(state, context.self, 'intercept', `${context.self.name}拦截了本次结算`, { targetId: event.targetId });
    }
  },
};

export function continueEnvironmentalSave({ state, frame, host }) {
  const { targetId, statusId, stat, label, cell, resumeFrameId } = frame.data;
  const target = own(state.units, targetId);
  const child = { ownerId: frame.ownerId, sourceId: frame.sourceId, ruleId: frame.ruleId,
    carrier: frame.carrier, attribution: frame.attribution, scope: frame.scope, callerId: frame.frameId };
  if (frame.pc === 0 && stat && live(target)) {
    frame.pc = 1;
    pushFrame(state, { ...child, native: 'check', halfAttribute: true, checkLabel: label,
      data: { kind: 'save', stat, dc: 12, statusId, out: 'saved' } });
    return;
  }
  if (frame.pc < 2 && (!stat || frame.vars.saved === false) && live(target)) {
    frame.pc = 2;
    pushFrame(state, { ...child, native: 'apply_status', statusSourceId: frame.sourceId, applicationResult: 'applied',
      data: { statusId, turns: frame.data.turns ?? 1 } });
    return;
  }
  const slipped = frame.vars.applied === true;
  const resume = resumeFrameId && state.vm.stack.find(entry => entry.frameId === resumeFrameId);
  if (resume) resume.mediumResult = slipped;
  if (cell && slipped) host.log(state, target, 'terrain', `${target.name}在冰面滑倒`, { targetId, ...cell });
  state.vm.stack.pop();
}

export function continueCheck({ state, frame, host, context }) {
  const { data: op } = frame;
  if (frame.concentrationSave && (!context.self || !live(context.target))) { state.vm.stack.pop(); return; }
  if (frame.pc === 0) {
    const dc = evaluate(op.dc, context, op.kind === 'chance' ? undefined : 10);
    if (op.kind === 'chance' && !Number.isFinite(dc)) host.log(state, context.self, 'warning', '概率判定缺少有效 dc，忽略该检定');
    if (!Number.isFinite(dc)) { state.vm.stack.pop(); return; }
    frame.eventRef = newEvent(state, { checkKind: op.kind,
      actorId: frame.halfAttribute ? frame.sourceId : context.self.id, targetId: context.target.id,
      dc, baseDC: dc, stat: Array.isArray(op.stat) ? (op.stat[0] ?? null) : (op.stat ?? null), statusId: op.statusId ?? null,
      tags: op.tags ?? (frame.halfAttribute ? host.statusTemplate(state, op.statusId)?.tags : null) ?? [] });
    frame.pc++;
    scheduleHooks(state, frame, 'before_check', frame.eventRef, host);
    return;
  }
  const event = state.vm.events[frame.eventRef];
  if (frame.pc === 1) {
    const stats = [op.stat ?? null].flat();
    event.stat = stats[0] ?? null;
    const outcomes = frame.naturalOutcomes ??= [];
    if (frame.pendingNatural) {
      const replacement = event.replaceNaturalRoll;
      outcomes.push({ ...frame.pendingNatural, roll: Number.isFinite(replacement) ? bounded(replacement, 1, 20) : event.naturalRoll });
      delete frame.pendingNatural;
      delete event.replaceNaturalRoll;
    }
    if (outcomes.length === stats.length) { frame.pc++; return; }
    const key = stats[outcomes.length];
    const sides = op.kind === 'chance' ? 100 : 20;
    const rollWith = delta => {
      const first = dice(state, sides);
      return delta > 0 ? Math.max(first, dice(state, sides)) : delta < 0 ? Math.min(first, dice(state, sides)) : first;
    };
    const subject = op.kind === 'save' ? context.target : context.self;
    const checkEvent = { ...event, stat: key ?? null };
    const defenderEvent = { ...event, stat: op.defenderStat ?? key ?? null };
    event.stat = key ?? null;
    const roll = rollWith((event.advantageDelta ?? 0) + (sides === 20 ? host.advantage?.(state, subject, checkEvent) ?? 0 : 0));
    const defenderRoll = op.kind === 'contest' ? rollWith(host.advantage?.(state, context.target, defenderEvent) ?? 0) : null;
    event.naturalRoll = roll;
    if (op.rawNatural || sides !== 20) outcomes.push({ key, roll, defenderRoll });
    else {
      frame.pendingNatural = { key, defenderRoll };
      scheduleHooks(state, frame, 'after_natural_roll', frame.eventRef, host);
    }
    return;
  }
  if (frame.pc === 2) {
    frame.pc++;
    const kind = op.kind;
    const subject = kind === 'save' ? context.target : context.self;
    const stat = (unit, key) => host.stat?.(state, unit, key) ?? unit.stats?.[key] ?? 0;
    const stats = [op.stat ?? null].flat();
    const outcomes = frame.naturalOutcomes.map(({ key, roll, defenderRoll }) => {
      const checkEvent = { ...event, stat: key ?? null };
      const defenderStat = op.defenderStat ?? key;
      const defenderEvent = { ...event, stat: defenderStat ?? null };
      const checkBonus = host.checkBonus?.(state, subject, checkEvent) ?? 0;
      const attribute = key ? stat(subject, key) : 0;
      const caster = frame.halfAttribute ? own(state.units, frame.sourceId) : context.self;
      const hostileSave = kind === 'save' && state.ruleset === 'protocol'
        && Boolean(caster && subject && caster.id !== subject.id && caster.team && subject.team && caster.team !== subject.team);
      const casterAuth = hostileSave ? authorityFor(state, frame.carrier, caster?.id ?? frame.ownerId) : null;
      const effTier = hostileSave ? (context.effectiveTier ?? caster?.tier ?? 1) : 0;
      const deltaT = hostileSave && casterAuth.authorityRank < 8 ? Math.max(0, (subject.tier ?? 1) - effTier) : 0;
      const crossTierSaveBonus = deltaT > 0 ? deltaT * 4 : 0;
      const total = roll + (frame.halfAttribute ? Math.floor(attribute / 2) : attribute) + checkBonus + crossTierSaveBonus + (event.bonusDelta ?? 0);
      const difficulty = kind === 'contest' ? defenderRoll + stat(context.target, defenderStat)
        + (host.checkBonus?.(state, context.target, defenderEvent) ?? 0) + (host.resistBonus?.(state, context.target, defenderEvent) ?? 0)
        - (host.dcBonus?.(state, context.self, checkEvent) ?? 0)
        : event.dc + (event.dcDelta ?? 0) + (event.actorId ? host.dcBonus?.(state, context.self, checkEvent) ?? 0 : 0);
      const passed = kind === 'chance' ? roll <= difficulty : total >= difficulty;
      return { roll, total, difficulty, passed, ...(crossTierSaveBonus > 0 && { crossTierSaveBonus }) };
    });
    const { roll, total } = outcomes[0];
    const forcedFailure = ['fail', 'miss'].includes(event.forceOutcome);
    let passed = ['pass', 'hit', 'crit'].includes(event.forceOutcome) ? true : forcedFailure ? false
      : op.mode === 'any' ? outcomes.some(outcome => outcome.passed) : outcomes.every(outcome => outcome.passed);
    const dc = outcomes[0].difficulty;
    let idx = event.forceOutcome === 'crit' ? 2 : Number(passed);
    const naturalFailure = kind !== 'chance' && !passed && !event.forceOutcome && outcomes.every(o => o.roll === 1);
    if (!forcedFailure && !naturalFailure) idx = bounded(idx + (Number.isFinite(event.ratingDelta) ? Math.trunc(event.ratingDelta) : 0), 0, 2);
    if (!forcedFailure) idx = Math.max(idx, ratingFloor.get(event.minRating) ?? 0);
    passed = idx >= 1;
    Object.assign(event, { stat: stats[0] ?? null, roll, total, dc, finalDC: dc, passed, rating: CHECK_TIERS[idx] });
    const verdict = passed ? '成功' : '失败';
    const label = { save: '豁免', chance: '概率判定', d20: '检定', contest: '对抗检定', attack: '攻击检定' }[kind];
    const text = `${subject.name}${frame.checkLabel ?? ''}${label}${verdict}（${outcomes.map(outcome => kind === 'chance'
      ? `d100 掷出 ${outcome.roll}，阈值 ${outcome.difficulty}`
      : `d20 掷出 ${outcome.roll}，合计 ${outcome.total} 对 ${outcome.difficulty}`).join('；')}）`;
    const targetId = context.target.id;
    if (kind === 'save') {
      const checks = outcomes.map((outcome, index) => ({
        saveStat: stats[index], saveRoll: outcome.roll, saveBonus: outcome.total - outcome.roll,
        ...(outcome.crossTierSaveBonus > 0 && { crossTierSaveBonus: outcome.crossTierSaveBonus }),
        saveTotal: outcome.total, saveDC: outcome.difficulty, saved: outcome.passed,
      }));
      const detail = checks.length > 1 ? { checks, mode: op.mode ?? 'all' } : checks[0];
      host.log(state, subject, 'save', text, { targetId, ...detail, saved: passed,
        ...(frame.checkLabel && { sourceName: frame.checkLabel, statusId: op.statusId }) });
    } else {
      host.log(state, subject, 'vm_check', text, { targetId, kind, outcomes, success: passed });
    }
    scheduleHooks(state, frame, 'after_check', frame.eventRef, host);
    return;
  }
  output(state, frame, op.out, event.passed);
  const program = event.passed ? op.onPass : op.onFail;
  state.vm.stack.pop();
  if (frame.concentrationSave && !event.passed) {
    breakConcentration(state, context.target.id, '受创豁免失败，专注中断', host, frame);
  }
  if (program?.length) {
    const parent = state.vm.stack.find(entry => entry.frameId === frame.branchFrameId);
    pushFrame(state, { kind: parent.kind === 'loop' ? 'action' : parent.kind, hook: parent.hook ?? null, carrier: parent.carrier ?? null,
      ownerId: parent.ownerId, sourceId: parent.sourceId, ruleId: parent.ruleId, eventRef: parent.eventRef,
      scope: parent.scope ?? null, localsRef: frame.callerId,
      ...(parent.noReaction && { noReaction: true }),
      ...(parent.grantedStatusKey && { grantedStatusKey: parent.grantedStatusKey }),
      ...(parent.sourceSkillId && { sourceSkillId: parent.sourceSkillId }), program });
  }
}

export function continueApplyStatus({ state, frame, host, context, options }) {
  const { data: op } = frame;
  const target = context.target;
  const template = host.statusTemplate?.(state, op.statusId);
  if (!target || !template) { state.vm.stack.pop(); return; }
  if (frame.pc === 0) {
    const actorId = Object.hasOwn(frame, 'statusSourceId') ? frame.statusSourceId : context.self?.id ?? null;
    const invulnPhysical = Boolean(target.invulnerable && Object.hasOwn(PHYSICAL_STATUSES, op.statusId));
    const actorUnit = actorId ? own(state.units, actorId) : null;
    const hostileApply = Boolean(actorUnit && target && actorUnit.id !== target.id && actorUnit.team && target.team && actorUnit.team !== target.team);
    const attackerAuth = state.ruleset === 'protocol' && hostileApply ? authorityFor(state, frame.carrier, actorId ?? frame.ownerId) : null;
    const effTier = context.effectiveTier ?? actorUnit?.tier ?? 1;
    const deltaT = attackerAuth && attackerAuth.authorityRank < 8 ? (target.tier ?? 1) - effTier : 0;
    const tierSuppressed = Boolean(deltaT >= 2 && isTierSuppressedControlTemplate(template));
    frame.awaitEvent = newEvent(state, { actorId,
      targetId: target.id, statusId: op.statusId, redirected: Boolean(frame.redirected),
      ...(invulnPhysical || tierSuppressed ? { cancel: true, immunityOwnerId: target.id } : {}),
      ...(tierSuppressed ? { tierSuppressed: true } : {}),
      tags: template.tags ?? [], category: template.category ?? 'special', tier: template.tier ?? 1 });
    frame.pc++;
    scheduleHooks(state, frame, 'before_status', frame.awaitEvent, host);
    return;
  }
  if (frame.pc === 1) {
    frame.pc++;
    const event = state.vm.events[frame.awaitEvent];
    const invulnPhysical = Boolean(target.invulnerable && Object.hasOwn(PHYSICAL_STATUSES, op.statusId));
    if (invulnPhysical) event.cancel = true;
    if (event.cancel && !invulnPhysical && op.ignoreImmunity === true) {
      const attacker = authorityFor(state, frame.carrier, context.self?.id);
      const defenderRef = event.immunityCarrier ?? { type: 'unit', id: target.id };
      const defender = authorityFor(state, defenderRef, event.immunityOwnerId ?? target.id);
      const contest = authorityContest(state, { ...attacker, unitId: context.self?.id }, { ...defender, unitId: target.id }, {
        preview: options,
        checkBonus: (unit, side) => host.checkBonus?.(state, unit, { checkKind: 'authority', targetId: side === 'attacker' ? target.id : context.self?.id }) ?? 0,
      });
      event.authorityContest = contest;
      if (contest.conditional) { state.vm.stack.pop(); return; }
      host.log(state, context.self, 'authority', `${target.name}的状态免疫${contest.result > 0 ? '被穿透' : '生效'}${authorityProse(contest)}`, { targetId: target.id, contest });
      if (contest.result > 0) event.cancel = false;
    }
    if (!frame.redirected && !event.cancel && event.redirectTarget && event.redirectTarget !== target.id) {
      const newTarget = own(state.units, event.redirectTarget);
      if (live(newTarget)) {
        state.vm.stack.pop();
        pushFrame(state, {
          native: 'apply_status',
          ownerId: frame.ownerId,
          sourceId: frame.sourceId,
          ruleId: frame.ruleId,
          carrier: frame.carrier ?? null,
          attribution: frame.attribution ?? null,
          ...(Object.hasOwn(frame, 'statusSourceId') && { statusSourceId: frame.statusSourceId }),
          ...(frame.applicationResult !== undefined && { applicationResult: frame.applicationResult }),
          ...(frame.sourceSkillId && { sourceSkillId: frame.sourceSkillId }),
          scope: { ...frame.scope, target: { type: 'unit', id: newTarget.id } },
          eventRef: frame.eventRef,
          localsRef: frame.localsRef,
          callerId: frame.callerId,
          branchFrameId: frame.branchFrameId,
          redirected: true,
          data: op,
        });
        return;
      }
    }
    if (event.cancel) {
      host.log(state, target, 'status_immune', `${target.name}免疫了${template.name}`, { targetId: target.id, statusId: op.statusId, ...(event.authorityContest ? { contest: event.authorityContest } : {}) });
      scheduleHooks(state, frame, 'on_status_immunized', frame.awaitEvent, host);
      return;
    }
    if (!live(target)) return;
    const evaluatedVars = Object.fromEntries(Object.entries(op.vars ?? {}).map(([key, value]) => [key, typeof value === 'string' && !validExpr(value) ? value : evaluateExpr(value, context)]).filter(([, value]) => value !== null));
    const lifecycle = effectLifecycle(state, frame, context.event, op, template);
    const sourceId = Object.hasOwn(frame, 'statusSourceId') ? frame.statusSourceId
      : lifecycle.bindToSource || lifecycle.concentration ? frame.ownerId : context.self?.id;
    const activeSkill = context.event?.skillId ? own(state.skills, context.event.skillId) : null;
    const inAreaLoop = state.vm.stack.some(entry => entry.kind === 'loop' && (
      (entry.select?.area?.shape && entry.select.area.shape !== 'single')
      || (entry.select?.from === 'action_targets' && activeSkill && (activeSkill.shape ?? 'single') !== 'single')
    ));
    const isAreaStatus = Boolean(context.event?.isArea === true
      || frame.carrier?.type === 'zone'
      || (activeSkill && (activeSkill.shape ?? 'single') !== 'single')
      || inAreaLoop);
    const result = resolveStatusApplication(state, target, op.statusId, {
      ...op, ...lifecycle, vars: evaluatedVars, contextVars: context.vars, sourceId: sourceId ?? null, sourceCarrier: frame.carrier ?? null,
      effectiveTier: context.effectiveTier,
      ...(target.cluster && { isArea: isAreaStatus }),
    }, { strict: false });
    if (!result || !canPlaceBoundEffect(state, result.nextStatus)) return;
    if (result.replacePrevious) removeStatus(state, target, result.previous, 'replaced', context.self, host, frame);
    frame.appliedStatus = result.nextStatus;
    frame.appliedStatusKey = result.slotKey;
    frame.previousStatusKey = result.previousKey;
    return;
  }
  if (frame.pc === 2 && frame.appliedStatus) {
    if (!live(target) || !canPlaceBoundEffect(state, frame.appliedStatus)) { state.vm.stack.pop(); return; }
    if (frame.appliedStatus.concentration && !frame.switchedConcentration) {
      frame.switchedConcentration = true;
      switchConcentration(state, frame.appliedStatus, host, frame);
      return;
    }
    frame.pc++;
    const status = frame.appliedStatus;
    const slotKey = frame.appliedStatusKey ?? op.statusId;
    const displaced = own(target.statuses, slotKey);
    if (frame.previousStatusKey && frame.previousStatusKey !== slotKey) delete target.statuses[frame.previousStatusKey];
    if (displaced?.pools) status.pools = displaced.pools;
    else delete status.pools;
    target.statuses[slotKey] = status;
    output(state, frame, frame.applicationResult, true);
    host.log(state, context.self, 'status', `${target.name}获得${status.name}（${status.stacks}层）`, host.statusLogDetail(target, status));
    const nowSkipped = unitSkipped(state, target);
    if (isHardControlled(state, target)) {
      cleanupOwnerHardControlEntities(state, target.id, '主控受强控消散', host, frame);
      host.onTelegraphHardControl?.(state, target, frame);
    }
    if (hasActiveConcentration(state, target.id) && nowSkipped) {
      frame.notifyAfterConcentrationBreak = true;
      breakConcentration(state, target.id, '陷入失能，专注中断', host, frame);
    } else scheduleHooks(state, frame, 'after_status_applied', frame.awaitEvent, host);
    return;
  }
  if (frame.notifyAfterConcentrationBreak) {
    delete frame.notifyAfterConcentrationBreak;
    scheduleHooks(state, frame, 'after_status_applied', frame.awaitEvent, host);
    return;
  }
  state.vm.stack.pop();
}

export function removeStatus(state, target, status, reason, actor, host, parent, detail = {}) {
  const statusId = status.id;
  const slotKey = Object.keys(target.statuses ?? {}).find(key => target.statuses[key] === status);
  if (slotKey == null) return false;
  const eventRef = newEvent(state, { actorId: actor?.id ?? null, targetId: target.id, statusId,
    reason, removeReason: reason, removedStatus: status });
  delete target.statuses[slotKey];
  deleteOwnedPools(state, status);
  const text = reason === 'expired' ? `${target.name}的${status.name}结束` : `${target.name}失去${status.name}`;
  host.log(state, actor, reason === 'expired' ? 'expire' : 'cleanse', text,
    { targetId: target.id, statusId, reason, ...detail });
  scheduleHooks(state, parent, 'after_status_removed', eventRef, host);
  return true;
}

export function continueRemoveStatus({ state, frame, host, context, options }) {
  const { data: op } = frame;
  const target = context.target;
  if (!target) { state.vm.stack.pop(); return; }
  frame.statusKeys ??= Object.keys(target.statuses).sort();
  if (frame.pc >= frame.statusKeys.length) {
    output(state, frame, op.outCount, frame.removed ?? 0);
    state.vm.stack.pop();
    return;
  }
  const statusId = frame.statusKeys[frame.pc++];
  const status = own(target.statuses, statusId);
  if (!status || evaluateExpr(op.where, { ...context, status }) !== true) return;
  const requestedStacks = op.stacks === undefined ? null : Math.max(1, Math.floor(Number(evaluateExpr(op.stacks, { ...context, status }))));
  const protectedStatus = status.durationType === 'persistent' || status.flags?.includes('undispellable') || status.originClass === 'mechanism';
  if (protectedStatus && op.force !== true) return;
  const releaseOwnStatus = context.self?.id === target.id && (status.sourceId ?? target.id) === target.id;
  const releaseGrantedStatus = Boolean(frame.grantedStatusKey && frame.carrier?.type === 'status'
    && frame.carrier.ownerId === target.id && (frame.grantedStatusKey === statusId || frame.carrier.id === statusId));
  let authorityContestDetail;
  if (protectedStatus && !releaseOwnStatus && !releaseGrantedStatus) {
    const attacker = authorityFor(state, frame.carrier, context.self?.id);
    const defender = Number.isFinite(status.authorityRank) && Number.isFinite(status.sourceTier)
      ? { authorityRank: status.authorityRank, unitTier: status.sourceTier }
      : authorityFor(state, status.sourceCarrier ?? { type: 'unit', id: status.sourceId ?? target.id }, status.sourceId ?? target.id);
    authorityContestDetail = authorityContest(state, { ...attacker, unitId: context.self?.id }, { ...defender, unitId: target.id }, {
      preview: options,
      checkBonus: (unit, side) => host.checkBonus?.(state, unit, { checkKind: 'authority', targetId: side === 'attacker' ? target.id : context.self?.id }) ?? 0,
    });
    if (authorityContestDetail.conditional) return;
    host.log(state, context.self, 'authority', `${status.name}${authorityContestDetail.result > 0 ? '被强制移除' : '抵抗了强制移除'}${authorityProse(authorityContestDetail)}`, { targetId: target.id, contest: authorityContestDetail });
    if (authorityContestDetail.result <= 0) return;
  }
  if (requestedStacks != null && status.category !== 'shield' && Number(status.stacks) > requestedStacks) {
    status.stacks -= requestedStacks;
    host.log(state, context.self, 'status_patch', `${target.name}的${status.name}减少${requestedStacks}层`, { targetId: target.id, statusId: status.id, stacksRemoved: requestedStacks });
    return;
  }
  if (removeStatus(state, target, status, op.reason ?? 'dispelled', context.self, host, frame,
    authorityContestDetail ? { contest: authorityContestDetail, ...(requestedStacks == null ? {} : { stacksRemoved: Number(status.stacks) }) } : requestedStacks == null ? {} : { stacksRemoved: Number(status.stacks) })) frame.removed = (frame.removed ?? 0) + 1;
}
