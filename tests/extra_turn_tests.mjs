// @tier L2 | module: extra_turn
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScenario } from '../src/presets/scenarios.js';
import { createGameAPI } from '../src/api/game_api.js';
import { currentUnit, applyAction } from '../src/core/combat.js';
import { dispatchVMHook } from '../src/core/vm-runtime.js';
import { updatePoolCurrent } from '../src/core/vm-pools.js';

const end = { type: 'end' };
const grant = (options = {}) => ({ op: 'grant_turn', target: 'self', ...options });
const skill = (slot, ...program) => ({ name: '测试行动', ap: 1, slot, target: 'self', range: 0, shape: 'single', rules: [{ id: 'use', hook: 'active', program }] });
const cast = (unit, skillId) => ({ type: 'skill', skillId, x: unit.x, y: unit.y });
const add = (pool, amount = 1) => ({ op: 'resource', pool, amount, mode: 'add', target: 'self' });
function game(state) {
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  return api;
}
function play(api, action) {
  const result = api.playAction(action);
  assert.ok(result.ok, result.error);
  return api.getBattleState();
}
function restore(api) {
  const saved = JSON.stringify(api.exportBattleSnapshot());
  const loaded = createGameAPI();
  loaded.restoreBattleSnapshot(JSON.parse(saved));
  assert.equal(JSON.stringify(loaded.exportBattleSnapshot()), saved);
  assert.equal(loaded.exportBattleReportText(), api.exportBattleReportText());
  return loaded;
}

test('out-of-turn kill grants a bonus phase without consuming the killer’s ordinary initiative', () => {
  const state = buildScenario('ruins');
  const killer = state.units.oracle;
  const actor = currentUnit(state);
  killer.rules = [
    { id: 'counter', hook: 'after_action', listenScope: 'board', usesPerRound: 1, program: [
      { op: 'damage', target: { from: 'units', where: "candidate.id == 'scout'" }, damageType: 'true', amount: 50000 },
    ] },
    { id: 'bonus', hook: 'on_kill', program: [grant()] },
  ];
  const api = game(state);
  const queued = play(api, { type: 'brace' });
  assert.equal(queued.units.scout.hp, 0);
  assert.equal(currentUnit(queued).id, actor.id);
  assert.equal(queued.vm.extraTurnQueue[0].unitId, killer.id);
  const extra = play(api, end);
  assert.equal(currentUnit(extra).id, killer.id);
  assert.equal(extra.turn, 0);
  const normal = play(api, end);
  assert.equal(currentUnit(normal).id, killer.id);
  assert.equal(normal.turn, 1);
  assert.ok(!normal.vm.activeExtraTurn);
  restore(api);
});

test('dead or fled beneficiaries are discarded before a valid ticket takes control', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  actor.rules = [{ id: 'order', hook: 'turn_end', program: [
    ...['scout', 'raider', 'ranger'].map(id => grant({ target: { from: 'units', where: `candidate.id == '${id}'` } })),
    { op: 'damage', target: { from: 'units', where: "candidate.id == 'scout'" }, damageType: 'true', amount: 50000 },
  ] }];
  state.units.raider.fled = true;
  const api = game(state);
  const extra = play(api, end);
  assert.equal(currentUnit(extra).id, 'ranger');
  assert.deepEqual(extra.vm.extraTurnCounts, { ranger: 1 });
  assert.deepEqual(extra.vm.extraTurnQueue, []);
  restore(api);
});

