// @tier L2 | module: dsl
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction, corpses, currentUnit, equippedActiveSkills, living, preview } from '../src/core/combat.js';
import { aimedOptions, chooseAction } from '../src/core/ai.js';
import { buildScenario } from '../src/presets/scenarios.js';
import { createGameAPI } from '../src/api/game_api.js';
import { validateState } from '../src/api/validation.js';
import { hydrateFromSources } from '../src/tavern/converter.js';
import { parseBattleTime } from '../src/core/battle_time.js';
import { validExpr, evaluateExpr } from '../src/core/formula.js';
import { getPool, updatePoolCurrent, updatePoolMax } from '../src/core/vm-pools.js';
import { isStatusImmune } from '../src/core/vm-immunity.js';
import { carrierScope, collectRules } from '../src/core/vm-carriers.js';
import { validVmOpcode } from '../src/core/vm-schema.js';
import { commitVMEffect } from '../src/core/vm-runtime.js';

function battle() {
  const state = buildScenario('ruins');
  const actor = currentUnit(state), enemy = state.units.scout;
  actor.nonLethal = enemy.nonLethal = false;
  return { state, actor, enemy };
}
function learn({ state, actor, enemy }, id, program, fields = {}, rule = {}) {
  state.skills[id] = { name: id, range: 3, ap: 1, slot: 'action', shape: 'single', target: 'enemy',
    rules: [{ id, hook: 'active', program, ...rule }], ...fields };
  actor.skills.push(id);
  const point = fields.target === 'self' ? actor : enemy;
  return { type: 'skill', skillId: id, x: point.x, y: point.y };
}
const damage = (amount, target = 'target') => ({ op: 'damage', target, amount, damageType: 'true' });

test('status immunity queries drive deterministic 1.3x modifiers on native and VM damage', () => {
  const makeFixture = () => {
    const fixture = battle();
    const { state, actor, enemy } = fixture;
    const statusId = 'freeze-test';
    state.statusTemplates = { [statusId]: { id: statusId, name: '测试冻结', category: 'control', remainingTurns: 1 } };
    enemy.skills = ['immune-skill'];
    state.skills['immune-skill'] = { name: '免疫测试', passive: true, rules: [{ id: 'immune-freeze', hook: 'before_status',
      filter: "event.statusId == 'freeze-test' && event.targetId == self.id",
      program: [{ op: 'mutate_event', patch: { cancel: true } }] }] };
    actor.mods = [{ stat: 'finalDamageMult', mult: "is_immune(target, 'freeze-test') ? 1.3 : 1" }];
    const weapon = state.equipment[state.items[actor.mainHand ?? actor.weapon].templateId];
    Object.assign(weapon, { range: 3, damage: { count: 0, sides: 0, bonus: 10, type: 'true' } });
    return { state, actor, enemy, statusId };
  };

  const native = makeFixture();
  const nativeBefore = native.enemy.hp;
  native.actor.ap = 2; native.actor.used = { attack: 0, action: 0 };
  applyAction(native.state, { type: 'attack', x: native.enemy.x, y: native.enemy.y });
  const immuneNativeDamage = nativeBefore - native.enemy.hp;
  const normalNative = makeFixture();
  normalNative.enemy.skills = [];
  const normalBefore = normalNative.enemy.hp;
  normalNative.actor.ap = 2; normalNative.actor.used = { attack: 0, action: 0 };
  applyAction(normalNative.state, { type: 'attack', x: normalNative.enemy.x, y: normalNative.enemy.y });
  assert.equal(immuneNativeDamage, Math.round((normalBefore - normalNative.enemy.hp) * 1.3), 'native damage sees target immunity through carrierScope');
  assert.equal(isStatusImmune(native.state, native.enemy, native.statusId, native.actor, { collectRules, carrierScope }), true);
  const nativeSnapshot = structuredClone(native.state);
  assert.equal(isStatusImmune(native.state, native.enemy, native.statusId, native.actor, { collectRules, carrierScope }), true);
  assert.deepEqual(native.state, nativeSnapshot, 'immunity query is read-only');

  const vm = makeFixture();
  vm.enemy.skills = [];
  vm.state.skills.vm_hit = { name: 'VM伤害', range: 3, ap: 1, slot: 'action', shape: 'single', target: 'enemy',
    rules: [{ id: 'vm-hit', hook: 'active', program: [{ op: 'damage', target: 'target', amount: 10, damageType: 'true' }] }] };
  vm.actor.skills.push('vm_hit');
  const ordinaryBefore = vm.enemy.hp;
  vm.actor.ap = 2; vm.actor.used = { attack: 0, action: 0 };
  applyAction(vm.state, { type: 'skill', skillId: 'vm_hit', x: vm.enemy.x, y: vm.enemy.y });
  assert.equal(ordinaryBefore - vm.enemy.hp, 10, 'ordinary target keeps the base VM damage');
  assert.equal(isStatusImmune(vm.state, vm.enemy, vm.statusId, vm.actor, { collectRules, carrierScope }), false);

  const vmImmune = makeFixture();
  vmImmune.state.skills.vm_hit = vm.state.skills.vm_hit;
  vmImmune.actor.skills.push('vm_hit');
  const vmImmuneBefore = vmImmune.enemy.hp;
  vmImmune.actor.ap = 2; vmImmune.actor.used = { attack: 0, action: 0 };
  applyAction(vmImmune.state, { type: 'skill', skillId: 'vm_hit', x: vmImmune.enemy.x, y: vmImmune.enemy.y });
  assert.equal(vmImmuneBefore - vmImmune.enemy.hp, 13, 'immune target receives the 1.3x VM damage');
});

