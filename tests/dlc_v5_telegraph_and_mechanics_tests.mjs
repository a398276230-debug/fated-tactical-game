// @tier L1 | module: dlc_v5_telegraph_and_mechanics
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScenario } from '../src/presets/scenarios.js';
import { applyAction, beginBattle, currentUnit, grantStatus, preview, shieldTotal } from '../src/core/combat.js';
import { isHardControlled, unitSkipped } from '../src/core/vm-carriers.js';
import { SHAPE_COVERAGE, shapeCoverageFor } from '../src/core/combat_protocol.js';
import { startVM, stepVM } from '../src/core/tactical-vm.js';
import { vmHost } from '../src/core/vm-runtime.js';
import { chooseAction, telegraphCellScore } from '../src/core/ai.js';
import { createGameAPI } from '../src/api/game_api.js';
import { skillTemplate, validateState } from '../src/api/validation.js';
import { narrate } from '../src/ui/narrate.js';

function makeDlcBattle(custom = {}) {
  const state = buildScenario('ruins');
  state.ruleset = 'protocol';
  state.battleType = custom.battleType ?? 'deathmatch';
  delete state.suppressingTeam;
  const templateUnit = structuredClone(state.units.swordsman);
  state.logs = [];
  state.units = {};
  state.items = {};
  state.pools = {};
  state.covers = {};
  state.interactives = {};
  state.zones = structuredClone(custom.zones ?? {});
  state.statusTemplates = { ...state.statusTemplates, ...structuredClone(custom.statusTemplates ?? {}) };
  state.summonTemplates = { ...state.summonTemplates, ...structuredClone(custom.summonTemplates ?? {}) };
  state.skills = { ...state.skills, ...structuredClone(custom.skills ?? {}) };
  state.equipment = { ...state.equipment, ...structuredClone(custom.equipment ?? {}) };
  const w = custom.width ?? 10, h = custom.height ?? 10;
  state.grid = custom.grid ?? Array.from({ length: h }, () => Array.from({ length: w }, () => ({ kind: 'floor', z: 0 })));
  state.scale = custom.scale ?? { cellM: 2, width: w, height: h, anchorTier: 1 };

  const rolls = new Map();
  for (const spec of custom.units ?? []) {
    const weaponId = spec.noWeapon ? null : `${spec.id}-weapon`;
    if (weaponId) {
      state.items[weaponId] = {
        id: weaponId,
        templateId: spec.weaponTemplateId ?? 'shortblade',
        sourceId: spec.id,
        ownerId: spec.id,
        name: '武器',
        tags: [],
        tier: spec.tier ?? 1,
        vars: {},
        mods: [],
        rules: [],
        pools: {},
      };
    }
    const u = structuredClone(templateUnit);
    delete u.pools;
    delete u.moveM;
    delete u.protagonist;
    Object.assign(u, {
      id: spec.id,
      name: spec.name ?? spec.id,
      team: spec.team,
      tier: spec.tier ?? 1,
      x: spec.x,
      y: spec.y,
      facing: spec.facing ?? [1, 0],
      hp: spec.hp ?? 2000,
      maxHp: spec.maxHp ?? spec.hp ?? 2000,
      mp: spec.mp ?? 200,
      maxMp: spec.maxMp ?? spec.mp ?? 200,
      sp: spec.sp ?? 200,
      maxSp: spec.maxSp ?? spec.sp ?? 200,
      mc: spec.mc ?? 1,
      move: spec.move ?? 4,
      rawMove: spec.rawMove ?? spec.move ?? 4,
      bodyLengthM: spec.bodyLengthM ?? 1.7,
      size: spec.size ?? 3,
      armor: spec.armor ?? 0,
      weapon: weaponId,
      mainHand: weaponId,
      offHand: null,
      shield: null,
      gear: [...(spec.gear ?? [])],
      tags: [...(spec.tags ?? [])],
      stats: { str: 8, agi: spec.agi ?? 10, con: 8, int: 8, spi: 8, ...spec.stats },
      skills: [...(spec.skills ?? [])],
      vars: { ...(spec.vars ?? {}) },
      mods: [...(spec.mods ?? [])],
      rules: [...(spec.rules ?? [])],
      statuses: {},
      ...(spec.flatInitiative !== undefined && { flatInitiative: spec.flatInitiative }),
      ...(spec.construct !== undefined && { construct: spec.construct }),
      ...(spec.invulnerable !== undefined && { invulnerable: spec.invulnerable }),
      ...(spec.noCellCost !== undefined && { noCellCost: spec.noCellCost }),
      ...(spec.unattributedDamage !== undefined && { unattributedDamage: spec.unattributedDamage }),
      ...(spec.removeOnOwnerHardControl !== undefined && { removeOnOwnerHardControl: spec.removeOnOwnerHardControl }),
    });
    if (spec.protagonist) u.protagonist = true;
    state.units[u.id] = u;
    if (spec.roll != null) rolls.set(u.id, spec.roll);
  }
  beginBattle(state, rolls);
  validateState(state);
  return state;
}

