// @tier L2 | module: six_topics_prompt_contract
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assembleMessages,
  CHAT_TASK_RULES,
  DEFAULT_SLOTS,
  MAIN_MODEL_UNIT_DECLARATION_NOTE,
  PATCH_RULES,
  resolveSlotContent,
} from '../src/tavern/prompts.js';
import { VM_EFFECT_PROTOCOL } from '../src/tavern/vm-effect-protocol.js';
import { validExpr } from '../src/core/formula.js';
import { validVmStatMod } from '../src/core/vm-schema.js';
import { aggregateModifiers } from '../src/core/vm-carriers.js';
import { hydrateFromSources, parseBattleInit } from '../src/tavern/converter.js';
import { buildScenario } from '../src/presets/scenarios.js';

const EXPECTED_DECLARATION = '`unit|` 原六段不变，可选尾部 `|受惊`、`|种族=<文本>`，各至多一次。例如 `unit|e1|red|char_info|深海锤头兽|4,2|种族=魔物-深海锤头兽`。没有种族资料可省略。';
const EXPECTED_PATCH_CREATURE = '读取主角与关系列表的 `种族`、char_info 的种族原文、召唤模板及 battle_init 显式种族。`creatureType` 接受文本或最多 12 个文本，首项保留原串；仅对有来源支持的类别向 `/units/<id>/creatureType` 补标。不要改写 ASCII `tags`，不要把魔族、恶魔、邪魔默认归入魔物。';
const EXPECTED_PROTOCOL_CREATURE = "`has_creature_type(opponent,'魔物')` 查询本次交战对手的种族。进攻时对手为受方，防守时为实际攻方，无交战对手时不命中。";
const EXPECTED_CHAT_LIVE = '明确授权时可直接修当前战局 `/units/<id>/hp`、`maxHp`、MP/SP 对应字段、`statuses`、坐标以及有引用的池数值。降低上限而不写当前值时自动向下夹紧，勿编造一次性开场规则绕过校验。可混合提交模板与即时修复：通过项当前生效，模板/永久项另经开场校验决定是否重开保留，临时项仅本局生效；仅针对未通过项补修。不要手写 VM 栈、先攻队列或池镜像；诊断具体路径后再修。';

test('F3 主模型交接声明句严格匹配并可通过真实 descriptor 与 converter 水合', () => {
  assert.equal(MAIN_MODEL_UNIT_DECLARATION_NOTE, EXPECTED_DECLARATION);
  const battleRaw = [
    '<battle_init>',
    'battle|1|b_deep|深海遭遇|flat',
    'unit|p1|blue|mvu:主角|苍月|2,2',
    'unit|e1|red|char_info|深海锤头兽|4,2|种族=魔物-深海锤头兽',
    '</battle_init>',
  ].join('\n');
  const parsed = parseBattleInit(battleRaw);
  const e1 = parsed.units.find(p => p.id === 'e1');
  assert.ok(e1);
  assert.equal(e1.creatureType, '魔物-深海锤头兽');

  const battleSlot = resolveSlotContent(
    DEFAULT_SLOTS.find(s => s.id === 'battle'),
    { sources: { battleRaw, battleInit: parsed }, state: buildScenario('ruins') },
  );
  assert.ok(battleSlot.includes(EXPECTED_DECLARATION), 'battle 摘要槽须包含主模型声明交接句');
});

test('F3 assembleMessages 标准化与聊天工作台提示词严格区分受众且保留既有契约', () => {
  const state = buildScenario('ruins');
  const validateText = assembleMessages(DEFAULT_SLOTS, {
    kind: 'validate',
    state,
    onlyUnitIds: [state.order[0]],
    warnings: [{ unitId: state.order[0], originPath: '/skills/sk_1', message: '测试待标准化词条' }],
  }).map(m => m.content).join('\n\n');

  assert.ok(PATCH_RULES.includes(EXPECTED_PATCH_CREATURE));
  assert.ok(VM_EFFECT_PROTOCOL.includes(EXPECTED_PROTOCOL_CREATURE));
  assert.ok(validateText.includes(EXPECTED_PATCH_CREATURE));
  assert.ok(validateText.includes(EXPECTED_PROTOCOL_CREATURE));
  assert.ok(validateText.includes('checkBonus / dodge / initiativeFlat 在协议模式下多来源正值默认取最高一项（负值取最低一项相加）'));
  assert.ok(validateText.includes('dcBonus 与 resistBonus 按无 statusId 通用池最高 + 指定 statusId 特定池最高归并'));
  assert.ok(!validateText.includes(EXPECTED_CHAT_LIVE), '标准化任务不得混入聊天工作台直接改 HP/坐标的授权');

  const chatText = assembleMessages(DEFAULT_SLOTS, {
    kind: 'chat',
    state,
    selectedUnitIds: [state.order[0]],
    rawCharacters: { [state.order[0]]: { mvu: { 种族: '东方龙裔' } } },
  }).map(m => m.content).join('\n\n');

  assert.ok(CHAT_TASK_RULES.includes(EXPECTED_CHAT_LIVE));
  assert.ok(chatText.includes(EXPECTED_CHAT_LIVE));
  assert.ok(chatText.includes(EXPECTED_PROTOCOL_CREATURE));
  assert.ok(!chatText.includes('<std_audit_workflow>'), '聊天工作台不携带自动标准化五步自审工作流');
});

