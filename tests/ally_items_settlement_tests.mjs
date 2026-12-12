// @tier L2 | module: ally_items_settlement
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAPI } from '../src/api/game_api.js';
import { buildScenario } from '../src/presets/scenarios.js';
import { hydrateFromSources } from '../src/tavern/converter.js';
import { battleReportToMvuPatch } from '../src/tavern/converter-patch.js';
import { rollbackBattleOutcome, writeBattleOutcome, writebackReceipt } from '../src/tavern/mvu-writeback.js';

const heroCount = '/stat_data/主角/背包/治疗药水/数量';
const allyItem = '/stat_data/关系列表/艾莉亚/背包/治疗~1药水~0';
const allyCount = `${allyItem}/数量`;
const remove = { op: 'remove', path: allyItem };
const replace = (path, value) => ({ op: 'replace', path, value });
const heal = [{ id: 'heal-potion', hook: 'active', program: [{ op: 'heal', target: 'self', amount: 1 }] }];
const potion = { 品质: '普通', 类型: '消耗品', 标签: ['自身'], 效果: { 恢复: '治疗自己' }, 描述: '不要丢失描述' };
const panel = { 属性: { 力量: 3, 敏捷: 3, 体质: 3, 智力: 3, 精神: 3 },
  生命值: { 当前: 20, 上限: 20 }, 法力值: { 当前: 10, 上限: 10 }, 体力值: { 当前: 10, 上限: 10 } };
const openingData = allyQuantity => ({
  主角: { ...panel, 背包: { 治疗药水: { ...potion, 数量: 3 } } },
  关系列表: { 艾莉亚: { ...panel, 背包: { '治疗/药水~': { ...potion, 数量: allyQuantity } } } },
});
const bagOf = data => data.关系列表.艾莉亚.背包;
const itemName = '治疗/药水~';

function writebackFixture(initialCount, currentCount = initialCount, { sameFloor = false, latestKey = '数量' } = {}) {
  const opening = openingData(initialCount);
  const source = { messageId: 1, swipeId: 2 }, targetMessageId = sameFloor ? 1 : 3;
  const targetSwipeId = sameFloor ? source.swipeId : 4;
  const latest = openingData(initialCount);
  if (currentCount == null) delete bagOf(latest)[itemName];
  else if (!sameFloor) {
    delete bagOf(latest)[itemName].数量;
    Object.assign(bagOf(latest)[itemName], { [latestKey]: currentCount, 描述: '最新楼层的描述', 标签: ['自身', '剧情更新'] });
  }
  const envelopes = { 1: { stat_data: structuredClone(opening), swipe_id: source.swipeId },
    [targetMessageId]: { stat_data: latest, swipe_id: targetSwipeId, initialized_lorebooks: ['原卡'] } };
  let writes = 0;
  const host = { Mvu: {
    getMvuData: ({ message_id }) => structuredClone(envelopes[message_id]),
    replaceMvuData: (value, { message_id }) => { writes++; envelopes[message_id] = value; },
  } };
  const map = new Map(), storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
  const params = { storage, host, opening, source, targetMessageId, targetSwipeId, key: 'ally-items', battleId: 'battle' };
  const envelope = () => envelopes[targetMessageId];
  return { params, envelope, writes: () => writes, item: () => bagOf(envelope().stat_data)[itemName],
    write: (patch, force) => writeBattleOutcome({ ...params, patch, force }),
    rollback: () => rollbackBattleOutcome({ ...params, lastMessageId: targetMessageId }) };
}

test('patch export uses inventory bindings, escapes names, and removes only the exhausted ally item', () => {
  const mvu = openingData(1);
  for (const item of [mvu.主角.背包.治疗药水, bagOf(mvu)[itemName]]) Object.assign(item, { rules: heal, 效果: undefined });
  const { state, sourceMap } = hydrateFromSources({ mvu, charInfo: { 名称: '木偶', ...panel }, battleInit: `
battle|1|ally-settlement|结算测试|flat|123
unit|p|blue|mvu:主角|主角|1,1
unit|a|blue|mvu:关系列表/艾莉亚|艾莉亚|2,1
unit|e|red|char_info|木偶|7,7` });
  const [heroSkill] = Object.keys(sourceMap.p.inventoryPaths);
  const [allySkill] = Object.keys(sourceMap.a.inventoryPaths);
  assert.ok(heroSkill && allySkill && heroSkill !== allySkill);
  assert.deepEqual(sourceMap.a.inventoryPaths[allySkill].itemPath, ['关系列表', '艾莉亚', '背包', itemName]);
  for (const id of ['p', 'a']) {
    const { hp, mp, sp } = state.units[id];
    sourceMap[id].initialResources = { hp, mp, sp };
  }
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  for (const [id, skillId] of [['p', heroSkill], ['a', allySkill]]) {
    for (let i = 0; api.getStateSummary().currentUnitId !== id && i < state.order.length; i++) play(api, { type: 'end' });
    assert.equal(api.getStateSummary().currentUnitId, id);
    play(api, cast(state.units[id], skillId));
  }
  assert.deepEqual(battleReportToMvuPatch(api.getBattleState(), sourceMap), [replace(heroCount, 2), remove]);
  // Older snapshots carried only countPath.
  delete sourceMap.a.inventoryPaths[allySkill].itemPath;
  assert.deepEqual(battleReportToMvuPatch(api.getBattleState(), sourceMap), [replace(heroCount, 2), remove]);
});

