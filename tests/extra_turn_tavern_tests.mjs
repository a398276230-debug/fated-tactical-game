// @tier L2 | module: extra_turn_tavern
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateState } from '../src/api/validation.js';
import { applyAction, currentUnit, refreshOpeningInitiative, refreshOutcome, replayOpeningBattle, syncEquipmentEffects } from '../src/core/combat.js';
import { hydrateFromSources } from '../src/tavern/converter.js';
import { acceptNormalizationResponse } from '../src/tavern/normalization-commit.js';
import { assembleMessages, PATCH_RULES } from '../src/tavern/prompts.js';

// 只截取待测子句，避免用单条规则核销同装备的穿甲、禁疗等其他效果。
// tests/corpus/raw/反派角色.json:5581、[艾什恩]v1.07.json:604、tests/fixtures/enmosolen_mvu.json:81
const killText = '若成功击杀敌人，自身将开启一个额外的回合，该回合中仅有自己能够行动和攻击';
const slotText = '每场战斗限定一次生效，战斗开始的第一回合，额外获得1[动作]。';
const replayText = '[消耗: 无]自身本回合的[攻击]与[动作]执行完毕后，可立即将本回合的全部行动按原顺序再执行一次。此效果每场战斗只能使用1次。';
const grant = { op: 'grant_turn', target: 'self', timing: 'after_current', solo: true, allowChain: false };
const onKill = op => ({ id: 'kill_turn', hook: 'on_kill', filter: 'attacker.id == self.id && target.team != self.team', program: [op] });
const spear = { 类型: '饰品', 品质: '神话', 效果: { '星树长矛·1': killText } };
const attack = { type: 'attack', targetId: 'guard', x: 2, y: 1 };

function opening(equipment = { 星树长矛: spear }, skills = {}) {
  return hydrateFromSources({
    stat_data: { 主角: { 属性: { 力量: 10, 敏捷: 19, 体质: 8, 智力: 9, 精神: 7 }, 生命值: 500, 法力值: 80, 体力值: 60,
      装备: equipment, 技能: skills } },
    char_info: '<char_info>\n名称: 侍卫\n生命值: 2\n</char_info>\n<char_info>\n名称: 后卫\n生命值: 50000\n</char_info>',
    battle_init: `battle|1|turn|额外回合|flat|12345
unit|p|blue|mvu:主角|持有者|1,1
unit|guard|red|char_info|侍卫|2,1
unit|reserve|red|char_info|后卫|1,2`,
  }, { throwOnValidation: true });
}

// 固定离线回复，走与酒馆相同的严格信封解析、双状态校验与警告核销。
function accept({ state, warnings, entrySources }, rule) {
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  const [{ unitId, originPath, message }] = warnings;
  const patch = [{ op: 'add', path: `${originPath}/rules/-`, value: rule, resolves: [{ unitId, originPath, message }] }];
  return acceptNormalizationResponse({
    reply: `<std_audit>W1 FULL_PATCH</std_audit>${JSON.stringify({ patch, unresolved: [], narrative: [] })}`,
    strictNormalization: true, snapshot: state, current: state, baseline: state, sent: warnings, unitIds: [unitId],
    records: { [unitId]: { entryValues: entrySources[unitId] } }, validate: validateState,
    normalize(next) { refreshOpeningInitiative(next); syncEquipmentEffects(next); refreshOutcome(next); },
  });
}

function normalized(input, rule) {
  const { next, solved, rejected, missing } = accept(input, rule);
  assert.deepEqual(rejected, []);
  assert.deepEqual(missing, []);
  assert.deepEqual(solved, input.warnings);
  replayOpeningBattle(next);
  syncEquipmentEffects(next);
  refreshOutcome(next);
  validateState(next);
  assert.equal(currentUnit(next).id, 'p');
  return next;
}

test('实际标准化消息带原词条、闭合指令字段和三种多动边界', () => {
  const { state, warnings, entrySources } = opening();
  const text = assembleMessages(undefined, { kind: 'validate', state, warnings, onlyUnitIds: ['p'], characterEntries: entrySources })
    .map(message => message.content).join('\n');
  assert.ok(text.includes(killText));
  const signature = text.split('\n').find(line => line.startsWith('• grant_turn：'));
  assert.ok(signature, '缺少 schema 生成的 grant_turn 速查行');
  for (const field of ['target:', 'timing?:', 'after_current', 'round_end', 'solo?: boolean', 'allowChain?: boolean']) assert.ok(signature.includes(field), field);
  for (const scalar of ['event.extraTurn', 'event.soloTurn', 'self.inExtraTurn']) assert.ok(text.includes(scalar), scalar);
  const boundary = text.split('【多动边界】')[1]?.split('ask 的 kind')[0];
  assert.ok(boundary);
  assert.match(boundary, /额外独立回合.*grant_turn.*solo:true/);
  assert.match(boundary, /after_current.*完整结算.*round_end.*turn_start.*turn_end.*刷新 usesPerTurn.*保留 usesPerRound/);
  assert.match(boundary, /本回合.*重置.*额外获得.*resource.*attack.*action.*add.*amount:1/);
  assert.match(boundary, /追加.*重放.*perform.*skill.*attack.*replay/);
  assert.ok(/grant_turn.*resource.*perform/.test(PATCH_RULES));
});