test('protocol true damage still respects percentage reduction and DR while skipping armor and flat reduction', () => {
  const fixture = battle();
  const { state, actor, enemy } = fixture;
  state.ruleset = 'protocol';
  enemy.armor = 999;
  enemy.mods = [{ stat: 'damageReduction', flat: .2 }, { stat: 'damageReductionFlat', flat: 50 }, { stat: 'dr', flat: .1 }];
  const action = learn(fixture, 'true-cut', [{ op: 'damage', target: 'target', amount: 100, damageType: 'true' }], { target: 'enemy' });
  actor.ap = 2; actor.used = { attack: 0, action: 0 };
  const before = enemy.hp;
  applyAction(state, action);
  assert.equal(before - enemy.hp, 72);
});

test('VM expressions use caster stats, arithmetic and runtime comparisons', () => {
  const fixture = battle();
  const { state, actor, enemy } = fixture;
  actor.stats.str = 10;
  const cast = learn(fixture, 'formula', [{ op: 'if', cond: 'self.str - 5 >= 5',
    then: [damage('(self.str - 5) / self.str * 6')], else: [damage(1)] }]);
  const before = enemy.hp;
  validateState(state);
  applyAction(state, cast);
  assert.equal(before - enemy.hp, 3);
});

test('expression paths are closed and divide by zero cannot produce a damage amount', () => {
  assert.equal(validExpr('我方力量 + 1'), false);
  assert.equal(validExpr('state.units.e1.hp'), false);
  assert.equal(evaluateExpr('10 / 0', {}), null);
  const fixture = battle();
  const { state, enemy } = fixture;
  const cast = learn(fixture, 'bad-amount', [damage('10 / 0')]);
  const before = enemy.hp;
  applyAction(state, cast);
  assert.equal(enemy.hp, before);
});

test('a full-health cast consumes its use and preview stays free of side effects', () => {
  const fixture = battle();
  const { state, actor } = fixture;
  const cast = learn(fixture, 'once', [{ op: 'heal', target: 'self', amount: 5 }], { target: 'self', range: 0 }, { usesPerBattle: 1 });
  const before = structuredClone(state);
  assert.equal(preview(state, cast).usesLeft, 1);
  assert.deepEqual(state, before);
  applyAction(state, cast);
  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };
  assert.equal(preview(state, cast).usesLeft, 0);
  assert.equal(preview(state, cast).ok, false);
});

test('a failed chance check still consumes the active rule use', () => {
  const fixture = battle();
  const { state, actor, enemy } = fixture;
  const cast = learn(fixture, 'chance', [{ op: 'check', kind: 'chance', dc: 0, onPass: [damage(1)] }], {}, { usesPerBattle: 1 });
  const hp = enemy.hp;
  assert.equal(preview(state, cast).usesLeft, 1);
  applyAction(state, cast);
  assert.equal(enemy.hp, hp);
  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };
  assert.equal(preview(state, cast).usesLeft, 0);
});

test('an equipment skill can chain committed resource amounts into restoration and item creation', () => {
  const { state, actor } = battle();
  const item = state.items[actor.weapon];
  state.equipment[item.templateId].skills = ['transmute'];
  state.equipment.token = { name: '灵魂结晶', kind: 'consumable' };
  state.skills.transmute = { name: '转化', range: 0, ap: 1, slot: 'action', shape: 'single', target: 'self',
    rules: [{ id: 'transmute', hook: 'active', usesPerBattle: 1, program: [
      { op: 'resource', target: 'self', pool: 'hp', mode: 'sub', amount: 10, minRemain: 1, requireFull: true, out: 'spent' },
      { op: 'resource', target: 'self', pool: 'mp', mode: 'add', amount: '-vars.spent / 2' },
      { op: 'spawn', entityKind: 'item', spec: { templateId: 'token' } },
    ] }] };
  const [[skillId]] = equippedActiveSkills(state, actor);
  updatePoolCurrent(state, getPool(state, actor.id, 'mp').id, 'set', 0);
  const before = actor.hp;
  const cast = { type: 'skill', skillId, x: actor.x, y: actor.y };
  validateState(state);
  applyAction(state, cast);
  assert.equal(actor.hp, before - 10);
  assert.equal(actor.mp, Math.min(actor.maxMp, 5));
  assert.equal(actor.inventory.token, 1);
  validateState(JSON.parse(JSON.stringify(state)));
});