test('F3 提示词内嵌的两条对魔物被动 mods 示范可通过真实 validExpr / validVmStatMod 与战斗归并验证', () => {
  const checkModMatch = VM_EFFECT_PROTOCOL.match(/\{"stat":"checkBonus","flat":3,"when":"has_creature_type\(opponent,'魔物'\)"\}/);
  const drModMatch = VM_EFFECT_PROTOCOL.match(/\{"stat":"damageReduction","flat":0\.15,"when":"has_creature_type\(opponent,'魔物'\)"\}/);
  assert.ok(checkModMatch, 'VM_EFFECT_PROTOCOL 必须提供合法 JSON 双引号序列化的 checkBonus 示范');
  assert.ok(drModMatch, 'VM_EFFECT_PROTOCOL 必须提供合法 JSON 双引号序列化的 damageReduction 示范');

  const checkMod = JSON.parse(checkModMatch[0]);
  const drMod = JSON.parse(drModMatch[0]);

  assert.equal(validExpr(checkMod.when), true);
  assert.equal(validExpr(drMod.when), true);
  assert.equal(validVmStatMod(checkMod), true);
  assert.equal(validVmStatMod(drMod), true);

  const hydrated = hydrateFromSources({
    battleInit: [
      'battle|1|b_race|种族协议检验|flat|0',
      'unit|p1|blue|mvu:主角|猎魔人|1,1',
      'unit|e_monster|red|char_info|深海锤头兽|2,1',
      'unit|e_demon|red|char_info|深渊魅魔|3,1',
      'unit|e_mozuku|red|char_info|夜裔剑士|4,1',
    ].join('\n'),
    mvu: {
      主角: {
        名称: '猎魔人',
        种族: '东方龙裔',
        hp: 1400,
      },
    },
    charInfo: [
      { 名称: '深海锤头兽', 种族: '魔物-深海锤头兽', hp: 1000 },
      { 名称: '深渊魅魔', 种族: '恶魔', hp: 800 },
      { 名称: '夜裔剑士', 种族: '魔族', hp: 900 },
    ],
  }, { throwOnValidation: true });

  const state = hydrated.state;
  state.units.p1.mods = [...(state.units.p1.mods ?? []), checkMod, drMod];

  // 对魔物进攻：opponent = target = e_monster -> checkBonus +3
  const vsMonsterAttack = aggregateModifiers(state, 'p1', { actorId: 'p1', targetId: 'e_monster', checkKind: 'attack' });
  assert.equal(vsMonsterAttack.stats.checkBonus?.flat, 3);

  // 被魔物攻击（防守/豁免）：opponent = attacker = e_monster -> checkBonus +3, damageReduction 0.15
  const vsMonsterDefend = aggregateModifiers(state, 'p1', { actorId: 'e_monster', targetId: 'p1', checkKind: 'save' });
  assert.equal(vsMonsterDefend.stats.checkBonus?.flat, 3);
  assert.equal(vsMonsterDefend.stats.damageReduction?.flat, 0.15);

  // 对恶魔与魔族：不误归入魔物
  const vsDemon = aggregateModifiers(state, 'p1', { actorId: 'p1', targetId: 'e_demon', checkKind: 'attack' });
  assert.equal(vsDemon.stats.checkBonus?.flat ?? 0, 0);
  const vsMozuku = aggregateModifiers(state, 'p1', { actorId: 'e_mozuku', targetId: 'p1', checkKind: 'save' });
  assert.equal(vsMozuku.stats.damageReduction?.flat ?? 0, 0);
});