test('prepaid attack quota allows two independently targeted attacks after an action, then resets', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  actor.skills.push('prepare', 'strike');
  state.skills.prepare = skill('action', add('attack'));
  state.skills.strike = { ...skill('attack', { op: 'damage', target: 'target', damageType: 'true', amount: 1 }), target: 'any', range: 10 };
  const api = game(state);
  const ready = play(api, cast(actor, 'prepare')).units[actor.id];
  assert.deepEqual(ready.turnQuota, { attack: 2, action: 1 });
  assert.equal(ready.ap, 2);
  for (const id of ['oracle', 'ranger']) {
    const target = state.units[id];
    const after = play(api, { ...cast(target, 'strike'), targetId: id });
    assert.equal(after.units[id].hp, target.hp - 1);
  }
  assert.equal(api.getBattleState().units[actor.id].used.attack, 2);
  assert.equal(api.previewAction(cast(actor, 'strike')).ok, false);
  for (let n = 0; n < state.order.length; n++) play(api, end);
  assert.deepEqual(api.getBattleState().units[actor.id].turnQuota, { attack: 1, action: 1 });
  restore(api);
});

test('extra owner takes control before next initiative, round-end tickets wait and preserve FIFO', () => {
  const state = buildScenario('ruins');
  const owner = currentUnit(state);
  const order = [...state.order];
  const queue = (id, timing) => {
    owner.rules = [{ id: 'offer', hook: 'turn_start', program: [grant({ target: 'target', timing })] }];
    dispatchVMHook(state, 'turn_start', { actorId: owner.id, targetId: id });
    delete owner.rules;
  };
  queue('ranger', 'round_end');
  queue('scout', 'after_current');
  queue('oracle', 'after_current');
  const serial = state.vm.turnSerial;
  for (const [n, id] of ['scout', 'oracle'].entries()) {
    applyAction(state, end);
    assert.equal(currentUnit(state).id, id);
    assert.equal(state.turn, 0);
    assert.equal(state.vm.turnSerial, serial + n + 1);
    assert.deepEqual(state.order, order);
  }
  for (const id of order.slice(1)) {
    applyAction(state, end);
    assert.equal(currentUnit(state).id, id);
    assert.ok(!state.vm.activeExtraTurn);
  }
  applyAction(state, end);
  assert.equal(state.vm.activeExtraTurn.timing, 'round_end');
  assert.equal(currentUnit(state).id, 'ranger');
  assert.equal(state.round, 1);
  applyAction(state, end);
  assert.equal(state.round, 2);
  assert.deepEqual(state.vm.extraTurnCounts, {});
});

test('same cursor refreshes per-turn rules, retains round limits and ticks a one-turn buff exactly once', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  actor.skills.push('bonus', 'once', 'round_once');
  state.skills.bonus = skill('action', { op: 'apply_status', target: 'self', statusId: 'guarded', turns: 1 }, grant());
  for (const [name, limit] of [['once', 'usesPerTurn'], ['round_once', 'usesPerRound']]) {
    const ability = state.skills[name] = { ...skill('action', add('mp')), ap: 0 };
    ability.rules[0][limit] = 1;
  }
  const api = game(state);
  for (const name of ['once', 'round_once']) {
    play(api, cast(actor, name));
    assert.equal(api.previewAction(cast(actor, name)).ok, false);
  }
  const normal = play(api, cast(actor, 'bonus'));
  assert.equal(normal.units[actor.id].statuses.guarded.appliedTurnSerial, normal.vm.turnSerial);
  const extra = play(api, end);
  assert.equal(extra.units[actor.id].statuses.guarded.remainingTurns, 1);
  assert.ok(api.previewAction(cast(actor, 'once')).ok);
  assert.equal(api.previewAction(cast(actor, 'round_once')).ok, false);
  play(api, cast(actor, 'once'));
  const next = play(api, end);
  assert.equal(next.units[actor.id].statuses.guarded, undefined);
  assert.deepEqual(next.tape.map(record => record.turnSerial), [1, 1, 1, 2]);
  restore(api);
});

test('an extra phase cannot spend a suspended phase’s per-turn use twice', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  actor.skills.push('once');
  state.skills.once = skill('attack', grant());
  state.skills.once.rules[0].usesPerTurn = 1;
  const api = game(state);
  play(api, { type: 'brace', actorId: 'oracle' });
  const use = { ...cast(actor, 'once'), actorId: actor.id };
  play(api, use);
  play(api, use);
  const resumed = play(api, end);
  assert.equal(resumed.units[actor.id].ap, 1);
  assert.equal(resumed.units[actor.id].used.attack, 1);
  assert.equal(api.previewAction(use).usesLeft, 0);
  restore(api);
});