test('defeat isolates the corpse, and VM revive restores the original unit and turn order', () => {
  const fixture = battle();
  const { state, actor, enemy } = fixture;
  const kill = learn(fixture, 'kill-test', [damage(9999)]);
  const revive = learn(fixture, 'revive-test', [{ op: 'revive', target: 'target', hpPercent: 0.5 }], { target: 'corpse' });
  assert.equal(preview(state, revive).ok, false);
  applyAction(state, kill);
  assert.ok(corpses(state).includes(enemy));
  assert.ok(!living(state).includes(enemy));
  assert.equal(preview(state, kill).ok, false);
  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };
  assert.ok(preview(state, revive).ok);
  applyAction(state, revive);
  assert.equal(enemy.hp, Math.floor(enemy.maxHp / 2));
  assert.ok(living(state).includes(enemy));
  assert.ok(!corpses(state).includes(enemy));
  assert.equal(state.order.filter(id => id === enemy.id).length, 1);
  validateState(JSON.parse(JSON.stringify(state)));
});

test('battle time hydrates from tp and a rule can branch on day or night', () => {
  const tp = clock => `<tp>复兴纪元488年-10月-14日-星期四-${clock} @ 城区 08:15</tp>`;
  const { state } = hydrateFromSources({ task: tp('11:25') }, { throwOnValidation: true });
  assert.deepEqual(state.time, { raw: '复兴纪元488年-10月-14日-星期四-11:25', hour: 11, minute: 25, timeOfDay: 'day', calendar: '复兴纪元488年-10月-14日-星期四' });
  for (const [clock, period] of [['04:59', 'night'], ['05:00', 'dawn'], ['07:59', 'dawn'], ['08:00', 'day'], ['16:59', 'day'], ['17:00', 'dusk'], ['19:29', 'dusk'], ['19:30', 'night']]) {
    assert.equal(parseBattleTime(tp(clock)).timeOfDay, period);
  }
  assert.deepEqual(parseBattleTime('<tp>复兴纪元488年-11月-15日-星期六-21:50</tp>'), { raw: '复兴纪元488年-11月-15日-星期六-21:50', hour: 21, minute: 50, timeOfDay: 'night', calendar: '复兴纪元488年-11月-15日-星期六' });
  assert.equal(parseBattleTime('正文时间 21:50'), null);
  assert.equal(parseBattleTime('<tp>下午 3 点</tp>').hour, 15);
  assert.equal(parseBattleTime('<tp>上午 12 点</tp>').hour, 0);
  assert.equal(parseBattleTime('<tp>下午 12 点</tp>').hour, 12);
  assert.equal(parseBattleTime('<tp>22：15</tp>').minute, 15);
  assert.equal(parseBattleTime('<tp>123:45</tp>'), null);
  assert.equal(parseBattleTime('<tp>11:</tp>'), null);
  assert.equal(parseBattleTime('<tp>晚上 8 点</tp>').hour, 20);
  assert.equal(parseBattleTime('<tp>上午 15 点</tp>'), null);
  assert.equal(parseBattleTime('<tp>08:00 后续文本</tp>'), null);
  assert.equal(parseBattleTime('<tp>正午</tp>').hour, 12);
  assert.equal(parseBattleTime('<tp>午夜</tp>').hour, 0);
  assert.equal(parseBattleTime('<tp>下午 3 点半</tp>').minute, 30);
  assert.equal(parseBattleTime('&lt;tp&gt;08:00&lt;/tp&gt;<tp>21:50</tp><tp>99:99</tp>', '<tp>17:00</tp>').hour, 21);
  assert.equal(parseBattleTime('&lt;tp&gt;08:00&lt;/tp&gt;').hour, 8);
  assert.deepEqual(hydrateFromSources({ mvu: { 世界: { 时间: '复兴纪元488年-11月-15日-星期六-21:50' } } }).state.time,
    { raw: '复兴纪元488年-11月-15日-星期六-21:50', hour: 21, minute: 50, timeOfDay: 'night', calendar: '复兴纪元488年-11月-15日-星期六' });
  const fallback = hydrateFromSources({ task: '<tp>invalid 99:99</tp>', mvu: { 世界: { 时间: '复兴纪元488年-11月-15日-星期六-21:50' } } });
  assert.equal(fallback.state.time.timeOfDay, 'night');
  const priority = hydrateFromSources({ task: '<tp>复兴纪元488年-11月-15日-星期六-08:00</tp>', mvu: { 世界: { 时间: '复兴纪元488年-11月-15日-星期六-21:50' } } });
  assert.equal(priority.state.time.timeOfDay, 'day');
  for (const [clock, amount] of [['11:25', 0], ['22:30', 2]]) {
    const fixture = battle();
    fixture.state.time = parseBattleTime(tp(clock));
    const cast = learn(fixture, 'moon', [{ op: 'if', cond: "timeOfDay == 'night'", then: [damage(2)] }]);
    const before = fixture.enemy.hp;
    applyAction(fixture.state, cast);
    assert.equal(before - fixture.enemy.hp, amount);
  }
});

