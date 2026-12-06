// @tier L2 | module: live_battle_patch
import test from 'node:test';
import assert from 'node:assert/strict';
import * as runtime from '../src/core/vm-runtime.js';
import { buildScenario } from '../src/presets/scenarios.js';
import { linkPools, setPoolInitialShares, updatePoolCurrent, updatePoolMax } from '../src/core/vm-pools.js';
import { validateState } from '../src/api/validation.js';

const reconcile = async () => (await import('../src/tavern/live-battle-patch.js')).reconcileLiveBattlePatch;
const replace = (path, value) => ({ op: 'replace', path, value });
function apply(base, operations) {
  const draft = structuredClone(base);
  for (const { path, value } of operations) {
    const keys = path.slice(1).split('/');
    const field = keys.pop();
    const row = keys.reduce((part, key) => part[key], draft);
    if (operations.find(op => op.path === path)?.op === 'remove') delete row[field];
    else row[field] = value;
  }
  return draft;
}

test('live resource edits clamp on capacity loss, never refill on growth and allow explicit zero', async () => {
  const run = await reconcile(), before = buildScenario('ruins');
  const id = before.order[before.turn];
  const ops = [replace(`/units/${id}/maxHp`, 20), replace(`/units/${id}/maxMp`, 1), replace(`/units/${id}/maxSp`, 1),
    replace(`/units/${id}/mp`, 0)];
  const draft = apply(before, ops), original = structuredClone(before), unchangedDraft = structuredClone(draft);
  const next = run(before, draft, ops);
  validateState(next);
  assert.deepEqual([next.units[id].hp, next.units[id].mp, next.units[id].sp], [20, 0, 1]);
  assert.deepEqual(before, original);
  assert.deepEqual(draft, unchangedDraft);
  assert.deepEqual(next.logs, before.logs);
  assert.deepEqual(next.tape, before.tape);
  assert.equal(next.rng, before.rng);
  const growth = [replace(`/pools/${next.units[id].pools.hp}/max`, 100)];
  const grown = run(next, apply(next, growth), growth);
  assert.deepEqual([grown.units[id].hp, grown.units[id].maxHp, grown.units[id].initialMaxHp], [20, 100, 100]);
});

test('shared pool conflicts are atomic and explicit initial shares are integer and independent', async () => {
  const run = await reconcile(), before = buildScenario('ruins');
  const ids = before.order.slice(0, 3);
  for (const id of ids) {
    const pool = before.units[id].pools.hp;
    updatePoolMax(before, pool, 'set_max', 50);
    setPoolInitialShares(before, pool, 50, [50]);
  }
  linkPools(before, ids, ['hp']);
  const [a, b, c] = ids, poolId = before.units[a].pools.hp;
  updatePoolCurrent(before, poolId, 'set', 80);
  const original = structuredClone(before);
  const conflict = [replace(`/units/${a}/hp`, 80), replace(`/pools/${poolId}/current`, 10)];
  const bad = apply(before, conflict), badCopy = structuredClone(bad);
  assert.throws(() => run(before, bad, conflict), /冲突|conflict/i);
  assert.deepEqual(before, original);
  assert.deepEqual(bad, badCopy);
  const ops = [replace(`/units/${a}/maxHp`, 101), replace(`/units/${b}/maxHp`, 101), replace(`/units/${c}/initialMaxHp`, 33)];
  const next = run(before, apply(before, ops), ops);
  validateState(next);
  assert.deepEqual(ids.map(id => next.units[id].hp), [80, 80, 80]);
  assert.deepEqual(ids.map(id => next.units[id].initialMaxHp), [34, 34, 33]);
  assert.equal(next.pools[poolId].initialMax, 101);
});

test('invalid VM boundaries and pool mirrors report the actual path', () => {
  const state = buildScenario('ruins');
  const id = state.order[state.turn];
  state.units[id].maxHp++;
  assert.equal(runtime.vmStateIssue(state)?.path, `/units/${id}/maxHp`);
  assert.throws(() => validateState(state), /\/units\/[^/]+\/maxHp.*\/pools\//u);
  state.vm.stack = null;
  assert.equal(runtime.vmStateIssue(state)?.path, '/vm/stack');
});

test('declaration shrink tracks every source, preserves spent balance and deletes only the last binding', async () => {
  const run = await reconcile(), before = buildScenario('ruins');
  const id = before.order[before.turn], unit = before.units[id];
  const item = before.items[unit.weapon];
  unit.unitPools = { focus: { cap: 10, initial: 10 } };
  before.equipment[item.templateId].unitPools = { focus: { cap: 8, initial: 8 } };
  runtime.initializeVMWorld(before);
  const poolId = unit.pools.focus;
  updatePoolCurrent(before, poolId, 'set', 4);
  const drop = [{ op: 'remove', path: `/units/${id}/unitPools/focus` }];
  const next = run(before, apply(before, drop), drop);
  assert.deepEqual([next.pools[poolId].max, next.pools[poolId].current], [8, 4]);
  const remove = [{ op: 'remove', path: `/equipment/${item.templateId}/unitPools/focus` }];
  const final = run(next, apply(next, remove), remove);
  assert.equal(final.units[id].pools.focus, undefined);
  assert.equal(final.pools[poolId], undefined);
  assert.ok(final.pools[unit.pools.hp]);
  validateState(final);
});

test('status shorthand normalizes without hooks and invalid templates are isolated', async () => {
  const run = await reconcile(), before = buildScenario('ruins');
  const id = before.order[before.turn];
  const add = [{ op: 'add', path: `/units/${id}/statuses/guarded`, value: { stacks: 1, remainingTurns: 2 } }];
  const next = run(before, apply(before, add), add);
  assert.equal(next.units[id].statuses.guarded.templateId, 'guarded');
  assert.equal(next.units[id].statuses.guarded.remainingTurns, 2);
  assert.deepEqual(next.logs, before.logs);
  validateState(next);
  const bad = [{ op: 'add', path: `/units/${id}/statuses/unknown_status`, value: {} }];
  assert.throws(() => run(before, apply(before, bad), bad), /\/statuses\/unknown_status/);
});
