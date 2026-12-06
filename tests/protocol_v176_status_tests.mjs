// @tier L1 | module: protocol_v176_status
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregateModifiers } from '../src/core/vm-carriers.js';
import { auditControlEconomy } from '../src/core/quality-gates.js';

test('status carrier modifiers are aggregated and control audit accepts closed carrier input', () => {
  const actor = { id:'actor', hp:10, team:'blue', statuses:{ guarded:{id:'guarded',templateId:'guarded',sourceId:'actor',durationType:'persistent',mods:[{stat:'damageReduction',flat:.2}]}} };
  const state = { units:{actor}, statusTemplates:{guarded:{id:'guarded',category:'buff'}}, vm:{stack:[],events:{}} };
  const result = aggregateModifiers(state,'actor');
  assert.equal(result.stats.damageReduction.flat, .2);
  const notices = auditControlEconomy(['stun','freeze','incapacitated','root'].map(id => ({ownerId:'actor',id,category:'control',mods:[{locks:{attack:true,action:true,move:true}}]})));
  assert.deepEqual(notices.map(row=>row.metric), ['strongControl','totalControl']);
});
