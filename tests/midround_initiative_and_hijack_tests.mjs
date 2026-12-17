// @tier L1 | module: midround_initiative_and_hijack
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScenario } from '../src/presets/scenarios.js';
import { applyAction, beginBattle, currentUnit, preview } from '../src/core/combat.js';
import { canRouteActor } from '../src/core/turn-routing.js';
import { createGameAPI } from '../src/api/game_api.js';
import { validateState } from '../src/api/validation.js';

function makeOrderedBattle(specs) {
  const state = buildScenario('ruins');
  state.ruleset = 'protocol';
  const templateUnit = structuredClone(state.units.swordsman);
  state.units = {};
  state.items = {};
  state.pools = {};
  state.covers = {};
  state.interactives = {};
  state.zones = {};
  state.grid = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => ({ kind: 'floor', z: 0 })));
  const rolls = new Map();
  for (const spec of specs) {
    const weaponId = `${spec.id}-blade`;
    state.items[weaponId] = {
      id: weaponId,
      templateId: 'shortblade',
      sourceId: spec.id,
      name: '短刃',
      tags: [],
      tier: 1,
      vars: {},
      mods: [],
      rules: [],
      pools: {},
    };
    const u = structuredClone(templateUnit);
    Object.assign(u, {
      id: spec.id,
      name: spec.name ?? spec.id,
      team: spec.team,
      tier: spec.tier ?? 1,
      x: spec.x,
      y: spec.y,
      hp: spec.hp ?? 500,
      maxHp: spec.hp ?? 500,
      mp: spec.mp ?? 200,
      maxMp: spec.mp ?? 200,
      sp: spec.sp ?? 200,
      maxSp: spec.sp ?? 200,
      mc: spec.mc ?? 1,
      bodyLengthM: spec.bodyLengthM ?? 1.7,
      armor: spec.armor ?? 0,
      weapon: weaponId,
      mainHand: weaponId,
      offHand: null,
      shield: null,
      gear: [],
      stats: { str: 5, agi: spec.agi ?? 10, con: 5, int: 5, spi: 5, ...spec.stats },
      skills: spec.skills ?? [],
      mods: spec.mods ?? [],
      rules: spec.rules ?? [],
      statuses: {},
    });
    delete u.pools;
    state.units[u.id] = u;
    rolls.set(u.id, spec.roll ?? 10);
  }
  beginBattle(state, rolls);
  return state;
}

test('Wave 1.1: 同大轮推条 (-40) 与拉条 (+999) 实时重排未来未动区且不白嫖二动', () => {
  const state = makeOrderedBattle([
    { id: 'b1', name: '先锋卫士', team: 'blue', x: 2, y: 2, agi: 20, roll: 15, skills: ['push_bar', 'pull_bar'] },
    { id: 'r1', name: '疾风刺客', team: 'red', x: 3, y: 2, agi: 18, roll: 12 },
    { id: 'b2', name: '重装战锤', team: 'blue', x: 2, y: 4, agi: 10, roll: 10 },
    { id: 'r2', name: '暗影术师', team: 'red', x: 6, y: 2, agi: 12, roll: 10 },
    { id: 'b3', name: '殿后祭司', team: 'blue', x: 1, y: 4, agi: 4, roll: 5 },
  ]);
  state.statusTemplates.init_slow = {
    id: 'init_slow', name: '震慑推条', category: 'debuff', durationType: 'battle_turns', remainingTurns: 1,
    mods: [{ stat: 'initiativeFlat', flat: -40 }],
  };
  state.statusTemplates.init_haste = {
    id: 'init_haste', name: '神速拉条', category: 'buff', durationType: 'battle_turns', remainingTurns: 1,
    mods: [{ stat: 'initiativeFlat', flat: 999 }],
  };
  state.skills.push_bar = {
    name: '盾猛推条', ap: 1, slot: 'attack', mp: 0, sp: 0, range: 2, shape: 'single', target: 'enemy',
    rules: [{ id: 'apply_push', hook: 'active', program: [{ op: 'apply_status', target: 'target', statusId: 'init_slow', turns: 1 }] }],
  };
  state.skills.pull_bar = {
    name: '号角拉条', ap: 1, slot: 'action', mp: 0, sp: 0, range: 5, shape: 'single', target: 'ally',
    rules: [{ id: 'apply_pull', hook: 'active', program: [{ op: 'apply_status', target: 'target', statusId: 'init_haste', turns: 1 }] }],
  };

  assert.deepEqual(state.order, ['b1', 'r1', 'r2', 'b2', 'b3']);
  // 1) b1 用 1 AP 推条 r1 (-40)：r1 立即跌至队尾，未动区重排为 [r2, b2, b3, r1]
  applyAction(state, { type: 'skill', skillId: 'push_bar', x: 3, y: 2, targetId: 'r1' });
  assert.deepEqual(state.order, ['b1', 'r2', 'b2', 'b3', 'r1']);

  // 2) b1 再用 1 AP 拉条队尾 b3 (+999)：b3 立即提至 b1 紧后方 index=1！结束 b1 回合后立即轮到 b3
  applyAction(state, { type: 'skill', skillId: 'pull_bar', x: 1, y: 4, targetId: 'b3' });
  assert.deepEqual(state.order, ['b1', 'b3', 'r2', 'b2', 'r1']);
  applyAction(state, { type: 'end' });
  assert.equal(currentUnit(state).id, 'b3');
  assert.equal(state.round, 1);

  // 统计第 1 大轮每名单位实际获得的回合次数：每人严格 1 次，零漏动、零二动
  const actedInRound1 = ['b1'];
  while (state.round === 1) {
    const cur = currentUnit(state);
    actedInRound1.push(cur.id);
    applyAction(state, { type: 'end' });
  }
  assert.deepEqual(actedInRound1, ['b1', 'b3', 'r2', 'b2', 'r1']);
  validateState(state);
});

