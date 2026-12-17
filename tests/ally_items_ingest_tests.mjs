// @tier L1 | module: ally_items_ingest
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPool } from '../src/core/vm-pools.js';
import { scaledTemplate } from '../src/core/combat_protocol.js';
import { hydrateFromSources, parseCharInfo } from '../src/tavern/converter.js';
import { characterRecords } from '../src/tavern/char-snapshots.js';
import { duplicateMappings, duplicateOperations } from '../src/tavern/instance-groups.js';

const potion = { 类型: '消耗品', 品质: '稀有', 数量: 2, 标签: ['[有效距离: 近程(2)]', 'potion'],
  消耗: { MP: 3, SP: 4, HP: 5 }, 效果: { 疗愈: '恢复10点生命值' } };
const knife = { 类型: '武器', 数量: 1, 标签: ['攻击: 10'] };
const bow = { 类型: '武器', 标签: ['弓', '双手', '弹药:2'] };
const quiver = { 类型: '弹药容器', 数量: 1, 标签: ['弹药:5'] };
const relic = { 类型: '道具', 数量: 1, 效果: '每轮开始时触发未知祝福' };
const panel = { 属性: { 力量: 3, 敏捷: 4, 体质: 5, 智力: 6, 精神: 7 }, 等级: 13, 生命层级: '第四层级',
  生命值: { 当前: 90, 上限: { _基础: 100, 额外: 20 } }, 法力值: { 当前: 30, 上限: 40 }, 体力值: { 当前: 20, 上限: 50 } };
const descriptor = (...rows) => ['battle|1|ally-ingest|友军道具|flat|123', ...rows].join('\n');
const hydrate = input => hydrateFromSources(input, { throwOnValidation: true });
const carried = (state, unit) => Object.entries(unit.inventory ?? {}).map(([id, count]) => ({ id, count, ...state.skills[id] }));

const mvuInput = {
  stat_data: {
    主角: { ...panel, 背包: { 治疗药: potion } },
    关系列表: { 艾莉亚: { ...panel, 装备: { 长弓: bow }, 技能: { 警觉: { passive: true } }, 背包: {
      '原簿/药~名': { ...potion, 名称: '治疗药', 数量: 3 }, 备用刀: knife, 旅途护符: relic, 箭筒: quiver,
      材料: { 类型: '材料', 数量: 1, 效果: '恢复生命' }, 无类型: { 数量: 1, 效果: '恢复生命' }, 空药: { ...potion, 数量: 0 },
      自用药: { name: '自用药', kind: 'consumable', count: 1, target: 'self', resourceCost: { spMaxPercent: 0.1 }, effects: '增强体力' },
    } } },
  },
  battle_init: descriptor('unit|p|blue|mvu:主角|玩家|1,1', 'unit|a|blue|mvu:关系列表/艾莉亚|艾莉亚|2,1'),
};

test('MVU 同行队友读个人背包，保留显示名、原始路径、射程/品质与资源消耗', () => {
  const input = structuredClone(mvuInput);
  const { state, sourceMap } = hydrate(input);
  const { p, a } = state.units;
  const [heroPotion] = carried(state, p);
  const [allyPotion, selfPotion] = carried(state, a);
  assert.ok(allyPotion, '蓝方 MVU 队友应有背包消耗品');
  assert.notEqual(heroPotion.id, allyPotion.id);
  assert.deepEqual([heroPotion.count, allyPotion.count, selfPotion.count], [2, 3, 1]);
  assert.deepEqual([allyPotion.quality, allyPotion.rawRange, allyPotion.range, allyPotion.target, allyPotion.tags], ['稀有', 2, 2, 'ally', ['potion']]);
  assert.deepEqual([allyPotion.ap, allyPotion.slot, allyPotion.mp, allyPotion.sp, allyPotion.resourceCost], [1, 'action', 3, 4, { hp: 5 }]);
  assert.deepEqual([selfPotion.target, selfPotion.range, selfPotion.resourceCost], ['self', 0, { spMaxPercent: 0.1 }]);
  assert.equal(scaledTemplate({ scale: { cellM: 5 } }, a, allyPotion, 'item').range, 2);
  const itemPath = ['关系列表', '艾莉亚', '背包', '原簿/药~名'];
  assert.deepEqual(sourceMap.a.inventoryPaths[allyPotion.id], {
    skillId: allyPotion.id, itemName: '治疗药', initialCount: 3, itemPath, countPath: [...itemPath, '数量'],
  });
  assert.deepEqual(sourceMap.a.inventoryPaths[selfPotion.id].countPath, ['关系列表', '艾莉亚', '背包', '自用药', 'count']);
  assert.equal(Object.keys(a.inventory).length, 2);
  assert.equal(getPool(state, a.mainHand, 'ammo', 'item').current, 7);
  assert.deepEqual(sourceMap.a.counterBindings.find(b => b.itemName === '箭筒').mvuPath, ['关系列表', '艾莉亚', '背包', '箭筒', '标签', 0]);
  assert.equal(state.equipment[state.items[a.bagWeapons[0]].templateId].name, '备用刀');
  assert.ok(a.skills.some(id => state.skills[id].name === '旅途护符'));
  assert.ok(a.skills.some(id => state.skills[id].name === '警觉'));
  assert.deepEqual(a.stats, { str: 3, agi: 4, con: 5, int: 6, spi: 7 });
  assert.deepEqual([a.hp, a.maxHp, a.mp, a.maxMp, a.sp, a.maxSp, a.tier, a.level], [90, 120, 30, 40, 20, 50, 4, 13]);
  assert.equal(p.protagonist, true);
  assert.equal(a.protagonist, undefined);
  assert.deepEqual(input, mvuInput);
  assert.deepEqual(hydrate(input).state.units.a.inventory, a.inventory);
});

