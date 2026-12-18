// @tier L1 | module: cluster_combat
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildScenario } from '../src/presets/scenarios.js';
import { applyAction, currentUnit, preview } from '../src/core/combat.js';
import * as protocol from '../src/core/combat_protocol.js';
import * as spatial from '../src/core/spatial.js';
import { updatePoolCurrent, updatePoolMax } from '../src/core/vm-pools.js';
import { resolveStatusApplication } from '../src/core/status-application.js';
import { evaluateExpr } from '../src/core/formula.js';
import { validateState } from '../src/api/validation.js';
import { createGameAPI } from '../src/api/game_api.js';

function makeClusterUnit(state, unitId, { count = 10, maxCount = 10, unitMaxHp = 20, unitMaxMp = 5, unitMaxSp = 10, hp } = {}) {
  const u = state.units[unitId];
  delete u.cluster;
  const totalMaxHp = maxCount * unitMaxHp;
  const initHp = hp ?? (count * unitMaxHp);
  updatePoolMax(state, u.pools.hp, 'set_max', totalMaxHp);
  updatePoolCurrent(state, u.pools.hp, 'set', initHp);
  if (u.pools.mp) {
    updatePoolMax(state, u.pools.mp, 'set_max', maxCount * unitMaxMp);
    updatePoolCurrent(state, u.pools.mp, 'set', count * unitMaxMp);
  }
  if (u.pools.sp) {
    updatePoolMax(state, u.pools.sp, 'set_max', maxCount * unitMaxSp);
    updatePoolCurrent(state, u.pools.sp, 'set', count * unitMaxSp);
  }
  u.cluster = { count, maxCount, unitMaxHp, unitMaxMp, unitMaxSp };
  return u;
}

test('集群状态闭合校验、单向减员棘轮、add_max 等比缩放、revive 复员与禁 link_pool(hp)', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  const enemy = state.units.scout;
  enemy.x = actor.x + 1;
  enemy.y = actor.y;
  makeClusterUnit(state, enemy.id, { count: 10, maxCount: 10, unitMaxHp: 20 });
  validateState(state);

  const broken = structuredClone(state);
  broken.units.scout.cluster.count = 5;
  assert.throws(() => validateState(broken));

  state.skills.test_hit_heal = {
    name: '削群再奶',
    ap: 1,
    slot: 'action',
    target: 'enemy',
    range: 3,
    shape: 'single',
    rules: [{
      id: 'hit_then_overheal',
      hook: 'active',
      program: [
        { op: 'damage', target: 'target', amount: 90, damageType: 'true' },
        { op: 'heal', target: 'target', amount: 500 },
      ],
    }],
  };
  state.statusTemplates.casualty_probe = {
    id: 'casualty_probe',
    name: '伤亡探针',
    category: 'special',
    durationType: 'persistent',
    rules: [{
      id: 'record_casualties',
      hook: 'after_damage',
      filter: 'target.id == self.id',
      program: [{ op: 'let', name: 'lastCasualties', value: 'event.casualties', scope: 'owner' }],
    }],
  };
  const plan = resolveStatusApplication(state, enemy, 'casualty_probe', { sourceId: enemy.id }, { strict: true });
  enemy.statuses[plan.slotKey] = plan.nextStatus;
  actor.skills.push('test_hit_heal');

  applyAction(state, { type: 'skill', skillId: 'test_hit_heal', x: enemy.x, y: enemy.y, targetId: enemy.id });
  assert.equal(enemy.cluster.count, 6);
  assert.equal(enemy.hp, 120);
  assert.equal(enemy.statuses[plan.slotKey].vars.lastCasualties, 4);
  validateState(state);

  updatePoolMax(state, enemy.pools.hp, 'add_max', 100);
  assert.equal(enemy.cluster.unitMaxHp, 30);
  validateState(state);

  state.skills.wipe_and_revive = {
    name: '团灭与复员',
    ap: 1,
    slot: 'action',
    target: 'any',
    range: 4,
    shape: 'single',
    rules: [{
      id: 'wipe_revive_link',
      hook: 'active',
      program: [
        { op: 'link_pool', units: { options: [actor.id, enemy.id] }, pools: ['hp'], mode: 'link' },
        { op: 'damage', target: 'target', amount: 9999, damageType: 'true' },
        { op: 'revive', target: 'target', hpPercent: 0.5 },
      ],
    }],
  };
  actor.skills.push('wipe_and_revive');
  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };
  applyAction(state, { type: 'skill', skillId: 'wipe_and_revive', x: enemy.x, y: enemy.y, targetId: enemy.id });
  assert.notEqual(actor.pools.hp, enemy.pools.hp);
  assert.equal(Boolean(enemy.heroicDowned), false);
  assert.equal(enemy.hp, 150);
  assert.equal(enemy.cluster.count, 5);
  validateState(state);
});

