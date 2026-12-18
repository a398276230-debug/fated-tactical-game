// @tier L1
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildScenario } from '../src/presets/scenarios.js';
import { applyAction, currentUnit, preview, syncEquipmentEffects } from '../src/core/combat.js';
import { updatePoolCurrent, updatePoolMax } from '../src/core/vm-pools.js';
import { validateState } from '../src/api/validation.js';
import { parseBattleTime } from '../src/core/battle_time.js';
import { formulaReference, formulaQueryNames, validExpr } from '../src/core/formula.js';
import { vmHooks, vmSchema, validVmOpcode, validVmStatMod } from '../src/core/vm-schema.js';
import { resolveStatusApplication } from '../src/core/status-application.js';
import { assembleMessages, DEFAULT_SLOTS, PATCH_RULES, CHAT_TASK_RULES } from '../src/tavern/prompts.js';
import { VM_EFFECT_PROTOCOL } from '../src/tavern/vm-effect-protocol.js';
import { STATUS_CATALOG } from '../src/tavern/status-catalog.js';
import { ENGINE_API_SUMMARY } from '../src/tavern/engine-summary.js';
import { buildCorpusMessages } from './corpus/standardize.mjs';

const emptyContext = (kind = 'validate') => ({
  kind,
  state: { units: {}, equipment: {}, items: {}, skills: {}, statusTemplates: {}, grid: { width: 10, height: 10 } },
  battleRaw: 'battle|1|b1|test|flat',
  warnings: [{ unitId: 'u1', originPath: '/skills/s1', message: '待标准化' }],
});

const singleSlotLength = (slotId, kind = 'validate') => {
  const slots = DEFAULT_SLOTS.map(slot => ({ ...slot, enabled: slot.id === slotId }));
  const text = assembleMessages(slots, emptyContext(kind))[0]?.content ?? '';
  return text.replace(/\r\n/g, '\n').length;
};

function extractJsonObjects(text) {
  const found = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    const head = text.slice(i, i + 16);
    if (!head.includes('"op":') && !head.includes('"stat":')) continue;
    let depth = 0, inStr = false, escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          found.push(text.slice(i, j + 1));
          break;
        }
      }
    }
  }
  return found;
}

function extractInlineExpressions(text) {
  const exprs = [];
  const pattern = /\b(?:when|filter|where|cond):"(?:[^"\\]|\\.)*"/g;
  for (const match of text.matchAll(pattern)) {
    const rawJsonString = match[0].slice(match[0].indexOf('"'));
    const expr = JSON.parse(rawJsonString);
    if (expr.includes('<') || expr.includes('...')) continue;
    exprs.push(expr);
  }
  return exprs;
}

function findTautologyComparisons(expr) {
  const hits = [];
  const clauses = expr.split(/&&|\|\|/);
  for (const clause of clauses) {
    const match = clause.match(/^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(==|!=)\s*([A-Za-z_][A-Za-z0-9_.]*)\s*$/);
    if (match && match[1] === match[3]) hits.push(match[0].trim());
  }
  return hits;
}

test('P2 静态提示词瘦身体积门禁与去重守卫：显著低于旧 78,796 基线且无重复长段', () => {
  const validateStatic = singleSlotLength('identity') + 2 + singleSlotLength('protocol') + 2 + singleSlotLength('task', 'validate');
  const chatStatic = singleSlotLength('identity') + 2 + singleSlotLength('protocol') + 2 + singleSlotLength('task', 'chat');
  const normFormulaLen = formulaReference.replace(/\r\n/g, '\n').length;

  assert.ok(normFormulaLen <= 5000, `formulaReference 应折叠六作用域重复展开至 ≤5000 字，实际 ${normFormulaLen}`);
  assert.ok(validateStatic <= 72500, `validate 静态提示词应 ≤72500 字（旧基线 78796），实际 ${validateStatic}`);
  assert.ok(validateStatic <= 72000, `step-5 validate 静态提示词应 ≤72000 字，实际 ${validateStatic}`);
  assert.ok(chatStatic <= 58000, `chat 静态提示词应 ≤58000 字（旧基线 63234），实际 ${chatStatic}`);

  const protocolSlot = assembleMessages(
    DEFAULT_SLOTS.map(slot => ({ ...slot, enabled: slot.id === 'protocol' })),
    emptyContext('validate'),
  )[0].content;
  const combinedLines = `${protocolSlot}\n${PATCH_RULES}`.replace(/\r\n/g, '\n').split('\n');
  const seenLongLines = new Set();
  for (const rawLine of combinedLines) {
    const line = rawLine.trim();
    if (line.length < 80) continue;
    assert.ok(!seenLongLines.has(line), `提示词不应存在 ≥80 字符的重复长行：${line.slice(0, 90)}…`);
    seenLongLines.add(line);
  }
});

