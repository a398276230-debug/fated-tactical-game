// @tier L1 | module: protocol_v176_combat
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hitsFromTags, skillCosts } from '../src/tavern/converter-effects.js';

test('W5 converter parses only bounded multi-hit tags and preserves explicit skill costs', () => {
  const warnings = [];
  assert.equal(hitsFromTags({ tags: ['多段: 2'] }, warnings, '连击'), 2);
  assert.equal(hitsFromTags({ tags: ['连击: 20'] }, warnings, '连击'), 20);
  assert.equal(hitsFromTags({ tags: ['多段: 1'] }, warnings, '连击'), null);
  assert.equal(hitsFromTags({ tags: ['连击: 21'] }, warnings, '连击'), null);
  assert.equal(warnings.length, 2);
  assert.deepEqual(skillCosts('消耗: 0MP 0SP 攻击'), { mp: 0, sp: 0, slot: 'attack', ap: 1 });
  assert.deepEqual(skillCosts('消耗: 20MP 动作'), { mp: 20, slot: 'action', ap: 1 });
});
