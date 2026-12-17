import { weaponInfo, actionSkill, currentUnit, equippedActiveSkills, getStatusTemplate, grantedActionsForUnit, isPassiveSkill, preview, reachable, shieldTotal, visibleUnit, resolveTauntState, switchableWeapons } from './combat.js';
import { aggregateModifiers, unitSkipped } from './vm-carriers.js';
import { zoneContains } from './vm-select.js';
import { isMedium } from './element-media.js';
import { atBattleEdge, coverBetween, distance3D, elevation, facingToward, hasLOS } from './spatial.js';

const END = Object.freeze({ type: 'end' });
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const healthGap = unit => unit.maxHp - unit.hp;
const samePosition = (a, b) => a.x === b.x && a.y === b.y;
const hasSlot = (unit, slot) => (unit.used?.[slot] ?? 0) < (unit.turnQuota?.[slot] ?? 1);

function targetingPolicy(state, actor) {
  const { controlPolicy, forbiddenTargetIds, charmTeam } = aggregateModifiers(state, actor.id);
  const allyTeam = controlPolicy.mindControl === 'charm' ? charmTeam : actor.team;
  const indiscriminate = controlPolicy.mindControl !== 'charm' && (controlPolicy.mindControl === 'berserk' || controlPolicy.allowFriendlyTarget);
  const isAlly = unit => unit.id === actor.id || unit.team === allyTeam;
  const isEnemy = unit => unit && unit.id !== actor.id && (indiscriminate || !isAlly(unit)) && !forbiddenTargetIds.has(unit.id);
  return { isAlly, isEnemy };
}

function surfaceTactics(state, plan, isEnemy, protocol = false) {
  const damageByUnit = new Map();
  for (const { id, expectedDamage } of plan.surfaceImpact?.secondaryTargets ?? []) {
    if (expectedDamage > 0 && state.units[id]?.hp > 0 && !state.units[id].fled) {
      damageByUnit.set(id, (damageByUnit.get(id) ?? 0) + expectedDamage);
    }
  }
  let score = 0;
  for (const [id, damage] of damageByUnit) {
    const target = state.units[id];
    const value = Math.min(target.hp, damage) * (protocol ? 20 / target.maxHp : 1);
    const friendlyPenalty = damage >= target.hp ? 10 : 4;
    score += isEnemy(target)
      ? value + (damage >= target.hp ? 6 : 0)
      : -friendlyPenalty * value;
  }
  return score;
}

export function tactics(state, actor, action, plan, { isEnemy } = targetingPolicy(state, actor)) {
  if (!plan?.ok) return -Infinity;
  if (action.type === 'interact' && plan.kind === 'altar') return 4 + Math.min(8, healthGap(actor)) * .95 + Math.min(5, actor.maxMp - actor.mp) * .55;
  let score = 0;
  for (const profile of plan.targets ?? []) {
    if (profile.kind === 'cover') {
      // Break a path only when no better attack or approach exists.
      const cover = state.covers[profile.id];
      score += 0.5 + Math.min(cover.hp, profile.expectedDamage) * .12;
      continue;
    }
    const target = state.units[profile.recipientId ?? profile.id];
    if (!target) continue;
    const enemy = isEnemy(target);
    const sign = enemy ? 1 : (target === actor ? -1.5 : -1.15);
    const damage = profile.expectedDamage ?? 0;
    const kill = profile.damageMax >= target.hp ? Math.min(profile.hitChance ?? 1, damage / target.hp) : 0;
    const locks = aggregateModifiers(state, target.id).locks;
    const controlled = unitSkipped(state, target) || Object.values(locks).some(Boolean);
    const statusValue = (controlled ? (enemy ? 8 : -8) : 0)
      + Object.values(target.statuses ?? {}).filter(status => status.durationType === 'battle_turns').length;
    score += sign * (Math.min(target.hp, damage) + kill * 6 + statusValue);
    if (profile.heal) {
      const healing = (profile.heal[0] + profile.heal[1]) / 2;
      score -= sign * (Math.min(healthGap(target), healing) * .9 + (profile.healingShield?.[0] ?? 0) * (shieldTotal(target) ? .14 : .34));
    }
  }
  for (const { id, heal, shieldGain } of plan.support ?? []) {
    const target = state.units[id];
    if (!target) continue;
    const sign = isEnemy(target) ? -1 : 1;
    score += sign * (heal * .9 + Math.min(shieldGain, target.maxHp) * .5);
  }
  const skill = action.type === 'skill' ? actionSkill(state, actor, action.skillId) : null;
  const programs = (skill?.rules ?? []).filter(rule => rule.enabled !== false && ['active', 'after_hit'].includes(rule.hook))
    .flatMap(rule => rule.program).filter(op => op.enabled !== false);
  for (const op of programs) {
    const targetAtAction = Number.isFinite(action.x) && Number.isFinite(action.y)
      ? Object.values(state.units).find(unit => unit.x === action.x && unit.y === action.y) : null;
    const targets = op.target === 'self' ? [actor]
      : (plan.targets ?? []).map(profile => state.units[profile.recipientId ?? profile.id]).filter(Boolean);
    if (!targets.length && targetAtAction) targets.push(targetAtAction);
    if (op.op === 'spawn') score += op.entityKind === 'unit' ? 4 : 2;
    for (const target of targets) {
      const enemy = isEnemy(target);
      const status = getStatusTemplate(state, op.statusId);
      const control = op.op === 'apply_status' && status?.category === 'control';
      const profile = (plan.targets ?? []).find(row => (row.recipientId ?? row.id) === target.id);
      if (control && profile?.expectedDamage > 0 && !target.statuses[op.statusId]) {
        score += enemy ? 7 + (hasSlot(target, 'attack') ? 0 : 2) : -7;
      }
      if (op.op === 'remove_status' && Object.values(target.statuses ?? {}).some(value => ['debuff', 'control', 'dot'].includes(value.category))) score += enemy ? -4 : 8;
    }
  }
  if (programs.some(op => op.op === 'spawn' && ['zone', 'terrain', 'cover'].includes(op.entityKind))) {
    score += Object.values(state.units).some(unit => isEnemy(unit) && unit.hp > 0 && !unit.fled) ? 2 : 0;
  }
  score += surfaceTactics(state, plan, isEnemy);
  return score / (plan.ap === 2 ? 1.35 : 1) - plan.mp * .35 - plan.sp * .25;
}