test('Case 1: 笨重 Boss 同回合 +40 陨石预警锁坐标 (5,5)，玩家走位至 (5,8) 零伤规避，且 Boss 本体顺位槽位守恒不二次普攻', () => {
  const state = makeDlcBattle({
    skills: {
      meteor_slam: {
        name: '陨石重砸',
        ap: 1,
        slot: 'attack',
        mp: 20,
        range: 8,
        shape: 'circle',
        radius: 1.5,
        target: 'enemy',
        power: 300,
        damage: { count: 2, sides: 8, stat: 'str', type: 'fire' },
        timing: {
          mode: 'telegraph_delayed',
          preemptOffset: 40,
          resolveOffset: -40,
          lockSpatial: true,
        },
      },
    },
    units: [
      { id: 'hero', name: '剑士', team: 'blue', x: 5, y: 5, agi: 14, roll: 15, move: 4, hp: 1200 },
      { id: 'boss', name: '熔岩巨像', team: 'red', x: 5, y: 3, agi: 1, roll: 2, move: 3, hp: 5000, skills: ['meteor_slam'] },
    ],
  });

  assert.equal(state.pendingPreempt, undefined);
  assert.deepEqual(state.order, ['hero', 'boss']);
  assert.equal(currentUnit(state)?.id, 'hero');
  assert.equal(state.telegraphs.length, 1);
  assert.deepEqual(state.telegraphs[0].lockedAim, { x: 5, y: 5 });
  assert.equal(state.units.boss.mp, 180);

  assert.ok(telegraphCellScore(state, state.units.hero, { x: 5, y: 5 }) < 0);
  assert.equal(telegraphCellScore(state, state.units.hero, { x: 5, y: 8 }), 0);

  const heroHpBefore = state.units.hero.hp;
  applyAction(state, { type: 'move', x: 5, y: 8 });
  assert.equal(state.units.hero.x, 5);
  assert.equal(state.units.hero.y, 8);
  applyAction(state, { type: 'end' });

  assert.equal(currentUnit(state)?.id, 'boss');
  assert.equal(state.units.boss.used.attack, 1);
  assert.equal(state.units.boss.moveLockedThisTurn, true);
  assert.equal(preview(state, { type: 'attack', x: 5, y: 8, targetId: 'hero' }).ok, false);
  assert.equal(preview(state, { type: 'move', x: 5, y: 4 }).ok, false);

  const bossStep = chooseAction(state, state.units.boss);
  assert.notEqual(bossStep.type, 'attack');
  assert.notEqual(bossStep.type, 'move');
  applyAction(state, { type: 'end' });

  assert.equal(state.round, 2);
  assert.equal(state.units.hero.hp, heroHpBefore);
  const resolvedLog = state.logs.find(l => l.type === 'telegraph_resolved' && l.round === 1);
  assert.ok(resolvedLog);
  assert.deepEqual(resolvedLog.detail.lockedAim, { x: 5, y: 5 });
  validateState(state);
});

test('Case 2: 蓄势冲撞 500 护盾击破触发 event.shieldBroken == 1 并立即打断预警；裸血目标受击 shieldBroken 恒为 0', () => {
  const state = makeDlcBattle({
    skills: {
      heavy_charge: {
        name: '蓄势重撞',
        ap: 2,
        slot: 'attack',
        range: 4,
        shape: 'single',
        target: 'enemy',
        power: 600,
        damage: { count: 2, sides: 10, stat: 'str', type: 'physical' },
        timing: {
          mode: 'telegraph_delayed',
          preemptOffset: 40,
          resolveOffset: -40,
          lockSpatial: true,
          grantShieldFormula: 500,
          interruptOn: { shieldBreak: true, hardControl: true },
        },
      },
      shield_crusher: {
        name: '碎盾一击',
        ap: 1,
        slot: 'attack',
        range: 5,
        shape: 'single',
        target: 'enemy',
        rules: [
          {
            id: 'crush_500',
            hook: 'active',
            program: [{ op: 'damage', target: 'target', amount: 500, damageType: 'true' }],
          },
        ],
      },
    },
    units: [
      {
        id: 'hero', name: '破盾手', team: 'blue', x: 5, y: 4, agi: 16, roll: 18, hp: 1500,
        skills: ['shield_crusher'],
        vars: { brokeCount: 0, lastShieldBroken: -1, lastShieldAbsorbed: -1 },
        rules: [
          {
            id: 'record_break',
            hook: 'after_damage',
            listenScope: 'board',
            filter: 'event.shieldBroken == 1',
            program: [{ op: 'let', name: 'brokeCount', value: 'self.vars.brokeCount + 1', scope: 'owner' }],
          },
          {
            id: 'record_any_break_flag',
            hook: 'after_damage',
            listenScope: 'board',
            program: [
              { op: 'let', name: 'lastShieldBroken', value: 'event.shieldBroken', scope: 'owner' },
              { op: 'let', name: 'lastShieldAbsorbed', value: 'event.shieldAbsorbed', scope: 'owner' },
            ],
          },
        ],
      },
      { id: 'ally_poke', name: '副手', team: 'blue', x: 6, y: 4, agi: 15, roll: 17, hp: 1200 },
      { id: 'boss', name: '重甲蛮牛', team: 'red', x: 5, y: 5, agi: 2, roll: 3, hp: 4000, skills: ['heavy_charge'] },
      { id: 'naked_mob', name: '无盾杂兵', team: 'red', x: 7, y: 4, agi: 1, roll: 1, hp: 1000 },
    ],
  });

  assert.equal(shieldTotal(state.units.boss), 500);
  assert.equal(state.telegraphs.length, 1);
  const heroHp = state.units.hero.hp;

  applyAction(state, { type: 'attack', x: 7, y: 4, targetId: 'naked_mob', actorId: 'ally_poke' });
  assert.equal(state.units.hero.vars.lastShieldBroken, 0);
  assert.equal(state.units.hero.vars.lastShieldAbsorbed, 0);
  assert.equal(state.units.hero.vars.brokeCount, 0);

  applyAction(state, { type: 'skill', skillId: 'shield_crusher', x: 5, y: 5, targetId: 'boss', actorId: 'hero' });
  assert.equal(shieldTotal(state.units.boss), 0);
  assert.equal(state.units.hero.vars.lastShieldBroken, 1);
  assert.equal(state.units.hero.vars.lastShieldAbsorbed, 500);
  assert.equal(state.units.hero.vars.brokeCount, 1);
  assert.equal(state.telegraphs.length, 0);
  assert.ok(state.logs.some(l => l.type === 'telegraph_interrupted' && l.detail?.reason === 'shield_break'));

  applyAction(state, { type: 'end', actorId: 'hero' });
  applyAction(state, { type: 'end', actorId: 'ally_poke' });
  assert.equal(currentUnit(state)?.id, 'naked_mob');
  applyAction(state, { type: 'end' });
  assert.equal(state.round, 2);
  assert.equal(state.units.hero.hp, heroHp);
  assert.equal(state.logs.filter(l => l.type === 'telegraph_resolved' && l.round === 1).length, 0);
  validateState(state);
});

