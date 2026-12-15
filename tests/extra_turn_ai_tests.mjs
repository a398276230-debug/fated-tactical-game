// @tier L2 | module: extra_turn_ai
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAPI } from '../src/api/game_api.js';
import { chooseAction } from '../src/core/ai.js';
import { battleAiPayload, chooseUnitStep, requestBattleAi } from '../src/core/battle-ai.js';
import { applyAction, preview } from '../src/core/combat.js';
import { buildScenario } from '../src/presets/scenarios.js';

function field() {
  const state = buildScenario('ruins');
  const { raider: owner, swordsman: player, scout: member, gunner: next } = state.units;
  state.grid = state.grid.map(row => row.map(() => ({ kind: 'floor', z: 0 })));
  state.covers = {};
  state.interactives = {};
  state.order = [player.id, owner.id, next.id, 'oracle', 'ranger'];
  state.turn = 1;
  state.vm.turnSerial = 2;
  state.vm.activePhaseId = owner.id;
  Object.assign(owner, { x: 1, y: 1, ap: 2, skills: [] });
  Object.assign(player, { x: 2, y: 1 });
  Object.assign(member, { x: 2, y: 2, ap: 2, skills: [], summoned: true, turnMode: 'linked_group',
    turnAnchorId: owner.id, summonGroup: 'guards' });
  return { state, owner, player, member, next };
}

const ticket = (unit, solo) => ({ id: `ticket-${unit.id}`, unitId: unit.id, sourceId: unit.id,
  timing: 'after_current', solo, grantedRound: 1, grantedSerial: 1 });
function extra(solo) {
  const fixture = field();
  const { state, owner } = fixture;
  state.turn = 0; // The regular initiative cursor still points to a player.
  state.vm.activeExtraTurn = ticket(owner, solo);
  state.vm.extraTurnCounts = { [owner.id]: 1 };
  return fixture;
}
const entry = (unit, type, fields = {}) => ({ unitId: unit.id, action: { type, ...fields } });
const reply = (...actions) => async () => JSON.stringify({ actions });
const aim = unit => ({ targetId: unit.id, x: unit.x, y: unit.y });

for (const slot of ['attack', 'action']) test(`AI moves to use a second ${slot} slot, then stops when exhausted`, () => {
  const { state, owner, player } = field();
  for (const unit of Object.values(state.units)) if (unit !== owner && unit !== player) unit.fled = true;
  player.x = 5;
  Object.assign(owner, { ap: 1, apMax: 3, used: { attack: 1, action: 1 }, turnQuota: { attack: 1, action: 1, [slot]: 2 } });
  if (slot === 'action') {
    owner.skills.push('burst');
    state.skills.burst = { name: 'burst', slot, ap: 1, target: 'enemy', range: 1, shape: 'single',
      rules: [{ id: 'burst', hook: 'active', program: [{ op: 'damage', target: 'target', amount: player.hp - 1, damageType: 'true' }] }] };
  }
  const before = structuredClone(state);
  const move = chooseAction(state);
  assert.equal(move.type, 'move');
  assert.deepEqual(state, before);
  applyAction(state, move);
  const follow = chooseUnitStep(state, owner.id);
  assert.equal(follow?.type, slot === 'attack' ? 'attack' : 'skill');
  assert.equal(follow.targetId, player.id);
  assert.equal(preview(state, follow).ok, true);
  applyAction(state, follow);
  assert.equal(owner.used[slot], 2);
  assert.equal(preview(state, follow, { actingUnit: owner }).ok, false);
});

test('battle AI exposes dynamic quota, defaults and a legal multi-attack sequence without changing live state', async () => {
  const { state, owner, member, player, next } = field();
  delete member.turnQuota;
  Object.assign(owner, { ap: 3, apMax: 3, turnQuota: { attack: 2, action: 1 } });
  const before = structuredClone(state);
  const attacks = [entry(owner, 'attack', aim(player)), entry(owner, 'attack', aim(player))];
  const valid = await requestBattleAi(state, async messages => {
    const { battle, actorIds } = JSON.parse(messages[1].content);
    assert.deepEqual(actorIds, [owner.id, member.id, next.id]);
    assert.deepEqual([battle.extraTurn, battle.solo, battle.turnSerial], [false, false, state.vm.turnSerial]);
    assert.deepEqual(battle.units[0].turnQuota, owner.turnQuota);
    assert.deepEqual(battle.units[1].turnQuota, { attack: 1, action: 1 });
    for (const key of ['turnQuota', 'extraTurn', 'solo', 'linked_group']) assert.ok(messages[0].content.includes(key), key);
    return JSON.stringify({ actions: attacks });
  });
  assert.deepEqual(valid, attacks);
  await assert.rejects(requestBattleAi(state, reply(...attacks, attacks[0])), /attack 不合法/);
  assert.deepEqual(state, before);
});

