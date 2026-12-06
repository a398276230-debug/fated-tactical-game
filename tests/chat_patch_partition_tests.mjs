// @tier L2 | module: chat_patch_partition
import test from 'node:test';
import assert from 'node:assert/strict';
import * as patches from '../src/tavern/overlay-patch.js';
import { buildScenario } from '../src/presets/scenarios.js';

const op = (verb, path, value) => ({ op: verb, path, ...(verb !== 'remove' && { value }) });
const skill = name => ({ name, ap: 1, slot: 'action', range: 0, shape: 'single', target: 'self' });
async function partition(state, payload) {
  const { partitionChatPatch } = await import('../src/tavern/chat-patch-partition.js');
  const input = patches.normalizeChatOperations(state, payload);
  return { ...partitionChatPatch(state, input.units, patches.trialChatPatch), malformed: input.rejected };
}

test('partial chat batch accepts five real groups and rejects one invalid status', async () => {
  const state = buildScenario('ruins'), frozen = structuredClone(state), id = state.order[state.turn];
  const ops = [1, 2, 3, 4, 5].map(n => op('add', `/skills/chat${n}`, skill(`Chat ${n}`)));
  ops.splice(2, 0, op('add', `/units/${id}/statuses/invalid_template`, {}));
  const result = await partition(state, { battle_patch: ops });
  assert.equal(result.malformed.length, 0);
  assert.equal(result.accepted.length, 5);
  assert.equal(result.rejected.length, 1);
  assert.deepEqual(result.rejected[0].indexes, [2]);
  assert.equal(result.state.units[id].statuses.invalid_template, undefined);
  assert.deepEqual(state, frozen);
});

test('one invalid operation rejects the entire template and its dependent append', async () => {
  const state = buildScenario('ruins'), unit = state.order[state.turn];
  const ops = [op('add', '/skills/chat', skill('Chat')), op('replace', '/skills/chat/ap', 99),
    op('replace', '/skills/chat/name', 'Changed'), op('add', `/units/${unit}/skills/-`, 'chat'),
    op('add', '/skills/standalone', skill('Standalone'))];
  const result = await partition(state, ops);
  assert.deepEqual(result.accepted.map(row => row.indexes), [[4]]);
  assert.ok(result.rejected.some(row => row.indexes.join(',') === '0,1,2'));
  assert.equal(result.state.units[unit].skills.includes('chat'), false);
});

test('forward references and append order work without reapplying successful groups', async () => {
  const state = buildScenario('ruins'), id = state.order[state.turn];
  const result = await partition(state, [op('add', `/units/${id}/skills/-`, 'chat2'), op('add', '/skills/chat1', skill('ONE')),
    op('add', `/units/${id}/skills/-`, 'chat1'), op('add', '/skills/chat2', skill('TWO')),
    op('add', '/skills/_bad', skill(''))]);
  assert.deepEqual(result.state.units[id].skills, [...state.units[id].skills, 'chat2', 'chat1']);
  assert.equal(result.accepted.length, 3);
  assert.equal(result.rejected.length, 1);
});

test('escape, root, unsupported operations and ambiguous entity records are rejected', async () => {
  const state = buildScenario('ruins');
  const result = await partition(state, [op('add', '/units/__proto__/hp', 0), op('replace', '/units', {}),
    op('copy', '/skills/other', {}), op('add', '/skills/x~2y', {}), op('add', '/skills/fine', skill('Fine'))]);
  assert.equal(result.malformed.length, 4);
  assert.equal(result.accepted.length, 1);
  const semantic = await partition(state, { skills: [{ name: 'No ID' }, { id: 'dupe', ...skill('One') }, { id: 'dupe', ...skill('Two') }] });
  assert.equal(semantic.malformed.length, 3);
  assert.equal(semantic.accepted.length, 0);
});