test('active VM damage is included in skill preview and matches execution', () => {
  const fixture = battle();
  const { state, enemy } = fixture;
  const cast = learn(fixture, 'preview-damage', [damage('event.power * 1.2')], { power: 5 });
  const plan = preview(state, cast);
  assert.equal(plan.ok, true, plan.error);
  assert.deepEqual(plan.targets[0].damage, [6, 6]);
  const before = enemy.hp;
  applyAction(state, cast);
  assert.equal(before - enemy.hp, plan.targets[0].damage[0]);
});

test('qualified damage reduction affects only its type and shields still absorb true damage', () => {
  for (const [damageType, expected] of [['physical', 2], ['energy', 6], ['mental', 6], ['true', 6]]) {
    const fixture = battle();
    const { state, actor, enemy } = fixture;
    enemy.armor = 0;
    Object.assign(enemy.stats, { str: 0, agi: 0, con: 0, int: 0, spi: 0 });
    enemy.mods = [{ stat: 'damageReduction', damageType: 'physical', flat: 0.5 }];
    state.statusTemplates.ward = { id: 'ward', name: '护盾', category: 'shield', vars: { shieldAmount: 2 } };
    const ward = learn(fixture, 'ward-test', [{ op: 'apply_status', target: 'target', statusId: 'ward' }]);
    const strike = learn(fixture, 'typed-test', [{ op: 'damage', target: 'target', amount: 8, damageType }]);
    validateState(state);
    applyAction(state, ward);
    actor.ap = 2;
    actor.used = { attack: 0, action: 0 };
    assert.deepEqual(preview(state, strike).targets[0].damage, [expected, expected], damageType);
    const hp = enemy.hp;
    applyAction(state, strike);
    assert.equal(hp - enemy.hp, expected, damageType);
    assert.equal(enemy.statuses.ward, undefined);
  }
});

test('VM modifiers reject percentage-point and multiplier field mistakes', () => {
  for (const [mod, error] of [
    [{ stat: 'accuracy', flat: 3 }, /mods\[0\].*accuracy.*checkBonus/],
    [{ flat: 2 }, /flat.*缺少 stat/],
    [{ locks: ['walk'] }, /locks.*walk.*move/],
    [{ stat: 'str', flatt: 2 }, /flatt.*未知字段/],
    [{ stat: 'damageReduction', additivePercent: 0.3 }, /基值为 0.*flat.*0.3/],
    [{ stat: 'armorPiercePercent', flat: 20 }, /基值为 0.*flat.*-1\.\.1/],
    [{ stat: 'damageMult', flat: 0.3 }, /基值为 1.*mult/],
  ]) {
    const { state, enemy } = battle();
    enemy.mods = [mod];
    assert.throws(() => validateState(state), error);
  }
});

test('defender dodge modifier reduces the weapon attack accuracy used in settlement', () => {
  const { state, actor, enemy } = battle();
  const weapon = state.equipment[state.items[actor.mainHand ?? actor.weapon].templateId];
  weapon.range = 3;
  const attack = { type: 'attack', x: enemy.x, y: enemy.y };
  const original = preview(state, attack).targets[0].accuracy;
  enemy.mods = [{ stat: 'dodge', flat: 10 }];
  validateState(state);
  const profile = preview(state, attack).targets[0];
  assert.equal(profile.accuracy, original - 10);
  applyAction(state, attack);
  assert.ok(state.logs.some(log => log.detail?.accuracy === profile.accuracy));
});