test('P2 提示词内联 JSON 与表达式真机过检及反恒真静态扫描', () => {
  assert.deepEqual(findTautologyComparisons('status.id == status.id'), ['status.id == status.id']);

  const corpus = [VM_EFFECT_PROTOCOL, PATCH_RULES, STATUS_CATALOG, ENGINE_API_SUMMARY, CHAT_TASK_RULES].join('\n');
  const jsonSnippets = extractJsonObjects(corpus).filter(s => !s.includes('<') && !s.includes('...'));
  assert.ok(jsonSnippets.length >= 10, `应至少提取到 10 段严格 JSON 示例，实际 ${jsonSnippets.length}`);

  for (const snippet of jsonSnippets) {
    const parsed = JSON.parse(snippet);
    if (parsed.op) {
      assert.equal(validVmOpcode(parsed), true, `提示词内联 Opcode JSON 未通过 validVmOpcode：${snippet}`);
    } else if (parsed.stat) {
      assert.equal(validVmStatMod(parsed), true, `提示词内联 statMod JSON 未通过 validVmStatMod：${snippet}`);
    }
  }

  const exprs = extractInlineExpressions(corpus);
  assert.ok(exprs.length >= 12, `应至少提取到 12 条内联表达式，实际 ${exprs.length}`);
  for (const expr of exprs) {
    assert.equal(validExpr(expr), true, `提示词内联表达式未通过 validExpr：${expr}`);
    assert.deepEqual(findTautologyComparisons(expr), [], `提示词内联表达式出现恒真/恒假同侧比较：${expr}`);
  }
  assert.equal(corpus.includes('status.id == status.id'), false, '提示词不得残留 status.id == status.id 恒真误导');
});

test('P2 核心注册表全量覆盖与高频防坑契约守卫（timeOfDay / weaponId / tier 1..7 / 禁伪字段）', () => {
  const assembled = assembleMessages(DEFAULT_SLOTS, emptyContext('validate'))
    .map(m => m.content)
    .join('\n\n');

  const topScalars = ['round', 'turn', 'timeOfDay', 'pool', 'distance', 'distanceM', 'cellM', 'boardW', 'boardH', 'weapon.attack', 'weapon.range'];
  for (const scalar of topScalars) assert.ok(assembled.includes(scalar), `提示词漏覆盖顶层标量：${scalar}`);
  for (const fn of formulaQueryNames()) assert.ok(assembled.includes(`${fn}(`), `提示词漏覆盖公式查询函数：${fn}`);
  for (const hook of vmHooks) assert.ok(assembled.includes(hook), `提示词漏覆盖 VM Hook：${hook}`);
  for (const opSchema of vmSchema.$defs.opcode.oneOf) {
    const op = opSchema.properties.op.const;
    assert.ok(assembled.includes(`• ${op}：`), `提示词漏覆盖 Opcode 说明：${op}`);
  }
  for (const stat of vmSchema.$defs.statMod.properties.stat.enum) {
    assert.ok(assembled.includes(stat), `提示词漏覆盖可修饰属性 stat：${stat}`);
  }
  for (const flag of vmSchema.$defs.statMod.properties.flags.items.enum) {
    assert.ok(assembled.includes(flag), `提示词漏覆盖行为标志 flag：${flag}`);
  }

  // 高频防踩坑契约：timeOfDay 四档映射、正向枚举、裸变量禁令与三值语义
  for (const token of [
    "'dawn'", "'day'", "'dusk'", "'night'",
    "timeOfDay == 'night' && event.weaponId == item.id",
    "timeOfDay == 'day'",
    "timeOfDay != null && timeOfDay != 'night'",
    'event.timeOfDay', 'time.hour',
    'event.weaponId == item.id',
    'event.weaponTemplateId == item.templateId',
    'event.itemId == item.id',
    'tier（整数 1…7',
    '严禁填 8 或中文品级',
    'vars.ownStatusId',
  ]) {
    assert.ok(assembled.includes(token), `提示词缺少关键防坑契约：${token}`);
  }

  // 已纠偏的 D 级误导严禁回潮
  assert.equal(assembled.includes('event.reactive'), false, '提示词不得推荐未注册的 event.reactive');
  assert.equal(assembled.includes('自动折半'), false, '提示词不得虚构控制状态正向 dcBonus 自动折半');
  assert.equal(assembled.includes('正向施加修正折半'), false, '提示词不得虚构正向施加修正折半');
  assert.equal(assembled.includes('武器普攻中 event.power 为 null'), false, '提示词不得误称武器普攻 event.power 为 null');
  assert.equal(assembled.includes('true 无视护甲及减伤'), false, '提示词不得误称 true 真实伤害无视比例减伤');
});