function protocolTactics(state, actor, plan, { isEnemy }) {
  const impact = plan.ruleImpact;
  const nativeRecipients = new Set();
  let score = 0;
  for (const profile of plan.targets ?? []) {
    if (profile.kind === 'cover') {
      const cover = state.covers[profile.id];
      if (cover) score += Math.min(2, 2 * (profile.expectedDamage ?? 0) / cover.hp);
      continue;
    }
    const target = state.units[profile.recipientId ?? profile.id];
    if (!target) continue;
    nativeRecipients.add(target.id);
    const enemy = isEnemy(target);
    const hit = profile.hitChance ?? 1;
    const damage = Math.min(target.hp * hit, profile.expectedDamage ?? 0) * (profile.downed ? .35 : 1);
    const defeat = (profile.damageMin ?? 0) >= target.hp
      && !profile.preserveLife && !profile.downed && !profile.lethalPrevented ? hit : 0;
    const shieldDamage = Math.min(target.maxHp, profile.expectedShieldDamage ?? 0);
    const impactValue = 20 * damage / target.maxHp + 14 * shieldDamage / target.maxHp + 6 * defeat;
    score += enemy ? impactValue : -5 * impactValue;
    if (!impact && profile.heal) {
      const healing = Math.min(healthGap(target), (profile.heal[0] + profile.heal[1]) / 2);
      score += (enemy ? -1 : 1) * 28 * healing / target.maxHp;
    }
  }
  const confidence = impact?.conditional ? .8 : 1;
  for (const effect of impact?.units ?? []) {
    const target = state.units[effect.id];
    const direction = isEnemy(target) ? -1 : 1;
    const hp = effect.hp + (target === actor ? plan.hp ?? 0 : 0)
      + (nativeRecipients.has(effect.id) ? effect.strikeDamage : 0);
    const adjustedHp = effect.downed ? hp * .35 : hp;
    const survived = target.hp + effect.hp > 0;
    const statusValue = 3 * (effect.cleared - effect.control) + 3.2 * (effect.buff + effect.hot) - 3.2 * (effect.debuff + effect.dot);
    const defeatValue = effect.preserveLife || effect.downed || effect.lethalPrevented ? 0 : (target.hp > 0 && hp <= -target.hp ? 6 : 0);
    score += confidence * direction * ((adjustedHp > 0 ? 28 : 20) * adjustedHp / target.maxHp + 8 * effect.shield / target.maxHp
      + (survived ? statusValue : 0) - defeatValue);
  }
  if (impact?.summons) {
    const defeated = new Set(impact.units.filter(effect => state.units[effect.id].hp + effect.hp <= 0).map(effect => effect.id));
    const remainingEnemy = Object.values(state.units).some(unit => isEnemy(unit) && unit.hp > 0 && !unit.fled && !defeated.has(unit.id));
    if (remainingEnemy) score += confidence * Math.min(12, 4 * impact.summons);
  }
  const fraction = (cost, pool) => (cost ?? 0) / Math.max(1, pool ?? 0);
  const cost = 12 * fraction(plan.hp, actor.hp) + 5 * (fraction(plan.mp, actor.maxMp ?? 1) + fraction(plan.sp, actor.maxSp ?? 1));
  // A simulated action already includes the chain in its HP deltas.
  if (!impact) score += surfaceTactics(state, plan, isEnemy, true);
  return score / (plan.ap === 2 ? 1.35 : 1) - cost;
}