test('native weapon and VM damage share flat and separate percentage mitigation', () => {
  const mods = [
    { stat: 'damageReduction', flat: 0.3 },
    { stat: 'damageReductionFlat', flat: 8 },
    { stat: 'dr', flat: 0.15, when: 'event.targetId == self.id && attacker.id != self.id' },
  ];
  const reduced = raw => Math.floor(Math.max(0, Math.floor(raw * 0.7 - 8)) * 0.85);
  for (const damageType of ['physical', 'true']) {
    const fixture = battle();
    const { state, actor, enemy } = fixture;
    state.ruleset = 'sandbox';
    actor.skills = [];
    enemy.skills = [];
    enemy.armor = 0;
    const weapon = state.equipment[state.items[actor.mainHand ?? actor.weapon].templateId];
    Object.assign(weapon, { range: 3, damage: { count: 0, sides: 0, bonus: 100, type: damageType } });
    actor.rules = [{ id: 'guaranteed-strike', hook: 'before_check', program: [{ op: 'mutate_event', patch: { forceOutcome: 'hit' } }] }];
    const attack = { type: 'attack', x: enemy.x, y: enemy.y };
    const baseline = preview(state, attack).targets[0].damage[0];
    enemy.mods = mods;
    const spell = learn(fixture, 'typed-mitigation', [{ op: 'damage', target: 'target', amount: 100, damageType }]);
    validateState(state);
    const expected = damageType === 'physical' ? reduced : raw => raw;
    assert.equal(preview(state, attack).targets[0].damage[0], expected(baseline));
    assert.equal(preview(state, spell).targets[0].damage[0], expected(100));
    const before = enemy.hp;
    applyAction(state, attack);
    const { dice, ratingMultiplier, attackMultiplier, intent, stanceScale } = state.logs.findLast(entry => entry.type === 'damage').detail;
    assert.equal(before - enemy.hp, expected(dice.value * ratingMultiplier * attackMultiplier * intent.multiplier * stanceScale));
    const then = enemy.hp;
    applyAction(state, spell);
    assert.equal(then - enemy.hp, expected(100));
  }
});

test('night damage modifier matches the striking weapon instance in preview and settlement', () => {
  const results = [];
  for (const clock of ['08:00','21:50',null]) {
    const {state, actor, enemy} = battle();
    state.ruleset = 'sandbox';
    actor.skills = []; enemy.skills = []; enemy.armor = 0;
    const hp = getPool(state, enemy.id, 'hp');
    updatePoolMax(state, hp.id, 'set_max', 1000);
    updatePoolCurrent(state, hp.id, 'set', 1000);
    const id = actor.mainHand ?? actor.weapon;
    const weapon = state.equipment[state.items[id].templateId];
    Object.assign(weapon, { range: 3, damage: { count: 0, sides: 0, bonus: 100, type: 'true' } });
    state.items[id].mods = [
      { stat: 'damageMult', when: "timeOfDay == 'night' && event.weaponId == item.id", mult: 1.5 },
    ];
    actor.rules = [{ id: 'guaranteed-strike', hook: 'before_check', program: [{ op: 'mutate_event', patch: { forceOutcome: 'hit' } }] }];
    if (clock) state.time = parseBattleTime(`<tp>${clock}</tp>`);
    validateState(state);
    const attack = { type: 'attack', x: enemy.x, y: enemy.y };
    const before = enemy.hp, rng = state.rng;
    const profile = preview(state, attack).targets[0];
    chooseAction(state);
    assert.equal(state.rng, rng);
    assert.equal(profile.weaponId, id);
    applyAction(state, attack);
    const detail = state.logs.findLast(entry => entry.type === 'damage').detail;
    const raw = detail.dice.value * detail.ratingMultiplier * detail.attackMultiplier * detail.intent.multiplier * detail.stanceScale;
    assert.equal(before - enemy.hp, Math.floor(raw * (clock === '21:50' ? 1.5 : 1)));
    results.push(profile.damage[0]);
    if (clock === '21:50') assert.equal(before - enemy.hp, 300);
  }
  assert.equal(results[1], Math.floor(results[0] * 1.5));
  assert.equal(results[2], results[0]);
});

test('weapon instance ID reaches before_commit and after_damage rules across hand switching', () => {
  const { state, actor, enemy } = battle();
  state.ruleset = 'sandbox'; actor.skills = []; enemy.skills = [];
  const hp = getPool(state, enemy.id, 'hp');
  const mp = getPool(state, actor.id, 'mp');
  const main = actor.mainHand ?? actor.weapon, off = 'second-instance';
  const templateId = state.items[main].templateId;
  Object.assign(state.equipment[templateId], { range: 3, damage: { count: 0, sides: 0, bonus: 10, type: 'true' } });
  state.statusTemplates = {
    markMain: { id: 'markMain', name: 'main mark', category: 'buff', remainingTurns: 1 },
    markOff: { id: 'markOff', name: 'off mark', category: 'buff', remainingTurns: 1 },
  };
  const rule = (id, hook, bonus, statusId) => ({ id, hook, filter: 'event.weaponId == item.id', program: hook === 'before_commit'
    ? [{ op: 'mutate_event', patch: { finalAmount: `event.finalAmount + ${bonus}` } }]
    : [{ op: 'apply_status', target: 'self', statusId }] });
  state.items[main].rules = [rule('before-main', 'before_commit', 5, 'markMain'), rule('after-main', 'after_damage', 0, 'markMain')];
  state.items[off] = { id: off, templateId, rules: [rule('before-off', 'before_commit', 7, 'markOff'), rule('after-off', 'after_damage', 0, 'markOff')] };
  Object.assign(actor, { mainHand: main, weapon: main, offHand: off });
  const strike = weaponId => {
    updatePoolCurrent(state, hp.id, 'set', 5000); updatePoolCurrent(state, mp.id, 'set', 0);
    commitVMEffect(state, { op: 'damage', sourceId: actor.id, targetId: enemy.id, amount: 10, damageType: 'true', direct: true,
      weaponId, weaponTemplateId: templateId, actionType: 'attack' });
    return { damage: 5000 - hp.current, statuses: { main: Boolean(actor.statuses.markMain), off: Boolean(actor.statuses.markOff) } };
  };
  const mainDamage = strike(main);
  assert.equal(mainDamage.statuses.main, true, 'main-hand instance triggers main rules');
  assert.equal(mainDamage.statuses.off, false, 'main-hand instance does not trigger off rules');
  delete actor.statuses.markMain;
  const offDamage = strike(off);
  assert.equal(offDamage.damage, mainDamage.damage, 'off-hand instance is distinct even when the template matches');
  assert.equal(offDamage.statuses.main, false, 'off-hand instance does not trigger main rules');
  assert.equal(offDamage.statuses.off, true, 'off-hand instance triggers off rules');
  delete actor.statuses.markOff;
  const switchedBack = strike(main);
  assert.equal(switchedBack.damage, mainDamage.damage);
  assert.deepEqual(switchedBack.statuses, { main: true, off: false }, 'switching back restores main instance rules');
});