test('same-floor depletion removes the item; receipt is idempotent and rollback restores the whole record', async () => {
  const fixture = writebackFixture(2, 2, { sameFloor: true });
  const baseline = structuredClone(fixture.envelope());
  await fixture.write([replace(allyCount, 1)]);
  assert.equal(fixture.item().数量, 1);
  await fixture.write([remove]);
  assert.equal(fixture.item(), undefined);
  await fixture.write([remove]);
  await fixture.write([remove], true);
  assert.equal(fixture.writes(), 2);
  assert.equal(await fixture.rollback(), true);
  assert.deepEqual(fixture.envelope(), baseline);
  assert.equal(writebackReceipt(fixture.params.storage, fixture.params.key), null);
});

test('cross-floor depletion consumes the opening quantity but preserves restock and latest metadata', async () => {
  const fixture = writebackFixture(1, 3, { latestKey: 'count' });
  const baseline = structuredClone(fixture.envelope());
  await fixture.write([remove]);
  assert.deepEqual(fixture.item(), { ...bagOf(baseline.stat_data)[itemName], count: 2 });
  await fixture.write([remove], true);
  assert.equal(fixture.writes(), 1);
  assert.deepEqual(fixture.params.host.Mvu.getMvuData({ message_id: 1 }).stat_data, fixture.params.opening);
  assert.equal(await fixture.rollback(), true);
  assert.deepEqual(fixture.envelope(), baseline);
});

for (const [initial, latest, patch] of [[1, 1, remove], [3, 1, replace(allyCount, 2)], [3, 1, replace(allyCount, 1)]]) {
  test(`cross-floor ${patch.op} ${initial} → ${patch.value ?? 0} eliminates latest stack of ${latest} and rolls back losslessly`, async () => {
    const fixture = writebackFixture(initial, latest);
    const baseline = structuredClone(fixture.envelope());
    await fixture.write([patch]);
    assert.equal(fixture.item(), undefined);
    assert.equal(await fixture.rollback(), true);
    assert.deepEqual(fixture.envelope(), baseline);
  });
}

test('revised outcome can switch between child count and parent deletion without double-charging', async () => {
  const fixture = writebackFixture(3, 3);
  const baseline = structuredClone(fixture.envelope());
  await fixture.write([replace(allyCount, 2)]);
  assert.equal(fixture.item().数量, 2);
  await fixture.write([remove]);
  assert.equal(fixture.item(), undefined);
  await fixture.write([replace(allyCount, 1)]);
  assert.deepEqual(fixture.item(), { ...bagOf(baseline.stat_data)[itemName], 数量: 1 });
  await fixture.write([]);
  assert.deepEqual(fixture.envelope(), baseline);
  await fixture.write([remove]);
  assert.equal(await fixture.rollback(), true);
  assert.deepEqual(fixture.envelope(), baseline);
});

test('writeback consolidates a legacy leaf journal and a concurrent item counter without losing metadata', async () => {
  const fixture = writebackFixture(3, 3);
  const baseline = structuredClone(fixture.envelope());
  fixture.item().数量 = 2;
  fixture.params.storage.setItem('fated-tactical/ally-items/mvu-pre-writeback', JSON.stringify({
    targetMessageId: fixture.params.targetMessageId, targetSwipeId: fixture.params.targetSwipeId,
    baselineValues: { [allyCount]: { exists: true, value: 3 } }, finalValues: { [allyCount]: { exists: true, value: 2 } },
  }));
  const tagPath = `${allyItem}/标签/0`;
  await fixture.write([remove, replace(tagPath, '已标记')]);
  assert.equal(fixture.item(), undefined);
  await fixture.write([replace(allyCount, 1), replace(tagPath, '已标记')]);
  assert.deepEqual(fixture.item(), { ...bagOf(baseline.stat_data)[itemName], 数量: 1, 标签: ['已标记', '剧情更新'] });
  fixture.item().描述 = '写回后编辑';
  await assert.rejects(fixture.rollback(), /写回后变量已被修改/);
  assert.equal(fixture.item().描述, '写回后编辑');
  fixture.item().描述 = '最新楼层的描述';
  assert.equal(await fixture.rollback(), true);
  assert.deepEqual(fixture.envelope(), baseline);
});

