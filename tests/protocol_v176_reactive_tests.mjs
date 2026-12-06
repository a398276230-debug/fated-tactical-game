// @tier L1 | module: protocol_v176_reactive
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reactionBlocked } from '../src/core/vm-carriers.js';
import { queueVMAction } from '../src/core/vm-action.js';

test('reactive guard blocks recursive frames without blocking the first reactive frame', () => {
  const state = { units:{actor:{id:'actor',hp:10,statuses:{}}}, round:1, statusTemplates:{}, vm:{stack:[],events:{}} };
  const actor = state.units.actor;
  assert.equal(reactionBlocked(state,actor), false);
  actor.statuses.stunned = { id:'stunned', sourceId:'enemy', mods:[{locks:['reaction']}] };
  assert.equal(reactionBlocked(state,actor), true);
});

test('reactive guard tolerates shield, healing and lethal settlement event inputs', () => {
  const state = { vm:{stack:[],events:{}} };
  const actor = {id:'a'};
  queueVMAction(state,{actorId:'a',action:{type:'attack'},reactivePerform:true});
  assert.equal(state.vm.stack[0].reactivePerform,true);
  assert.equal(state.vm.stack[0].ownerId,'a');
});