test('Case 3: 精确 -40 先攻刻度排序（先攻 15 -> 后制 -25 严格在先攻 -30 极慢速单位行动前触发，且 state.order 全程纯 unitId[]）', () => {
  const state = makeDlcBattle({
    skills: {
      delayed_arc: {
        name: '迟滞雷落',
        ap: 1,
        slot: 'attack',
        range: 6,
        shape: 'circle',
        radius: 1.5,
        target: 'enemy',
        power: 150,
        damage: { count: 1, sides: 6, stat: 'int', type: 'lightning' },
        timing: {
          mode: 'telegraph_delayed',
          preemptOffset: 40,
          resolveOffset: -40,
          lockSpatial: true,
        },
      },
    },
    units: [
      { id: 'caster', name: '雷法', team: 'red', x: 3, y: 3, agi: 5, roll: 10, skills: ['delayed_arc'] },
      { id: 'hero', name: '斥候', team: 'blue', x: 3, y: 6, agi: 6, roll: 8 },
      { id: 'glacier_turtle', name: '极慢石龟', team: 'blue', x: 7, y: 7, agi: 0, roll: 1, flatInitiative: -31 },
    ],
  });

  assert.equal(state.initiativeScores.caster, 15);
  assert.equal(state.initiativeScores.glacier_turtle, -30);
  assert.deepEqual(state.order, ['caster', 'hero', 'glacier_turtle']);
  assert.ok(state.order.every(id => Object.hasOwn(state.units, id)));
  assert.equal(state.telegraphs.length, 1);
  assert.equal(state.telegraphs[0].resolveInitiative, -25);

  assert.equal(currentUnit(state)?.id, 'caster');
  applyAction(state, { type: 'end' });

  assert.equal(currentUnit(state)?.id, 'hero');
  assert.equal(state.telegraphs.length, 1);
  applyAction(state, { type: 'end' });

  assert.equal(currentUnit(state)?.id, 'glacier_turtle');
  assert.equal(state.telegraphs.length, 0);
  const resolvedIdx = state.logs.findIndex(l => l.type === 'telegraph_resolved');
  const turtleTurnIdx = state.logs.findIndex(l => l.type === 'turn' && l.actor === 'glacier_turtle');
  assert.ok(resolvedIdx !== -1 && turtleTurnIdx !== -1 && resolvedIdx < turtleTurnIdx,
    `expected telegraph_resolved (${resolvedIdx}) strictly before glacier_turtle turn (${turtleTurnIdx})`);
  assert.deepEqual(state.order, ['caster', 'hero', 'glacier_turtle']);
  validateState(state);
});

test('Case 4: 守望三节点闭环（先制架枪 + 分支 A 中途移动截击互斥 vs 分支 B 全程未触发 -40 保底射击）', () => {
  const buildOverwatchBattle = () => makeDlcBattle({
    equipment: {
      longbow_v5: {
        name: '警戒长弓',
        kind: 'weapon',
        weaponClass: 'ranged',
        hand: 'two_handed',
        twoHanded: true,
        ranged: true,
        rangeType: 'ranged',
        range: 6,
        attack: 40,
        accuracy: 10,
        damage: { count: 1, sides: 8, stat: 'agi', type: 'physical' },
      },
    },
    statusTemplates: {
      sniper_watch: {
        id: 'sniper_watch',
        name: '先制警戒',
        category: 'buff',
        durationType: 'battle_turns',
        remainingTurns: 1,
        rules: [
          {
            id: 'intercept_mover',
            hook: 'after_move',
            listenScope: 'board',
            filter: 'attacker.team != self.team && distance(self, attacker) <= 6',
            program: [
              { op: 'remove_status', target: 'self', where: "status.id == 'sniper_watch'" },
              { op: 'perform', actor: 'self', actionKind: 'attack', target: 'attacker', overrides: { free: true, ignoreSlots: true } },
            ],
          },
        ],
      },
    },
    skills: {
      preempt_overwatch: {
        name: '鹰眼守望',
        ap: 1,
        slot: 'attack',
        range: 0,
        shape: 'single',
        target: 'self',
        timing: {
          mode: 'preempt_stance',
          preemptOffset: 40,
          resolveOffset: -40,
          linkedStatusId: 'sniper_watch',
          fallbackAction: { actionKind: 'attack', range: 6 },
        },
        rules: [
          {
            id: 'enter_watch',
            hook: 'active',
            program: [{ op: 'apply_status', target: 'self', statusId: 'sniper_watch', turns: 1 }],
          },
        ],
      },
    },
    units: [
      { id: 'hero', name: '突击兵', team: 'blue', x: 3, y: 6, agi: 14, roll: 15, hp: 1500 },
      { id: 'sniper', name: '重装狙击手', team: 'red', x: 3, y: 2, agi: 2, roll: 3, hp: 1200, weaponTemplateId: 'longbow_v5', skills: ['preempt_overwatch'] },
    ],
  });

  const branchA = buildOverwatchBattle();
  assert.ok(branchA.units.sniper.statuses.sniper_watch);
  assert.equal(branchA.telegraphs.length, 1);
  assert.equal(branchA.telegraphs[0].isFallbackOnly, true);

  applyAction(branchA, { type: 'move', x: 3, y: 5 });
  assert.equal(branchA.units.sniper.statuses.sniper_watch, undefined);
  const shotsAfterMove = branchA.logs.filter(l => l.round === 1 && l.actor === 'sniper' && l.type === 'action' && l.detail?.action?.type === 'attack').length;
  assert.equal(shotsAfterMove, 1);

  applyAction(branchA, { type: 'end' });
  applyAction(branchA, { type: 'end' });
  assert.equal(branchA.round, 2);
  const totalShotsRound1A = branchA.logs.filter(l => l.round === 1 && l.actor === 'sniper' && l.type === 'action' && l.detail?.action?.type === 'attack').length;
  assert.equal(totalShotsRound1A, 1, 'Branch A must NOT fire a second shot at -40');
  validateState(branchA);

  const branchB = buildOverwatchBattle();
  applyAction(branchB, { type: 'end' });
  assert.equal(branchB.logs.filter(l => l.round === 1 && l.actor === 'sniper' && l.type === 'action' && l.detail?.action?.type === 'attack').length, 0);
  applyAction(branchB, { type: 'end' });
  assert.equal(branchB.round, 2);
  const totalShotsRound1B = branchB.logs.filter(l => l.round === 1 && l.actor === 'sniper' && l.type === 'action' && l.detail?.action?.type === 'attack').length;
  assert.equal(totalShotsRound1B, 1, 'Branch B must fire fallback shot at -40');
  assert.ok(branchB.logs.some(l => l.round === 1 && l.type === 'telegraph_resolved' && l.detail?.fallback === true));
  validateState(branchB);
});