test('Wave 1.1: sharedTurn 共享窗口内未动队友被推条滑出窗口，窗口外队友被拉条无缝并入窗口且快照重放一致', () => {
  const state = makeOrderedBattle([
    { id: 'b1', name: '蓝一', team: 'blue', x: 2, y: 2, agi: 20, roll: 15, skills: ['poke_enemy', 'pull_ally'] },
    { id: 'b2', name: '蓝二', team: 'blue', x: 2, y: 3, agi: 18, roll: 14, skills: ['poke_enemy'] },
    { id: 'b3', name: '蓝三', team: 'blue', x: 2, y: 4, agi: 17, roll: 13 },
    { id: 'r1', name: '红一', team: 'red', x: 3, y: 2, agi: 14, roll: 12,
      rules: [{
        id: 'counter_slow_b3', hook: 'after_damage',
        filter: 'target.id == self.id',
        usesPerRound: 1,
        program: [{ op: 'apply_status', target: { from: 'units', where: "candidate.id == 'b3'" }, statusId: 'init_slow', turns: 1 }],
      }] },
    { id: 'b4', name: '蓝四', team: 'blue', x: 1, y: 5, agi: 5, roll: 5 },
  ]);
  state.statusTemplates.init_slow = {
    id: 'init_slow', name: '迟滞', category: 'debuff', durationType: 'battle_turns', remainingTurns: 1,
    mods: [{ stat: 'initiativeFlat', flat: -50 }],
  };
  state.statusTemplates.init_haste = {
    id: 'init_haste', name: '急行', category: 'buff', durationType: 'battle_turns', remainingTurns: 1,
    mods: [{ stat: 'initiativeFlat', flat: 999 }],
  };
  state.skills.poke_enemy = {
    name: '刺击', ap: 1, slot: 'attack', mp: 0, sp: 0, range: 3, shape: 'single', target: 'enemy',
    rules: [{ id: 'poke_dmg', hook: 'active', program: [{ op: 'damage', target: 'target', amount: 10, damageType: 'true' }] }],
  };
  state.skills.pull_ally = {
    name: '急召', ap: 1, slot: 'action', mp: 0, sp: 0, range: 6, shape: 'single', target: 'ally',
    rules: [{ id: 'pull_ally_act', hook: 'active', program: [{ op: 'apply_status', target: 'target', statusId: 'init_haste', turns: 1 }] }],
  };

  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });

  const res1 = api.playAction({ type: 'skill', actorId: 'b2', skillId: 'poke_enemy', x: 3, y: 2, targetId: 'r1' });
  assert.equal(res1.ok, true);
  let cur = api.getBattleState();
  assert.deepEqual(cur.order, ['b1', 'b2', 'r1', 'b4', 'b3']);
  assert.equal(cur.vm.sharedTurn.start, 0);
  assert.equal(cur.vm.sharedTurn.end, 1);
  assert.equal(canRouteActor(cur, 'b3'), false, '被推到红方之后的未启动蓝三应立即滑出当前共享窗口');

  const res2 = api.playAction({ type: 'skill', actorId: 'b1', skillId: 'pull_ally', x: 1, y: 5, targetId: 'b4' });
  assert.equal(res2.ok, true);
  cur = api.getBattleState();
  assert.deepEqual(cur.order, ['b1', 'b2', 'b4', 'r1', 'b3']);
  assert.equal(cur.vm.sharedTurn.end, 2);
  assert.equal(canRouteActor(cur, 'b4'), true, '被拉至紧邻位置的蓝四应无缝并入当前共享窗口');

  assert.equal(api.playAction({ type: 'end', actorId: 'b4' }).ok, true);
  assert.equal(api.playAction({ type: 'end', actorId: 'b1' }).ok, true);
  assert.equal(api.playAction({ type: 'end', actorId: 'b2' }).ok, true);
  assert.equal(api.getStateSummary().currentUnitId, 'r1');
  assert.equal(api.playAction({ type: 'end' }).ok, true);
  assert.equal(api.getStateSummary().currentUnitId, 'b3');
  assert.equal(api.playAction({ type: 'end' }).ok, true);
  assert.equal(api.getBattleState().round, 2);

  const snap = JSON.parse(JSON.stringify(api.exportBattleSnapshot()));
  const restored = createGameAPI();
  restored.createBattle(snap);
  assert.deepEqual(restored.exportBattleSnapshot(), snap);
});

