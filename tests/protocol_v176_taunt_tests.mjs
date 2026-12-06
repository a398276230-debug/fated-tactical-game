// @tier L1 | module: protocol_v176_taunt
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveTauntState, templateHasTauntFlag, isHostilePair } from '../src/core/combat-actions.js';
import { aggregateModifiers } from '../src/core/vm-carriers.js';

const unit = (id, team, x) => ({ id, name: id, team, x, y: 0, hp: 20, maxHp: 20, tier: 1, mc: 1, bodyLengthM: 1.7, armor: 0, dodge: 0, statuses: {}, skills: [], gear: [], used: {}, ap: 2 });
const stateOf = () => {
  const actor = unit('actor','blue',0), enemy = unit('enemy','red',1);
  actor.statuses.taunt = { id: 'taunt', templateId: 'taunt', name: '嘲讽', category: 'control', sourceId: 'enemy', ownerId: 'actor', durationType: 'battle_turns', remainingTurns: 2, stackMode: 'refresh', stacks: 1, maxStacks: 1, mods: [{ flags: ['taunted'] }] };
  return { ruleset: 'protocol', round: 1, units: { actor, enemy }, statusTemplates: { taunt: { id: 'taunt', name: '嘲讽', category: 'control', mods: [{ flags: ['taunted'] }] } }, grid: Array.from({length: 5},()=>Array.from({length: 5},()=>({kind:'floor',z:0}))), covers: {}, zones: {}, skills: {}, equipment: {}, items: {}, vm: {stack:[],events:{}}, logs: [], scale: {cellM:2} };
};

test('taunt source resolver reports visible live sources and mandatory targets from applied carrier flags', () => {
  const state = stateOf();
  assert.equal(templateHasTauntFlag(state.units.actor.statuses.taunt), true);
  assert.equal(isHostilePair(state, state.units.actor, state.units.enemy), true);
  const aggregate = aggregateModifiers(state, 'actor');
  assert.equal(aggregate.flags.taunted, true);
  assert.equal(aggregate.flagSources.taunted[0].sourceId, 'enemy');
  const result = resolveTauntState(state, state.units.actor);
  assert.deepEqual(result.liveVisibleTaunters.map(source => source.id), ['enemy']);
  assert.ok(result.mandatoryTaunterIds.has('enemy'));
});
