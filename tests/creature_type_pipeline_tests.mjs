// @tier L2 | module: creature_type_pipeline
import test from 'node:test';
import assert from 'node:assert/strict';
import { hydrateFromSources } from '../src/tavern/converter.js';
import { openingCharInfo } from '../src/tavern/converter-unit.js';
import { sourceBundle } from '../src/tavern/overlay-sources.js';
import { toPersistedOpeningSource } from '../src/tavern/overlay-storage.js';
import { parseBattleDescriptor } from '../src/tavern/descriptor.js';
import { createGameAPI } from '../src/api/game_api.js';
import { evaluateExpr, validExpr } from '../src/core/formula.js';
import { normalizationPath } from '../src/tavern/normalization-batches.js';

const header = 'battle|1|species|物种|flat|0';
const rows = (...lines) => [header, ...lines].join('\n');

test('char_info preserves a composite Chinese species without copying it into tags', () => {
  const { state } = hydrateFromSources({ battleInit: rows('unit|e1|red|char_info|锤头兽|3,2'),
    charInfo: '名称: 锤头兽\n种族: 魔物-深海锤头兽\nhp: 100' }, { throwOnValidation: true });
  assert.deepEqual(state.units.e1.creatureType, ['魔物-深海锤头兽', '魔物', '深海锤头兽']);
  assert.ok(!state.units.e1.tags?.includes('魔物'));
});

test('descriptor recognizes independent species and surprise tails in either order', () => {
  const unit = 'unit|e1|red|char_info|锤头兽|3,2';
  for (const tail of ['种族=魔物', '受惊|种族=魔物', '种族=魔物|受惊']) {
    const [parsed] = parseBattleDescriptor(rows(`${unit}|${tail}`)).units;
    assert.equal(parsed.creatureType, '魔物');
    assert.equal(Boolean(parsed.surprised), tail.includes('受惊'));
  }
  for (const tail of ['种族=', '种族=甲|种族=乙', '受惊|受惊', '未知', `种族=${'甲'.repeat(101)}`]) {
    assert.throws(() => parseBattleDescriptor(rows(`${unit}|${tail}`)), /描述符/u);
  }
});

test('MVU retains panel authority while an unambiguous char_info record contributes only species', () => {
  const input = {
    mvu: { 主角: { 名称: '守卫', 种族: '魔族', hp: 101 }, 关系列表: { 蕾: { 种族: '东方龙裔', hp: 82 } } },
    charInfo: [{ 名称: '守卫', 种族: '灵体', hp: 999 }, { 名称: '冒名者', 种族: '不死', 归属: '其他人' }],
    battleInit: rows('unit|p|blue|mvu:主角|守卫|2,2|种族=混血', 'unit|ally|blue|mvu:关系列表/蕾|蕾|3,2',
      'unit|e|red|char_info|临时敌人|6,6|种族=构装'),
  };
  const before = structuredClone(input);
  const hydrate = value => hydrateFromSources(value, { throwOnValidation: true }).state.units;
  const { p, ally, e } = hydrate(input);
  assert.deepEqual(p.creatureType, ['魔族', '灵体', '混血', '人形']);
  assert.equal(p.hp, 101);
  assert.deepEqual(ally.creatureType, ['东方龙裔', '龙类']);
  assert.deepEqual(e.creatureType, ['构装']);
  assert.deepEqual(input, before);
  input.charInfo.push({ 名称: '守卫', 种族: '不死' });
  assert.deepEqual(hydrate(input).p.creatureType, ['魔族', '混血', '人形']);
  assert.equal(normalizationPath.test('/units/p/creatureType'), true);
  assert.equal(normalizationPath.test('/units/p/creatureType/0'), false);
});