test('Wave 1.1: 战中独立召唤物同样支持拉条提速并在无修正时保持队尾入场序', () => {
  const state = makeOrderedBattle([
    { id: 'b1', name: '召唤师', team: 'blue', tier: 4, x: 2, y: 2, agi: 20, roll: 15, stats: { int: 14, spi: 14 }, skills: ['call_wolf', 'haste_wolf'] },
    { id: 'r1', name: '红一', team: 'red', x: 6, y: 2, agi: 12, roll: 10 },
    { id: 'r2', name: '红二', team: 'red', x: 6, y: 4, agi: 8, roll: 5 },
  ]);
  state.statusTemplates.init_haste = {
    id: 'init_haste', name: '神速', category: 'buff', durationType: 'battle_turns', remainingTurns: 1,
    mods: [{ stat: 'initiativeFlat', flat: 100 }],
  };
  state.skills.call_wolf = {
    name: '唤狼', ap: 1, slot: 'action', mp: 0, sp: 0, range: 3, shape: 'single', target: 'cell',
    rules: [{ id: 'do_spawn', hook: 'active', program: [
      { op: 'spawn', entityKind: 'unit', at: 'center', spec: { name: '灵狼', turnMode: 'independent' } },
    ] }],
  };
  state.skills.haste_wolf = {
    name: '狼啸提速', ap: 1, slot: 'attack', mp: 0, sp: 0, range: 4, shape: 'single', target: 'ally',
    rules: [{ id: 'do_haste', hook: 'active', program: [
      { op: 'apply_status', target: 'target', statusId: 'init_haste', turns: 1 },
    ] }],
  };

  applyAction(state, { type: 'skill', skillId: 'call_wolf', x: 3, y: 2 });
  const wolfId = Object.keys(state.units).find(id => state.units[id].summoned);
  assert.ok(wolfId);
  assert.deepEqual(state.order, ['b1', 'r1', 'r2', wolfId]);

  applyAction(state, { type: 'skill', skillId: 'haste_wolf', x: 3, y: 2, targetId: wolfId });
  assert.deepEqual(state.order, ['b1', wolfId, 'r1', 'r2']);
  applyAction(state, { type: 'end' });
  assert.equal(currentUnit(state).id, wolfId);
  validateState(state);
});