export function aimedOptions(state, actor, attacksOnly = false, actionSlotOnly = false) {
  const units = Object.values(state.units).filter(u => u.hp > 0 && !u.fled).sort(byId);
  const covers = Object.values(state.covers).filter(c => c.hp > 0).sort(byId);
  const choices = [];
  const protocol = state.ruleset === 'protocol';
  const vmAimBudget = attacksOnly ? 2 : 6;
  const policy = targetingPolicy(state, actor);
  const { isAlly, isEnemy } = policy;
  const score = (action, plan) => protocol && plan.kind !== 'altar' ? protocolTactics(state, actor, plan, policy) : tactics(state, actor, action, plan, policy);
  const offensiveProgram = program => (program ?? []).some(op => {
    if (op.enabled === false) return false;
    if (op.op === 'damage' || op.op === 'resource' && ['sub', 'sub_max'].includes(op.mode) && op.pool === 'hp') return true;
    if (op.op === 'apply_status') {
      const category = getStatusTemplate(state, op.statusId)?.category;
      return ['control', 'debuff', 'dot'].includes(category);
    }
    return op.op === 'if' && (offensiveProgram(op.then) || offensiveProgram(op.else))
      || op.op === 'for_each' && offensiveProgram(op.body)
      || op.op === 'check' && (offensiveProgram(op.onPass) || offensiveProgram(op.onFail));
  });
  const isOffensiveAreaSkill = skill => {
    if (!skill || (skill.shape ?? 'single') === 'single' || skill.target === 'ally' || skill.target === 'self') return false;
    if (skill.damage != null || skill.target === 'enemy') return true;
    return (skill.rules ?? []).filter(rule => rule.enabled !== false && rule.hook === 'active')
      .some(rule => offensiveProgram(rule.program));
  };
  const hitsEnemy = plan => (plan.targets ?? []).some(target => target.kind !== 'cover'
    && isEnemy(state.units[target.recipientId ?? target.id]))
    || (plan.ruleImpact?.units ?? []).some(effect => {
      const target = state.units[effect.id];
      return isEnemy(target) && (effect.hp < 0 || effect.control > 0 || effect.cleared > 0);
    }) || (plan.surfaceImpact?.secondaryTargets ?? []).some(({ id, expectedDamage }) =>
      expectedDamage > 0 && isEnemy(state.units[id]));
  function consider(action, plan = preview(state, action, { actingUnit: actor })) {
    const skill = action.type === 'skill' ? actionSkill(state, actor, action.skillId) : null;
    if (plan.ok && !(isOffensiveAreaSkill(skill) && !hitsEnemy(plan))) choices.push({ action, plan, score: score(action, plan) });
  }
  const enemies = units.filter(u => isEnemy(u) && visibleUnit(state, actor, u));
  const enemyAttackPlans = new Map();
  for (const target of [...(actionSlotOnly ? [] : enemies), ...(attacksOnly || actionSlotOnly ? [] : covers)]) {
    const action = { type: 'attack', x: target.x, y: target.y, ...(target.id ? { targetId: target.id } : {}) };
    const plan = preview(state, action, { actingUnit: actor });
    if (target.id && enemies.includes(target)) enemyAttackPlans.set(target.id, plan);
    consider(action, plan);
  }
  if (!attacksOnly && !actionSlotOnly) for (const target of enemies) {
    const attackPlan = enemyAttackPlans.get(target.id);
    if (attackPlan.ok) continue;
    for (const type of ['push', 'trip', 'grapple', 'disarm']) {
      const action = { type, targetId: target.id, x: target.x, y: target.y };
      const plan = preview(state, action, { actingUnit: actor });
      if (plan.ok) choices.push({ action, plan, score: score(action, plan) + (type === 'push' ? 2 : 1) });
    }
  }
  const templates = new Map([...actor.skills.map(id => [id, state.skills[id]]), ...equippedActiveSkills(state, actor)]);
  if (actionSlotOnly) for (const [id, skill] of templates) if (skill?.slot !== 'action') templates.delete(id);
  for (const skillId of [...templates.keys()].sort()) {
    const skill = templates.get(skillId);
    if (!skill || isPassiveSkill(skill) || attacksOnly && skill.slot !== 'attack' || actionSlotOnly && skill.slot !== 'action') continue;
    // The greedy planner cannot guarantee progress on a free skill unless it
    // exhausts a budget. Filters could skip consumption, so do not rely on them.
    if (skill.backpackItem) continue;
    if (skill.ap === 0 && !skill.rules?.some(rule => rule.hook === 'active' && rule.enabled !== false
      && (rule.filter === undefined || rule.filter === true) && (rule.usesPerTurn || rule.usesPerRound || rule.usesPerBattle || rule.cooldownTurns))) continue;
    const query = preview(state, { type: 'skill', skillId }, { actingUnit: actor });
    if (!query.ok) continue;
    const effectiveSkill = actionSkill(state, actor, skillId) ?? skill;
    const directed = ['fan', 'cone', 'line'].includes(effectiveSkill?.shape ?? skill.shape);
    const range = effectiveSkill?.range ?? skill.range ?? 0;
    let candidates;
    if (skill.target === 'cell' || skill.target === 'corpse') {
      candidates = query.cells;
    } else if (skill.shape === 'single') {
      candidates = skill.target === 'enemy' ? enemies : skill.target === 'self' ? [actor] : units.filter(u => skill.target === 'any' || isAlly(u));
    } else if (attacksOnly) {
      const seen = new Set();
      candidates = (range === 0 ? [...query.cells, ...enemies] : enemies).filter(candidate => {
        const key = `${candidate.x},${candidate.y},${candidate.id ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    } else {
      candidates = query.cells;
    }
    if (directed && range > 0) candidates = candidates.filter(candidate => !samePosition(candidate, actor));
    const actionAt = ({ x, y, id }) => ({ type: 'skill', skillId, x, y, ...(id ? { targetId: id } : {}) });
    const runsVm = skill.rules?.some(rule => rule.hook === 'active' && rule.enabled !== false);
    if (protocol && runsVm && candidates.length > vmAimBudget) {
      // Preview geometry and native strikes for every legal aim. Spend the VM
      // budget on the strongest aims and cells closest to relevant units.
      const objectives = isOffensiveAreaSkill(effectiveSkill) ? enemies
        : skill.target === 'ally' || skill.slot === 'action' ? units : enemies;
      candidates = candidates.map(candidate => {
        const action = actionAt(candidate);
        const plan = preview(state, action, { simulateRules: false, actingUnit: actor });
        const proximity = Math.min(Infinity, ...objectives.map(target => dist(candidate, target)));
        // A dry-run without VM rules has no ruleImpact to score.  Preserve the
        // useful geometry signal instead of collapsing every pure VM aim to the
        // nearest cell: enemy coverage is good, friendly coverage is harmful.
        const covered = plan.ok ? (plan.targets ?? []).reduce((value, target) => {
          const unit = state.units[target.recipientId ?? target.id];
          return value + (unit && isEnemy(unit) ? 2 : unit && isAlly(unit) ? -3 : 0);
        }, 0) : -Infinity;
        const native = plan.ok ? score(action, plan) : -Infinity;
        const rank = Number.isFinite(covered)
          ? (Math.abs(native) > 1e-8 ? native : covered) + (1 / (1 + proximity))
          : -Infinity;
        return { candidate, rank };
      }).filter(entry => Number.isFinite(entry.rank)).sort((a, b) => b.rank - a.rank
        || a.candidate.y - b.candidate.y || a.candidate.x - b.candidate.x)
        .slice(0, vmAimBudget).map(entry => entry.candidate);
    }
    for (const candidate of candidates) consider(actionAt(candidate));
  }
  for (const { x, y, kind, spent } of Object.values(state.interactives).sort(byId)) {
    if (spent) continue;
    if (kind === 'barrel') consider({ type: 'attack', x, y });
    else if (!attacksOnly) consider({ type: 'interact', x, y });
  }
  return choices;
}

// Obstacle-aware objective distances. Firing positions include cells facing ranged targets,
// while melee units pursue the boundary around their opponents rather than the occupied tile.
function approach(state, actor, enemies, suppress = false) {
  const weapon = weaponInfo(state, actor);
  const alternateReach = switchableWeapons(state, actor, { includeBag: false }).map(itemId => state.equipment[state.items[itemId]?.templateId]?.range ?? 0);
  const skillReach = Object.values(state.skills ?? {}).filter(skill => skill && !isPassiveSkill(skill) && skill.target !== 'self'
    && skill.damage != null && (actor.skills ?? []).includes(skill.id)).map(skill => skill.range ?? 0);
  const range = Math.max(weapon.template?.range ?? 0, ...alternateReach, ...skillReach);
  const weaponCanFire = !weapon.ammo || weapon.ammoCount > 0 || weapon.infiniteAmmo;
  const hasAlternative = alternateReach.length > 0 || skillReach.length > 0;
  const spots = [{ x: actor.x, y: actor.y, steps: 0, path: [] }, ...reachable(state, 'move', actor, Infinity)];
  const clearAttackCell = probe => {
    const u = { ...actor, x: probe.x, y: probe.y, ap: Math.max(1, actor.ap), used: { ...actor.used, attack: 0 } };
    const s = { ...state, units: { ...state.units, [actor.id]: u } };
    const clearSight = target => {
      const ignoreObscure = aggregateModifiers(s, u.id, { actorId: u.id, targetId: target.id }).flags.trueSight === true;
      return hasLOS(s, u, target, { ignoreObscure });
    };
    return enemies.some(target => {
      const d = distance3D(s, u, target);
      if (suppress) return d <= 1 && clearSight(target);
      if (d > range + 1) return false;
      const attack = preview(s, { type: 'attack', targetId: target.id, x: target.x, y: target.y }, { actingUnit: u });
      return attack.ok || ['弹仓已空，请装填', '弹药已耗尽'].includes(attack.error) && d <= range && clearSight(target)
        && (weaponCanFire || hasAlternative);
    });
  };
  const pathToAttack = spots.filter(clearAttackCell).sort((a, b) => a.steps - b.steps || a.y - b.y || a.x - b.x)[0];
  if (pathToAttack?.steps > 0) return pathToAttack.path;
  if (pathToAttack?.steps === 0) return [];
  // No reachable legal firing tile, e.g. targets on a disconnected cliff. Approach as far as allowed.
  let best, bestValue = Infinity;
  for (const spot of spots) {
    const score = Math.min(...enemies.map(enemy => dist(spot, enemy) + Math.abs(elevation(state, spot) - elevation(state, enemy)) * .7)) + spot.steps * .025;
    if (score < bestValue) { best = spot; bestValue = score; }
  }
  return best?.path ?? [];
}

function zoneOperationScore(state, zone, unit) {
  if (isMedium(zone) && zone.layer === 'surface' && (unit.altitude ?? 0) > 0) return 0;
  const source = state.units?.[zone.sourceId];
  const zoneTeam = zone.team ?? source?.team ?? null;
  const hostile = zoneTeam ? zoneTeam !== unit.team : false;
  const scopeAllows = op => {
    const text = typeof op.filter === 'string' ? op.filter : typeof op.when === 'string' ? op.when : '';
    if (!text) return true;
    if (/self\.team\s*!=\s*source\.team/.test(text)) return Boolean(source?.team) && unit.team !== source.team;
    if (/self\.team\s*==\s*source\.team/.test(text)) return Boolean(source?.team) && unit.team === source.team;
    const match = text.match(/self\.team\s*==\s*['\"]([^'\"]+)['\"]/);
    return !match || unit.team === match[1];
  };
  const walk = (program, seen = new Set()) => (program ?? []).reduce((score, op) => {
    if (!scopeAllows(op)) return score;
    let value = 0;
    if (op.op === 'damage' || op.op === 'resource' && ['sub', 'sub_max'].includes(op.mode) && op.pool === 'hp') value = -26;
    else if (op.op === 'heal') value = 14;
    else if (op.op === 'apply_status') {
      const category = getStatusTemplate(state, op.statusId)?.category;
      if (!seen.has(op.statusId)) {
        seen.add(op.statusId);
        value = ['control', 'dot', 'debuff'].includes(category) ? hostile ? (category === 'control' ? -24 : -16) : 0
          : ['buff', 'hot', 'shield'].includes(category) ? hostile ? 0 : 12 : 0;
      }
    } else if (op.op === 'if') {
      const thenScore = walk(op.then, seen), elseScore = walk(op.else, seen);
      value = op.condition === true || op.when === true ? thenScore : op.condition === false || op.when === false ? elseScore : (thenScore + elseScore) / 2;
    } else if (op.op === 'check') value = (walk(op.onPass, seen) + walk(op.onFail, seen)) / 2;
    else if (op.op === 'for_each') value = walk(op.body, seen);
    return score + value;
  }, 0);
  let score = (zone.rules ?? []).reduce((total, rule) => total + walk(rule.program), 0);
  for (const mod of zone.mods ?? []) {
    if (mod.locks?.length || mod.forbidAction === true) score += hostile ? -24 : 12;
    const flat = Number(typeof mod.flat === 'number' ? mod.flat : 0), additivePercent = Number(typeof mod.additivePercent === 'number' ? mod.additivePercent : 0), mult = Number(typeof mod.mult === 'number' ? mod.mult : 1);
    const negative = (mod.stat === 'incomingDamageMult' && (mult > 1 || additivePercent > 0)) || (['movement', 'dodge', 'checkBonus', 'damageReduction', 'dr'].includes(mod.stat) && (flat < 0 || additivePercent < 0)) || (mod.stat === 'incomingAccuracy' && flat > 0);
    const positive = (['damageReduction', 'dr', 'damageMult', 'armor'].includes(mod.stat) && (flat > 0 || additivePercent > 0 || mult > 1)) || mod.flags?.some(flag => ['hidden', 'untargetableSingle', 'intercept'].includes(flag));
    score += negative ? (hostile ? -14 : 0) : positive ? (hostile ? 0 : 12) : 0;
  }
  return score + (zone.medium === 'ice' ? (hostile ? -8 : -2) : 0) + (zone.medium === 'smoke' && zone.blocksLOS && hostile ? -7 : 0);
}

export function zoneCellScore(state, unit, cell = unit) {
  return Object.values(state.zones ?? {}).reduce((score, zone) => {
    if (!zoneContains(state, zone, { ...cell, z: cell.z ?? elevation(state, cell) })) return score;
    return score + zoneOperationScore(state, zone, { ...unit, x: cell.x, y: cell.y });
  }, 0);
}

export function telegraphCellScore(state, unit, cell = unit) {
  if (!Array.isArray(state.telegraphs) || !state.telegraphs.length) return 0;
  let score = 0;
  for (const tg of state.telegraphs) {
    if (tg.isFallbackOnly || !tg.previewCells?.length) continue;
    const caster = state.units?.[tg.actorId];
    if (!caster || caster.team === unit.team) continue;
    if (tg.previewCells.some(pt => pt.x === cell.x && pt.y === cell.y)) score -= 28;
  }
  return score;
}

function coverQuality(state, destination, enemies) {
  return Math.max(0, ...enemies.map(enemy => (coverBetween(state, enemy, destination)?.cover ?? 0) * .35));
}

/** Choose a legal command without consuming the live battle's RNG or mutating its state. */
export function chooseAction(state, actor = currentUnit(state)) {
  if (state.outcome) return null;
  if (!actor || !actor.hp) return { ...END };
  if (state.pendingPreempt?.unitId === actor.id) return { type: 'skip_preempt' };
  const plan = action => preview(state, action, { actingUnit: actor });
  if (unitSkipped(state, actor)) {
    for (const entry of grantedActionsForUnit(state, actor)) {
      if (entry.spec.allowWhileControlled !== true) continue;
      const holder = state.units[entry.holderId];
      const cmd = { type: 'granted_action', grantedId: entry.grantedId, targetId: holder.id, x: holder.x, y: holder.y };
      if (plan(cmd).ok) return cmd;
    }
    return { ...END };
  }
  const availableGranted = grantedActionsForUnit(state, actor);
  if (!actor.ap && !plan({ type: 'move' }).ok && !availableGranted.length) return { ...END };
  const { isEnemy } = targetingPolicy(state, actor);
  const score = (action, plan) => state.ruleset === 'protocol' && plan.kind !== 'altar'
    ? protocolTactics(state, actor, plan, { isEnemy }) : tactics(state, actor, action, plan, { isEnemy });
  const enemies = Object.values(state.units).filter(u => u.hp > 0 && !u.fled && isEnemy(u)).sort(byId);
  if (!enemies.length) return { ...END };
  const bankStep = move => move.cells?.find(cell => cell.bankedProgress > (actor.moveCarryPermille ?? 0));
  if (actor.moraleState === 'routed') {
    if (atBattleEdge(state,actor)) return plan({type:'flee'}).ok ? {type:'flee'} : {...END};
    const move = plan({type:'move'});
    if (!move.ok) return {...END};
    const exit = reachable(state,'move',actor,Infinity).filter(cell=>atBattleEdge(state,cell)).sort((a,b)=>a.steps-b.steps)[0];
    const dest = exit && (exit.path.slice().reverse().find(p=>move.cells.some(c=>samePosition(c,p))) ?? bankStep(move));
    return dest ? {type:'move',x:dest.x,y:dest.y} : {...END};
  }
  const canAttack = actor.ap > 0 && hasSlot(actor, 'attack');
  if (state.battleType === 'suppress' && state.suppressingTeam !== actor.team && canAttack && !actor.statuses.suppressed) {
    const held = Object.values(state.units).filter(t=>t.team===actor.team && t.hp>0 && !t.fled && t.statuses.suppressed).sort(byId);
    for (const ally of held) {
      const rescue={type:'free_ally',targetId:ally.id,x:ally.x,y:ally.y};
      if (plan(rescue).ok) return rescue;
    }
    if (held.length) {
      const move=plan({type:'move'});
      if (move.ok) {
        const route=approach(state,actor,held,true);
        const dest=route.slice().reverse().find(p=>move.cells.some(c=>samePosition(c,p))) ?? (route.length ? bankStep(move) : undefined);
        if(dest) return {type:'move',x:dest.x,y:dest.y};
      }
    }
  }
  if (state.battleType === 'suppress' && state.suppressingTeam === actor.team) {
    for (const enemy of enemies) {
      const action={type:'suppress',targetId:enemy.id,x:enemy.x,y:enemy.y};
      if (plan(action).ok) return action;
    }
    const targets=enemies.filter(t=>!t.statuses.suppressed && visibleUnit(state,actor,t));
    const path=targets.length && approach(state,actor,targets,true);
    if (path?.length) {
      const move=plan({type:'move'});
      const dest=path.slice().reverse().find(p=>move.cells?.some(c=>samePosition(c,p))) ?? bankStep(move);
      if (dest) return {type:'move',x:dest.x,y:dest.y};
    }
    return {...END};
  }
  const visible = enemies.filter(u => visibleUnit(state, actor, u));
  const taunt = resolveTauntState(state, actor);
  const objectives = taunt.mandatoryTaunterIds.size
    ? taunt.liveVisibleTaunters.filter(unit => taunt.mandatoryTaunterIds.has(unit.id))
    : taunt.liveVisibleTaunters.length ? taunt.liveVisibleTaunters : visible.length ? visible : enemies;
  let best = { action: END, score: .6 };
  const attackChoices = [];
  const healingChoices = [];
  function consider(choice) {
    const skill = choice.action.type === 'skill' ? actionSkill(state, actor, choice.action.skillId) : null;
    if (choice.action.type === 'attack' || skill?.slot === 'attack') {
      attackChoices.push(choice);
    }
    if (skill?.slot === 'action' && (choice.plan?.support?.some(entry => entry.heal > 0)
      || choice.plan?.ruleImpact?.units?.some(effect => effect.hp > 0))) healingChoices.push(choice);
    if (taunt.mandatoryTaunterIds.size && ['attack', 'skill', 'push', 'trip', 'grapple', 'disarm', 'suppress'].includes(choice.action.type) && choice.plan?.ok) {
      const coversTaunter = (choice.plan.targets ?? []).some(target => taunt.mandatoryTaunterIds.has(target.recipientId ?? target.id));
      if (coversTaunter) choice.score += 35;
    }
    if (Array.isArray(state.telegraphs) && state.telegraphs.length && choice.plan?.targets?.length) {
      for (const prof of choice.plan.targets) {
        if (prof.kind === 'cover') continue;
        const tUnit = state.units[prof.recipientId ?? prof.id];
        if (!tUnit || !isEnemy(tUnit)) continue;
        const activeTgs = state.telegraphs.filter(tg => tg.actorId === tUnit.id && !tg.isFallbackOnly);
        if (!activeTgs.length) continue;
        const tShield = shieldTotal(tUnit);
        if (tShield > 0 && (prof.expectedShieldDamage ?? 0) >= tShield && activeTgs.some(tg => tg.interruptOn?.shieldBreak)) {
          choice.score += 12;
        } else if ((prof.damageMin ?? 0) >= tUnit.hp) {
          choice.score += 10;
        }
      }
    }
    if (choice.score > best.score + 1e-8) best = choice;
  }
  for (const choice of aimedOptions(state, actor)) consider(choice);
  for (const entry of availableGranted) {
    const holder = state.units[entry.holderId];
    if (!holder || !['control', 'debuff', 'dot'].includes(entry.status?.category)) continue;
    const cmd = { type: 'granted_action', grantedId: entry.grantedId, targetId: holder.id, x: holder.x, y: holder.y };
    const gaPlan = plan(cmd);
    if (gaPlan.ok) consider({ action: cmd, plan: gaPlan, score: entry.status?.category === 'control' ? 16 : 11 });
  }
  for (const ally of Object.values(state.units).filter(unit => unit.id !== actor.id && unit.team === actor.team
    && unit.hp > 0 && unit.statuses?.downed && dist(actor, unit) <= 1).sort(byId)) {
    const action = { type: 'help', targetId: ally.id, x: ally.x, y: ally.y };
    const helpPlan = plan(action);
    if (helpPlan.ok) consider({ action, plan: helpPlan, score: 18 });
  }
  // Core non-attack maneuver signatures are verified below when a caller has
  // an explicit tactical follow-up.  Keep the existing battle planner's
  // ordering stable until such a follow-up exists.
  for (const enemy of enemies) {
    const action = { type: 'shield_bash', targetId: enemy.id, x: enemy.x, y: enemy.y };
    const bash = plan(action);
    if (bash.ok) consider({ action, plan: bash, score: score(action, bash) + 1 });
  }
  for (const weaponId of switchableWeapons(state, actor, { includeBag: false })) {
    const action = { type: 'switch_weapon', itemId: weaponId };
    const switched = plan(action);
    if (!switched.ok) continue;
    const nextActor = { ...actor, mainHand: weaponId, weapon: weaponId, ap: Math.max(0, actor.ap - (switched.ap ?? 0)), used: { ...actor.used, ...(switched.slot ? { [switched.slot]: (actor.used[switched.slot] ?? 0) + 1 } : {}) } };
    const shadow = { ...state, units: { ...state.units, [actor.id]: nextActor } };
    const followup = Math.max(0, ...aimedOptions(shadow, nextActor).map(choice => choice.score));
    consider({ action, plan: switched, score: followup > 0 ? followup * .9 : 0 });
  }
  const canReload = plan({ type: 'reload' });
  if (canReload.ok) consider({ action: { type: 'reload' }, score: canReload.ammo === 0 ? 7.5 : (canReload.capacity - canReload.ammo) * .5 });

  const plannedPath = approach(state, actor, objectives);
  const z0 = elevation(state, actor);
  const startingCover = coverQuality(state, actor, objectives);
  const baseline = Math.min(...objectives.map(u => dist(actor, u)));
  const ordinary = plan({ type: 'move' });
  const riskyDestinations = new Set((ordinary.cells ?? []).filter(c => c.opportunities?.length).map(c => `${c.x},${c.y}`));
  const movements = [];
  const visitedThisTurn = new Set();
  // A new turn (including the anchor's extra turn) renews movement in the same round.
  for (let i = (state.logs?.length ?? 0) - 1; i >= 0; i--) {
    const entry = state.logs[i];
    if (entry.round !== state.round) break;
    if (entry.type === 'turn' && (entry.actor === actor.id || entry.actor === actor.turnAnchorId)) break;
    if (entry.actor !== actor.id || !['move', 'sprint', 'disengage'].includes(entry.type)) continue;
    for (const point of [entry.detail?.from, entry.detail?.to]) if (point && Number.isInteger(point.x) && Number.isInteger(point.y)) visitedThisTurn.add(`${point.x},${point.y}`);
  }
  for (const type of ['move', 'sprint', 'disengage']) {
    if (type === 'disengage' && !riskyDestinations.size) continue;
    const options = type === 'move' ? ordinary : plan({ type });
    if (!options.ok) continue;
    for (const cell of options.cells) {
      if (type === 'disengage' && !riskyDestinations.has(`${cell.x},${cell.y}`)) continue;
      if (visitedThisTurn.has(`${cell.x},${cell.y}`) && !plannedPath.some(point => samePosition(point, cell))) continue;
      const projectedDepth = plannedPath.findIndex(point => samePosition(point, cell)) + 1;
      const distance = Math.min(...objectives.map(u => dist(cell, u)));
      const progress = baseline - distance;
      const high = elevation(state, cell) - z0;
      const cover = coverQuality(state, cell, objectives) - startingCover;
      const zoneDelta = zoneCellScore(state, actor, cell) - zoneCellScore(state, actor, actor);
      const hasTelegraphs = Array.isArray(state.telegraphs) && state.telegraphs.length > 0;
      const telegraphHere = hasTelegraphs ? telegraphCellScore(state, actor, actor) : 0;
      const telegraphDelta = hasTelegraphs ? telegraphCellScore(state, actor, cell) - telegraphHere : 0;
      let score = (canAttack ? (projectedDepth ? 1.8 + projectedDepth * .55 : progress * .35) : 0)
        + high * .8 + cover + zoneDelta + telegraphDelta;
      if (zoneCellScore(state, actor, actor) <= -14 && zoneDelta > 0) score += Math.min(50, 14 + zoneDelta);
      if (telegraphHere <= -20 && telegraphDelta > 0) score += Math.min(50, 18 + telegraphDelta);
      if (cell.bankedProgress != null) {
        const gain = cell.bankedProgress - (actor.moveCarryPermille ?? 0);
        if (gain <= 0 || !plannedPath.length) continue;
        score = 1.6 + cell.bankedProgress / 1000 + gain / 1000 - (type === 'sprint' ? .6 : 0);
      } else if (type === 'sprint') score = score * .75 - 2.0;
      score -= (cell.opportunities?.length ?? 0) * 3.5;
      if (type === 'disengage') score -= .2;
      movements.push({ type, cell, score, slot: options.slot, available: actor.ap - options.ap });
    }
  }
  const evaluatedMoves = state.ruleset === 'protocol'
    ? movements.sort((a, b) => b.score - a.score || a.cell.y - b.cell.y || a.cell.x - b.cell.x || a.type.localeCompare(b.type)) : movements;
  for (const { type, cell, slot, available, score: movementScore } of evaluatedMoves) {
    let score = movementScore;
    if (available > 0 && (canAttack || hasSlot(actor, 'action'))) {
      const moved = { ...actor, x: cell.x, y: cell.y, ap: available,
        facing: cell.steps === 0 ? actor.facing : facingToward(cell.path.at(-2) ?? actor, cell),
        used: slot ? { ...actor.used, [slot]: (actor.used[slot] ?? 0) + 1 } : { ...actor.used } };
      const shadow = { ...state, units: { ...state.units, [actor.id]: moved } };
      // Evaluate both channels: after an attack, an action-slot skill or item
      // is still legal and can be the reason to move.  aimedOptions itself
      // re-validates the shared slots through preview.
      const attackFollowup = hasSlot(moved, 'attack')
        ? aimedOptions(shadow, moved, true).map(choice => choice.score) : [];
      const actionFollowup = hasSlot(moved, 'action') && !hasSlot(moved, 'attack')
        ? aimedOptions(shadow, moved, false, true).filter(choice => choice.score >= 10).map(choice => choice.score) : [];
      const attackValue = Math.max(0, ...attackFollowup);
      const actionValue = Math.max(0, ...actionFollowup);
      const followup = Math.max(attackValue, actionValue);
      if (followup > 0) score += (actionValue > attackValue ? actionValue * .84 : attackValue * .84)
        + (zoneCellScore(state, moved, moved) - zoneCellScore(state, actor, actor)) * .35;
      // Reload and wait instead of charging blindly with an empty weapon.
      if (followup === 0 && canReload.ok && canReload.ammo === 0) score -= 3;
    }
    consider({ action: { type, x: cell.x, y: cell.y }, score });
  }
  const bracing = plan({ type: 'brace' });
  if (bracing.ok && !aggregateModifiers(state, actor.id).stats.damageReduction?.flat && baseline <= 5) consider({ action: { type: 'brace' }, score: bracing.coverId ? 1.2 : .7 });
  // Ending while a legal attack slot is still available throws away a whole
  // resource. Keep higher-value movement, brace, reload, or skill choices,
  // but use the best legal attack whenever END would otherwise win.
  if (canAttack && !hasSlot(actor, 'action')) {
    const positiveAttacks = attackChoices.filter(choice => choice.score > 0);
    if (positiveAttacks.length) best = positiveAttacks.reduce((choice, current) => choice.score > current.score ? choice : current);
  } else if (healingChoices.length && ['move', 'sprint', 'disengage', 'end'].includes(best.action.type)) {
    const healing = healingChoices.reduce((choice, current) => choice.score > current.score ? choice : current);
    if (healing.score > 0) best = healing;
  } else if (best.action.type === 'end' || best.action.type === 'disengage') {
    const positiveAttacks = attackChoices.filter(choice => choice.score > 0);
    if (positiveAttacks.length) best = positiveAttacks.reduce((choice, current) => choice.score > current.score ? choice : current);
  }
  return { ...best.action };
}
