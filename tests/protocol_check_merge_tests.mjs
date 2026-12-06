// @tier L2 | module: protocol_check_merge
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { aggregateModifiers, carrierScope } from '../src/core/vm-carriers.js';
import { applyAction, preview } from '../src/core/combat.js';
import { startVM, stepVM } from '../src/core/tactical-vm.js';
import { vmHost } from '../src/core/vm-runtime.js';
import { evaluateExpr } from '../src/core/formula.js';
import { buildScenario } from '../src/presets/scenarios.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/arena-a1.json', import.meta.url), 'utf8'));

test('protocol keeps all arena sources but takes the strongest; sandbox still adds them', () => {
  const state = buildScenario('ruins');
  const actor = state.units[state.order[0]];
  actor.skills = Object.keys(fixture.skills);
  state.skills = fixture.skills;
  const event = { actorId: actor.id, targetId: actor.id, checkKind: 'attack' };
  for (const [ruleset, expected] of [['protocol', [10, 8]], ['sandbox', [32, 16]]]) {
    state.ruleset = ruleset;
    const checks = aggregateModifiers(state, actor.id, event);
    const initiative = aggregateModifiers(state, actor.id);
    assert.deepEqual(checks.statSources.checkBonus.map(s => [s.flat, s.independent]), [[6, false], [10, false], [6, false], [10, false]]);
    assert.deepEqual(initiative.statSources.initiativeFlat.map(s => [s.flat, s.independent]), [[8, false], [8, false]]);
    assert.deepEqual([checks.stats.checkBonus.flat, initiative.stats.initiativeFlat.flat], expected);
  }
});

test('protocol check and save pools merge after event qualifiers', () => {
  const state = buildScenario('ruins'); state.ruleset = 'protocol';
  const [attacker, defender] = Object.values(state.units);
  attacker.mods = [6, 3, -2, -4].map(flat => ({ stat: 'checkBonus', flat }));
  attacker.mods.push({ stat: 'checkBonus', flat: 2, independent: true });
  for (const [unit, stat] of [[attacker, 'dcBonus'], [defender, 'resistBonus']]) {
    unit.mods ??= [];
    unit.mods.push(...[3, 5].map(flat => ({ stat, flat })), ...[2, 4].map(flat => ({ stat, flat, statusId: 'freeze' })));
  }
  const event = { actorId: attacker.id, targetId: defender.id, checkKind: 'save' };
  for (const [statusId, expected] of [['freeze', 9], ['burn', 5]]) {
    const attack = aggregateModifiers(state, attacker.id, { ...event, statusId }).stats;
    const defense = aggregateModifiers(state, defender.id, { ...event, statusId }).stats;
    assert.equal(attack.checkBonus.flat, 4);
    assert.equal(attack.dcBonus.flat, expected);
    assert.equal(defense.resistBonus.flat, expected);
    assert.equal(attack.resistBonus, undefined);
    assert.equal(defense.dcBonus, undefined);
  }
});

test('opponent-dependent passive follows both sides of native attacks, contests and VM saves', () => {
  const when = "has_creature_type(opponent, '魔物')";
  const fight = (type, species, damageType = 'physical') => {
    const state = buildScenario('ruins'); state.ruleset = 'protocol';
    const actor = state.units[state.order[state.turn]], target = state.units.scout;
    Object.assign(actor, { x: 1, y: 1, creatureType: '魔物', ap: 2, used: { attack: 0, action: 0 }, mods: [{ stat: 'checkBonus', flat: 3, when }] });
    Object.assign(target, { x: 2, y: 1, creatureType: species, mods: [{ stat: 'checkBonus', flat: 4, when }, { stat: 'damageReduction', flat: .15, when }] });
    state.covers = {};
    state.grid = state.grid.map(row => row.map(() => ({ kind: 'floor', z: 0 })));
    const weapon = state.equipment[state.items[actor.mainHand ?? actor.weapon].templateId];
    weapon.damage = { count: 0, sides: 0, bonus: 100, type: damageType };
    const action = { type, targetId: target.id, x: target.x, y: target.y };
    const plan = preview(state, action);
    assert.equal(plan.ok, true, plan.error);
    return { state, actor, target, plan, action };
  };
  for (const [species, bonus] of [['魔物-深海锤头兽', 3], ['恶魔', 0], ['人类', 0]]) {
    const { state, actor, target, plan, action } = fight('attack', species);
    const profile = plan.targets[0];
    assert.equal(profile.accuracySources.checkBonus, bonus);
    applyAction(state, action);
    const roll = state.logs.findLast(log => log.type === 'roll');
    assert.equal(roll.detail.accuracySources.checkBonus, bonus);
    assert.equal(roll.detail.targetId, target.id);
    assert.equal(aggregateModifiers(state, actor.id).stats.checkBonus, undefined);
  }
  const contest = species => {
    const { state, action } = fight('trip', species);
    applyAction(state, action);
    return state.logs.findLast(log => log.type === 'contest').detail;
  };
  const monster = contest('魔物'), demon = contest('恶魔');
  assert.equal(monster.attackerRoll, demon.attackerRoll);
  assert.equal(monster.defenderTotal, demon.defenderTotal);
  assert.equal(monster.attackerTotal - demon.attackerTotal, 3);

  const { state, actor, target } = fight('attack', '恶魔');
  const thirdParty = Object.values(state.units).find(unit => unit !== actor && unit !== target);
  const row = { carrier: { type: 'status' }, entity: { sourceId: thirdParty.id } };
  const event = { actorId: actor.id, targetId: target.id };
  assert.equal(carrierScope(state, row, target.id, event).opponent.id, actor.id);
  assert.equal(carrierScope(state, row, actor.id, event).opponent.id, target.id);
  assert.equal(carrierScope(state, row, actor.id, { actorId: actor.id, targetId: actor.id }).opponent, undefined);
  assert.equal(carrierScope(state, row, target.id, {}).opponent, undefined);
  startVM(state, { ownerId: actor.id, sourceId: actor.id, scope: { target: { type: 'unit', id: target.id } },
    program: [{ op: 'check', kind: 'save', dc: 12 }] });
  stepVM(state, vmHost);
  assert.equal(state.logs.findLast(log => log.type === 'save').detail.saveBonus, 4);
  assert.equal(evaluateExpr(when, { opponent: undefined }), false);
});