test('星树长矛：击杀入队，当前回合收尾后开启独占回合', () => {
  const input = opening();
  const { p } = input.state.units;
  assert.deepEqual(p.stats, { str: 10, agi: 19, con: 8, int: 9, spi: 7 });
  assert.deepEqual([p.hp, p.mp, p.sp], [500, 80, 60]);
  const templateId = input.state.items[p.gear[0]].templateId;
  assert.equal(input.warnings[0].originPath, `/equipment/${templateId}`);
  const state = normalized(input, onKill(grant));
  assert.deepEqual(state.equipment[templateId].rules, [onKill(grant)]);
  applyAction(state, attack);
  assert.equal(state.units.guard.hp, 0);
  assert.equal(state.units.p.ap, 1);
  assert.ok(!state.vm.activeExtraTurn);
  assert.deepEqual(state.vm.extraTurnQueue.map(t => [t.unitId, t.timing, t.solo]), [['p', 'after_current', true]]);
  applyAction(state, { type: 'end' });
  assert.equal(state.vm.activeExtraTurn?.solo, true);
  assert.deepEqual([currentUnit(state).id, currentUnit(state).ap, state.round], ['p', 2, 1]);
  applyAction(state, { type: 'end' });
  assert.equal(currentUnit(state).id, 'reserve');
});

test('原始装备 rules 只摄取合法 grant_turn，非法指令带宿主路径及规则编号诊断', () => {
  const good = onKill({ op: 'grant_turn', target: 'self', timing: 'round_end' });
  const bad = { ...onKill({ ...grant, timing: 'now' }), id: 'bad_turn' };
  const { state, warnings } = opening({ 星树长矛: { 类型: '饰品', rules: [good, bad] } });
  const id = state.items[state.units.p.gear[0]].templateId;
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].originPath, `/equipment/${id}`);
  assert.match(warnings[0].message, /rules\[1\].*bad_turn.*Schema/);
  assert.deepEqual(state.equipment[id].rules, [good]);
  applyAction(state, attack);
  assert.deepEqual(state.vm.extraTurnQueue.map(t => t.timing), ['round_end']);
});

test('非法标准化回复指向具体 grant_turn 字段，不能核销或改写原装备', () => {
  const input = opening();
  const before = structuredClone(input.state);
  for (const [field, value] of [['target', undefined], ['timing', 'now'], ['solo', 1], ['allowChain', 'true'], ['count', 2]]) {
    assert.throws(() => accept(input, onKill({ ...grant, [field]: value })), error => {
      assert.deepEqual(error.missingWarnings, input.warnings);
      assert.ok(error.message.includes(`${input.warnings[0].originPath}/rules/-`), error.message);
      assert.ok(error.message.includes(`program/0/${field}`), error.message);
      return true;
    });
  }
  assert.deepEqual(input.state, before);
});

test('法力积蓄：首回合预存动作槽，不开启额外回合', () => {
  const input = opening({ 虫牙: { 类型: '武器', 品质: '史诗', 效果: { 法力积蓄: slotText } } });
  const state = normalized(input, { id: 'bonus_action', hook: 'turn_start', usesPerBattle: 1, filter: 'round == 1',
    program: [{ op: 'resource', target: 'self', pool: 'action', mode: 'add', amount: 1 }] });
  assert.equal(state.units.p.turnQuota.action, 2);
  assert.equal(state.units.p.ap, 3);
  applyAction(state, { type: 'end' });
  assert.equal(currentUnit(state).id, 'reserve');
});

test('唤星之约：攻击和动作按磁带重放，直接交接下一常规单位', () => {
  const spend = (slot, pool) => ({ 类型: '主动', target: 'self', ap: 1, slot, rules: [{ id: 'spend', hook: 'active',
    program: [{ op: 'resource', target: 'self', pool, mode: 'sub', amount: 1 }] }] });
  const input = opening({ 星弧裂空之戒: { 类型: '饰品', 效果: { '微弱法则[唤星之约]': replayText } } },
    { 甲: spend('attack', 'mp'), 乙: spend('action', 'sp') });
  const state = normalized(input, { id: 'repeat', hook: 'turn_end', usesPerBattle: 1,
    filter: 'self.resource.attack == 0 && self.resource.action == 0', program: [{ op: 'for_each', bind: 'entry',
      select: { from: 'tape', where: 'candidate.actorId == self.id && candidate.round == round && candidate.turn == turn' },
      body: [{ op: 'perform', actor: 'self', actionKind: 'replay', tapeRecord: 'vars.entry' }] }] });
  for (const skillId of state.units.p.skills) applyAction(state, { type: 'skill', skillId, x: 1, y: 1 });
  if (currentUnit(state).id === 'p') {
    assert.ok(!state.vm.activeExtraTurn);
    applyAction(state, { type: 'end' });
  }
  assert.deepEqual(state.logs.filter(log => log.type === 'resource').map(log => log.detail.resource), ['mp', 'sp', 'mp', 'sp']);
  assert.deepEqual([state.units.p.mp, state.units.p.sp], [78, 58]);
  assert.equal(state.tape.length, 2);
  assert.equal(currentUnit(state).id, 'reserve');
});
