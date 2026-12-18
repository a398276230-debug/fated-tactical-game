import { evaluateExpr } from './formula.js';
import { getStatusTemplate, PHYSICAL_STATUSES } from '../presets/status-defaults.js';
import { resolveEffectiveTier } from './combat_protocol.js';
import { authorityFor } from './vm-authority.js';
import { ruleAvailability } from './vm-rule-limits.js';
const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;

function carrierEntity(state, carrier) {
  if (!carrier) return undefined;
  if (carrier.type === 'status') return own(own(state.units, carrier.ownerId)?.statuses, carrier.id);
  if (carrier.type === 'skill') return own(state.skills, carrier.id);
  if (carrier.type === 'item') {
    const item = own(state.items, carrier.id);
    const template = own(state.equipment, item?.templateId);
    return { ...template, ...item, vars: { ...template?.vars, ...item?.vars } };
  }
  if (carrier.type === 'zone') return own(state.zones, carrier.id);
  if (carrier.type === 'unit') return own(state.units, carrier.id);
}

function ruleContext(state, entry, event, carrierScope) {
  const entity = carrierEntity(state, entry.carrier);
  const row = { entity: entity ?? {}, carrier: entry.carrier ?? { type: 'unit', id: entry.ownerId }, nativeOwnerId: entry.ownerId };
  return carrierScope(state, row, entry.ownerId, event, {
    // Immunity checks are deliberately non-recursive. A before_status rule may
    // ask about the candidate status, but cannot trigger another immunity walk.
    isImmune: () => null,
  });
}

function cancelProgram(program, context) {
  for (const op of program ?? []) {
    if (op.op === 'if') {
      const condition = evaluateExpr(op.cond, context);
      if (typeof condition !== 'boolean') return false;
      if (!cancelProgram(condition ? op.then : op.else, context)) return false;
    } else if (op.op === 'mutate_event' && Object.keys(op.patch).every(key => key === 'cancel')) {
      const cancel = evaluateExpr(op.patch.cancel, context);
      if (typeof cancel !== 'boolean') return false;
      context.event.cancel = cancel;
    } else return false; // Do not speculate past asks, rolls or side effects.
  }
  return true;
}

/**
 * Read-only status immunity query for formula is_immune(). It evaluates only
 * existing before_status cancellation rules for the proposed status. The
 * event exposes the real source/target/status context, while the evaluator
 * never advances the VM or invokes rule counters, RNG, asks, commits, or
 * nested immunity queries. Unsupported/non-deterministic programs simply do
 * not prove immunity.
 */
const REFLECTION_TAGS = new Set(['reflection', 'reflect', 'attack_reflect', '反射', '攻击反射']);

export function hasReflectionTag(entity) {
  return Boolean(entity?.tags?.some(tag => REFLECTION_TAGS.has(tag)));
}

export function isUnconditionalForbidMod(mod) {
  return Boolean(mod && mod.forbidAction === true && mod.when === undefined
    && mod.damageType === undefined && mod.checkKind === undefined && mod.statusId === undefined && mod.pool === undefined);
}

export function isTierSuppressedControlTemplate(template) {
  if (hasReflectionTag(template)) return true;
  if (!template?.mods?.length) return false;
  const locks = new Set(template.mods.flatMap(m => m.locks ?? []));
  if (locks.has('attack') && locks.has('action') && locks.has('move')) return true;
  if (locks.has('action') || locks.has('cast')) return true;
  if (template.mods.some(m => Boolean(m.controlPolicy?.mindControl))) return true;
  if (template.mods.some(isUnconditionalForbidMod)) return true;
  return false;
}

export function isStatusImmune(state, target, statusId, source = null, dependencies = {}) {
  if (!target?.id || typeof statusId !== 'string') return null;
  if (target.invulnerable && Object.hasOwn(PHYSICAL_STATUSES, statusId)) return true;
  const template = getStatusTemplate(state, statusId);
  if (state?.ruleset === 'protocol' && source?.id && source.id !== target.id && source.team && target.team && source.team !== target.team) {
    const auth = authorityFor(state, null, source.id);
    const effTier = resolveEffectiveTier('unit', null, source.tier);
    if (auth.authorityRank < 8 && (target.tier ?? 1) - effTier >= 2 && isTierSuppressedControlTemplate(template)) return true;
  }
  const event = {
    actorId: source?.id ?? null,
    sourceId: source?.id ?? null,
    targetId: target.id,
    statusId,
    tags: getStatusTemplate(state, statusId)?.tags ?? [],
  };
  const { collectRules, carrierScope } = dependencies;
  if (typeof collectRules !== 'function' || typeof carrierScope !== 'function') return null;
  const entries = collectRules(state, 'before_status', event, { isImmune: () => null });
  for (const entry of entries) {
    const { usesLeft, cooldownRemaining } = ruleAvailability(state, entry.rule, entry.useKey);
    if (!usesLeft || cooldownRemaining) continue;
    const context = ruleContext(state, entry, event, carrierScope);
    if (entry.rule.filter !== undefined && evaluateExpr(entry.rule.filter, context) !== true) continue;
    if (cancelProgram(entry.rule.program, context)) {
      event.cancel = context.event.cancel;
      if (event.cancel === true) {
        event.immunityCarrier = entry.carrier ?? { type: 'unit', id: entry.ownerId };
        event.immunityOwnerId = entry.ownerId;
      }
    } else event.cancel = undefined;
  }
  return event.cancel === true;
}
