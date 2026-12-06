// @tier L2 | module: movement_reaction_segments
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, grantStatus, preview } from '../src/core/combat.js';
import { buildScenario } from '../src/presets/scenarios.js';
import { updatePoolCurrent } from '../src/core/vm-pools.js';
import { createGameAPI } from '../src/api/game_api.js';
import { mediumZone } from '../src/core/element-media.js';

function field({ two = false, lethal = false } = {}) {
  const state = buildScenario('ruins');
  const mover = state.units.swordsman, a = state.units.scout, b = state.units.raider;
  const units = Object.values(state.units);
  for (const unit of units) if (![mover, a, ...(two ? [b] : [])].includes(unit)) {
    updatePoolCurrent(state, unit.pools.hp, 'set', 0);
    unit.x = 9; unit.y = 9;
  }
  state.grid = state.grid.map((row, y) => row.map((_, x) => ({ kind: y === 0 || y === 1 && x === 3 || y === 9 ? 'floor' : 'wall', z: 0 })));
  state.covers = {}; state.interactives = {}; state.zones = {};
  Object.assign(mover, { x: 0, y: 0, ap: 2, used: { attack: 0, action: 0 }, move: 7, rawMove: 7, moveM: 14 });
  if (lethal) updatePoolCurrent(state, mover.pools.hp, 'set', 1);
  Object.assign(a, { x: 3, y: 1, reactionAvailable: true });
  if (two) Object.assign(b, { x: 3, y: 1, reactionAvailable: true });
  for (const watcher of [a, ...(two ? [b] : [])]) {
    const id = `watch_${watcher.id}`;
    state.items[id] = { id, templateId: 'watch_weapon', ownerId: watcher.id };
    state.equipment.watch_weapon = { name: '守望弓', kind: 'weapon', rangeType: 'ranged', range: 2,
      accuracy: 100, damage: { count: 0, sides: 0, bonus: 100, type: 'true' } };
    watcher.mainHand = watcher.weapon = id;
    watcher.mods = [{ flags: ['guaranteed_hit'] }];
    grantStatus(state, watcher, 'overwatch', { sourceId: watcher.id, vars: { watchRange: 1 } });
  }
  state.turn = state.order.indexOf(mover.id);
  return { state, mover, a, b };
}
const action = { type: 'move', x: 6, y: 0 };
const movement = logs => logs.filter(row => ['move', 'sprint', 'disengage', 'jump'].includes(row.type));
const shots = logs => logs.filter(row => row.type === 'overwatch' && row.detail?.targetId);

test('crossing a watched square fires at that square before the remaining movement segment', () => {
  const { state, mover, a } = field();
  const prior = structuredClone(state);
  assert.equal(preview(state, action).ok, true);
  assert.deepEqual(state, prior);
  const logs = applyAction(state, action), [shot] = shots(logs);
  assert.equal(shot?.detail.targetId, mover.id);
  assert.equal(shot.actor, a.id);
  const segments = movement(logs);
  assert.deepEqual(segments.map(row => row.detail.steps), [3, 3]);
  assert.deepEqual(segments.map(row => row.detail.segment), [true, true]);
  assert.deepEqual(segments.map(row => [row.detail.from.x, row.detail.to.x]), [[0, 3], [3, 6]]);
  assert.ok(logs.indexOf(segments[0]) < logs.indexOf(shot) && logs.indexOf(shot) < logs.indexOf(segments[1]));
  assert.equal(mover.moveSpentPermille, 6000);
  assert.equal(mover.ap, 2);
  assert.equal(a.reactionAvailable, false);
  assert.deepEqual(applyAction(prior, action), logs);
  assert.deepEqual(prior, state);
});

test('two watchers at one landing fire in ID order; a lethal first shot leaves the next reaction intact', () => {
  for (const lethal of [false, true]) {
    const { state, mover, a, b } = field({ two: true, lethal });
    const logs = applyAction(state, action);
    assert.deepEqual(shots(logs).map(row => row.actor), lethal ? [b.id] : [b.id, a.id]);
    assert.equal(mover.x, lethal ? 3 : 6);
    assert.equal(a.reactionAvailable, lethal);
    assert.equal(movement(logs).reduce((total, row) => total + row.detail.steps, 0), lethal ? 3 : 6);
  }
});