for (const allowChain of [false, true]) {
  test(`turn_start chain terminates at ${allowChain ? 2 : 1} extra starts`, () => {
    const state = buildScenario('ruins');
    const owner = state.units.oracle;
    owner.rules = [{ id: 'bonus', hook: 'turn_start', program: [grant({ allowChain })] }];
    const api = game(state);
    play(api, end);
    for (let i = 1; i <= (allowChain ? 2 : 1); i++) {
      const extra = play(api, end);
      assert.equal(extra.vm.activeExtraTurn.unitId, owner.id);
      assert.equal(extra.vm.extraTurnCounts[owner.id], i);
    }
    const after = play(api, end);
    assert.equal(currentUnit(after).id, state.order[2]);
    assert.ok(after.logs.some(entry => entry.type === 'warning' && entry.detail.unitId === owner.id));
    restore(api);
  });
}

test('a ticket created by round_end runs once before the next round', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  actor.rules = [{ id: 'tail', hook: 'round_end', program: [grant()] }];
  const api = game(state);
  for (const id of state.order) play(api, end);
  const extra = api.getBattleState();
  assert.equal(extra.vm.activeExtraTurn.unitId, actor.id);
  assert.equal(extra.round, 1);
  const next = play(restore(api), end);
  assert.equal(next.round, 2);
  assert.equal(next.logs.filter(log => log.type === 'extra_turn_queued').length, 1);
});

test('turnSerial isolates current tape records across two phases sharing an actor and index', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  actor.skills.push('bonus');
  state.skills.bonus = skill('attack', grant());
  actor.rules = [{ id: 'tape', hook: 'turn_end', filter: 'event.extraTurn', program: [
    { op: 'for_each', select: { from: 'tape', where: 'candidate.turnSerial == turnSerial && candidate.actorId == self.id' }, body: [add('mp')] },
  ] }];
  updatePoolCurrent(state, actor.pools.mp, 'set', 0);
  const api = game(state);
  play(api, cast(actor, 'bonus'));
  play(api, end);
  play(api, { type: 'brace' });
  assert.equal(play(api, end).units[actor.id].mp, 1);
  restore(api);
});

const choose = { op: 'ask', chooser: 'self', kind: 'number', out: 'n', min: 0, max: 1, prompt: '追加', aiPolicy: 'min' };
const mark = (name, value) => ({ op: 'let', name, value, scope: 'owner' });
for (const hook of ['turn_start', 'turn_end']) {
  test(`solo ${hook} ask restores through JSON and replay without duplicating start or end`, () => {
    const state = buildScenario('ruins');
    const owner = currentUnit(state);
    owner.protagonist = true;
    owner.rules = [{ id: 'ask', hook, filter: 'event.extraTurn && event.soloTurn && self.inExtraTurn', program: [choose, mark('result', 'vars.n')] }];
    owner.skills.push('again');
    state.skills.again = skill('attack', grant({ solo: true }));
    const api = game(state);
    play(api, cast(owner, 'again'));
    play(api, end);
    if (hook === 'turn_end') play(api, end);
    const waiting = api.getBattleState();
    assert.equal(waiting.vm.pendingAsk.prompt, '追加');
    const loaded = restore(api);
    const answer = { type: 'answer', askId: waiting.vm.pendingAsk.askId, value: 1 };
    for (const instance of [api, loaded]) {
      play(instance, answer);
      if (hook === 'turn_start') play(instance, end);
      const after = instance.getBattleState();
      assert.deepEqual(after.units[owner.id].vars.result, { type: 'literal', value: 1 });
      assert.equal(currentUnit(after).id, state.order[1]);
      assert.equal(after.logs.filter(log => log.type === 'turn' && log.detail.extraTurn).length, 1);
      assert.equal(after.logs.filter(log => log.type === 'end' && log.actor === owner.id).length, 2);
    }
    assert.equal(JSON.stringify(api.exportBattleSnapshot()), JSON.stringify(loaded.exportBattleSnapshot()));
    assert.equal(api.exportBattleReportText(), loaded.exportBattleReportText());
    restore(loaded);
  });
}