test('P2 离线语料评测 standardize.mjs 复用生产 assembleMessages 消除双轨漂移', () => {
  const msgs = buildCorpusMessages({
    key: 'demo',
    row: {
      file: 'demo.json',
      category: 'equipment',
      source: { uid: 'u1' },
      item: { name: '夜猎短刃', quality: '史诗', kind: 'weapon', tags: ['主手'] },
    },
    effects: [{ name: '夜袭', text: '夜间使用本武器造成伤害提高50%。' }],
  });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[1].role, 'user');
  assert.ok(msgs[0].content.includes(ENGINE_API_SUMMARY), '离线语料 system 消息必须包含生产 ENGINE_API_SUMMARY');
  assert.ok(msgs[0].content.includes(VM_EFFECT_PROTOCOL), '离线语料 system 消息必须包含生产 VM_EFFECT_PROTOCOL');
  assert.ok(msgs[0].content.includes(STATUS_CATALOG), '离线语料 system 消息必须包含生产 STATUS_CATALOG');
  assert.ok(msgs[0].content.includes("timeOfDay == 'night' && event.weaponId == item.id"));
  assert.ok(msgs[1].content.includes('夜猎短刃'));
});

test('P2 运行时回归：异源多层递减嘲讽采用 let+vars.ownStatusId 仅扣自身 1 层，绝不误删其他状态', () => {
  const state = buildScenario('ruins');
  const makeTauntTemplate = (id, name) => ({
    id,
    name,
    category: 'control',
    durationType: 'battle_turns',
    remainingTurns: 3,
    stackMode: 'stack',
    maxStacks: 4,
    bindToSource: true,
    mods: [{ flags: ['taunted'] }],
    rules: [{
      id: 'consume_taunt_stack_after_action',
      hook: 'after_action',
      program: [
        { op: 'let', name: 'ownStatusId', value: 'status.id' },
        { op: 'remove_status', target: 'self', where: 'status.id == vars.ownStatusId', stacks: 1, force: true },
      ],
    }],
  });
  state.statusTemplates.dec_taunt_a = makeTauntTemplate('dec_taunt_a', '递减嘲讽甲');
  state.statusTemplates.dec_taunt_b = makeTauntTemplate('dec_taunt_b', '递减嘲讽乙');
  state.statusTemplates.ally_blessing = {
    id: 'ally_blessing',
    name: '战歌祝福',
    category: 'buff',
    durationType: 'battle_turns',
    remainingTurns: 3,
    stackMode: 'stack',
    maxStacks: 5,
    mods: [{ stat: 'armor', flat: 2 }],
  };
  state.statusTemplates.core_mechanism = {
    id: 'core_mechanism',
    name: '圣印护幕',
    category: 'special',
    durationType: 'persistent',
    stackMode: 'stack',
    maxStacks: 5,
    flags: ['undispellable'],
  };

  const actor = currentUnit(state);
  const enemies = Object.values(state.units).filter(u => u.team !== actor.team && u.hp > 0);
  assert.ok(enemies.length >= 2, '预设战场至少需要 2 名敌方单位以构造异源双嘲讽');
  const [e1, e2] = enemies;
  e1.x = actor.x + 1;
  e1.y = actor.y;
  updatePoolMax(state, e1.pools.hp, 'set_max', 2000);
  updatePoolCurrent(state, e1.pools.hp, 'set', 2000);

  actor.statuses = {};
  const putStatus = (statusId, opts) => {
    const plan = resolveStatusApplication(state, actor, statusId, opts, { strict: true });
    assert.ok(plan, `状态 ${statusId} 应合法实例化`);
    actor.statuses[plan.slotKey] = plan.nextStatus;
  };
  // 同时验证带 sourceScoped 后缀（dec_taunt_a__e1 / dec_taunt_b__e2）的异源双嘲讽 + 友方 Buff + 常驻不可驱散机制
  putStatus('dec_taunt_a', { stacks: 3, duration: 3, sourceId: e1.id });
  putStatus('dec_taunt_b', { stacks: 2, duration: 3, sourceId: e2.id });
  putStatus('ally_blessing', { stacks: 2, duration: 3, sourceId: actor.id });
  putStatus('core_mechanism', { stacks: 4, sourceId: actor.id });
  validateState(state);

  const act = { type: 'attack', x: e1.x, y: e1.y, targetId: e1.id };
  assert.equal(preview(state, act).ok, true, '受嘲讽单位预览攻击合法嘲讽源 e1 应通过');
  applyAction(state, act);

  const after = state.units[actor.id].statuses;
  const tauntA = Object.values(after).find(s => (s.templateId ?? s.id) === 'dec_taunt_a');
  const tauntB = Object.values(after).find(s => (s.templateId ?? s.id) === 'dec_taunt_b');
  assert.equal(tauntA?.stacks, 2, 'e1 施加的 sourceScoped 嘲讽甲应从 3 层精确减至 2 层（未连扣 2 层）');
  assert.equal(tauntB?.stacks, 1, 'e2 施加的 sourceScoped 嘲讽乙应从 2 层精确减至 1 层');
  assert.equal(after.ally_blessing?.stacks, 2, '普通友方 Buff 层数绝不能被嘲讽扣层误剥');
  assert.equal(after.core_mechanism?.stacks, 4, '常驻不可驱散机制层数绝不能被 force:true 误剥');
});