test('Wave 1.2: event.hasHeal / before_commit.redirectTarget / before_status.redirectTarget 抢包且双抢包单跳不死循环', () => {
  const state = makeOrderedBattle([
    {
      id: 'r1', name: '敌方神官', team: 'red', x: 5, y: 5, agi: 20, roll: 18,
      hp: 200, skills: ['self_mend', 'self_aegis'],
      rules: [{
        id: 'red_counter_steal', hook: 'before_commit', listenScope: 'board',
        filter: "event.commitKind == 'heal' && target.team != self.team",
        program: [{ op: 'mutate_event', patch: { redirectTarget: 'self' } }],
      }, {
        id: 'red_status_counter_steal', hook: 'before_status', listenScope: 'board',
        filter: "event.category == 'buff' && target.team != self.team",
        program: [{ op: 'mutate_event', patch: { redirectTarget: 'self' } }],
      }],
    },
    {
      id: 'b1', name: '诡术盗贼', team: 'blue', x: 2, y: 2, agi: 12, roll: 10,
      hp: 300,
      rules: [
        {
          id: 'observe_heal_action', hook: 'before_action', listenScope: 'board',
          filter: 'attacker.team != self.team && event.hasHeal && !event.hasDamage',
          program: [{ op: 'let', scope: 'owner', name: 'sawEnemyHeal', value: 1 }],
        },
        {
          id: 'hijack_enemy_heal', hook: 'before_commit', listenScope: 'board',
          filter: "event.commitKind == 'heal' && target.team != self.team && !event.redirected",
          program: [{ op: 'mutate_event', patch: { redirectTarget: 'self' } }],
        },
        {
          id: 'hijack_enemy_buff', hook: 'before_status', listenScope: 'board',
          filter: "event.category == 'buff' && target.team != self.team && !event.redirected",
          program: [{ op: 'mutate_event', patch: { redirectTarget: 'self' } }],
        },
      ],
    },
  ]);
  state.units.r1.hp = state.pools[state.units.r1.pools.hp].current = 100;
  state.units.b1.hp = state.pools[state.units.b1.pools.hp].current = 120;
  state.statusTemplates.holy_aegis = {
    id: 'holy_aegis', name: '圣光庇护', category: 'buff', durationType: 'battle_turns', remainingTurns: 2,
    mods: [{ stat: 'armor', flat: 50 }],
  };
  state.skills.self_mend = {
    name: '自愈祷言', ap: 1, slot: 'action', mp: 10, sp: 0, range: 0, shape: 'single', target: 'self',
    rules: [{ id: 'mend_self', hook: 'active', program: [{ op: 'heal', target: 'self', amount: 80 }] }],
  };
  state.skills.self_aegis = {
    name: '赐福圣铠', ap: 1, slot: 'attack', mp: 10, sp: 0, range: 0, shape: 'single', target: 'self',
    rules: [{ id: 'buff_self', hook: 'active', program: [{ op: 'apply_status', target: 'self', statusId: 'holy_aegis', turns: 2 }] }],
  };

  assert.equal(currentUnit(state).id, 'r1');
  applyAction(state, { type: 'skill', skillId: 'self_mend', x: 5, y: 5 });
  assert.equal(state.units.b1.vars.sawEnemyHeal, 1);
  assert.equal(state.units.r1.hp, 100, '敌方自奶被抢走，原目标不回血');
  assert.equal(state.units.b1.hp, 200, '旁观盗贼成功接手 +80 回血包');

  applyAction(state, { type: 'skill', skillId: 'self_aegis', x: 5, y: 5 });
  assert.equal(state.units.r1.statuses.holy_aegis, undefined);
  assert.ok(state.units.b1.statuses.holy_aegis, '旁观盗贼成功抢得敌方圣光庇护增益');
  validateState(state);
});

