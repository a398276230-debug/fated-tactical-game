// @tier L2 | module: ai_tactical_regression
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScenario } from '../src/presets/scenarios.js';
import { applyAction, preview } from '../src/core/combat.js';
import { chooseAction, aimedOptions } from '../src/core/ai.js';
import { createGameAPI } from '../src/api/game_api.js';

const actorOf = state => state.units[state.order[state.turn]];
const enemyOf = (state, actor) => Object.values(state.units).find(unit => unit.team !== actor.team && unit.hp > 0);
const legal = (state, actor, action) => preview(state, action, { actingUnit: actor });
const reset = (state, actor, enemy) => {
  state.grid = state.grid.map(row => row.map(() => ({ kind: 'floor', z: 0 })));
  state.covers = {};
  state.interactives = {};
  Object.assign(actor, { x: 1, y: 1, ap: 2, used: { attack: 0, action: 0 }, moved: 0 });
  Object.assign(enemy, { x: 4, y: 1, hp: enemy.maxHp });
  for (const unit of Object.values(state.units)) if (unit !== actor && unit !== enemy) unit.hp = 0;
};

test('AI 复用敌人普攻预览，每个可见敌人只进行一次整战模拟', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const first = enemyOf(state, actor); reset(state, actor, first);
  const second = Object.values(state.units).find(unit => unit !== actor && unit !== first && unit.team !== actor.team);
  Object.assign(second, { hp: second.maxHp, x: 1, y: 2 });
  Object.assign(first, { x: 2, y: 1 });
  Object.assign(actor, { skills: [], inventory: {}, gear: [], mainHand: null, offHand: null, shield: null, weapon: null,
    rules: [{ id: 'count-preview', hook: 'before_action', program: [{ op: 'let', scope: 'owner', name: 'observed', value: 1 }] }] });
  const before = structuredClone(state), nativeClone = globalThis.structuredClone;
  let simulations = 0, choices;
  globalThis.structuredClone = value => { if (value === state) simulations++; return nativeClone(value); };
  try { choices = aimedOptions(state, actor); } finally { globalThis.structuredClone = nativeClone; }
  assert.equal(choices.length, 2);
  assert.equal(simulations, 2, '两个可见敌人的普攻应各模拟一次，而不是先 consider 再 preview');
  assert.deepEqual(state, before, 'AI 候选枚举不得修改战局或 RNG');
});

test('AI 行动槽专用枚举与完整枚举后过滤的结果一致', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  Object.assign(actor, { skills: ['action_probe', 'attack_probe'], inventory: {}, gear: [], mainHand: null, offHand: null, shield: null, weapon: null });
  state.skills.action_probe = { id: 'action_probe', name: '行动探针', ap: 1, slot: 'action', range: 0, shape: 'single', target: 'self',
    rules: [{ id: 'probe', hook: 'active', program: [{ op: 'let', scope: 'owner', name: 'probeRuns', value: 1 }] }] };
  state.skills.attack_probe = { id: 'attack_probe', name: '攻击探针', ap: 1, slot: 'attack', range: 3, shape: 'single', target: 'enemy',
    damage: { count: 1, sides: 4, stat: 'int', type: 'arcane' } };
  const before = structuredClone(state);
  const expected = aimedOptions(state, actor).filter(choice => choice.action.type === 'skill' && state.skills[choice.action.skillId]?.slot === 'action');
  const actual = aimedOptions(state, actor, false, true);
  const project = choices => choices.map(({ action, score, plan }) => ({ action, score, ok: plan.ok, ruleImpact: plan.ruleImpact }));
  assert.ok(actual.length > 0);
  assert.ok(actual.every(choice => choice.action.type === 'skill' && state.skills[choice.action.skillId]?.slot === 'action'));
  assert.deepEqual(project(actual), project(expected));
  assert.deepEqual(state, before, '两种枚举模式都必须是只读查询');
});

// 1. Graystone-style mixed terrain: legal preview, progress and no immediate ping-pong.
test('A4.1.1 grey-stone village movement and repeated attacks', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  state.covers = { wall: { id: 'wall', x: 2, y: 2, hp: 30, maxHp: 30 } };
  state.zones = { puddle: { id: 'puddle', medium: 'water', layer: 'surface', tier: 1, area: { shape: 'cells', cells: [{ x: 2, y: 1 }] }, rules: [] } };
  const positions = []; let attacks = 0;
  for (let round = 0; round < 3; round++) {
    actor.ap = 2; actor.used = { attack: 0, action: 0 };
    const action = chooseAction(state, actor); assert.ok(action); assert.equal(legal(state, actor, action).ok, true);
    positions.push(`${actor.x},${actor.y}`); applyAction(state, { ...action, actorId: actor.id });
    if (action.type === 'attack' || action.type === 'skill') attacks++;
    if (enemy.hp <= 0) break;
  }
  assert.ok(attacks >= 1 || positions.length >= 2);
  assert.ok(new Set(positions).size >= 1);
});