test('instantDeath 单体封顶扣 1 * unitMaxHp，集群阵型等效跨度占格与公式标量暴露', () => {
  const state = buildScenario('ruins');
  const actor = currentUnit(state);
  const enemy = state.units.scout;
  enemy.x = actor.x + 1;
  enemy.y = actor.y;
  enemy.bodyLengthM = 1.7;
  makeClusterUnit(state, enemy.id, { count: 12, maxCount: 12, unitMaxHp: 25 });

  assert.equal(evaluateExpr('target.count', { state, self: actor, target: enemy, vars: {} }), 12);
  assert.equal(evaluateExpr('target.maxCount', { state, self: actor, target: enemy, vars: {} }), 12);
  assert.equal(evaluateExpr('target.unitMaxHp', { state, self: actor, target: enemy, vars: {} }), 25);

  state.scale = { ...(state.scale ?? {}), cellM: 2 };
  assert.equal(spatial.unitCellCost(state, enemy), 4);
  state.scale = { ...(state.scale ?? {}), cellM: 50 };
  assert.equal(spatial.unitCellCost(state, enemy), 1);
  state.scale = { ...(state.scale ?? {}), cellM: 2 };

  state.skills.single_execute = {
    name: '单体即死斩',
    ap: 1,
    slot: 'action',
    target: 'enemy',
    range: 2,
    shape: 'single',
    rules: [{
      id: 'exec',
      hook: 'active',
      program: [{ op: 'damage', target: 'target', amount: 1, damageType: 'true', instantDeath: true }],
    }],
  };
  actor.skills.push('single_execute');
  applyAction(state, { type: 'skill', skillId: 'single_execute', x: enemy.x, y: enemy.y, targetId: enemy.id });
  assert.equal(enemy.hp, 275);
  assert.equal(enemy.cluster.count, 11);
});