test('mutate_event damageType revalidation uses registered custom elements and rejects unknown IDs', () => {
  const run = damageType => {
    const { state, actor, enemy } = battle();
    state.ruleset = 'sandbox'; state.customElements = { void: { id: 'void', name: '虚空', category: 'energy' } };
    actor.skills = []; enemy.skills = []; enemy.armor = 1000;
    actor.rules = [{ id: 'rewrite-damage-type', hook: 'before_commit', program: [
      { op: 'mutate_event', patch: { damageType } },
    ] }];
    validateState(state);
    const before = enemy.hp;
    commitVMEffect(state, { sourceId: actor.id, targetId: enemy.id, op: 'damage', amount: 100, damageType: 'physical', direct: true });
    return { state, enemy, before };
  };
  const registered = run('void');
  assert.equal(registered.state.logs.findLast(log => log.type === 'damage').detail.damageType, 'void');
  assert.ok(registered.before - registered.enemy.hp < 100, 'custom energy type uses custom category mitigation');
  assert.equal(validVmOpcode({ op: 'mutate_event', patch: { damageType: 'void' } }, { hook: 'before_commit', customElements: registered.state.customElements }), true);
  assert.equal(validVmOpcode({ op: 'mutate_event', patch: { damageType: 'missing' } }, { hook: 'before_commit', customElements: registered.state.customElements }), false);
  assert.throws(() => run('missing'), /无效|校验|mutate_event|custom/i, 'undeclared type is rejected by the committed event validation');
});

test('same-template dual wield resolves the actual instance and replays identically', () => {
  const { state, actor, enemy } = battle();
  state.time = parseBattleTime('<tp>21:50</tp>');
  state.ruleset = 'sandbox';
  actor.skills = []; enemy.skills = [];
  state.covers = {}; state.zones = {};
  enemy.x = actor.x + 1; enemy.y = actor.y;
  const hp = getPool(state, enemy.id, 'hp');
  updatePoolMax(state, hp.id, 'set_max', 3000);
  updatePoolCurrent(state, hp.id, 'set', 3000);
  const main = actor.mainHand ?? actor.weapon, off = 'moon-off';
  const templateId = state.items[main].templateId;
  delete state.items[main].mods;
  state.items[off] = { id: off, templateId, mods: [{ stat: 'damageMult', when: "timeOfDay == 'night' && event.weaponId == item.id", mult: 1.5 }] };
  Object.assign(state.equipment[templateId], { hand: 'off_hand', range: 3, power: 20, damage: { count: 0, sides: 0, bonus: 100, type: 'true' } });
  Object.assign(actor, { mainHand: main, offHand: off, stance: 'dual_wield' });
  actor.rules = [{ id: 'guaranteed-strike', hook: 'before_check', program: [{ op: 'mutate_event', patch: { forceOutcome: 'hit' } }] }];
  const attack = { type: 'attack', targetId: enemy.id, x: enemy.x, y: enemy.y };
  const game = createGameAPI();
  game.createBattle({ kind: 'custom_state', state });
  const snapshot = JSON.parse(JSON.stringify(game.exportBattleSnapshot()));
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(snapshot);
  for (const current of [game, restored]) {
    const result = current.playAction(attack);
    assert.equal(result.ok, true, result.error);
    const logs = current.getBattleState().logs;
    assert.equal(logs.findLast(log => log.type === 'followup')?.detail.weaponId, off);
    const hits = logs.filter(log => log.type === 'damage' && log.detail.targetId === enemy.id);
    assert.equal(hits.length, 2);
    for (const [index, { detail }] of hits.entries()) {
      const raw = detail.dice.value * detail.ratingMultiplier * detail.attackMultiplier * detail.intent.multiplier * detail.stanceScale;
      assert.equal(detail.amount, Math.floor(raw * (index === 1 ? 1.5 : 1)));
    }
  }
  assert.deepEqual(game.exportBattleSnapshot(), restored.exportBattleSnapshot());
  const switched = structuredClone(state);
  applyAction(switched, { type: 'switch_weapon', itemId: off });
  assert.equal(preview(switched, attack).targets[0].weaponId, off);
});

