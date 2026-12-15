// @tier L2 | module: attack_check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAPI } from '../src/api/game_api.js';
import { applyAction, preview } from '../src/core/combat.js';
import { evaluateExpr } from '../src/core/formula.js';
import { validVmRule, validVmStatMod } from '../src/core/vm-schema.js';
import { hydrateFromSources } from '../src/tavern/converter.js';
import { assembleMessages } from '../src/tavern/prompts.js';

const rule = (hook, filter, ...program) => ({ id: hook, hook, filter, program });
const set = (name, value) => ({ op: 'let', scope: 'owner', name, value });
const patch = patch => ({ op: 'mutate_event', patch });
const bonus = when => ({ stat: 'checkBonus', checkKind: 'attack', flat: 10, independent: true, when });
const attack = { type: 'attack', targetId: 'e', x: 2, y: 1 };
const end = { type: 'end' };
const damage = { count: 1, sides: 4, type: 'physical' };
const ownAttack = "attacker.id == self.id && event.checkKind == 'attack'";
const rolled = `${ownAttack} && !event.automatic`;
const rolls = logs => logs.filter(log => log.type === 'roll').map(log => log.detail);
const bonuses = logs => rolls(logs).map(detail => detail.accuracySources.checkBonus);
function opening(passive) {
  return hydrateFromSources({
    stat_data: { 主角: { 属性: { 力量: 6, 敏捷: 30, 体质: 8, 智力: 9, 精神: 7 }, 生命值: 2000, 法力值: 100, 体力值: 500,
      技能: passive ? { 精准: { 类型: '被动', ...passive } } : {} } },
    char_info: '名称: 木桩\n生命值: 50000',
    battle_init: 'battle|1|checks|检定|flat|12345\nunit|p|blue|mvu:主角|甲|1,1\nunit|e|red|char_info|木桩|2,1',
  }, { throwOnValidation: true });
}
function cast(state, id, fields, targetId = 'p') {
  const { x, y } = state.units[targetId];
  state.units.p.skills.push(id);
  state.skills[id] = { name: id, ap: 0, slot: 'action', shape: 'single', range: 4,
    target: targetId === 'p' ? 'self' : 'enemy', ...fields };
  return { type: 'skill', skillId: id, x, y, targetId };
}
function game(state) {
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  return api;
}
function play(api, action) {
  const before = api.getBattleState().logs.length;
  const result = api.playAction(action);
  assert.ok(result.ok, result.error);
  return api.getBattleState().logs.slice(before);
}
function charge(state, filter) {
  state.statusTemplates.focus = { id: 'focus', name: '蓄力', durationType: 'until_removed', mods: [bonus('true')],
    expireOn: { hook: 'after_check', filter } };
  return cast(state, 'focus', { rules: [rule('active', 'true', { op: 'apply_status', target: 'self', statusId: 'focus' })] });
}

for (const face of [1, 16]) test(`charge survives its own cast and expires on a real attack (d20=${face})`, () => {
  const { state } = opening();
  const action = charge(state, ownAttack);
  state.units.p.rules = [rule('after_natural_roll', ownAttack, patch({ replaceNaturalRoll: face }))];
  const api = game(state);
  play(api, action);
  assert.ok(api.getBattleState().units.p.statuses.focus);
  assert.equal(api.previewAction(attack).targets[0].accuracySources.checkBonus, 10);
  const logs = play(api, attack);
  assert.deepEqual(bonuses(logs), [10]);
  assert.equal(logs.some(log => log.type === 'damage'), face !== 1);
  assert.ok(!api.getBattleState().units.p.statuses.focus);
  play(api, end); play(api, end);
  assert.deepEqual(bonuses(play(api, attack)), [0]);
});

test('expireOn has the same opponent, event, clock, units and resource queries as a status rule', () => {
  const { state } = opening();
  state.time = { timeOfDay: 'night' };
  const action = charge(state, `${ownAttack} && opponent.id == 'e' && round == 1 && turn == 0 && timeOfDay == 'night' && count_units(candidate.alive) == 2 && resource(self, 'attack') == 0 && source.id == self.id`);
  applyAction(state, action);
  assert.ok(state.units.p.statuses.focus);
  assert.deepEqual(bonuses(applyAction(state, attack)), [10]);
  assert.ok(!state.units.p.statuses.focus);
});

