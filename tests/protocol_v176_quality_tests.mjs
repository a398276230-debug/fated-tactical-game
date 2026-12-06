// @tier L1 | module: protocol_v176_quality
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUALITY_BUDGET_TABLE, QUALITY_DURATION_TABLE, QUALITY_FLAT_MOD_TABLE, PERCENT_BAND_FACTORS, RESOURCE_BAND_FACTORS, SAVE_DC_TIERS, saveDcFor, auditQualityBudget, auditControlEconomy } from '../src/core/quality-gates.js';

test('quality tables preserve all six authoritative bands and factors', () => {
  assert.deepEqual(Object.keys(QUALITY_BUDGET_TABLE), ['普通','优良','稀有','史诗','传说','神话']);
  assert.deepEqual(QUALITY_BUDGET_TABLE.神话, { maxAffixes: 3, flatDamage: [800,1200], flatReduction: [400,800], percent: [.25,.30], resource: [5700,9600], materialDcMod: [16,25], saveBaseDc: [21,30], saveBaseDcDefault: 25, moveLimit: 6 });
  assert.deepEqual(QUALITY_FLAT_MOD_TABLE.generalStatus.slice(0,2), [null,null]);
  assert.deepEqual(QUALITY_DURATION_TABLE.strongControl, [null,null,null,null,[1,3],[2,3]]);
  assert.deepEqual(PERCENT_BAND_FACTORS, { multiplier: 1, totalInstant: 1, totalPerTurn: .5, throughput: 1.5 });
  assert.deepEqual(RESOURCE_BAND_FACTORS, { base: 1, perTurn: .5, instant: 1.5, consumable: 2 });
});
test('save DC bands retain fractional calculation and audits are read-only result contracts', () => {
  assert.deepEqual(SAVE_DC_TIERS.weakControl, { tierOffset: 5, statScale: .5 });
  assert.equal(saveDcFor({ quality: '稀有', band: 'weakControl', casterStat: 7 }), 13.5);
  assert.deepEqual(auditQualityBudget([], {}, []), { notices: [], violations: [] });
  const baseline = { skills: { strike: { id: 'strike', name: '烈焰斩', quality: '稀有', mods: [{ stat: 'damageFlat', flat: 20 }] } } };
  const excess = auditQualityBudget([{ op: 'replace', path: '/skills/strike/mods/0/flat', value: 301 }], baseline, []);
  assert.equal(excess.violations.length, 1);
  assert.equal(excess.violations[0].path, '/skills/strike/mods/0/flat');
  const original = [{ unitId: 'hero', originPath: '/skills/strike', message: '烈焰斩固定伤害 301', rawExcerpt: '烈焰斩固定伤害301', scope: 'skill' }];
  const preserved = auditQualityBudget([{ op: 'replace', path: '/skills/strike/mods/0/flat', value: 301 }], baseline, original);
  assert.equal(preserved.violations.length, 0);
  assert.equal(preserved.notices[0].kind, 'auto_adjusted');
  assert.equal(preserved.notices[0].subkind, 'quality_overbudget');
  assert.equal(auditQualityBudget([{ op: 'replace', path: '/skills/strike/power', value: 20 }], baseline, []).violations.length, 0);
  assert.deepEqual(auditControlEconomy([
    { ownerId:'hero', id:'stun', category:'control', mods:[{locks:{attack:true,action:true,move:true}}] },
    { ownerId:'hero', id:'freeze', category:'control', mods:[{locks:{attack:true,action:true,move:true}}] },
    { ownerId:'hero', id:'root', category:'control', mods:[{locks:{move:true}}] },
    { ownerId:'hero', id:'taunt', category:'control', mods:[{flags:['taunted']}] },
  ]).map(({ metric, actual }) => [metric, actual]), [['strongControl',2],['totalControl',4]]);
});