test('percentage piercing uses decimal fractions and clamps dynamic values on both damage paths', () => {
  for (const [flat, effectivePercent] of [[0.2, 0.2], ['self.maxHp', 1]]) {
    const fixture = battle();
    const { state, actor, enemy } = fixture;
    state.ruleset = 'sandbox';
    actor.skills = [];
    enemy.skills = [];
    enemy.armor = 2000;
    state.equipment[state.items[actor.mainHand ?? actor.weapon].templateId].range = 3;
    actor.mods = [{ stat: 'armorPiercePercent', flat }];
    const attack = { type: 'attack', x: enemy.x, y: enemy.y };
    const plan = preview(state, attack);
    assert.ok(plan.ok, plan.error);
    assert.equal(plan.targets[0].armorPierce.percent, Math.min(1, (plan.targets[0].stanceRules.armorPenetration ?? 0) + effectivePercent));
    const spell = learn(fixture, 'piercing', [{ op: 'damage', target: 'target', amount: 180, damageType: 'physical' }]);
    validateState(state);
    const before = enemy.hp;
    applyAction(state, spell);
    assert.equal(before - enemy.hp, Math.floor(180 * (2000 / (2000 + 2000 * (1 - effectivePercent)))));
  }
});

test('costMult reduces shown, required, and paid skill resources but not AP', () => {
  const fixture = battle();
  const { state, actor } = fixture;
  actor.mods = [{ stat: 'costMult', mult: 0.7, when: "event.skillId == 'discounted'" }];
  updatePoolCurrent(state, getPool(state, actor.id, 'mp').id, 'set', 7);
  const cast = learn(fixture, 'discounted', [], { target: 'self', range: 0, mp: 10 });
  const plan = preview(state, cast);
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.mp, 7);
  assert.equal(plan.ap, 1);
  applyAction(state, cast);
  assert.equal(actor.mp, 0);
  assert.equal(actor.ap, 1);
});

test('an area rule damages each enemy it selects once and spends one use', () => {
  const fixture = battle();
  const { state, actor, enemy } = fixture;
  const second = state.units.raider;
  Object.assign(second, { x: enemy.x, y: enemy.y + 1 });
  state.grid[second.y][second.x] = { kind: 'floor', z: 0 };
  const select = { from: 'units', area: { shape: 'circle', origin: 'center', radius: 1 },
    where: 'candidate.alive && candidate.team != self.team' };
  const cast = learn(fixture, 'area-test', [{ op: 'for_each', select, body: [damage(1)] }],
    { shape: 'circle', radius: 1 }, { usesPerBattle: 1 });
  validateState(state);
  const hp = Object.fromEntries([enemy, second, actor].map(unit => [unit.id, unit.hp]));
  applyAction(state, cast);
  assert.equal(hp[enemy.id] - enemy.hp, 1);
  assert.equal(hp[second.id] - second.hp, 1);
  assert.equal(actor.hp, hp[actor.id]);
  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };
  assert.equal(preview(state, cast).usesLeft, 0);
});

test('single-target hit gates radial and forward splash, with saves rolled by splash targets', () => {
  for (const shape of ['circle', 'line', 'fan', 'cone']) {
    for (const forceOutcome of ['hit', 'miss']) {
      const fixture = battle();
      const { state, actor, enemy } = fixture;
      const behind = state.units.raider;
      const flank = Object.values(state.units).find(unit => unit.team === enemy.team && unit !== enemy && unit !== behind);
      assert.ok(flank);
      state.grid = state.grid.map(row => row.map(() => ({ kind: 'floor', z: 0 })));
      state.covers = {};
      Object.assign(actor, { x: 1, y: 2 });
      Object.assign(enemy, { x: 3, y: 2, facing: [0, 1] });
      Object.assign(behind, { x: 4, y: 2 });
      Object.assign(flank, { x: 3, y: 3 });
      const skillId = 'impact-splash';
      const filter = 'attacker.id == self.id && event.skillId == skill.id';
      const cast = learn(fixture, skillId, [], {
        damage: { count: 1, sides: 4, stat: 'str', type: 'physical' }, rules: [
          { id: 'primary-check', hook: 'before_check', filter: `${filter} && event.checkKind == 'attack'`,
            program: [{ op: 'mutate_event', patch: { forceOutcome } }] },
          { id: 'splash', hook: 'after_hit', filter, program: [{
            op: 'for_each', select: { from: 'units', area: { shape, center: 'target', radius: 'scale_cells(2)' },
              where: 'candidate.alive && candidate.team != self.team && candidate.id != target.id' },
            body: [damage(7), { op: 'check', kind: 'save', stat: 'con', dc: 12 }],
          }] },
        ],
      });
      validateState(state);
      assert.equal(preview(state, cast).ok, true);
      const logStart = state.logs.length;
      applyAction(state, cast);
      const logs = state.logs.slice(logStart);
      assert.equal(logs.filter(log => log.type === 'roll').length, 1, `${shape}: only the primary attack rolls to hit`);
      const expected = forceOutcome === 'miss' ? [] : shape === 'circle' ? [behind.id, flank.id].sort() : [behind.id];
      assert.deepEqual(logs.filter(log => log.type === 'damage' && log.detail.targetId !== enemy.id).map(log => log.detail.targetId).sort(), expected);
      assert.deepEqual(logs.filter(log => log.type === 'save').map(log => log.detail.targetId).sort(), expected);
      assert.equal(logs.filter(log => log.type === 'damage' && log.detail.targetId === enemy.id).length, Number(forceOutcome === 'hit'));
    }
  }
});

