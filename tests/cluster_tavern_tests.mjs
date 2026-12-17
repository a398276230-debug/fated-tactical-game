// @tier L1 | module: cluster_tavern
import test from 'node:test';
import assert from 'node:assert/strict';

import { hydrateFromSources, parseBattleInit } from '../src/tavern/converter.js';
import { reconcileLiveBattlePatch } from '../src/tavern/live-battle-patch.js';
import { validateState } from '../src/api/validation.js';

test('descriptor 解析 |集群=N、|集群=存活/初始、|人数=、主角拒绝与 summon| 集群参数兼容', () => {
  const raw = [
    'battle|1|b_cluster|方阵遭遇|flat',
    'unit|p1|blue|mvu:主角|主角|1,2',
    'unit|e1|red|char_info|灰狼群|4,2|集群=12',
    'unit|e2|red|char_info|残编卫队|5,2|集群=4/8',
    'unit|e3|red|char_info|散兵|6,2|人数=1',
    'summon|sk1|e1|char_info|亡灵方阵|集群=10|总召唤数=20|模式=集群',
  ].join('\n');
  const parsed = parseBattleInit(raw);
  const e1 = parsed.units.find(u => u.id === 'e1');
  const e2 = parsed.units.find(u => u.id === 'e2');
  const e3 = parsed.units.find(u => u.id === 'e3');
  assert.deepEqual(e1.clusterSpec, { count: 12, maxCount: 12, explicitAlive: false });
  assert.deepEqual(e2.clusterSpec, { count: 4, maxCount: 8, explicitAlive: true });
  assert.equal(e3.clusterSpec, undefined, '集群=1 应退化为普通单体单位');

  const sum = parsed.summons?.[0];
  assert.ok(sum);
  assert.equal(sum.clusterCount, 10);
  assert.equal(sum.summonCount, 20);
  assert.equal(sum.turnMode, 'linked_group', '模式=集群 仍保持 linked_group 随动语义不冲突');

  assert.throws(() => parseBattleInit('battle|1|b2|测试|flat\nunit|p1|blue|mvu:主角|主角|1,1|集群=5'), /主角|集群/);
});

test('converter-unit 支持 char_info 数量>=3 自动成群、同格同原型>=3 合并、防预乘 HP 膨胀、[战阵] 免 AI 直译与实时补丁同步', () => {
  const battleInit = parseBattleInit([
    'battle|1|b_merge|方阵测试|flat',
    'unit|p1|blue|mvu:主角|兰斯|1,1',
    'unit|w_auto|red|char_info|铁甲步兵队|4,2',
    'unit|w_two|red|char_info|双人哨兵|4,4',
    'unit|g1|red|char_info|哥布林枪兵|6,3',
    'unit|g2|red|char_info|哥布林枪兵|6,3',
    'unit|g3|red|char_info|哥布林枪兵|6,3',
    'unit|s1|red|char_info|哥布林弓手|7,1',
    'unit|s2|red|char_info|哥布林弓手|7,2',
    'unit|s3|red|char_info|哥布林弓手|7,3',
  ].join('\n'));

  const charInfo = [
    {
      名称: '铁甲步兵队',
      层级: 1,
      数量: 6,
      属性: { 力量: 10, 敏捷: 8, 体质: 10, 智力: 5, 精神: 5 },
      资源: { 生命值: '4800/4800' },
      技能: {
        盾墙推进: {
          类型: '战阵',
          消耗: '20 SP',
          射程: '近战',
          威力: 20,
          伤害: '物理',
          效果: '[战阵] 战阵需求：至少 4 名成员；每多 1 名成员额外威力：18',
        },
      },
    },
    {
      名称: '双人哨兵',
      层级: 1,
      数量: 2,
      属性: { 力量: 8, 敏捷: 8, 体质: 8, 智力: 5, 精神: 5 },
    },
    {
      名称: '哥布林枪兵',
      层级: 1,
      属性: { 力量: 7, 敏捷: 9, 体质: 7, 智力: 4, 精神: 4 },
    },
    {
      名称: '哥布林弓手',
      层级: 1,
      属性: { 力量: 6, 敏捷: 10, 体质: 6, 智力: 4, 精神: 4 },
    },
  ];

  const hydrated = hydrateFromSources({
    mvu: { 主角: { 名称: '兰斯', 层级: 1, 属性: { 力量: 10, 敏捷: 10, 体质: 10, 智力: 8, 精神: 8 } } },
    charInfo,
    battleInit,
  });
  const { state, warnings } = hydrated;
  validateState(state);

  const inf = state.units.w_auto;
  assert.ok(inf?.cluster);
  assert.equal(inf.cluster.count, 6);
  assert.equal(inf.cluster.maxCount, 6);
  assert.ok(inf.maxHp <= 6000, `预乘 HP 应被识别还原，实际 maxHp=${inf.maxHp}`);

  const phalanxSkillId = inf.skills.find(id => state.skills[id]?.name === '盾墙推进');
  assert.ok(phalanxSkillId, '应成功提取盾墙推进技能');
  assert.deepEqual(state.skills[phalanxSkillId].formation, { minCount: 4, bonusPower: 18 });
  assert.equal(warnings.some(w => String(w.originPath).includes(phalanxSkillId)), false, '[战阵] 纯数值标签不应触发 AI 标准化警告');

  assert.equal(state.units.w_two?.cluster, undefined);

  const mergedGoblin = Object.values(state.units).filter(u => u.name.includes('哥布林枪兵'));
  assert.equal(mergedGoblin.length, 1);
  assert.equal(mergedGoblin[0].cluster?.count, 3);
  const splitArchers = Object.values(state.units).filter(u => u.name.includes('哥布林弓手'));
  assert.equal(splitArchers.length, 3);
  assert.ok(splitArchers.every(u => !u.cluster));

  const draft = structuredClone(state);
  draft.units.w_auto.cluster.count = 3;
  const reconciled = reconcileLiveBattlePatch(state, draft, [{ op: 'replace', path: '/units/w_auto/cluster/count', value: 3 }]);
  assert.equal(reconciled.units.w_auto.cluster.count, 3);
  assert.ok(reconciled.units.w_auto.hp <= 3 * reconciled.units.w_auto.cluster.unitMaxHp);
  validateState(reconciled);
});
