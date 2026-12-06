// @tier L2 | module: shared_turn_victory
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGameAPI } from '../src/api/game_api.js';
import { validateState } from '../src/api/validation.js';
import { grantStatus } from '../src/core/combat.js';
import { updatePoolCurrent, updatePoolMax } from '../src/core/vm-pools.js';
import { buildScenario } from '../src/presets/scenarios.js';

function battle({ enemyHp = 1, prepare } = {}) {
  const state = buildScenario('ruins');
  const [first, second, third] = Object.values(state.units).filter(unit => unit.team === 'blue');
  const [enemy, ...others] = Object.values(state.units).filter(unit => unit.team === 'red');
  state.order = [first, second, third, enemy, ...others].map(unit => unit.id);
  state.turn = 0;
  state.vm.activePhaseId = first.id;
  state.grid = state.grid.map(row => row.map(() => ({ kind: 'floor', z: 0 })));
  state.covers = {}; state.interactives = {}; state.zones = {};
  for (const [i, unit] of Object.values(state.units).entries()) Object.assign(unit, { x: i, y: 1, ap: unit === first ? 2 : 0 });
  Object.assign(enemy, { x: first.x, y: 2 });
  for (const unit of [enemy, ...others]) updatePoolCurrent(state, unit.pools.hp, 'set', unit === enemy ? enemyHp : 0);
  const weapon = state.equipment[state.items[first.mainHand ?? first.weapon].templateId];
  weapon.damage = { count: 1, sides: 1, bonus: 4, type: 'true' };
  first.mods = [{ flags: ['guaranteed_hit'] }];
  prepare?.({ state, first, second, third, enemy });
  const game = createGameAPI();
  game.createBattle({ kind: 'custom_state', state });
  return { game, first, second, third, enemy };
}

function play(game, action) {
  const result = game.playAction(action);
  assert.equal(result.ok, true, result.error);
  return game.getBattleState();
}
const end = { type: 'end' };
const ask = { op: 'ask', chooser: 'self', kind: 'number', prompt: '确认结算', min: 0, max: 1, out: 'choice', aiPolicy: 'max' };
const attack = target => ({ type: 'attack', targetId: target.id, x: target.x, y: target.y });
const openWindow = ({ game, first, second }) => {
  const state = play(game, { type: 'move', actorId: second.id, x: second.x, y: second.y + 1 });
  assert.deepEqual(state.vm.sharedTurn.started, [first.id, second.id]);
};
function restore(game) {
  const snapshot = JSON.parse(JSON.stringify(game.exportBattleSnapshot()));
  const loaded = createGameAPI();
  loaded.restoreBattleSnapshot(snapshot);
  assert.equal(JSON.stringify(loaded.exportBattleSnapshot()), JSON.stringify(snapshot));
  assert.equal(loaded.exportBattleReportText(), game.exportBattleReportText());
  return loaded;
}
function victory(state, actor, enemy, outcome = 'blue') {
  assert.equal(state.units[enemy.id].hp, 0);
  assert.equal(state.outcome, outcome);
  for (const key of ['sharedTurn', 'activePhaseId', 'endingTurn', 'endingPhase']) assert.equal(Object.hasOwn(state.vm, key), false, key);
  assert.equal(state.units[actor.id].ap, 0);
  assert.equal(state.logs.filter(log => log.type === 'outcome').length, 1);
  validateState(state);
}

test('first ally wins immediately with AP remaining and an unstarted ally; snapshot replays exactly', () => {
  const fixture = battle();
  const { game, first, third, enemy } = fixture;
  openWindow(fixture);
  const state = play(game, { ...attack(enemy), actorId: first.id });
  assert.equal(state.logs.findLast(log => log.type === 'action').detail.remainingAP, 1);
  assert.ok(!state.logs.some(log => log.type === 'turn' && log.actor === third.id));
  victory(state, first, enemy);
  restore(game);
});

test('nonlethal attack keeps the window; ending each ally hands the turn to the enemy', () => {
  const fixture = battle({ enemyHp: 1000, prepare({ state, enemy }) {
    updatePoolMax(state, enemy.pools.hp, 'set_max', 1000);
    updatePoolCurrent(state, enemy.pools.hp, 'set', 1000);
  } });
  const { game, first, second, third, enemy } = fixture;
  openWindow(fixture);
  const injured = play(game, { ...attack(enemy), actorId: first.id });
  assert.ok(injured.units[enemy.id].hp > 0 && injured.units[enemy.id].hp < 1000, `remaining enemy HP: ${injured.units[enemy.id].hp}`);
  assert.equal(injured.outcome, null);
  for (const next of [second, third, enemy]) {
    const state = play(game, end);
    assert.equal(state.order[state.turn], next.id);
    assert.equal(state.outcome, null);
    validateState(state);
  }
  assert.equal(Object.hasOwn(game.getBattleState().vm, 'sharedTurn'), false);
  restore(game);
});

test('a post-hit choice keeps victory pending until answered, even after enemy HP reaches zero', () => {
  const fixture = battle({ prepare({ first }) {
    first.rules = [{ id: 'confirm_kill', hook: 'after_action', program: [ask] }];
  } });
  const { game, first, enemy } = fixture;
  openWindow(fixture);
  const waiting = play(game, { ...attack(enemy), actorId: first.id });
  assert.equal(waiting.units[enemy.id].hp, 0);
  assert.equal(waiting.outcome, null);
  assert.ok(waiting.vm.pendingAsk);
  assert.ok(waiting.vm.sharedTurn);
  validateState(waiting);
  const loaded = restore(game);
  const answer = { type: 'answer', askId: waiting.vm.pendingAsk.askId, value: 1 };
  victory(play(game, answer), first, enemy);
  victory(play(loaded, answer), first, enemy);
  assert.deepEqual(loaded.exportBattleSnapshot(), game.exportBattleSnapshot());
});

test('a lethal turn-end status waits for its choice without changing the turn cursor', () => {
  const fixture = battle({ prepare({ state, first, enemy }) {
    state.statusTemplates ??= {};
    state.statusTemplates.closing_dot = { id: 'closing_dot', name: '回合末伤害', rules: [{ id: 'closing_dot', hook: 'turn_end',
      program: [{ op: 'damage', target: 'source', amount: 10, damageType: 'true' }, ask] }] };
    grantStatus(state, first, 'closing_dot', { sourceId: enemy.id });
  } });
  const { game, first, enemy } = fixture;
  openWindow(fixture);
  const waiting = play(game, { ...end, actorId: first.id });
  assert.equal(waiting.order[waiting.turn], first.id);
  assert.equal(waiting.vm.endingTurn, first.id);
  assert.equal(waiting.units[enemy.id].hp, 0);
  assert.equal(waiting.outcome, null);
  validateState(waiting);
  const loaded = restore(game);
  const answer = { type: 'answer', askId: waiting.vm.pendingAsk.askId, value: 1 };
  const finished = play(loaded, answer);
  victory(finished, first, enemy);
  assert.equal(finished.logs.filter(log => log.type === 'end' && log.actor === first.id).length, 1);
});
