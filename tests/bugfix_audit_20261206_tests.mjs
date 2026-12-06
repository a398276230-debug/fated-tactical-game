// @tier L1 | module: bugfix_audit_20261206
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBattleGrid } from '../src/tavern/terrain.js';
import { preview } from '../src/core/combat.js';
import { buildScenario } from '../src/presets/scenarios.js';
import { chooseAction } from '../src/core/ai.js';
import { sha256Hex } from '../src/tavern/crypto.js';

test('terrain compact transpose stays rectangular for all seeds', () => {
  for (const [width, height] of [[16, 8], [8, 16], [13, 9]]) for (let seed = 0; seed < 256; seed++) {
    const grid = createBattleGrid({ width, height, terrainMode: 'terrain' }, seed, [], []);
    assert.equal(grid.length, height);
    assert.ok(grid.every(row => row.length === width));
    assert.ok(grid.flat().every(cell => ['floor', 'slope', 'wall'].includes(cell.kind)));
  }
});

test('no-coordinate targeted previews never throw', () => {
  const state = buildScenario('ruins');
  const actor = state.units[state.order[state.turn]];
  const enemy = Object.values(state.units).find(unit => unit.team !== actor.team && unit.hp > 0);
  for (const type of ['attack', 'skill', 'jump', 'interact', 'shield_bash', 'help', 'free_ally', 'suppress', 'lock_on', 'grapple', 'disarm', 'trip', 'push']) {
    const action = { type, actorId: actor.id };
    if (type === 'skill') continue;
    assert.doesNotThrow(() => preview(state, action), type);
  }
  for (const type of ['lock_on', 'grapple', 'disarm', 'trip', 'push']) {
    const plan = preview(state, { type, actorId: actor.id });
    assert.ok(!plan.ok || Array.isArray(plan.cells), `${type} must fail normally or return cells`);
  }
  assert.ok(enemy);
});

test('shield bash AI choice does not throw or mutate state/RNG', () => {
  const state = buildScenario('ruins');
  const actor = state.units[state.order[state.turn]];
  const enemy = Object.values(state.units).find(unit => unit.team !== actor.team && unit.hp > 0);
  actor.x = 1; actor.y = 1; enemy.x = 2; enemy.y = 1; actor.shield = 'towerShield'; actor.ap = 2; actor.used = { attack: 0, action: 0 };
  const before = structuredClone(state);
  assert.equal(preview(state, { type: 'shield_bash', actorId: actor.id, targetId: enemy.id, x: enemy.x, y: enemy.y }).ok, true);
  assert.doesNotThrow(() => chooseAction(state, actor));
  assert.deepEqual(state, before);
});

test('sha256 known vectors and insecure-origin fallback', async () => {
  assert.equal(await sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await sha256Hex('你好'), '670d9743542cae3ea7ebe36af56bd53648b0a1126162e78d81a32934a711302e');
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });
    assert.equal(await sha256Hex('{"结果":true,"数值":42}'), '269128096c8936fba35638618b4d1e3c1c5103317f907ca9c48fd8e557c7be44');
  } finally { Object.defineProperty(globalThis, 'crypto', descriptor); }
});