test('Wave 1.2 & 1.3: before_commit 透出 event.rating (擦伤免伤) 且 dipped 蘸取附伤遵守 dealt > 0 破防门槛', () => {
  const state = makeOrderedBattle([
    { id: 'b1', name: '剑士', team: 'blue', x: 2, y: 2, agi: 20, roll: 18 },
    {
      id: 'r1', name: '偏斜盾卫', team: 'red', x: 3, y: 2, agi: 10, roll: 5,
      rules: [{
        id: 'ignore_graze', hook: 'before_commit',
        filter: "target.id == self.id && event.commitKind == 'damage' && event.rating == '擦伤'",
        program: [{ op: 'mutate_event', patch: { finalAmount: 0 } }],
      }],
    },
  ]);
  state.units.b1.mods = [{ stat: 'checkBonus', flat: -6 }];
  state.units.b1.rules = [{
    id: 'lock_roll_5', hook: 'after_natural_roll',
    filter: 'attacker.id == self.id',
    program: [{ op: 'mutate_event', patch: { replaceNaturalRoll: 5 } }],
  }];
  state.units.b1.statuses.dipped = {
    id: 'dipped', templateId: 'dipped', name: '蘸取', category: 'buff',
    durationType: 'battle_turns', remainingTurns: 2, stacks: 1,
    vars: { dipType: 'fire', dipBonus: 25 }, mods: [], rules: [], flags: [],
  };

  const hpBefore = state.units.r1.hp;
  applyAction(state, { type: 'attack', x: 3, y: 2, targetId: 'r1' });
  const dmgLogs = state.logs.filter(l => l.type === 'damage' && l.detail?.targetId === 'r1');
  assert.equal(dmgLogs.length, 1, '主击被擦伤护符归零后，不得追加蘸取附伤记录');
  assert.equal(dmgLogs[0].detail.rating, '擦伤');
  assert.equal(state.units.r1.hp, hpBefore, '擦伤免伤 + dipped 未破防不穿透');
  assert.equal(state.units.b1.statuses.dipped, undefined, '普攻命中后 dipped 状态本身照常消耗');
});

test('Wave 1.3: 范围技能目标按几何距离由近及远排序、巨兽 MC×覆盖倍率与 aoeDeltaP 溢出扣至 0 仍可施放', () => {
  const state = makeOrderedBattle([
    { id: 'b1', name: '魔导师', team: 'blue', x: 2, y: 5, agi: 20, roll: 18, mp: 30, skills: ['fan_blast'] },
    { id: 'a_far', name: '远端巨兽', team: 'red', x: 5, y: 5, agi: 8, roll: 5, hp: 5000, mc: 3, bodyLengthM: 20 },
    { id: 'z_near', name: '近端斥候', team: 'red', x: 3, y: 5, agi: 10, roll: 6, hp: 5000, mc: 1 },
  ]);
  state.skills.fan_blast = {
    name: '烈焰扇舞', ap: 1, slot: 'action', mp: 30, sp: 0,
    range: 4, radius: 4, shape: 'fan', angle: 90, target: 'enemy',
    power: 100, damage: { count: 1, sides: 6, stat: 'int', type: 'fire' },
  };

  const plan = preview(state, { type: 'skill', skillId: 'fan_blast', x: 4, y: 5 });
  assert.equal(plan.ok, true, 'MP 够基础消耗 30 即可施放，不被附加消耗 9 卡死');
  assert.deepEqual(plan.targets.map(t => t.id), ['z_near', 'a_far'], 'fan 范围目标须按距施放点由近及远排序');
  assert.equal(plan.aoeDeltaP, 3);
  assert.equal(plan.aoeExtraMpCost, 9);

  const nearProfile = plan.targets[0];
  const colossusProfile = plan.targets[1];
  assert.equal(nearProfile.colossusAreaScale, undefined);
  assert.equal(colossusProfile.shapeCoverage, 0.8);
  assert.equal(colossusProfile.colossusAreaScale, 2.4);
  assert.equal(colossusProfile.damage[0], Math.floor(nearProfile.damage[0] * 2.4));

  applyAction(state, { type: 'skill', skillId: 'fan_blast', x: 4, y: 5 });
  assert.equal(state.units.b1.mp, 0, '基础 30 + 附加 9 溢出时封底扣至 0');
  const colossusDmgLog = state.logs.find(l => l.type === 'damage' && l.detail?.targetId === 'a_far');
  assert.equal(colossusDmgLog.detail.colossusAreaScale, 2.4);
  assert.equal(colossusDmgLog.detail.shapeCoverage, 0.8);
  assert.equal(colossusDmgLog.detail.amount, colossusProfile.damage[0]);
  validateState(state);
});