test('P2 运行时回归：夜间武器实例 timeOfDay 与 event.weaponId == item.id 在同模板双武器及提交钩子精确隔离', () => {
  const buildDualBladeBattle = time => {
    const state = buildScenario('ruins');
    if (time) state.time = time;
    else delete state.time;

    const actor = currentUnit(state);
    const enemy = Object.values(state.units).find(u => u.team !== actor.team && u.hp > 0);
    enemy.x = actor.x + 1;
    enemy.y = actor.y;
    updatePoolMax(state, enemy.pools.hp, 'set_max', 5000);
    updatePoolCurrent(state, enemy.pools.hp, 'set', 5000);

    state.statusTemplates.night_mark = {
      id: 'night_mark',
      name: '夜狩印记',
      category: 'debuff',
      durationType: 'battle_turns',
      remainingTurns: 2,
      stackMode: 'stack',
      maxStacks: 5,
    };
    const baseWeapon = structuredClone(state.equipment[state.items[actor.mainHand].templateId]);
    state.equipment.night_dagger = {
      ...baseWeapon,
      name: '夜狩制式短刃',
      kind: 'weapon',
      attack: 20,
      range: 1,
      pools: { night_seal: { cap: 1, initial: 0 } },
      mods: [
        { flags: ['guaranteed_hit'] },
        { stat: 'damageMult', mult: 2, when: "timeOfDay == 'night' && item.resource.night_seal > 0 && event.weaponId == item.id" },
      ],
      rules: [{
        id: 'night_commit_mark',
        hook: 'after_damage',
        filter: "attacker.id == self.id && timeOfDay == 'night' && item.resource.night_seal > 0 && event.weaponId == item.id",
        program: [{ op: 'apply_status', target: 'target', statusId: 'night_mark', stacks: 1 }],
      }],
    };
    // 同模板双实例：inst_plain 无夜印充能，inst_enchanted 有夜印充能（若旧写法用 weaponTemplateId 则 inst_plain 出击也会误触 inst_enchanted！）
    state.items.inst_plain = { id: 'inst_plain', templateId: 'night_dagger' };
    state.items.inst_enchanted = { id: 'inst_enchanted', templateId: 'night_dagger' };
    actor.mainHand = 'inst_plain';
    actor.offHand = null;
    actor.bagWeapons = ['inst_enchanted'];
    syncEquipmentEffects(state);
    const chargedPoolId = state.items.inst_enchanted.pools.night_seal;
    state.pools[chargedPoolId].current = 1;
    validateState(state);
    return { state, actorId: actor.id, enemyId: enemy.id };
  };

  // 1) 主手白板 inst_plain、背包持用同模板充能 inst_enchanted：主手出击 weaponId 为 inst_plain，绝不串味触发
  {
    const { state, enemyId } = buildDualBladeBattle(parseBattleTime('<tp>22:00</tp>'));
    const e = state.units[enemyId];
    const act = { type: 'attack', x: e.x, y: e.y, targetId: enemyId };
    assert.equal(preview(state, act).ok, true);
    applyAction(state, act);
    assert.equal(state.units[enemyId].statuses?.night_mark, undefined, '同模板另一实例出击时不得串味触发 after_damage 夜狩印记');
  }

  // 2) 主手切换为充能实例 inst_enchanted 且在夜间：damageMult ×2 与 after_damage 印记均触发
  let nightLoss = 0;
  {
    const { state, actorId, enemyId } = buildDualBladeBattle(parseBattleTime('<tp>22:00</tp>'));
    state.units[actorId].mainHand = 'inst_enchanted';
    state.units[actorId].bagWeapons = ['inst_plain'];
    syncEquipmentEffects(state);
    const e = state.units[enemyId];
    const act = { type: 'attack', x: e.x, y: e.y, targetId: enemyId };
    assert.equal(preview(state, act).ok, true);
    applyAction(state, act);
    nightLoss = 5000 - state.units[enemyId].hp;
    assert.equal(state.units[enemyId].statuses?.night_mark?.stacks, 1, '夜间使用本把武器实例出击应在 after_damage 命中 event.weaponId == item.id');
  }

  // 3) 同一把 inst_enchanted 在白昼（day）与无时间旧快照（undefined）：均不触发夜间增伤与印记
  for (const time of [parseBattleTime('<tp>12:00</tp>'), null]) {
    const { state, actorId, enemyId } = buildDualBladeBattle(time);
    state.units[actorId].mainHand = 'inst_enchanted';
    state.units[actorId].bagWeapons = ['inst_plain'];
    syncEquipmentEffects(state);
    const e = state.units[enemyId];
    const act = { type: 'attack', x: e.x, y: e.y, targetId: enemyId };
    assert.equal(preview(state, act).ok, true);
    applyAction(state, act);
    const loss = 5000 - state.units[enemyId].hp;
    assert.ok(nightLoss > loss, `夜间伤害(${nightLoss}) 应严格高于白昼/无时间伤害(${loss})`);
    assert.equal(state.units[enemyId].statuses?.night_mark, undefined, '白昼或无 state.time 时夜间规则不得触发');
  }
});