test('Case 5: 蓝方零打扰先制跳过 vs 蓝方持有可用先制技能时 pendingPreempt 宣告/跳过与快照回放', () => {
  const normal = makeDlcBattle({
    units: [
      { id: 'b1', team: 'blue', x: 2, y: 2, agi: 12, roll: 12 },
      { id: 'r1', team: 'red', x: 5, y: 5, agi: 8, roll: 8 },
    ],
  });
  assert.equal(normal.pendingPreempt, undefined);
  assert.equal(normal.preemptCheckedRound, undefined);
  assert.equal(currentUnit(normal)?.id, 'b1');

  const api = createGameAPI();
  const custom = buildScenario('ruins');
  custom.logs = [];
  custom.skills.blue_stance = {
    name: '先制架盾',
    ap: 1,
    slot: 'action',
    range: 0,
    shape: 'single',
    target: 'self',
    timing: { mode: 'preempt_stance', preemptOffset: 40, grantShieldFormula: 120 },
    rules: [],
  };
  custom.units.swordsman.skills.push('blue_stance');
  beginBattle(custom);
  api.createBattle({ kind: 'battle', version: 11, origin: structuredClone(custom), state: structuredClone(custom), journal: [] });
  const raw = api.getBattleState();
  assert.ok(raw.pendingPreempt);
  assert.equal(raw.pendingPreempt.unitId, 'swordsman');
  api.playAction({ type: 'skill', skillId: 'blue_stance', x: raw.units.swordsman.x, y: raw.units.swordsman.y });
  const afterDeclare = api.getBattleState();
  assert.equal(afterDeclare.pendingPreempt, undefined);
  assert.ok(shieldTotal(afterDeclare.units.swordsman) >= 120);
  const snap = JSON.parse(JSON.stringify(api.exportBattleSnapshot()));
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(snap);
  assert.deepEqual(restored.exportBattleSnapshot(), snap);
});

test('Case 6: 强控耗动作检定挣脱（status.grantedAction allowWhileControlled:true 同时兼容 forbidAction 与三槽全锁，解锁剩余 [移动]/[攻击]；贴身友方拔除不可驱散活体信标）', () => {
  const state = makeDlcBattle({
    statusTemplates: {
      vine_bind: {
        id: 'vine_bind',
        name: '荆棘强缚',
        category: 'control',
        flags: ['undispellable'],
        durationType: 'battle_turns',
        remainingTurns: 2,
        mods: [{ forbidAction: true, forbidReason: '被荆棘强缚', locks: ['attack', 'action', 'move'] }],
        grantedAction: {
          id: 'break_free_vine',
          name: '挣脱束缚',
          costType: 'action',
          who: 'holder',
          allowWhileControlled: true,
          check: { stat: 'str', dc: 5 },
          onSuccess: [{ op: 'remove_status', statusId: 'vine_bind' }],
        },
      },
      living_beacon: {
        id: 'living_beacon',
        name: '活体信标',
        category: 'debuff',
        originClass: 'mechanism',
        durationType: 'battle_turns',
        remainingTurns: 3,
        grantedAction: {
          id: 'pull_beacon',
          name: '拔除信标',
          costType: 'action',
          who: 'adjacent_ally',
          range: 1,
          onSuccess: [
            { op: 'remove_status', statusId: 'living_beacon' },
            { op: 'damage', target: 'self', amount: 50, damageType: 'true' },
          ],
        },
      },
    },
    units: [
      { id: 'hero', name: '狂战士', team: 'blue', x: 3, y: 3, agi: 16, roll: 18, stats: { str: 16, agi: 16, con: 10, int: 8, spi: 8 } },
      { id: 'ally', name: '牧师', team: 'blue', x: 3, y: 4, agi: 12, roll: 14 },
      { id: 'enemy', name: '树妖', team: 'red', x: 4, y: 3, tier: 4, agi: 5, roll: 5 },
    ],
  });

  grantStatus(state, state.units.hero, 'vine_bind', { sourceId: 'enemy' });
  grantStatus(state, state.units.hero, 'living_beacon', { sourceId: 'enemy' });

  assert.equal(preview(state, { type: 'move', x: 2, y: 3 }).ok, false);
  assert.equal(preview(state, { type: 'attack', x: 4, y: 3, targetId: 'enemy' }).ok, false);
  const breakPlan = preview(state, { type: 'granted_action', grantedId: 'break_free_vine', targetId: 'hero', x: 3, y: 3 });
  assert.equal(breakPlan.ok, true);

  applyAction(state, { type: 'granted_action', grantedId: 'break_free_vine', targetId: 'hero', x: 3, y: 3 });
  assert.equal(state.units.hero.statuses.vine_bind, undefined);
  assert.equal(state.units.hero.used.action, 1);
  assert.equal(state.units.hero.ap, 1);
  assert.equal(preview(state, { type: 'move', x: 3, y: 2 }).ok, true);
  assert.equal(preview(state, { type: 'attack', x: 4, y: 3, targetId: 'enemy' }).ok, true);
  applyAction(state, { type: 'attack', x: 4, y: 3, targetId: 'enemy' });

  const allyHpBefore = state.units.ally.hp;
  applyAction(state, { type: 'granted_action', grantedId: 'pull_beacon', targetId: 'hero', x: 3, y: 3, actorId: 'ally' });
  assert.equal(state.units.hero.statuses.living_beacon, undefined);
  assert.equal(state.units.ally.hp, allyHpBefore - 50);
  validateState(state);
});