test('集群普攻 3/2/1 税后尾乘（单次 after_hit）、范围 N_hit、单体强控转阵型受扰、战技阻挡、[战阵] 与快照战报闭环', () => {
  const api = createGameAPI();
  api.createBattle({ scenarioId: 'ruins', ruleset: 'protocol', seed: 7 });
  const state = api.getBattleState();
  const actor = currentUnit(state);
  actor.tier = 2;
  const target = state.units.scout;
  target.x = actor.x + 1;
  target.y = actor.y;
  updatePoolMax(state, target.pools.hp, 'set_max', 5000);
  updatePoolCurrent(state, target.pools.hp, 'set', 5000);
  target.armor = 0;

  makeClusterUnit(state, actor.id, { count: 10, maxCount: 10, unitMaxHp: 40 });
  actor.mods = [{ flags: ['guaranteed_hit'] }];
  state.statusTemplates.hit_counter = {
    id: 'hit_counter',
    name: '命中计数器',
    category: 'special',
    durationType: 'persistent',
    vars: { hits: 0 },
    rules: [{
      id: 'inc_hit',
      hook: 'after_hit',
      filter: 'attacker.id == self.id',
      program: [{ op: 'let', name: 'hits', value: 'status.vars.hits + 1', scope: 'owner' }],
    }],
  };
  const hc = resolveStatusApplication(state, actor, 'hit_counter', { sourceId: actor.id }, { strict: true });
  actor.statuses[hc.slotKey] = hc.nextStatus;

  assert.equal(protocol.clusterAttackCount(actor), 3);
  applyAction(state, { type: 'attack', x: target.x, y: target.y, targetId: target.id });
  const dmgFull = 5000 - target.hp;
  assert.ok(dmgFull > 0);
  assert.equal(actor.statuses[hc.slotKey].vars.hits, 1);

  updatePoolCurrent(state, actor.pools.hp, 'set', 240);
  actor.cluster.count = 6;
  assert.equal(protocol.clusterAttackCount(actor), 2);
  updatePoolCurrent(state, actor.pools.hp, 'set', 120);
  actor.cluster.count = 3;
  assert.equal(protocol.clusterAttackCount(actor), 1);

  makeClusterUnit(state, target.id, { count: 6, maxCount: 6, unitMaxHp: 50 });
  const areaScale = protocol.resolveClusterAreaScale(state, target, { shape: 'circle', radius: 2 });
  assert.ok(areaScale.nHit >= 1);

  const stunPlan = resolveStatusApplication(state, target, 'stun', { sourceId: actor.id, isArea: false }, { strict: true });
  target.statuses[stunPlan.slotKey] = stunPlan.nextStatus;
  assert.equal(Boolean(stunPlan.nextStatus.vars?.clusterSingleControl), true);

  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };
  actor.mods.push({ stat: 'checkBonus', flat: 999 });
  applyAction(state, { type: 'trip', x: target.x, y: target.y, targetId: target.id });
  const contestLog = state.logs.findLast(l => l.type === 'contest' && l.detail?.maneuver === 'trip');
  assert.equal(contestLog?.detail?.sizeBlocked, true);
  assert.equal(contestLog?.detail?.success, false);
  actor.ap = 2;
  actor.used = { attack: 0, action: 0 };

  state.summonTemplates ??= {};
  state.summonTemplates.reserve_phalanx = {
    name: '方阵预备队',
    attribute: 'str',
    tier: 1,
    stats: { str: 2, agi: 1, con: 2, int: 0, spi: 0 },
    maxHp: 40,
    maxMp: 10,
    maxSp: 20,
    armor: 1,
    move: 3,
    skills: [],
  };
  state.skills.phalanx_charge = {
    name: '长枪方阵突刺',
    ap: 1,
    slot: 'action',
    target: 'enemy',
    range: 2,
    shape: 'single',
    power: 20,
    damageType: 'physical',
    formation: { minCount: 5, bonusPower: 15 },
    rules: [{
      id: 'spawn_reinforce_cluster',
      hook: 'active',
      program: [{
        op: 'spawn',
        entityKind: 'unit',
        at: { x: 5, y: 5 },
        spec: {
          templateId: 'reserve_phalanx',
          name: '方阵预备队',
          clusterCount: 4,
          turnMode: 'independent',
        },
      }],
    }],
  };
  actor.skills.push('phalanx_charge');
  assert.equal(preview(state, { type: 'skill', skillId: 'phalanx_charge', x: target.x, y: target.y, targetId: target.id }).ok, false);

  makeClusterUnit(state, actor.id, { count: 6, maxCount: 10, unitMaxHp: 40 });
  assert.equal(preview(state, { type: 'skill', skillId: 'phalanx_charge', x: target.x, y: target.y, targetId: target.id }).ok, true);
  applyAction(state, { type: 'skill', skillId: 'phalanx_charge', x: target.x, y: target.y, targetId: target.id });
  const spawnedCluster = Object.values(state.units).find(u => u.name === '方阵预备队');
  assert.ok(spawnedCluster?.cluster);
  assert.equal(spawnedCluster.cluster.count, 4);
  assert.equal(spawnedCluster.cluster.maxCount, 4);
  validateState(state);

  const api2 = createGameAPI();
  api2.createBattle({ kind: 'battle', version: 11, origin: structuredClone(state), state: structuredClone(state), journal: [] });
  const snap = JSON.parse(JSON.stringify(api2.exportBattleSnapshot()));
  const api3 = createGameAPI();
  api3.createBattle(snap);
  assert.deepEqual(api3.exportBattleSnapshot(), snap);
  const reportText = api2.exportBattleReportText();
  assert.match(reportText, /集群兵力结算/);

  // P2-3 回归：开发者沙盒 set_unit_stat / adjust_pool 修改集群单位 hp 时自动同步 cluster.count 棘轮并通过校验
  const spawnedId = spawnedCluster.id;
  const baseRev = api2.getStateSummary().revision;
  const pDown = api2.proposeCommands([{ type: 'set_unit_stat', unitId: spawnedId, patch: { hp: 70 } }], { baseRevision: baseRev, reason: '调降兵力血量' });
  assert.equal(pDown.ok, true, pDown.error);
  assert.equal(api2.commitProposal(pDown.proposalId).ok, true);
  assert.equal(api2.getBattleState().units[spawnedId].cluster.count, 2);

  const pZero = api2.proposeCommands([{ type: 'set_unit_stat', unitId: spawnedId, patch: { hp: 0 } }], { baseRevision: api2.getStateSummary().revision, reason: '清零兵力血量' });
  assert.equal(pZero.ok, true, pZero.error);
  assert.equal(api2.commitProposal(pZero.proposalId).ok, true);
  assert.equal(api2.getBattleState().units[spawnedId].cluster.count, 0);

  const pUp = api2.proposeCommands([{ type: 'set_unit_stat', unitId: spawnedId, patch: { hp: 145 } }], { baseRevision: api2.getStateSummary().revision, reason: '回调兵力血量' });
  assert.equal(pUp.ok, true, pUp.error);
  assert.equal(api2.commitProposal(pUp.proposalId).ok, true);
  assert.equal(api2.getBattleState().units[spawnedId].cluster.count, 4);
});
