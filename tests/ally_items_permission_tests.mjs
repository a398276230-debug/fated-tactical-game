// @tier L1 | module: ally_items_permission
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAPI } from '../src/api/game_api.js';
import { preview } from '../src/core/combat.js';
import { battleAiPayload } from '../src/core/battle-ai.js';

function fixture() {
  const game = createGameAPI();
  game.createBattle('ruins');
  const state = game.getBattleState(), actor = state.units.oracle;
  state.turn = state.order.indexOf(actor.id);
  actor.ap = 2;
  actor.used = { action: 0, attack: 0 };
  state.skills.tea = { id: 'tea', name: '茶', backpackItem: true, target: 'self', range: 0, ap: 1, slot: 'action', rules: [{ id: 'tea-rule', hook: 'active', program: [{ op: 'apply_status', target: 'self', statusId: 'guarded' }] }] };
  actor.inventory = { tea: 2 };
  const original = state.items[actor.mainHand];
  state.items.spare = { ...original, id: 'spare' };
  actor.bagWeapons = ['spare'];
  return { game, state, actor, actions: [{ type: 'skill', skillId: 'tea', x: actor.x, y: actor.y }, { type: 'switch_weapon', itemId: 'spare' }, { type: 'use_item' }] };
}

for (const [label, fields] of [
  ['red', { team: 'red' }], ['summon', { summoned: true }],
  ['mind control', { mods: [{ controlPolicy: { mindControl: 'berserk' } }] }],
]) test(`${label}: all three item actions are refused`, () => {
  const { state, actor, actions } = fixture();
  for (const action of actions) {
    assert.equal(preview(state, action, { actingUnit: actor }).ok, true, action.type);
    Object.assign(actor, fields);
    assert.match(preview(state, action, { actingUnit: actor }).error ?? '', /不能使用道具/, action.type);
    for (const field of Object.keys(fields)) field === 'team' ? actor.team = 'blue' : delete actor[field];
  }
});

test('AI unit views do not list the entire battle backpack catalog', () => {
  const { state, actor } = fixture();
  const { allUnits } = battleAiPayload(state).battle;
  assert.deepEqual(allUnits.filter(unit => unit.skills.some(skill => skill.id === 'tea')).map(unit => unit.id), [actor.id]);
});