test('v0.7.0 Wave 1-5 核心新机制与 P2 边界在标准化(validate)与辅助聊天(chat)提示词中双轨完整覆盖', () => {
  const validateAssembled = assembleMessages(DEFAULT_SLOTS, emptyContext('validate'))
    .map(m => m.content)
    .join('\n\n');
  const chatAssembled = assembleMessages(DEFAULT_SLOTS, emptyContext('chat'))
    .map(m => m.content)
    .join('\n\n');

  const requiredBoth = [
    'grantedAction', 'allowWhileControlled', 'onCollide', 'collidedUnit',
    'shieldBroken', 'after_resource', 'convertToHealRatio', 'critThresholdFlat',
    'suppressEquipment', 'suppressPassives', 'unattributedDamage', 'removeOnOwnerHardControl',
    'construct', 'invulnerable', 'noCellCost',
    'movedCellsThisTurn', 'usedInspectThisTurn', 'usedLocateThisTurn',
    'preempt_stance', 'telegraph_delayed', 'tags:["reflection"]',
    '["attack","action","move","cast"]',
  ];
  for (const token of requiredBoth) {
    assert.ok(validateAssembled.includes(token), `validate 提示词缺少 v0.7.0 关键契约：${token}`);
    assert.ok(chatAssembled.includes(token), `chat 提示词缺少 v0.7.0 关键契约：${token}`);
  }

  for (const removedClusterToken of ['unit.cluster', 'clusterCount', 'unitMaxHp', 'cluster.count']) {
    assert.equal(validateAssembled.includes(removedClusterToken), false, `validate 提示词不得残留已移除集群契约：${removedClusterToken}`);
    assert.equal(chatAssembled.includes(removedClusterToken), false, `chat 提示词不得残留已移除集群契约：${removedClusterToken}`);
  }

  for (const chatToken of [
    'skill.timing', 'grantedAction', 'onCollide', 'convertToHealRatio',
    'critThresholdFlat', 'suppressEquipment', 'unattributedDamage',
  ]) {
    assert.ok(CHAT_TASK_RULES.includes(chatToken), `CHAT_TASK_RULES 任务槽漏同步关键约束：${chatToken}`);
  }
  assert.ok(PATCH_RULES.includes('accuracy（整数 -100…100）'), 'PATCH_RULES 技能/装备 accuracy 范围须对齐 validation.js (-100..100)');
  assert.equal(PATCH_RULES.includes('accuracy（整数 -20…30）'), false, 'PATCH_RULES 不得残留过时的 accuracy -20..30 描述');
});