for (const solo of [true, false]) {
  test(`shared window resumes both original budgets and anchor clocks with solo=${solo}`, () => {
    const state = buildScenario('ruins');
    const owner = currentUnit(state);
    const ally = state.units.oracle;
    owner.skills.push('summon', 'again');
    state.skills.summon = skill('action', { op: 'spawn', entityKind: 'unit', spec: { turnMode: 'linked_group', remainingTurns: 4, durationUnit: 'anchor_turns' } });
    state.skills.again = skill('attack', grant({ solo }));
    const api = game(state);
    const spawned = play(api, cast(owner, 'summon'));
    const pet = Object.values(spawned.units).find(unit => unit.summoned);
    const move = { type: 'move', actorId: ally.id };
    const cell = api.previewAction(move).cells.find(cell => cell.steps === 1);
    const moved = play(api, { ...move, x: cell.x, y: cell.y });
    const extra = play(api, { ...cast(owner, 'again'), actorId: owner.id });
    assert.ok(extra.vm.suspendedSharedTurn);
    assert.ok(!extra.vm.sharedTurn);
    assert.equal(extra.vm.activeExtraTurn.solo, solo);
    assert.equal(api.previewAction(move).ok, false);
    assert.equal(api.previewAction({ type: 'move', actorId: pet.id }).ok, !solo);
    assert.equal(extra.units[owner.id].ap, 2);
    const loaded = restore(api);
    const resumed = play(loaded, end);
    assert.deepEqual(resumed.vm.sharedTurn.started, [owner.id, ally.id]);
    assert.deepEqual(resumed.units[ally.id], moved.units[ally.id]);
    assert.equal(resumed.units[owner.id].ap, 0);
    assert.equal(resumed.units[pet.id].remainingTurns, solo ? 4 : 3);
    assert.equal(loaded.previewAction(move).ok, true);
    const finished = play(loaded, end);
    assert.equal(currentUnit(finished).id, ally.id);
    assert.equal(finished.units[pet.id].remainingTurns, solo ? 3 : 2);
    restore(loaded);
  });
}

for (const last of [false, true]) {
  test(`on_kill grants a fresh interactive phase only before victory (last=${last})`, () => {
    const state = buildScenario('ruins');
    const owner = currentUnit(state);
    const target = state.units.scout;
    owner.skills.push('strike');
    state.skills.strike = { ...skill('attack', { op: 'damage', target: 'target', damageType: 'true', amount: 50000 }), target: 'any', range: 10 };
    owner.rules = [{ id: 'reward', hook: 'on_kill', program: [grant({ solo: true })] }];
    if (last) for (const unit of Object.values(state.units)) if (unit.team === 'red' && unit !== target) updatePoolCurrent(state, unit.pools.hp, 'set', 0);
    const api = game(state);
    const killed = play(api, { ...cast(target, 'strike'), targetId: target.id });
    assert.equal(killed.units[target.id].hp, 0);
    assert.ok(!killed.vm.activeExtraTurn);
    if (last) {
      assert.equal(killed.outcome, 'blue');
      assert.equal(killed.vm.extraTurnQueue.length, 0);
      assert.throws(() => api.playAction(end), /战斗已经结束/);
    } else {
      assert.equal(killed.units[owner.id].ap, 1);
      assert.equal(killed.vm.extraTurnQueue.length, 1);
      const extra = play(api, end);
      assert.equal(extra.vm.activeExtraTurn.unitId, owner.id);
      assert.deepEqual(extra.units[owner.id].used, { attack: 0, action: 0 });
      assert.equal(extra.units[owner.id].ap, 2);
      assert.equal(extra.units[owner.id].reactionAvailable, true);
      assert.equal(extra.units[owner.id].moved, 0);
    }
    restore(api);
  });
}