const first = {
  vars: { used: false }, mods: [bonus('self.inTurn && !self.inExtraTurn && !skill.vars.used')],
  rules: [rule('turn_start', '!self.inExtraTurn', set('used', false)),
    rule('after_check', `${rolled} && self.inTurn && !self.inExtraTurn`, set('used', true))],
};
test('move, block, self buff, ally heal and hostile mark leave the first check intact even on the last AP', () => {
  const { state, warnings } = opening(first);
  assert.deepEqual(warnings, []);
  const p = state.units.p;
  Object.assign(p, { stance: 'sword_shield', shield: 'shield' });
  state.items.shield = { id: 'shield', templateId: 'shield' };
  state.equipment.shield = { kind: 'shield', name: '盾' };
  state.units.ally = { ...structuredClone(state.units.e), id: 'ally', team: 'blue', x: 0, y: 1, hp: 50, maxHp: 100, pools: {} };
  p.rules = ['before_check', 'after_natural_roll', 'after_check'].map(hook => rule(hook, ownAttack, set(hook, true)));
  const buff = charge(state, ownAttack);
  const actions = [{ type: 'move', x: 2, y: 0 }, { type: 'block' }, { ...buff, x: 2, y: 0 },
    cast(state, 'heal', { target: 'ally', heal: { count: 1, sides: 4 } }, 'ally'),
    cast(state, 'mark', { rules: [rule('active', 'true', set('marked', true))] }, 'e')];
  state.statusTemplates.focus.mods = [];
  for (const action of actions) {
    const plan = preview(state, action);
    assert.ok(plan.ok, plan.error);
    applyAction(state, action);
    for (const { hook } of p.rules) assert.equal(p.vars?.[hook], undefined, `${action.skillId ?? action.type}: ${hook}`);
  }
  assert.ok(state.units.ally.hp > 50);
  assert.ok(p.statuses.focus);
  state.units.e.mods = [{ stat: 'dodge', flat: 9 }];
  const profile = preview(state, attack).targets[0];
  assert.equal(profile.accuracySources.checkBonus, 10);
  assert.deepEqual(bonuses(applyAction(state, attack)), [10]);
  assert.equal(p.ap, 0);
  p.turnQuota.attack++; p.ap++;
  const next = preview(state, attack).targets[0];
  assert.equal(next.accuracySources.checkBonus, 0);
  assert.ok(next.hitChance < profile.hitChance);
  assert.deepEqual(bonuses(applyAction(state, attack)), [0]);
});

test('enemy movement provokes a real out-of-turn attack without refreshing a first-attack passive', () => {
  const { state } = opening(first);
  const p = state.units.p;
  p.rules = [{ ...rule('before_check', `${rolled} && self.inTurn`, patch({ bonusDelta: 2 })), usesPerTurn: 1 },
    rule('after_check', 'event.opportunityAttack && event.hostile && !self.inTurn', set('reaction', true))];
  assert.equal(rolls(applyAction(state, attack))[0].bonusDelta, 2);
  applyAction(state, end);
  const logs = applyAction(state, { type: 'move', x: 3, y: 1 });
  assert.deepEqual(bonuses(logs), [0]);
  assert.equal(rolls(logs)[0].bonusDelta, undefined);
  assert.equal(p.vars.reaction, true);
  applyAction(state, end);
  applyAction(state, { type: 'move', x: 2, y: 1 });
  assert.deepEqual(bonuses(applyAction(state, { ...attack, x: 3 })), [10]);
});