test('absent latest item is not recreated and malformed latest count blocks the merge', async () => {
  const absent = writebackFixture(3, null);
  await absent.write([replace(allyCount, 2)]);
  await absent.write([remove]);
  assert.equal(await absent.rollback(), true);
  assert.equal(absent.writes(), 0);
  assert.equal(absent.item(), undefined);
  const malformed = writebackFixture(3, '若干');
  await assert.rejects(malformed.write([remove]), /无法安全合并/);
  assert.equal(malformed.writes(), 0);
});

test('cross-floor merge preserves string-valued quantities supported by inventory ingestion', async () => {
  const fixture = writebackFixture('2', '4');
  await fixture.write([remove]);
  assert.equal(fixture.item().数量, 2);
  assert.equal(await fixture.rollback(), true);
  assert.equal(fixture.item().数量, '4');
});

function reportFixture() {
  const state = buildScenario('ruins');
  const [hero, ally, namesake] = Object.values(state.units).filter(unit => unit.team === 'blue');
  hero.name = '主角'; ally.name = namesake.name = '艾莉亚';
  state.order = [hero.id, ally.id, namesake.id, ...state.order.filter(id => state.units[id].team !== 'blue')];
  state.turn = 0;
  state.vm.activePhaseId = hero.id;
  hero.ap = 2;
  const bagSkill = { name: '治疗药水', backpackItem: true, ap: 1, slot: 'action', range: 0, shape: 'single', target: 'self',
    rules: heal };
  state.skills.hero_potion = bagSkill;
  state.skills.ally_potion = bagSkill;
  hero.inventory = { hero_potion: 3 };
  ally.inventory = { ally_potion: 1 };
  namesake.inventory = { ally_potion: 3 };
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  return { api, hero, ally, namesake };
}
const cast = (unit, skillId) => ({ type: 'skill', actorId: unit.id, targetId: unit.id, x: unit.x, y: unit.y, skillId });
const play = (api, action) => { const result = api.playAction(action); assert.equal(result.ok, true, result.error); };

test('shared turn report lists individual consumptions, disambiguates names, and replays from a snapshot', () => {
  const { api, hero, ally, namesake } = reportFixture();
  assert.equal(Object.hasOwn(api.exportBattleReport(), 'consumables'), false);
  assert.doesNotMatch(api.exportBattleReportText(), /消耗品结算/);
  play(api, cast(hero, 'hero_potion'));
  const checkpoint = api.exportBattleSnapshot();
  play(api, cast(ally, 'ally_potion'));
  const state = api.getBattleState();
  assert.deepEqual(state.vm.sharedTurn.started, [hero.id, ally.id]);
  assert.equal(state.units[ally.id].ap, 1);
  assert.equal(state.units[namesake.id].inventory.ally_potion, 3);
  assert.deepEqual(api.exportBattleReport().consumables, [
    { unitId: hero.id, unitName: '主角', team: 'blue', items: [{ skillId: 'hero_potion', name: '治疗药水', initial: 3, spent: 1, remaining: 2 }] },
    { unitId: ally.id, unitName: '艾莉亚', team: 'blue', items: [{ skillId: 'ally_potion', name: '治疗药水', initial: 1, spent: 1, remaining: 0 }] },
  ]);
  const text = api.exportBattleReportText();
  assert.match(text, /消耗品结算[\s\S]*主角：消耗 治疗药水 ×1（初始 3 → 剩余 2）/);
  assert.ok(text.includes(`艾莉亚〔${ally.id}〕：消耗 治疗药水 ×1（初始 1 → 剩余 0，已耗尽）`));
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(checkpoint);
  play(restored, cast(ally, 'ally_potion'));
  assert.deepEqual(restored.exportBattleSnapshot(), api.exportBattleSnapshot());
  assert.deepEqual(restored.exportBattleReport(), api.exportBattleReport());
  assert.equal(restored.exportBattleReportText(), text);
});

test('report counts actual VM spends even if stock was acquired in battle', () => {
  const { api, hero } = reportFixture();
  const state = api.getBattleState();
  delete state.units[hero.id].inventory;
  state.equipment.hero_potion = { kind: 'consumable', name: '治疗药水' };
  state.skills.gain_potion = { name: '领取药水', ap: 0, slot: 'action', range: 0, target: 'self', shape: 'single',
    rules: [{ id: 'gain-potion', hook: 'active', usesPerBattle: 1, program: [{ op: 'spawn', entityKind: 'item', spec: { templateId: 'hero_potion', count: 2 } }] }] };
  state.units[hero.id].skills.push('gain_potion');
  api.createBattle({ kind: 'custom_state', state });
  play(api, cast(hero, 'gain_potion'));
  play(api, cast(hero, 'hero_potion'));
  assert.equal(api.getBattleState().units[hero.id].inventory.hero_potion, 1);
  assert.deepEqual(api.exportBattleReport().consumables?.[0].items, [
    { skillId: 'hero_potion', name: '治疗药水', initial: 0, spent: 1, remaining: 1 },
  ]);
});