// Minimal char_info panel using the uid=569 list shape, including the real-card 狂躁嗅盐 name.
const guardYaml = `<char_info>
名称: 卫兵
生命值: 100
数量: 2
装备:
  长弓:
    类型: 武器
    标签: ["弓", "双手", "弹药:2"]
道具:
  - 名称: 狂躁嗅盐
    品质: 稀有
    类型: 消耗品
    数量: 3
    效果: 士气随独立规则改变
  - 恢复圣泉:
    品质: 传说
    数量: 2
    效果: 恢复20%HP+MP+SP
  - 名称: 备用短刀
    类型: 武器
    数量: 1
    效果: 剑锋随月光增强
  - 名称: 箭袋
    类型: 弹药容器
    标签: ["弹药:5"]
  - 名称: 无效材料
    类型: 材料
    数量: 2
    效果: 恢复生命
  - 名称: 空条目
</char_info>`;
const guardBattle = descriptor('unit|g|blue|char_info|卫兵|2,1', 'unit|e|red|char_info|卫兵|5,1');

test('char_info 道具标准数组、键值简写与缺省类型走摄取，无 MVU 写回路径', () => {
  const { state, sourceMap } = hydrate({ char_info: guardYaml, battle_init: guardBattle });
  const unit = state.units.g;
  assert.deepEqual(carried(state, unit).map(({ name, count, quality }) => [name, count, quality]), [
    ['狂躁嗅盐', 3, '稀有'], ['恢复圣泉', 2, '传说'],
  ]);
  assert.deepEqual(sourceMap.g.inventoryPaths, {});
  assert.equal(getPool(state, unit.mainHand, 'ammo', 'item').current, 7);
  assert.equal(sourceMap.g.counterBindings.find(b => b.itemName === '箭袋').mvuPath, null);
  assert.equal(unit.bagWeapons.length, 1);
  assert.equal(state.units.e.inventory, undefined);
  assert.equal(state.units.e.bagWeapons, undefined);
  assert.equal(getPool(state, state.units.e.mainHand, 'ammo', 'item').current, 2);
});

test('同一背包的同名物品不覆写；后续面板的背包别名覆盖旧面板', () => {
  const charInfo = [{ 名称: '卫兵', hp: 100, 道具: [{ 名称: '同名药', 数量: 2, 效果: '造成10点物理伤害' }, { name: '同名药', count: 3 }] },
    { 名称: '卫兵', 背包: { 旧药: potion } }];
  const input = { charInfo, battleInit: descriptor('unit|g|blue|char_info|卫兵|2,1') };
  const { state } = hydrate(input);
  const items = carried(state, state.units.g);
  assert.deepEqual(items.map(({ name, count }) => [name, count]), [['同名药', 2], ['同名药', 3]]);
  assert.equal(items[1].id, `${items[0].id}-2`);
  assert.equal(items[0].rules[0].hook, 'active');
  assert.deepEqual(items[0].rules[0].program, [{ op: 'damage', target: 'target', damageType: 'physical', amount: 10 }]);
  assert.deepEqual(hydrate(input).state.units.g.inventory, state.units.g.inventory);
});