test('third-attack counter survives MVU ingestion, preview and snapshot replay, including misses', () => {
  const { state, warnings } = opening({ vars: { n: 0 }, mods: [bonus('skill.vars.n % 3 == 2')],
    rules: [rule('after_check', rolled, set('n', 'skill.vars.n + 1'))] });
  assert.deepEqual(warnings, []);
  assert.equal(evaluateExpr('skill.vars.n != 2', { skill: { vars: {} } }), null);
  assert.deepEqual(state.skills[state.units.p.skills[0]].vars, { n: 0 });
  state.units.p.rules = [rule('before_check', ownAttack, patch({ forceOutcome: 'miss' }))];
  state.units.e.mods = [{ stat: 'dodge', flat: 10 }];
  const api = game(state);
  const run = (api, bonusValue) => {
    const before = api.exportBattleSnapshot();
    const profile = api.previewAction(attack).targets[0];
    assert.equal(profile.accuracySources.checkBonus, bonusValue);
    assert.deepEqual(api.exportBattleSnapshot(), before);
    assert.deepEqual(bonuses(play(api, attack)), [bonusValue]);
    play(api, end); play(api, end);
    return profile.hitChance;
  };
  const normal = run(api, 0);
  run(api, 0);
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(JSON.parse(JSON.stringify(api.exportBattleSnapshot())));
  for (const value of [10, 0, 0, 10]) {
    assert.equal(run(api, value) > normal, value === 10);
    run(restored, value);
  }
  assert.deepEqual(restored.exportBattleSnapshot(), api.exportBattleSnapshot());
});

test('AoE skips attack checks, autoHit and saves are distinguishable, three hits share one roll', () => {
  const { state } = opening();
  const p = state.units.p;
  p.vars = { count: 0, auto: 0, saves: 0 };
  p.rules = [rule('after_check', rolled, set('count', 'self.vars.count + 1')),
    { ...rule('after_check', `${ownAttack} && event.hostile && event.automatic`, set('auto', 'self.vars.auto + 1')), id: 'auto' },
    { ...rule('after_check', "event.checkKind == 'save' && event.naturalRoll != null", set('saves', 'self.vars.saves + 1')), id: 'save' },
    rule('after_natural_roll', rolled, patch({ replaceNaturalRoll: 16 }))];
  applyAction(state, charge(state, rolled));
  for (const [id, fields] of Object.entries({ area: { shape: 'circle', radius: 1, damage }, auto: { autoHit: true, damage }, save: { save: 'agi' } })) {
    const action = cast(state, id, fields, 'e');
    const plan = preview(state, action);
    assert.ok(plan.ok, plan.error);
    if (id === 'area') assert.equal(plan.targets[0].hitChance, 1);
    applyAction(state, action);
    assert.ok(p.statuses.focus);
  }
  assert.deepEqual(p.vars, { count: 0, auto: 1, saves: 1 });
  const logs = applyAction(state, cast(state, 'combo', { damage, hits: 3 }, 'e'));
  assert.deepEqual(bonuses(logs), [10]);
  assert.equal(logs.filter(log => log.type === 'damage').length, 3);
  assert.equal(p.vars.count, 1);
  assert.ok(!p.statuses.focus);
});

for (const hook of ['before_action', 'before_target', 'active']) test(`${hook} changes a modifier before the first template roll`, () => {
  const { state } = opening();
  const action = cast(state, 'strike', { damage, vars: { ready: false }, mods: [bonus('skill.vars.ready')],
    rules: [rule(hook, 'true', set('ready', true))] }, 'e');
  assert.deepEqual(bonuses(applyAction(state, action)), [10]);
});

test('refresh keeps the before_action origin when an active modifier changes', () => {
  const { state } = opening();
  const action = cast(state, 'remote', { damage, vars: { ready: false }, mods: [bonus('skill.vars.ready')],
    rules: [rule('before_action', 'true', patch({ origin: { x: 2, y: 4 } })), rule('active', 'true', set('ready', true))] }, 'e');
  const [roll] = rolls(applyAction(state, action));
  assert.equal(roll.distance, 3);
  assert.equal(roll.accuracySources.checkBonus, 10);
});

test('one strike refreshes modifiers between a unit and its co-located cover', () => {
  const { state } = opening();
  state.covers.c = { id: 'c', x: 2, y: 1, hp: 100, maxHp: 100, cover: 1 };
  state.units.p.vars = { n: 0 };
  state.units.p.mods = [bonus('self.vars.n == 0')];
  state.units.p.rules = [rule('after_check', ownAttack, set('n', 'self.vars.n + 1'))];
  assert.deepEqual(bonuses(applyAction(state, attack)), [10, 0]);
});

