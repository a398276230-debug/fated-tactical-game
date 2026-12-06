// @tier L2 | module: chat_clean_opening
import test from 'node:test';
import assert from 'node:assert/strict';
import { hydrateFromSources } from '../src/tavern/converter.js';
import { updatePoolCurrent, updatePoolMax } from '../src/core/vm-pools.js';
import * as patches from '../src/tavern/overlay-patch.js';
import { chatUndoChanges, chatInversePatch } from '../src/tavern/ai-patch-undo.js';

const input = {
  mvu: { 主角: { 名称: '先锋', maxHp: 1431, hp: 1431 } },
  charInfo: [{ 名称: '守卫', hp: 100 }, { 名称: '影灵', 归属: '先锋', 角色定位: '召唤物' }],
  battleInit: 'battle|1|clean-test|净开场|flat|0\nunit|p|blue|mvu:主角|先锋|1,1\nunit|e|red|char_info|守卫|5,5\nsummon|s|p|char_info|影灵|开场=随主',
};
const bad = { id: 'bad', hook: 'round_start', program: [
  { op: 'resource', target: 'self', pool: 'hp', mode: 'add_max', amount: 700 },
  { op: 'heal', target: 'self', amount: 700 },
] };

test('prepareOpening replaces the pre-hook state at seed zero; summon, initiative and hooks run only once', () => {
  const options = { seed: 0, throwOnValidation: true };
  const broken = hydrateFromSources(input, { ...options, prepareOpening: state => {
    state.units.p.rules = [bad];
    return state;
  } }).state;
  assert.deepEqual([broken.units.p.hp, broken.units.p.maxHp], [2131, 2131]);
  const fix = [{ op: 'remove', path: '/units/p/rules/0' }];
  const prepareOpening = state => {
    assert.equal(state.logs.length, 0);
    assert.equal(state.rng, 0);
    assert.equal(Object.values(state.units).filter(unit => unit.summoned).length, 0);
    state.units.p.rules = [bad];
    return patches.trialChatPatch(state, fix);
  };
  const fixed = hydrateFromSources(input, { ...options, prepareOpening }).state;
  assert.deepEqual([fixed.units.p.hp, fixed.units.p.maxHp], [1431, 1431]);
  assert.equal(fixed.logs.filter(log => log.type === 'initiative').length, 1);
  assert.equal(Object.values(fixed.units).filter(unit => unit.summoned).length, 1);
  assert.deepEqual(fixed, hydrateFromSources(input, { ...options, prepareOpening }).state);
});

test('chat keeps permanent template writes apart from temporary HP and rejected status', () => {
  const base = hydrateFromSources(input, { throwOnValidation: true }).state;
  const payload = [{ op: 'replace', path: '/units/p/hp', value: 21 },
    { op: 'replace', path: '/units/p/creatureType', value: ['人形'] },
    { op: 'add', path: '/units/p/statuses/invalid', value: {} }];
  payload[1].op = 'add';
  const proposal = patches.prepareChatPatch(base, base, payload);
  assert.deepEqual(proposal.report.acceptedLive.map(row => row.indexes), [[0], [1]]);
  assert.equal(proposal.report.acceptedOpening.length, 1);
  assert.equal(proposal.report.liveOnly.length, 1);
  assert.equal(proposal.report.rejected.length, 1);
  assert.equal(proposal.live.units.p.hp, 21);
  assert.equal(proposal.opening.units.p.hp, 1431);
  assert.deepEqual(proposal.opening.units.p.creatureType, ['人形']);
  const changes = chatUndoChanges(base, proposal.live);
  assert.deepEqual(patches.applyPatch(proposal.live, chatInversePatch(proposal.live, changes), true), base);
  const later = structuredClone(proposal.live), poolId = later.units.p.pools.hp;
  updatePoolMax(later, poolId, 'set_max', 1500);
  updatePoolCurrent(later, poolId, 'set', 20);
  assert.throws(() => chatInversePatch(later, changes), /后续操作/);
});