test('AI spends an unused attack slot instead of ending on a low-value attack', () => {
  const state = buildScenario('ruins');
  const actor = state.units.scout;
  const target = state.units.swordsman;
  state.turn = state.order.indexOf(actor.id);
  actor.x = target.x - 1;
  actor.y = target.y;
  actor.ap = 1;
  actor.used = { attack: 0, action: 1 };
  target.maxHp = 10000;
  target.hp = 10000;
  target.stats.agi = 1000;
  actor.skills = []; // Isolate the low-value basic attack from higher-value area skills.
  const action = chooseAction(state);
  assert.equal(action.type, 'attack');
  assert.ok(action.targetId);
  assert.equal(preview(state, action).ok, true);
});

test('AI values a costly cell skill that damages an enemy outside its native target list', () => {
  const fixture = battle();
  const { state, actor, enemy } = fixture;
  updatePoolCurrent(state, getPool(state, actor.id, 'mp').id, 'set', actor.maxMp);
  actor.ap = 1;
  actor.used.action = 1;
  const cast = learn(fixture, 'cell-strike', [damage(enemy.maxHp, { from: 'units', where: `candidate.id == '${enemy.id}'` })],
    { slot: 'attack', target: 'cell', range: 8, mp: Math.floor(actor.mp / 2) });
  const before = structuredClone(state);
  const plan = preview(state, cast);
  assert.deepEqual(plan.targets, []);
  const choices = aimedOptions(state, actor).filter(choice => choice.action.skillId === cast.skillId);
  assert.ok(choices.length > 0 && choices.length <= 6);
  assert.equal(chooseAction(state).skillId, cast.skillId);
  assert.deepEqual(state, before);
  applyAction(state, chooseAction(state));
  assert.equal(enemy.hp, 0);
});

for (const source of ['learned', 'equipment']) test(`AI considers VM healing from ${source} without mutating state`, () => {
  const fixture = battle();
  const { state, actor } = fixture;
  updatePoolCurrent(state, getPool(state, actor.id, 'hp').id, 'set', Math.floor(actor.maxHp / 2));
  const program = [{ op: 'heal', target: 'self', amount: 1000 }];
  let cast = { type: 'skill', x: actor.x, y: actor.y };
  if (source === 'equipment') {
    const item = state.items[actor.weapon];
    state.skills.support = { name: 'support', range: 0, ap: 1, slot: 'action', shape: 'single', target: 'self',
      rules: [{ id: 'support', hook: 'active', usesPerBattle: 1, program }] };
    state.equipment[item.templateId].skills = ['support'];
    [[cast.skillId]] = equippedActiveSkills(state, actor);
  } else {
    cast = learn(fixture, 'support', program, { target: 'self', range: 0 }, { usesPerBattle: 1 });
  }
  const before = structuredClone(state);
  assert.deepEqual(chooseAction(state), { ...cast, targetId: actor.id });
  assert.deepEqual(state, before);
  applyAction(state, cast);
  assert.equal(actor.hp, actor.maxHp);
});

test('AI does not choose backpack healing skills', () => {
  const fixture = battle();
  const { state, actor } = fixture;
  updatePoolCurrent(state, getPool(state, actor.id, 'hp').id, 'set', Math.floor(actor.maxHp / 2));
  const program = [{ op: 'heal', target: 'self', amount: 1000 }];
  learn(fixture, 'support', program, { target: 'self', range: 0 }, { usesPerBattle: 1 });
  state.skills.support.backpackItem = true;
  actor.skills = actor.skills.filter(id => id !== 'support');
  actor.inventory = { support: 1 };
  const before = structuredClone(state);
  const action = chooseAction(state);
  assert.notEqual(action?.skillId, 'support');
  assert.deepEqual(state, before);
});