test('persisted opening retains the untagged char_info record that supplements an MVU unit’s species', () => {
  const mvu = { 主角: { 名称: '守卫', hp: 101 }, 关系列表: { 对手: { 种族: '构装', hp: 82 } } };
  const supplement = { 名称: '守卫', 种族: '灵体', hp: 999 };
  const stray = { 名称: '路人', 种族: '不死' };
  const descriptor = rows('unit|p|blue|mvu:主角|守卫|2,2', 'unit|e|red|mvu:关系列表/对手|对手|6,6');
  const bundle = sourceBundle({ stat_data: mvu }, [
    { message_id: 1, content: `<char_info>${JSON.stringify([supplement, stray])}</char_info>` },
    { message_id: 2, content: `<battle_init>${descriptor}</battle_init>` },
  ]);
  assert.deepEqual(bundle.charInfo, [supplement, stray]);
  const direct = openingCharInfo(bundle.battleInit, bundle.mvuData, bundle.charInfo, bundle.protagonistName);
  const persisted = JSON.parse(JSON.stringify(toPersistedOpeningSource(bundle)));
  assert.deepEqual({ direct, persisted: persisted.charInfo }, { direct: [supplement], persisted: [supplement] });
  const { state } = hydrateFromSources({ battleInit: persisted.battleInit, mvu: persisted.mvuData,
    charInfo: persisted.charInfo }, { throwOnValidation: true });
  assert.deepEqual(state.units.p.creatureType, ['灵体']);
  assert.equal(state.units.p.hp, 101);
});

test('species query covers bilingual classes without inferring from names or broad characters', () => {
  const matches = (unit, type) => evaluateExpr(`has_creature_type(opponent, '${type}')`, { opponent: unit });
  const query = "has_creature_type(opponent, '魔物')";
  assert.equal(validExpr(query), true);
  for (const [raw, cn, en] of [
    ['魔物-深海锤头兽', '魔物', 'monster'], ['骷髅', '不死', 'undead'], ['东方龙裔', '龙类', 'dragon'],
    ['魔像', '构装', 'construct'], ['邪魔', '恶魔', 'demon'], ['精灵体', '灵体', 'spirit'], ['猛兽', '野兽', 'beast'],
    ['魔族', '人形', 'humanoid'], ['神祇', '神明', 'divine'], ['畸怪', '异怪', 'aberration'],
  ]) {
    assert.equal(matches({ id: 'u', team: 'red', creatureType: raw }, en.toUpperCase()), true, raw);
    assert.equal(matches({ id: 'u', team: 'red', creatureType: [en] }, cn), true, en);
  }
  for (const creatureType of ['恶魔', '魔族', '深海锤头兽', '精灵', '未知血统']) {
    assert.equal(matches({ id: 'u', team: 'red', name: '魔物', creatureType }, '魔物'), false);
  }
  assert.equal(matches({ id: 'u', team: 'red', tags: ['monster'] }, '魔物'), true);
  assert.equal(matches({ id: 'u', team: 'red', tags: ['巨型魔兽武器'] }, '魔物'), false);
  assert.equal(matches({ id: 'cover', creatureType: '魔物' }, '魔物'), false);
  assert.equal(matches(null, '魔物'), false);
});

test('opening summon keeps its own species through validated snapshot restore', () => {
  const { state } = hydrateFromSources({ battleInit: rows('unit|p|blue|char_info|术士|2,2',
    'unit|e|red|char_info|对手|6,6', 'summon|shade|p|char_info|影灵|开场=随主'),
  charInfo: [{ 名称: '术士', 种族: '人类' }, { 名称: '对手', 种族: '构装' },
    { 名称: '影灵', 种族: '灵体/幽灵', 角色定位: '召唤物', 归属: '术士' }] }, { throwOnValidation: true });
  const summon = Object.values(state.units).find(unit => unit.templateId === 'shade');
  assert.ok(summon);
  assert.deepEqual(state.summonTemplates.shade.creatureType, ['灵体/幽灵', '灵体', '幽灵']);
  assert.deepEqual(summon.creatureType, state.summonTemplates.shade.creatureType);
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  const snapshot = JSON.parse(JSON.stringify(api.exportBattleSnapshot()));
  api.restoreBattleSnapshot(snapshot);
  assert.equal(evaluateExpr("has_creature_type(self, 'spirit')", { self: api.getBattleState().units[summon.id] }), true);
});