test('a jump checks only its landing, logs it before shooting, and spends one slot', () => {
  const { state, mover } = field();
  for (const [x, expected] of [[2, 0], [3, 1]]) {
    const copy = structuredClone(state), jump = { type: 'jump', x, y: 0 };
    assert.equal(preview(copy, jump).ok, true);
    const logs = applyAction(copy, jump);
    assert.equal(shots(logs).length, expected);
    assert.equal(movement(logs).length, 1);
    if (expected) assert.ok(logs.indexOf(movement(logs)[0]) < logs.indexOf(shots(logs)[0]));
    assert.equal(copy.units[mover.id].used.action, 1);
  }
});

test('an ask at the real landing survives snapshot restore and an explicit refusal is not charged', () => {
  for (const value of ['react', 'hold']) {
    const { state, mover, a } = field();
    mover.team = 'red'; a.team = 'blue'; a.reactionPolicy = 'ask';
    const game = createGameAPI(); game.createBattle({ kind: 'custom_state', state });
    assert.equal(game.playAction(action).ok, true);
    const waiting = game.getBattleState(), ask = waiting.vm.pendingAsk;
    assert.equal(waiting.units[mover.id].x, 3);
    assert.equal(waiting.units[a.id].reactionAvailable, true);
    assert.equal(ask.chooserId, a.id);
    const saved = JSON.parse(JSON.stringify(game.exportBattleSnapshot()));
    const restored = createGameAPI(); restored.restoreBattleSnapshot(saved);
    const answer = { type: 'answer', askId: ask.askId, value };
    assert.equal(game.playAction(answer).ok, true);
    assert.equal(restored.playAction(answer).ok, true);
    const final = game.getBattleState();
    assert.equal(final.units[mover.id].x, 6);
    assert.equal(final.units[a.id].reactionAvailable, value === 'hold');
    assert.equal(shots(final.logs).length, value === 'react' ? 1 : 0);
    assert.deepEqual(restored.exportBattleSnapshot(), game.exportBattleSnapshot());
    assert.equal(restored.exportBattleReportText(), game.exportBattleReportText());
  }
});

test('disengage remains susceptible to ranged watches; surprise or hold keeps one unsplit move', () => {
  const first = field();
  assert.equal(shots(applyAction(first.state, { ...action, type: 'disengage' })).length, 1);
  for (const policy of ['surprised', 'hold']) {
    const { state, mover, a } = field();
    if (policy === 'surprised') a.surprised = true;
    else { mover.team = 'red'; a.team = 'blue'; a.reactionPolicy = 'hold'; }
    const logs = applyAction(state, action);
    assert.equal(shots(logs).length, 0);
    assert.equal(movement(logs).length, 1);
    assert.equal(movement(logs)[0].detail.segment, undefined);
    assert.equal(a.reactionAvailable, true);
    assert.ok(a.statuses.overwatch);
  }
});

test('ice logs the traversed prefix before a save and never includes an unentered cell', () => {
  const { state, mover, a } = field();
  delete a.statuses.overwatch;
  state.zones.ice = { ...mediumZone('ice'), id: 'ice', area: { shape: 'cells', cells: [{ x: 3, y: 0 }] } };
  mover.rules = [{ id: 'fall', hook: 'before_check', filter: "event.statusId == 'prone'", program: [{ op: 'mutate_event', patch: { forceOutcome: 'fail' } }] }];
  const logs = applyAction(state, action);
  const prefix = movement(logs)[0];
  assert.ok(logs.indexOf(prefix) < logs.findIndex(row => row.type === 'save'));
  assert.deepEqual(prefix.detail.path.map(point => point.x), [1, 2]);
  assert.equal(mover.x, 2);
  assert.equal(mover.moveSpentPermille, 2000);
});