test('solo extra turn controls only the ticket owner and rejects linked commands even for the same initiative owner', async () => {
  const { state, owner, member, player } = extra(true);
  const before = structuredClone(state);
  const { battle, actorIds } = battleAiPayload(state);
  assert.equal(battle.turnUnitId, owner.id);
  assert.deepEqual([battle.extraTurn, battle.solo], [true, true]);
  assert.deepEqual(actorIds, [owner.id]);
  assert.ok(battle.allUnits.some(unit => unit.id === member.id));
  assert.equal(chooseUnitStep(state, member.id), null);
  assert.equal(chooseUnitStep(state, player.id), null);
  assert.equal(chooseAction(state).targetId, player.id);
  const actions = await requestBattleAi(state, reply(entry(owner, 'attack', { ...aim(player), actorId: member.id })));
  assert.deepEqual(actions, [entry(owner, 'attack', aim(player))]);
  assert.deepEqual(state, before);
  state.turn = state.order.indexOf(owner.id);
  assert.equal(chooseUnitStep(state, member.id), null);
  await assert.rejects(requestBattleAi(state, reply(entry(member, 'attack', aim(player)))));
});

test('non-solo extra turn previews the linked actor itself and routes its action without crossing the ticket boundary', async () => {
  const { state, owner, member, player } = extra(false);
  owner.ap = 0;
  owner.used = { attack: 1, action: 1 };
  const before = structuredClone(state);
  const { battle, actorIds } = battleAiPayload(state);
  assert.deepEqual(actorIds, [owner.id, member.id]);
  assert.equal(battle.solo, false);
  const [anchor, linked] = battle.units;
  assert.equal(linked.turnAnchorId, owner.id);
  assert.equal(linked.turnMode, 'linked_group');
  assert.equal(linked.summonGroup, member.summonGroup);
  assert.ok(!anchor.actions.includes('attack') && linked.actions.includes('attack'));
  const move = preview(state, { type: 'move', actorId: member.id });
  assert.ok(move.cells.length);
  assert.deepEqual(battle.movement[member.id], move.cells.map(({ x, y }) => [x, y, 0]));
  assert.equal(chooseUnitStep(state, member.id)?.actorId, member.id);
  const actions = await requestBattleAi(state, reply(entry(member, 'attack', aim(player)), entry(owner, 'end'), entry(owner, 'end')));
  assert.deepEqual(actions, [entry(member, 'attack', { ...aim(player), actorId: member.id }), entry(owner, 'end')]);
  assert.deepEqual(state, before);
});

test('extra turns exclude mind-controlled members from external plans and keep their local control', async () => {
  const { state, owner, member, player } = extra(false);
  member.turnMode = 'linked_each';
  assert.deepEqual(battleAiPayload(state).actorIds, [owner.id, member.id]);
  member.mods = [{ controlPolicy: { mindControl: 'berserk' } }];
  assert.deepEqual(battleAiPayload(state).actorIds, [owner.id]);
  assert.equal(chooseUnitStep(state, member.id)?.actorId, member.id);
  await assert.rejects(requestBattleAi(state, reply(entry(member, 'attack', aim(player)))), /不能控制/);
  owner.mods = member.mods;
  assert.deepEqual(await requestBattleAi(state, () => assert.fail('unexpected request')), []);
});

test('a newly activated ticket starts a fresh AI plan even for the same unit', async () => {
  const { state, owner } = field();
  state.vm.extraTurnQueue = [ticket(owner, true)];
  const end = entry(owner, 'end');
  assert.deepEqual(await requestBattleAi(state, reply(end, end)), [end]);
});

test('grant_turn and turn_start quota drive two deterministic stepEnemy attacks from a restored ticket', () => {
  const state = buildScenario('ruins');
  const { swordsman: player, raider: enemy } = state.units;
  Object.assign(enemy, { x: 2, y: 2, skills: [], mods: [{ locks: ['move'] }],
    rules: [{ id: 'bonus', hook: 'turn_start', filter: 'event.extraTurn',
      program: [{ op: 'resource', target: 'self', pool: 'attack', mode: 'add', amount: 1 }] }] });
  player.skills.push('invite');
  state.skills.invite = { name: 'invite', target: 'enemy', shape: 'single', range: 2, slot: 'action', ap: 1,
    rules: [{ id: 'invite', hook: 'active', program: [{ op: 'grant_turn', target: 'target', solo: true }] }] };
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  assert.ok(api.playAction({ type: 'skill', skillId: 'invite', ...aim(enemy) }).ok);
  assert.ok(api.playAction({ type: 'end' }).ok);
  const saved = JSON.parse(JSON.stringify(api.exportBattleSnapshot()));
  assert.equal(saved.state.order[saved.state.turn], player.id);
  assert.equal(saved.state.vm.activeExtraTurn.unitId, enemy.id);
  assert.equal(saved.state.units[enemy.id].turnQuota.attack, 2);
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(saved);
  for (const game of [api, restored]) {
    for (const count of [1, 2]) {
      assert.ok(game.stepEnemy().ok);
      const after = game.getBattleState();
      assert.equal(after.units[enemy.id].used.attack, count);
      const last = after.tape.at(-1);
      assert.deepEqual([last.actorId, last.actionType, last.turnSerial], [enemy.id, 'attack', saved.state.vm.turnSerial]);
    }
  }
  assert.deepEqual(restored.exportBattleSnapshot(), api.exportBattleSnapshot());
});

test('player extra turn, pending choices and completed games never invoke external AI', async () => {
  const { state, player } = field();
  for (const patch of [{ vm: { ...state.vm, activeExtraTurn: ticket(player, false) } },
    { vm: { ...state.vm, pendingAsk: {} } }, { outcome: 'red' }]) {
    const blocked = { ...state, ...patch };
    assert.deepEqual(await requestBattleAi(blocked, () => assert.fail('unexpected request')), []);
    assert.deepEqual(battleAiPayload(blocked).actorIds, []);
  }
});
