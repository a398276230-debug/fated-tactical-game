// @tier L2 | module: normalization_quality_gate
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditQualityBudget, auditControlEconomy } from '../src/core/quality-gates.js';
import { buildScenario } from '../src/presets/scenarios.js';

test('quality gate distinguishes existing source evidence from unsupported numeric changes', () => {
  const baseline = { skills:{ strike:{id:'strike',name:'烈焰斩',quality:'稀有',mods:[{stat:'damageFlat',flat:20}]}} };
  const patch = [{op:'replace',path:'/skills/strike/mods/0/flat',value:301}];
  assert.equal(auditQualityBudget(patch,baseline,[]).violations.length, 1);
  const evidence = [{unitId:'hero',originPath:'/skills/strike',message:'烈焰斩固定伤害 301',rawExcerpt:'固定伤害301'}];
  const sourced = auditQualityBudget(patch,structuredClone(baseline),evidence);
  assert.equal(sourced.violations.length, 0);
  assert.equal(sourced.notices[0].kind, 'auto_adjusted');
});

test('quality audit is deterministic across cloned state and reports control economy', () => {
  const state = buildScenario('ruins');
  const patch = [];
  assert.deepEqual(auditQualityBudget(patch,state,[]),auditQualityBudget(patch,structuredClone(state),[]));
  const rows = auditControlEconomy([{ownerId:'u',id:'root',category:'control',mods:[{locks:{move:true}}]}]);
  assert.ok(Array.isArray(rows));
});