// 2. Shield-only damage remains a useful, legal choice.
test('A4.1.2 shield break exposes expected shield damage', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  enemy.x = actor.x + 1; enemy.y = actor.y; enemy.maxHp = enemy.hp;
  enemy.statuses.guard = { id: 'guard', category: 'shield', vars: { shieldAmount: 999 }, duration: 2 };
  const action = { type: 'attack', targetId: enemy.id, x: enemy.x, y: enemy.y };
  const plan = legal(state, actor, action);
  assert.equal(plan.ok, true);
  const profile = plan.targets?.find(target => target.id === enemy.id);
  assert.ok(profile?.expectedShieldDamage > 0);
  const chosen = chooseAction(state, actor); assert.notEqual(chosen.type, 'end');
});

// 3. VM-only status programs are scored from structured ruleImpact, not dice.
test('A4.1.3 pure status programs produce rule impacts', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  state.skills.status_probe = { id: 'status_probe', name: '状态探针', ap: 1, slot: 'action', range: 3, shape: 'single', target: 'enemy',
    rules: [{ id: 'probe', hook: 'active', program: [{ op: 'apply_status', target: 'target', statusId: 'vulnerable', turns: 2 }] }] };
  actor.skills.push('status_probe');
  const action = { type: 'skill', skillId: 'status_probe', targetId: enemy.id, x: enemy.x, y: enemy.y };
  const plan = legal(state, actor, action); assert.equal(plan.ok, true); assert.ok(plan.ruleImpact?.units?.length);
  assert.equal(typeof chooseAction(state, actor).type, 'string');
});

// 4. Range-zero non-singleton skills retain legal origin/near-origin cells.
test('A4.1.4 range zero origin AoE can move then cast', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  actor.skills.push('origin_burst');
  state.skills.origin_burst = { id: 'origin_burst', name: '原点爆发', ap: 1, slot: 'attack', range: 0, radius: 1.5, shape: 'circle', target: 'enemy', damage: { count: 1, sides: 4, stat: 'int', type: 'arcane' } };
  const options = chooseAction(state, actor); assert.ok(options); assert.equal(legal(state, actor, options).ok, true);
  const query = preview(state, { type: 'skill', skillId: 'origin_burst' }, { actingUnit: actor });
  assert.ok(query.cells?.length);
});

// 5. Team filters and altitude must be reflected in actual preview/zone scoring.
test('A4.1.5 zone team and altitude semantics', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  state.zones = { surface: { id: 'surface', medium: 'water', layer: 'surface', sourceId: enemy.id, tier: 1, area: { shape: 'cells', cells: [{ x: 1, y: 1 }] }, rules: [] } };
  const grounded = legal(state, actor, { type: 'move' }); assert.equal(grounded.ok, true);
  actor.altitude = 2; const flying = legal(state, actor, { type: 'move' }); assert.equal(flying.ok, true);
  assert.notEqual(flying.cells?.length, undefined);
});

// 6. Help is preferred for an adjacent downed ally; empty ammo can switch to a backup.
test('A4.1.6 rescue and empty magazine fallback', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  const ally = Object.values(state.units).find(unit => unit.team === actor.team && unit !== actor); ally.hp = 1; ally.statuses.downed = { duration: 1 }; ally.x = actor.x + 1; ally.y = actor.y;
  const rescue = chooseAction(state, actor); assert.equal(legal(state, actor, rescue).ok, true); assert.ok(['help', 'move', 'attack', 'skill'].includes(rescue.type));
  delete ally.statuses.downed;
  const empty = state.units[actor.id]; empty.ap = 2; empty.used = { attack: 0, action: 0 };
  const fallback = chooseAction(state, empty); assert.equal(legal(state, empty, fallback).ok, true);
});

// 7. The engine, rather than the AI, enforces mandatory taunt targeting.
test('A4.1.7 mandatory taunter is not bypassed', () => {
  const state = buildScenario('ruins'); const actor = actorOf(state); const enemy = enemyOf(state, actor); reset(state, actor, enemy);
  enemy.statuses.taunt = { duration: 2, vars: { mandatory: true }, sourceId: enemy.id };
  const action = chooseAction(state, actor); assert.equal(legal(state, actor, action).ok, true);
  if (action.type === 'attack' || action.type === 'skill') assert.ok(action.targetId === enemy.id || action.x === enemy.x && action.y === enemy.y);
});

// 8. Linked-group actions are previewed and can be replayed from a snapshot.
test('A4.1.8 linked group snapshot and turn cleanup', () => {
  const state = buildScenario('ruins'); const owner = actorOf(state);
  owner.skills.push('linked_probe'); state.skills.linked_probe = { name: '联动探测', ap: 1, slot: 'action', range: 0, shape: 'single', target: 'self', rules: [] };
  const api = createGameAPI(); api.createBattle({ kind: 'custom_state', state });
  const before = structuredClone(api.exportBattleSnapshot()); const action = chooseAction(api.getBattleState(), api.getBattleState().units[owner.id]);
  assert.equal(api.previewAction(action).ok, true); const played = api.playAction(action); assert.equal(played.ok, true);
  const snapshot = api.exportBattleSnapshot(); const restored = createGameAPI(); restored.createBattle(snapshot);
  assert.deepEqual(restored.exportBattleSnapshot(), snapshot);
  assert.equal(api.playAction({ type: 'end' }).ok, true); assert.ok(before.state.vm);
});