for (const [face, disadvantage] of [[2, 1], [20, 0]]) test(`followup preserves the off-hand profile and main rating (d20=${face})`, () => {
  const { state } = opening();
  const p = state.units.p;
  for (const id of ['main', 'off']) {
    state.items[id] = { id, templateId: id };
    state.equipment[id] = { name: id, kind: 'weapon', hand: id === 'main' ? 'one_handed' : 'off_hand',
      damage, range: 1, attack: 5, accuracy: id === 'main' ? 0 : -3 };
  }
  Object.assign(p, { mainHand: 'main', offHand: 'off', stance: 'dual_wield', mods: [bonus('event.hostile && !event.followup')],
    rules: [rule('after_natural_roll', ownAttack, patch({ replaceNaturalRoll: face })),
      rule('after_check', "event.followup && event.hostile && !event.opportunityAttack && event.weaponId == 'off'", set('off', true))] });
  const logs = applyAction(state, attack);
  assert.deepEqual(bonuses(logs), [10, 0]);
  assert.equal(rolls(logs)[1].accuracySources.explicit, -3);
  assert.equal(rolls(logs)[1].disadvantages, disadvantage);
  assert.equal(p.vars.off, true);
});

test('grant_turn is inTurn, but does not qualify as an ordinary first attack', () => {
  const { state } = opening(first);
  state.units.p.rules = [rule('turn_end', '!self.inExtraTurn', { op: 'grant_turn', target: 'self', solo: true }),
    rule('before_check', 'self.inTurn && self.inExtraTurn', patch({ bonusDelta: 3 }))];
  const api = game(state);
  play(api, end);
  const logs = play(api, attack);
  assert.deepEqual(bonuses(logs), [0]);
  assert.equal(rolls(logs)[0].bonusDelta, 3);
});

test('inTurn uses routing for linked and shared members, excluding ended and solo-suspended actors', () => {
  const { state } = opening();
  const { p } = state.units;
  state.units.peer = { ...p, id: 'peer' };
  state.units.pet = { ...p, id: 'pet', summoned: true, turnMode: 'linked_each', turnAnchorId: 'p' };
  state.order.splice(1, 0, 'peer');
  state.vm.sharedTurn = { start: 0, end: 1, started: ['p', 'peer'], ended: [] };
  const read = () => ['p', 'pet', 'peer', 'e'].map(id => evaluateExpr('target.inTurn', { state, target: state.units[id] }));
  assert.deepEqual(read(), [true, true, true, false]);
  state.vm.sharedTurn.ended.push('peer');
  assert.deepEqual(read(), [true, true, false, false]);
  delete state.vm.sharedTurn;
  state.vm.activeExtraTurn = { unitId: 'p', solo: true };
  assert.deepEqual(read(), [true, false, false, false]);
});

test('schema, MVU diagnostics and assembled AI protocol expose only the read-only contract', () => {
  assert.ok(validVmStatMod(first.mods[0]));
  assert.ok(validVmRule(rule('before_check', 'event.hostile && !event.followup && !event.automatic && self.inTurn', set('ok', true))));
  for (const key of ['automatic', 'followup', 'hostile']) assert.ok(!validVmRule(rule('before_check', 'true', patch({ [key]: true }))));
  assert.ok(!validVmRule(rule('before_check', 'event.followUp', set('bad', true))));
  assert.ok(!validVmStatMod(bonus('self.inTurrn')));
  const { state, warnings, entrySources } = opening({ vars: { n: [] }, rules: [rule('before_check', 'event.followUp', set('bad', true))] });
  assert.ok(warnings.some(w => w.message.includes('vars')));
  assert.ok(warnings.some(w => w.message.includes('followUp')));
  const text = assembleMessages(undefined, { kind: 'validate', state, warnings, onlyUnitIds: ['p'], characterEntries: entrySources })
    .map(message => message.content).join('\n');
  for (const key of ['event.automatic', 'event.followup', 'event.hostile', 'self.inTurn', 'skill.vars.n % 3 == 2']) assert.ok(text.includes(key), key);
  assert.match(text, /单次行动结算序：.*before_target.*hook:"active".*before_check.*after_check/u);
});