test('同面板多实例分别持有物品和技能，标准化补丁镜像技能、备用武器及交叉引用', () => {
  const { state, roster, warnings } = hydrate({ char_info: guardYaml, battle_init: guardBattle });
  const [first, copy] = [state.units.g, state.units['g-2']];
  const [a] = carried(state, first), [b] = carried(state, copy);
  assert.ok(a && b, '每个蓝方实例应有自己的消耗品技能');
  assert.notEqual(a.id, b.id);
  assert.equal(warnings.filter(w => w.originPath === `/skills/${a.id}`).length, 1);
  assert.equal(warnings.filter(w => w.originPath === `/skills/${b.id}`).length, 0);
  first.inventory[a.id]--;
  assert.equal(copy.inventory[b.id], 3);
  const [itemA, itemB] = [first, copy].map(unit => state.items[unit.bagWeapons[0]]);
  const mappings = duplicateMappings(roster, state);
  const mirrored = (path, value) => duplicateOperations({ op: 'replace', path, value }, mappings);
  assert.deepEqual(mirrored(`/skills/${a.id}/rules`, [{ filter: `event.actorId == 'g' && event.skillId == '${a.id}'` }]), [
    { op: 'replace', path: `/skills/${b.id}/rules`, value: [{ filter: `event.actorId == 'g-2' && event.skillId == '${b.id}'` }] },
  ]);
  assert.deepEqual(mirrored(`/equipment/${itemA.templateId}/name`, '新短刀'), [{ op: 'replace', path: `/equipment/${itemB.templateId}/name`, value: '新短刀' }]);
  assert.deepEqual(mirrored(`/items/${itemA.id}/templateId`, itemA.templateId), [{ op: 'replace', path: `/items/${itemB.id}/templateId`, value: itemB.templateId }]);
});

test('敌方 MVU 与蓝方召唤物均不摄取背包遗物或弹药，保留正常装备和技能', () => {
  const pack = { 药: potion, 刀: knife, 隔离护符: relic, 箭筒: quiver };
  const { state, warnings } = hydrate({
    mvu: { 主角: { ...panel, 名称: '主角' }, 关系列表: { 敌弓手: { ...panel, 背包: pack, 装备: { 弓: bow }, 技能: { 警觉: { passive: true } } } } },
    char_info: { 名称: '影灵', 归属: '主角', 角色定位: '召唤物', ...panel, 道具: pack, 装备: { 弓: bow }, 技能: { 灵视: { passive: true } } },
    battle_init: descriptor('unit|p|blue|mvu:主角|主角|1,1', 'unit|e|red|mvu:关系列表/敌弓手|敌弓手|6,6', 'summon|shade|p|char_info|影灵|开场=随主'),
  });
  const summon = Object.values(state.units).find(unit => unit.summoned);
  assert.ok(summon, JSON.stringify(warnings));
  for (const [unit, skillName] of [[state.units.e, '警觉'], [summon, '灵视']]) {
    assert.equal(unit.inventory, undefined);
    assert.equal(unit.bagWeapons, undefined);
    assert.deepEqual(unit.skills.map(id => state.skills[id].name), [skillName]);
    assert.equal(getPool(state, unit.mainHand, 'ammo', 'item').current, 2);
  }
  assert.ok(!Object.values(state.skills).some(skill => skill.backpackItem || skill.name === '隔离护符'));
});

test('已拆出的道具不影响单位级指纹，原始 char_info 与条目指纹分别保留', async () => {
  for (const alias of ['道具', 'consumables', 'bag', 'inventory']) {
    const snapshots = async (count, effect) => {
      const charInfo = parseCharInfo(guardYaml.replace('道具:', `${alias}:`));
      charInfo[0][alias][0].数量 = count;
      charInfo[0][alias][0].效果 = effect;
      const hydrated = hydrate({ charInfo, battleInit: guardBattle });
      return characterRecords({ charInfo, battleInit: hydrated.battleInit }, hydrated);
    };
    const first = await snapshots(3, '原始效果'), restocked = await snapshots(4, '原始效果'), changed = await snapshots(4, '不同效果');
    assert.equal(first.g.raw.char_info[alias][0].数量, 3);
    assert.equal(first.e.raw.char_info[alias][0].数量, 3);
    assert.ok(Object.hasOwn(first.e.entryValues.unit[1], alias));
    assert.ok(!Object.hasOwn(first.g.entryValues.unit[1], alias));
    assert.equal(first.g.entryHashes.unit, changed.g.entryHashes.unit);
    const key = Object.keys(first.g.entryHashes).find(k => k.startsWith('skills:bag-'));
    assert.ok(key);
    assert.equal(first.g.entryHashes[key], restocked.g.entryHashes[key]);
    assert.notEqual(restocked.g.entryHashes[key], changed.g.entryHashes[key]);
  }
});