test('Case 7: 击退撞墙/撞人 onCollide（边界 1 格击退 3 格 -> movedSteps===1, blockedSteps===2 触发追加伤害与弱控；空旷推满 3 格不触发；撞人绑定 collidedUnit）', () => {
  const state = makeDlcBattle({
    statusTemplates: {
      wall_daze: {
        id: 'wall_daze',
        name: '震荡失衡',
        category: 'debuff',
        durationType: 'battle_turns',
        remainingTurns: 1,
        mods: [{ stat: 'dodge', flat: -3 }],
      },
    },
    skills: {
      gale_palm: {
        name: '崩山推掌',
        ap: 1,
        slot: 'attack',
        range: 5,
        shape: 'single',
        target: 'enemy',
        rules: [
          {
            id: 'push_with_collide',
            hook: 'active',
            program: [
              {
                op: 'move',
                target: 'target',
                mode: 'push',
                distance: 3,
                collisionDamage: 0,
                onCollide: [
                  { op: 'damage', target: 'target', amount: 'event.blockedSteps * 100', damageType: 'true' },
                  { op: 'apply_status', target: 'target', statusId: 'wall_daze', turns: 1 },
                  {
                    op: 'if',
                    cond: "event.collisionKind == 'unit'",
                    then: [{ op: 'damage', target: 'collidedUnit', amount: 150, damageType: 'true' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    units: [
      { id: 'hero', name: '拳师', team: 'blue', x: 6, y: 4, agi: 18, roll: 18, skills: ['gale_palm'] },
      { id: 'hero2', name: '副拳师', team: 'blue', x: 2, y: 1, agi: 17, roll: 17, skills: ['gale_palm'] },
      { id: 'hero3', name: '三拳师', team: 'blue', x: 2, y: 7, agi: 16, roll: 16, skills: ['gale_palm'] },
      { id: 'edge_foe', name: '靠墙敌', team: 'red', x: 8, y: 4, agi: 2, roll: 2, hp: 1000 },
      { id: 'open_foe', name: '空旷敌', team: 'red', x: 4, y: 1, agi: 2, roll: 2, hp: 1000 },
      { id: 'front_foe', name: '前排敌', team: 'red', x: 4, y: 7, agi: 2, roll: 2, hp: 1000 },
      { id: 'rear_foe', name: '后排重装敌', team: 'red', x: 6, y: 7, agi: 1, roll: 1, hp: 1000, bodyLengthM: 4.5, size: 4 },
    ],
  });

  applyAction(state, { type: 'skill', skillId: 'gale_palm', x: 8, y: 4, targetId: 'edge_foe', actorId: 'hero' });
  assert.equal(state.units.edge_foe.x, 9);
  assert.equal(state.units.edge_foe.hp, 800);
  assert.ok(state.units.edge_foe.statuses.wall_daze);
  const edgeKnockLog = state.logs.findLast(l => l.type === 'knockback' && l.detail?.targetId === 'edge_foe');
  assert.equal(edgeKnockLog.detail.collision.movedSteps, 1);
  assert.equal(edgeKnockLog.detail.collision.blockedSteps, 2);
  assert.equal(edgeKnockLog.detail.collision.collisionKind, 'boundary');

  applyAction(state, { type: 'skill', skillId: 'gale_palm', x: 4, y: 1, targetId: 'open_foe', actorId: 'hero2' });
  assert.equal(state.units.open_foe.x, 7);
  assert.equal(state.units.open_foe.hp, 1000);
  assert.equal(state.units.open_foe.statuses.wall_daze, undefined);

  applyAction(state, { type: 'skill', skillId: 'gale_palm', x: 4, y: 7, targetId: 'front_foe', actorId: 'hero3' });
  assert.equal(state.units.front_foe.x, 5);
  assert.equal(state.units.front_foe.hp, 800);
  assert.equal(state.units.rear_foe.hp, 850);
  validateState(state);
});

test('Case 8: 模块 E/A 正交单变量校验 — ΔT>=2 反射压制（无 noReaction）、unattributedDamage 造物直伤免反伤（同阶 ΔT=0 且无显式 noReaction）、回合遥测标量、C1 合规拦截与日志叙述', () => {
  assert.throws(() => skillTemplate({
    name: '违规先制斩',
    ap: 1,
    slot: 'attack',
    range: 2,
    shape: 'single',
    target: 'self',
    timing: { mode: 'preempt_stance', preemptOffset: 40 },
    rules: [{ id: 'bad', hook: 'active', program: [{ op: 'damage', target: 'target', amount: 50, damageType: 'physical' }] }],
  }, {}), /C1 禁令/);

  const state = makeDlcBattle({
    summonTemplates: {
      shadow_clone: {
        name: '影蚀残像',
        maxHp: 100,
        maxMp: 0,
        maxSp: 0,
        armor: 0,
        size: 3,
        move: 0,
        turnMode: 'none',
        stats: { str: 2, agi: 4, con: 2, int: 2, spi: 2 },
        construct: true,
        invulnerable: true,
        noCellCost: true,
        unattributedDamage: true,
        removeOnOwnerHardControl: true,
      },
    },
    skills: {
      direct_slash: {
        name: '直击刃（无 noReaction）',
        ap: 1,
        slot: 'attack',
        range: 4,
        shape: 'single',
        target: 'enemy',
        rules: [
          {
            id: 'hit_no_flag',
            hook: 'active',
            program: [{ op: 'damage', target: 'target', amount: 80, damageType: 'true' }],
          },
        ],
      },
      raw_pulse: {
        name: '无源脉冲（无显式 noReaction）',
        ap: 1,
        slot: 'attack',
        range: 4,
        shape: 'single',
        target: 'enemy',
        rules: [
          {
            id: 'pulse_no_flag',
            hook: 'active',
            program: [{ op: 'damage', target: 'target', amount: 90, damageType: 'true' }],
          },
        ],
      },
      spawn_shadow: {
        name: '凝影分身',
        ap: 0,
        slot: 'action',
        range: 4,
        shape: 'single',
        target: 'cell',
        rules: [
          {
            id: 'do_spawn',
            hook: 'active',
            usesPerTurn: 2,
            program: [{ op: 'spawn', entityKind: 'unit', at: 'center', spec: { templateId: 'shadow_clone', group: 'shadows', maxActive: 3 } }],
          },
        ],
      },
      detonate_shadow: {
        name: '残像引爆',
        ap: 0,
        slot: 'action',
        range: 6,
        shape: 'single',
        target: 'self',
        rules: [
          {
            id: 'boom',
            hook: 'active',
            program: [
              {
                op: 'for_each',
                select: { from: 'units', where: 'candidate.team == self.team && candidate.construct == true' },
                bind: 'clone',
                body: [
                  {
                    op: 'for_each',
                    select: { from: 'units', area: { shape: 'circle', center: 'vars.clone', radius: 1.5 }, where: 'candidate.team != self.team' },
                    body: [{ op: 'damage', target: 'target', amount: '100 + self.movedCellsThisTurn * 20 + self.usedInspectThisTurn * 30 + self.usedLocateThisTurn * 40', damageType: 'true', noReaction: true }],
                  },
                  { op: 'despawn', entityKind: 'unit', select: { from: 'units', where: 'candidate.id == vars.clone.id' } },
                ],
              },
            ],
          },
        ],
      },
    },
    units: [
      { id: 'rogue', name: '影刃', team: 'blue', tier: 4, x: 2, y: 2, agi: 18, roll: 18, move: 5, skills: ['direct_slash', 'spawn_shadow', 'detonate_shadow'] },
      { id: 'helper', name: '斥候副手', team: 'blue', tier: 2, x: 4, y: 3, agi: 16, roll: 16, move: 4, skills: ['direct_slash'] },
      {
        id: 'turret', name: '同阶无源体', team: 'blue', tier: 2, x: 4, y: 1, agi: 15, roll: 15, hp: 500, move: 0,
        unattributedDamage: true, skills: ['raw_pulse'],
      },
      {
        id: 'thorns_enemy', name: '荆棘傀儡', team: 'red', tier: 2, x: 5, y: 2, agi: 4, roll: 4, hp: 2000,
        tags: ['reflection'],
        rules: [
          {
            id: 'thorn_reflect',
            hook: 'after_damage',
            filter: 'target.id == self.id',
            program: [{ op: 'damage', target: 'attacker', amount: 120, damageType: 'true' }],
          },
        ],
      },
    ],
  });

  // 1) 回合遥测标量 + 宿主爆破范式
  const rogueHpBefore = state.units.rogue.hp;
  applyAction(state, { type: 'move', x: 4, y: 2, actorId: 'rogue' });
  assert.equal(state.units.rogue.movedCellsThisTurn, 2);
  applyAction(state, { type: 'scan', actorId: 'rogue' });
  assert.equal(state.units.rogue.usedInspectThisTurn, 1);

  applyAction(state, { type: 'skill', skillId: 'spawn_shadow', x: 5, y: 2, actorId: 'rogue' });
  assert.equal(Object.values(state.units).filter(u => u.construct && u.hp > 0).length, 1);
  applyAction(state, { type: 'skill', skillId: 'detonate_shadow', x: 4, y: 2, actorId: 'rogue' });
  assert.equal(Object.values(state.units).filter(u => u.construct && u.hp > 0).length, 0);
  assert.equal(state.units.thorns_enemy.hp, 2000 - 170);
  assert.equal(state.units.rogue.hp, rogueHpBefore);

  // 2) 正交单变量 A：ΔT >= 2（T4 rogue -> T2 thorns_enemy，普通直伤不带 noReaction、无 unattributedDamage）直接压制 reflection 规则
  const enemyHpBeforeSlash = state.units.thorns_enemy.hp;
  applyAction(state, { type: 'skill', skillId: 'direct_slash', x: 5, y: 2, targetId: 'thorns_enemy', actorId: 'rogue' });
  assert.equal(state.units.thorns_enemy.hp, enemyHpBeforeSlash - 80);
  assert.equal(state.units.rogue.hp, rogueHpBefore);
  assert.ok(state.logs.some(l => l.type === 'status_immune' && l.detail?.reflectionSuppressed === true && l.detail?.targetId === 'rogue'));

  // 3) 对照基准：同阶 ΔT = 0（T2 helper -> T2 thorns_enemy，普通直伤不带 noReaction）正常触发 120 点荆棘反伤
  const helperHpBefore = state.units.helper.hp;
  applyAction(state, { type: 'lock_on', x: 5, y: 2, targetId: 'thorns_enemy', actorId: 'helper' });
  assert.equal(state.units.helper.usedLocateThisTurn, 1);
  applyAction(state, { type: 'skill', skillId: 'direct_slash', x: 5, y: 2, targetId: 'thorns_enemy', actorId: 'helper' });
  assert.equal(state.units.helper.hp, helperHpBefore - 120);

  // 4) 正交单变量 B：同阶 ΔT = 0（T2 turret -> T2 thorns_enemy），仅靠单位自身 unattributedDamage: true（op 不写 noReaction）免疫反伤
  const turretHpBefore = state.units.turret.hp;
  const enemyHpBeforePulse = state.units.thorns_enemy.hp;
  applyAction(state, { type: 'skill', skillId: 'raw_pulse', x: 5, y: 2, targetId: 'thorns_enemy', actorId: 'turret' });
  assert.equal(state.units.thorns_enemy.hp, enemyHpBeforePulse - 90);
  assert.equal(state.units.turret.hp, turretHpBefore);

  // 5) 主控受强控消散
  applyAction(state, { type: 'skill', skillId: 'spawn_shadow', x: 4, y: 3, actorId: 'rogue' });
  assert.equal(Object.values(state.units).filter(u => u.construct && u.hp > 0).length, 1);
  grantStatus(state, state.units.rogue, 'stun', { sourceId: 'thorns_enemy', turns: 1 });
  assert.equal(Object.values(state.units).filter(u => u.construct && u.hp > 0).length, 0);

  const n1 = narrate({ round: 1, actor: 'rogue', type: 'telegraph_declared', text: '宣告', detail: { mode: 'telegraph_delayed', lockedAim: { x: 5, y: 2 }, resolveInitiative: -20 } }, state);
  const n2 = narrate({ round: 1, actor: 'rogue', type: 'telegraph_interrupted', text: '打断', detail: { cumDamageTaken: 500 } }, state);
  const n3 = narrate({ round: 1, actor: 'rogue', type: 'telegraph_resolved', text: '结算', detail: {} }, state);
  assert.equal(n1.icon, '◈');
  assert.equal(n2.icon, '✕');
  assert.equal(n3.icon, '✦');
  validateState(state);
});

test('Case 9: P2-1 & P2-4 回归 — 自定义 3 锁强控 / 无条件 forbidAction 触发造物消散与预警打断（保留 3 锁不破专注契约），且 SHAPE_COVERAGE 显式含 rect:1', () => {
  assert.equal(Object.hasOwn(SHAPE_COVERAGE, 'rect'), true);
  assert.equal(SHAPE_COVERAGE.rect, 1);
  assert.equal(shapeCoverageFor('rect'), 1);

  const state = makeDlcBattle({
    statusTemplates: {
      focus_buff: { id: 'focus_buff', name: '专注光环', durationType: 'persistent', concentration: true },
      three_lock_bind: {
        id: 'three_lock_bind',
        name: '三槽封锁（不含 cast）',
        category: 'control',
        durationType: 'battle_turns',
        remainingTurns: 2,
        mods: [{ locks: ['attack', 'action', 'move'] }],
      },
      pure_forbid_seal: {
        id: 'pure_forbid_seal',
        name: '无条件禁动封印',
        category: 'control',
        durationType: 'battle_turns',
        remainingTurns: 2,
        mods: [{ forbidAction: true, forbidReason: '时空冻结' }],
      },
      cond_forbid_mute: {
        id: 'cond_forbid_mute',
        name: '耗魔禁令（条件性）',
        category: 'debuff',
        durationType: 'battle_turns',
        remainingTurns: 2,
        mods: [{ forbidAction: true, forbidReason: '禁魔', when: 'event.mpCost > 0' }],
      },
    },
    summonTemplates: {
      fragile_clone: {
        name: '随主消散残像',
        maxHp: 50, maxMp: 0, maxSp: 0, armor: 0, size: 3, move: 0, turnMode: 'none',
        stats: { str: 1, agi: 1, con: 1, int: 1, spi: 1 },
        construct: true, invulnerable: true, noCellCost: true, removeOnOwnerHardControl: true,
      },
    },
    skills: {
      delayed_comet: {
        name: '蓄力彗星',
        ap: 1,
        slot: 'attack',
        range: 6,
        shape: 'circle',
        radius: 1,
        target: 'enemy',
        power: 120,
        damage: { count: 1, sides: 6, stat: 'int', type: 'fire' },
        timing: { mode: 'telegraph_delayed', preemptOffset: 40, resolveOffset: -40, lockSpatial: true },
      },
      summon_fragile: {
        name: '召唤残像',
        ap: 0,
        slot: 'action',
        range: 3,
        shape: 'single',
        target: 'cell',
        rules: [{ id: 'sp', hook: 'active', program: [{ op: 'spawn', entityKind: 'unit', at: 'center', spec: { templateId: 'fragile_clone', group: 'fc', maxActive: 2 } }] }],
      },
    },
    units: [
      { id: 'mage1', name: '术士甲', team: 'blue', tier: 2, x: 2, y: 2, agi: 18, roll: 18, skills: ['delayed_comet', 'summon_fragile'] },
      { id: 'mage2', name: '术士乙', team: 'blue', tier: 2, x: 2, y: 5, agi: 16, roll: 16, skills: ['delayed_comet', 'summon_fragile'] },
      { id: 'boss', name: '敌首', team: 'red', tier: 3, x: 6, y: 3, agi: 10, roll: 10 },
    ],
  });

  // 两位蓝方术士在 +40 先制窗各自宣告蓄力彗星
  assert.equal(state.pendingPreempt?.unitId, 'mage1');
  applyAction(state, { type: 'skill', skillId: 'delayed_comet', x: 6, y: 3, actorId: 'mage1' });
  assert.equal(state.pendingPreempt?.unitId, 'mage2');
  applyAction(state, { type: 'skill', skillId: 'delayed_comet', x: 6, y: 3, actorId: 'mage2' });
  assert.equal(state.telegraphs.length, 2);

  // mage1 主回合：召唤残像 + 挂载专注状态
  applyAction(state, { type: 'skill', skillId: 'summon_fragile', x: 3, y: 2, actorId: 'mage1' });
  startVM(state, {
    ownerId: 'mage1', sourceId: 'mage1',
    scope: { target: { type: 'unit', id: 'mage1' } },
    program: [{ op: 'apply_status', target: 'self', statusId: 'focus_buff', concentration: true }],
  });
  stepVM(state, vmHost);
  assert.ok(state.units.mage1.statuses.focus_buff);
  assert.equal(Object.values(state.units).filter(u => u.sourceId === 'mage1' && u.construct && u.hp > 0).length, 1);

  // 条件性 forbidAction 不属于强控，不得误消散造物或打断预警
  grantStatus(state, state.units.mage1, 'cond_forbid_mute', { sourceId: 'boss' });
  assert.equal(isHardControlled(state, state.units.mage1), false);
  assert.equal(unitSkipped(state, state.units.mage1), false);
  assert.equal(Object.values(state.units).filter(u => u.sourceId === 'mage1' && u.construct && u.hp > 0).length, 1);
  assert.equal(state.telegraphs.some(t => t.actorId === 'mage1'), true);

  // 通过 VM apply_status 施加仅锁 3 槽（不含 cast）的 three_lock_bind：
  // 1) isHardControlled === true，触发残像消散 + 预警 hard_control 打断
  // 2) unitSkipped === false，专注状态 focus_buff 不中断（守护 D.2 契约）
  startVM(state, {
    ownerId: 'boss', sourceId: 'boss',
    scope: { target: { type: 'unit', id: 'mage1' } },
    program: [{ op: 'apply_status', target: 'target', statusId: 'three_lock_bind' }],
  });
  stepVM(state, vmHost);
  assert.equal(isHardControlled(state, state.units.mage1), true);
  assert.equal(unitSkipped(state, state.units.mage1), false);
  assert.ok(state.units.mage1.statuses.focus_buff);
  assert.equal(Object.values(state.units).filter(u => u.sourceId === 'mage1' && u.construct && u.hp > 0).length, 0);
  assert.equal(state.telegraphs.some(t => t.actorId === 'mage1'), false);

  // mage2 召唤残像后，通过 grantStatus 施加无条件 forbidAction:true（不含 locks 数组）：
  // 同时满足 isHardControlled === true 与 unitSkipped === true，触发残像消散 + 预警打断
  applyAction(state, { type: 'end', actorId: 'mage1' });
  applyAction(state, { type: 'skill', skillId: 'summon_fragile', x: 3, y: 5, actorId: 'mage2' });
  assert.equal(Object.values(state.units).filter(u => u.sourceId === 'mage2' && u.construct && u.hp > 0).length, 1);
  grantStatus(state, state.units.mage2, 'pure_forbid_seal', { sourceId: 'boss' });
  assert.equal(isHardControlled(state, state.units.mage2), true);
  assert.equal(unitSkipped(state, state.units.mage2), true);
  assert.equal(Object.values(state.units).filter(u => u.sourceId === 'mage2' && u.construct && u.hp > 0).length, 0);
  assert.equal(state.telegraphs.some(t => t.actorId === 'mage2'), false);
  validateState(state);
});

test('Case 10: P2-2 回归 — unattributedDamage 原生检定打击在 after_check 阶段与反应帧敌对推拉 move 中同样保持无源隔离（不影响受击方自身闪避位移与主动推拉）', () => {
  const state = makeDlcBattle({
    statusTemplates: {
      counter_mark: { id: 'counter_mark', name: '反制印记', category: 'debuff', durationType: 'battle_turns', remainingTurns: 2 },
      self_guard: { id: 'self_guard', name: '自守姿态', category: 'buff', durationType: 'battle_turns', remainingTurns: 2 },
    },
    skills: {
      active_shove: {
        name: '主动推击',
        ap: 1,
        slot: 'action',
        range: 2,
        shape: 'single',
        target: 'enemy',
        rules: [{ id: 'shove', hook: 'active', program: [{ op: 'move', target: 'target', mode: 'push', distance: 2 }] }],
      },
    },
    units: [
      {
        id: 'phantom', name: '无源剑影', team: 'blue', tier: 2, x: 3, y: 3, agi: 18, roll: 18, hp: 600,
        stats: { str: 16, agi: 18, con: 10, int: 8, spi: 8 },
        unattributedDamage: true,
      },
      {
        id: 'normal_fighter', name: '普通剑士', team: 'blue', tier: 2, x: 4, y: 5, agi: 14, roll: 14, hp: 600,
        skills: ['active_shove'],
      },
      {
        id: 'counter_boss', name: '反击铁卫', team: 'red', tier: 2, x: 4, y: 3, agi: 6, roll: 6, hp: 2000,
        rules: [
          {
            id: 'on_after_check_counter',
            hook: 'after_check',
            filter: 'target.id == self.id',
            program: [
              { op: 'damage', target: 'attacker', amount: 120, damageType: 'true' },
              { op: 'apply_status', target: 'attacker', statusId: 'counter_mark' },
              { op: 'move', target: 'attacker', mode: 'push', distance: 2 },
              { op: 'apply_status', target: 'self', statusId: 'self_guard' },
            ],
          },
          {
            id: 'on_after_damage_reposition',
            hook: 'after_damage',
            filter: 'target.id == self.id',
            program: [
              { op: 'move', target: 'attacker', mode: 'push', distance: 2 },
              { op: 'move', target: 'self', mode: 'step', to: { x: 5, y: 3 }, distance: 1 },
            ],
          },
        ],
      },
    ],
  });

  // 无源剑影执行带命中检定的原生普攻（走 before_check -> after_natural_roll -> after_check -> damage）
  const phantomHpBefore = state.units.phantom.hp;
  applyAction(state, { type: 'attack', x: 4, y: 3, targetId: 'counter_boss', actorId: 'phantom' });
  // 1) after_check 与 after_damage 对 attacker 的反伤、敌对挂状态、敌对推拉全部被拦截
  assert.equal(state.units.phantom.hp, phantomHpBefore);
  assert.equal(state.units.phantom.statuses.counter_mark, undefined);
  assert.equal(state.units.phantom.x, 3);
  assert.equal(state.units.phantom.y, 3);
  // 2) 受击方对自身的增益状态与自身后撤 step 位移不受影响
  assert.ok(state.units.counter_boss.statuses.self_guard);
  assert.equal(state.units.counter_boss.x, 5);
  assert.equal(state.units.counter_boss.y, 3);

  // 3) 常规主动技能推拉不受影响
  applyAction(state, { type: 'move', x: 5, y: 4, actorId: 'normal_fighter' });
  applyAction(state, { type: 'skill', skillId: 'active_shove', x: 5, y: 3, targetId: 'counter_boss', actorId: 'normal_fighter' });
  assert.equal(state.units.counter_boss.y, 1);
  validateState(state);
});
