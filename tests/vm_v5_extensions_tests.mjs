// @tier L1 | module: vm_v5_extensions
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScenario } from '../src/presets/scenarios.js';
import { applyAction, beginBattle, corpses, grantStatus, preview } from '../src/core/combat.js';
import { cellCapacity, findPath, unitCellCost } from '../src/core/spatial.js';
import { validateState } from '../src/api/validation.js';

function makeProtocolBattle(custom = {}) {
  const state = buildScenario('ruins');
  state.ruleset = 'protocol';
  state.battleType = custom.battleType ?? 'deathmatch';
  delete state.suppressingTeam;
  const templateUnit = structuredClone(state.units.swordsman);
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
  state.grid = custom.grid ?? Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => ({ kind: 'floor', z: 0 })));
  state.scale = custom.scale ?? { cellM: 2, width: 8, height: 8, anchorTier: 1 };

  const rolls = new Map();
  for (const spec of custom.units ?? []) {
    const weaponId = spec.noWeapon ? null : `${spec.id}-blade`;
    if (weaponId) {
      state.items[weaponId] = {
        id: weaponId,
        templateId: 'shortblade',
        sourceId: spec.id,
        ownerId: spec.id,
        name: '短刃',
        tags: [],
        tier: 1,
        vars: {},
        mods: [],
        rules: [],
        pools: {},
      };
    }
    const u = structuredClone(templateUnit);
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
      mp: spec.mp ?? 100,
      maxMp: spec.maxMp ?? spec.mp ?? 100,
      sp: spec.sp ?? 100,
      maxSp: spec.maxSp ?? spec.sp ?? 100,
      mc: spec.mc ?? 1,
      bodyLengthM: spec.bodyLengthM ?? 1.7,
      armor: spec.armor ?? 0,
      weapon: weaponId,
      mainHand: weaponId,
      offHand: null,
      shield: null,
      gear: [...(spec.gear ?? [])],
      stats: { str: 6, agi: spec.agi ?? 10, con: 8, int: 8, spi: 8, ...spec.stats },
      skills: [...(spec.skills ?? [])],
      vars: { ...(spec.vars ?? {}) },
      mods: [...(spec.mods ?? [])],
      rules: [...(spec.rules ?? [])],
      statuses: {},
      ...(spec.construct !== undefined && { construct: spec.construct }),
      ...(spec.invulnerable !== undefined && { invulnerable: spec.invulnerable }),
      ...(spec.noCellCost !== undefined && { noCellCost: spec.noCellCost }),
    });
    delete u.pools;
    state.units[u.id] = u;
    rolls.set(u.id, spec.roll ?? 10);
  }
  for (const [itemId, itemVal] of Object.entries(custom.items ?? {})) {
    state.items[itemId] = {
      id: itemId,
      templateId: itemVal.templateId,
      sourceId: itemVal.ownerId ?? null,
      ownerId: itemVal.ownerId ?? null,
      name: state.equipment[itemVal.templateId]?.name ?? itemId,
      tags: [],
      tier: 1,
      vars: {},
      mods: [],
      rules: [],
      pools: {},
      ...structuredClone(itemVal),
    };
  }
  beginBattle(state, rolls);
  validateState(state);
  return state;
}

test('Wave 3.1: critThresholdFlat lowers natural crit threshold, shifts RATING_TABLE crit bands, merges in protocol mode, and preserves natural-1 miss', () => {
  const state = makeProtocolBattle({
    statusTemplates: {
      force_roll: {
        id: 'force_roll',
        name: '定骰',
        category: 'buff',
        remainingTurns: 5,
        vars: { roll: 16 },
        rules: [{
          id: 'set-roll',
          hook: 'after_natural_roll',
          filter: 'attacker.id == self.id',
          program: [{ op: 'mutate_event', patch: { replaceNaturalRoll: 'status.vars.roll' } }],
        }],
      },
      keen_a: {
        id: 'keen_a',
        name: '敏锐甲',
        category: 'buff',
        remainingTurns: 5,
        mods: [{ stat: 'critThresholdFlat', flat: 2 }],
      },
      keen_b: {
        id: 'keen_b',
        name: '敏锐乙',
        category: 'buff',
        remainingTurns: 5,
        mods: [{ stat: 'critThresholdFlat', flat: 3 }],
      },
      keen_indep: {
        id: 'keen_indep',
        name: '死眼独立',
        category: 'buff',
        remainingTurns: 5,
        mods: [{ stat: 'critThresholdFlat', flat: 1, independent: true }],
      },
    },
    units: [
      { id: 'attacker', name: '剑客', team: 'blue', tier: 2, x: 2, y: 2, agi: 20, roll: 18 },
      { id: 'dummy', name: '木桩', team: 'red', tier: 2, x: 3, y: 2, facing: [-1, 0], hp: 5000, agi: 4, roll: 5 },
    ],
  });

  const basePreview = preview(state, { type: 'attack', x: 3, y: 2, targetId: 'dummy' });
  assert.equal(basePreview.critNaturalThreshold, 20);
  assert.equal(basePreview.critChance, 1 / 20);

  grantStatus(state, state.units.attacker, 'keen_a', { sourceId: 'attacker' });
  grantStatus(state, state.units.attacker, 'keen_b', { sourceId: 'attacker' });
  grantStatus(state, state.units.attacker, 'keen_indep', { sourceId: 'attacker' });
  grantStatus(state, state.units.attacker, 'force_roll', { sourceId: 'attacker', vars: { roll: 16 } });

  const shiftedPreview = preview(state, { type: 'attack', x: 3, y: 2, targetId: 'dummy' });
  assert.equal(shiftedPreview.critThresholdShift, 4);
  assert.equal(shiftedPreview.critNaturalThreshold, 16);
  assert.equal(shiftedPreview.critChance, 5 / 20);

  const logs16 = applyAction(state, { type: 'attack', x: 3, y: 2, targetId: 'dummy' });
  const roll16 = logs16.find(e => e.type === 'roll');
  assert.ok(roll16, 'roll log entry should exist');
  assert.equal(roll16.detail.selected, 16);
  assert.equal(roll16.detail.critical, true);
  assert.ok(roll16.detail.rating.multiplier >= 1.3);

  applyAction(state, { type: 'end' });
  applyAction(state, { type: 'end' });
  state.units.attacker.statuses.force_roll.vars.roll = 1;
  const logs1 = applyAction(state, { type: 'attack', x: 3, y: 2, targetId: 'dummy' });
  const roll1 = logs1.find(e => e.type === 'roll');
  assert.ok(roll1);
  assert.equal(roll1.detail.selected, 1);
  assert.equal(roll1.detail.critical, false);
  assert.equal(roll1.detail.hit, false);
  validateState(state);
});

test('Wave 3.2: protocol cross-tier ΔT×4 hostile save bonus and ΔT>=2 strong/broad-weak control auto-immunity (except authorityRank 8 or high-rank ignoreImmunity)', () => {
  const state = makeProtocolBattle({
    statusTemplates: {
      hard_stun: {
        id: 'hard_stun',
        name: '震慑强控',
        category: 'control',
        remainingTurns: 2,
        mods: [{ locks: ['attack', 'action', 'move', 'cast'] }],
      },
      broad_silence: {
        id: 'broad_silence',
        name: '禁咒宽弱控',
        category: 'control',
        remainingTurns: 2,
        mods: [{ locks: ['cast'] }],
      },
      narrow_slow: {
        id: 'narrow_slow',
        name: '迟缓窄弱控',
        category: 'debuff',
        remainingTurns: 2,
        mods: [{ stat: 'movement', mult: 0.5 }],
      },
    },
    equipment: {
      mythic_seal_orb: {
        name: '神话封印宝珠',
        kind: 'accessory',
        quality: '神话',
        rules: [{
          id: 'pierce-stun',
          label: '神话破免封印',
          hook: 'active',
          program: [{
            op: 'for_each',
            select: { from: 'units', where: 'candidate.alive && candidate.team != self.team' },
            body: [{ op: 'apply_status', target: 'target', statusId: 'hard_stun', turns: 2, ignoreImmunity: true }],
          }],
        }],
      },
    },
    items: {
      orb_inst: { id: 'orb_inst', templateId: 'mythic_seal_orb', ownerId: 'mage' },
    },
    skills: {
      tier3_save_blast: {
        name: '三阶震波',
        ap: 1,
        slot: 'action',
        range: 4,
        shape: 'single',
        target: 'enemy',
        save: 'con',
        saveDC: 15,
        damage: { count: 1, sides: 6, stat: 'int', type: 'energy' },
        rules: [{
          id: 'stun-and-slow',
          hook: 'active',
          program: [
            { op: 'apply_status', target: 'target', statusId: 'hard_stun', turns: 2 },
            { op: 'apply_status', target: 'target', statusId: 'broad_silence', turns: 2 },
            { op: 'apply_status', target: 'target', statusId: 'narrow_slow', turns: 2 },
          ],
        }],
      },
      unique_save_seal: {
        name: '唯一神裁',
        quality: '唯一',
        ap: 1,
        slot: 'attack',
        range: 4,
        shape: 'single',
        target: 'enemy',
        save: 'con',
        saveDC: 15,
        damage: { count: 1, sides: 6, stat: 'int', type: 'radiant' },
        rules: [{
          id: 'unique-stun',
          hook: 'active',
          program: [
            { op: 'apply_status', target: 'target', statusId: 'hard_stun', turns: 2 },
          ],
        }],
      },
    },
    units: [
      {
        id: 'mage', name: '三阶术士', team: 'blue', tier: 3, x: 2, y: 2, agi: 20, roll: 18,
        stats: { str: 5, agi: 20, con: 8, int: 10, spi: 10 },
        skills: ['tier3_save_blast', 'unique_save_seal'], gear: ['orb_inst'],
      },
      {
        id: 'boss', name: '五阶领主', team: 'red', tier: 5, x: 4, y: 2, facing: [-1, 0], hp: 8000, agi: 6, roll: 5,
        stats: { str: 12, agi: 6, con: 10, int: 10, spi: 10 },
      },
    ],
  });

  const pNormal = preview(state, { type: 'skill', skillId: 'tier3_save_blast', x: 4, y: 2, targetId: 'boss' });
  assert.equal(pNormal.crossTierSaveBonus, 8);
  assert.equal(pNormal.saveBonus, 18);

  const pUnique = preview(state, { type: 'skill', skillId: 'unique_save_seal', x: 4, y: 2, targetId: 'boss' });
  assert.equal(pUnique.crossTierSaveBonus, undefined);
  assert.equal(pUnique.saveBonus, 10);

  applyAction(state, { type: 'skill', skillId: 'tier3_save_blast', x: 4, y: 2, targetId: 'boss' });
  const boss = state.units.boss;
  assert.equal(Boolean(boss.statuses.hard_stun), false, 'ΔT>=2 should auto-immunize strong control');
  assert.equal(Boolean(boss.statuses.broad_silence), false, 'ΔT>=2 should auto-immunize broad weak control');
  assert.equal(Boolean(boss.statuses.narrow_slow), true, 'ΔT>=2 should NOT immunize narrow movement debuff');

  applyAction(state, { type: 'skill', skillId: 'unique_save_seal', x: 4, y: 2, targetId: 'boss' });
  assert.equal(Boolean(boss.statuses.hard_stun), true, 'Unique rank 8 should bypass ΔT>=2 immunity');

  // Mythic item active rule: item effectiveTier = min(6, 3) = 3 -> ΔT = 2 triggers tier immunity,
  // and ignoreImmunity invokes authorityContest where Mythic rank 6 beats T5 boss!
  delete boss.statuses.hard_stun;
  const logsMythic = applyAction(state, { type: 'skill', skillId: 'equip:orb_inst:pierce-stun' });
  assert.ok(logsMythic.some(l => l.type === 'authority'), 'ignoreImmunity should invoke authorityContest');
  assert.equal(Boolean(boss.statuses.hard_stun), true, 'Mythic rank 6 should win authorityContest over T5 boss');
  validateState(state);
});

test('Wave 3.3: two-phase acyclic controlPolicy.suppressEquipment & suppressPassives respects authorityRank and recovers immediately', () => {
  const state = makeProtocolBattle({
    equipment: {
      rare_ring: {
        name: '稀有力量戒',
        kind: 'accessory',
        quality: '稀有',
        mods: [{ stat: 'damageFlat', flat: 25 }],
        rules: [{
          id: 'activate-ring',
          label: '激发戒指',
          hook: 'active',
          program: [{ op: 'resource', target: 'self', pool: 'mp', mode: 'add', amount: 5 }],
        }],
      },
      unique_relic: {
        name: '唯一圣物',
        kind: 'accessory',
        quality: '唯一',
        mods: [{ stat: 'damageFlat', flat: 100 }],
        rules: [{
          id: 'activate-relic',
          label: '激发圣物',
          hook: 'active',
          program: [{ op: 'resource', target: 'self', pool: 'mp', mode: 'add', amount: 5 }],
        }],
      },
    },
    items: {
      ring_1: { id: 'ring_1', templateId: 'rare_ring', ownerId: 'hero' },
      relic_1: { id: 'relic_1', templateId: 'unique_relic', ownerId: 'hero' },
    },
    skills: {
      low_passive: {
        name: '凡俗被动',
        quality: '稀有',
        ap: 0, slot: 'action', range: 0, shape: 'single', target: 'self',
        passive: true,
        mods: [{ stat: 'checkBonus', flat: 6 }],
        rules: [{
          id: 'low-turn-mp',
          hook: 'after_move',
          filter: 'target.id == self.id',
          program: [{ op: 'let', scope: 'owner', name: 'triggered', value: 1 }],
        }],
        vars: { triggered: 0 },
      },
      law_passive: {
        name: '法则被动',
        ascensionTier: 'full_law',
        ap: 0, slot: 'action', range: 0, shape: 'single', target: 'self',
        passive: true,
        mods: [{ stat: 'checkBonus', flat: 11, independent: true }],
      },
    },
    zones: {
      null_field: {
        id: 'null_field',
        name: '五阶静默结界',
        tier: 5,
        sourceId: null,
        team: null,
        area: { shape: 'circle', center: { x: 2, y: 2 }, radius: 1 },
        follow: false,
        persistent: true,
        remainingTurns: 10,
        tags: [],
        vars: {},
        rules: [],
        mods: [{ controlPolicy: { suppressEquipment: true, suppressPassives: true } }],
      },
    },
    units: [
      {
        id: 'hero', name: '英雄', team: 'blue', tier: 3, x: 2, y: 2, agi: 20, roll: 18,
        skills: ['low_passive', 'law_passive'], gear: ['ring_1', 'relic_1'],
      },
      {
        id: 'foe', name: '强敌', team: 'red', tier: 3, x: 5, y: 2, facing: [-1, 0], hp: 5000, agi: 6, roll: 5,
      },
    ],
  });

  const insideRingAct = preview(state, { type: 'skill', skillId: 'equip:ring_1:activate-ring' });
  assert.equal(insideRingAct.ok, false, 'Suppressed rare ring active skill should be unavailable');
  const insideRelicAct = preview(state, { type: 'skill', skillId: 'equip:relic_1:activate-relic' });
  assert.equal(insideRelicAct.ok, true, 'Unique rank 8 relic active skill should resist T5 suppression');

  const pInside = preview(state, { type: 'attack', x: 5, y: 2, targetId: 'foe' }, { ignoreRange: true });
  assert.equal(pInside.accuracySources.checkBonus, 11);

  applyAction(state, { type: 'move', x: 4, y: 2 });
  const outsideRingAct = preview(state, { type: 'skill', skillId: 'equip:ring_1:activate-ring' });
  assert.equal(outsideRingAct.ok, true, 'Rare ring active skill recovers after leaving null_field');
  const pOutside = preview(state, { type: 'attack', x: 5, y: 2, targetId: 'foe' });
  assert.equal(pOutside.accuracySources.checkBonus, 17);
  validateState(state);
});

test('Wave 3.4: construct / invulnerable / noCellCost flags support zero-cost overlap, ZOC bypass, 0-damage hit/knockback, physical attachment immunity, and corpseless defeat', () => {
  const state = makeProtocolBattle({
    summonTemplates: {
      black_hole: {
        name: '奇点黑洞',
        tier: 3,
        stats: { str: 6, agi: 6, con: 6, int: 6, spi: 6 },
        maxHp: 50, maxMp: 0, maxSp: 0, armor: 0, size: 3, bodyLengthM: 1.8, move: 0,
        turnMode: 'none',
        construct: true,
        invulnerable: true,
        noCellCost: true,
        rules: [{
          id: 'knockback-on-hit',
          hook: 'after_damage',
          filter: 'target.id == self.id && self.construct && self.invulnerable',
          program: [{ op: 'move', target: 'self', mode: 'push', to: 'attacker', distance: 1 }],
        }],
      },
    },
    skills: {
      drop_black_hole: {
        name: '投射黑洞',
        ap: 1,
        slot: 'action',
        range: 4,
        shape: 'single',
        target: 'cell',
        rules: [{
          id: 'spawn-bh',
          hook: 'active',
          program: [{ op: 'spawn', entityKind: 'unit', at: 'center', out: 'bh', spec: { templateId: 'black_hole' } }],
        }],
      },
      fire_poke: {
        name: '火舌穿刺',
        ap: 1,
        slot: 'attack',
        range: 3,
        shape: 'single',
        target: 'any',
        mods: [{ flags: ['guaranteed_hit'] }],
        damage: { count: 1, sides: 6, bonus: 30, stat: 'int', type: 'fire' },
        rules: [{
          id: 'try-burn',
          hook: 'active',
          program: [
            { op: 'apply_status', target: 'target', statusId: 'burning', turns: 2 },
            { op: 'apply_status', target: 'target', statusId: 'wet', turns: 2 },
          ],
        }],
      },
    },
    units: [
      {
        id: 'caster', name: '重力师', team: 'blue', tier: 3, x: 2, y: 2, agi: 20, roll: 18,
        stats: { str: 6, agi: 20, con: 8, int: 12, spi: 10 },
        skills: ['drop_black_hole', 'fire_poke'],
      },
      {
        id: 'raider', name: '突袭兵', team: 'red', tier: 2, x: 3, y: 2, facing: [-1, 0], hp: 1200, agi: 12, roll: 10,
      },
      {
        id: 'turret', name: '前哨炮台', team: 'red', tier: 2, x: 2, y: 3, facing: [0, -1], hp: 2, maxHp: 50, agi: 4, roll: 4,
        construct: true,
      },
    ],
  });

  applyAction(state, { type: 'skill', skillId: 'drop_black_hole', x: 3, y: 2 });
  const bh = Object.values(state.units).find(u => u.templateId === 'black_hole');
  assert.ok(bh, 'black_hole should spawn onto occupied cell because noCellCost is true');
  assert.equal(bh.x, 3);
  assert.equal(bh.y, 2);
  assert.equal(unitCellCost(state, bh), 0);
  assert.equal(cellCapacity(state, 3, 2), unitCellCost(state, state.units.raider));

  applyAction(state, { type: 'skill', skillId: 'fire_poke', x: 3, y: 2, targetId: bh.id });
  assert.equal(bh.hp, bh.maxHp, 'invulnerable construct takes 0 HP damage');
  assert.equal(Boolean(bh.statuses.burning), false, 'invulnerable construct is immune to burning');
  assert.equal(Boolean(bh.statuses.wet), false, 'invulnerable construct is immune to wet');
  assert.equal(bh.x, 4, 'invulnerable construct still triggers reactive push on hit');

  const pathThroughBh = findPath(state, state.units.raider, { x: 5, y: 2 }, 4);
  assert.ok(pathThroughBh.some(p => p.x === 5 && p.y === 2), 'noCellCost construct exerts no enemy ZOC stop');

  applyAction(state, { type: 'end' });
  applyAction(state, { type: 'end' });
  applyAction(state, { type: 'end' });
  assert.equal(state.units.turret.moraleState ?? 'steady', 'steady', 'construct skips morale checks');
  applyAction(state, { type: 'skill', skillId: 'fire_poke', x: 2, y: 3, targetId: 'turret' });
  assert.equal(state.units.turret.hp, 0);
  assert.equal(state.units.turret.corpseConsumed, true, 'construct automatically sets corpseConsumed on defeat');
  assert.equal(corpses(state).some(c => c.id === 'turret'), false);
  validateState(state);
});

test('Wave 3.5: before_commit.convertToHealRatio strips crit ratingMultiplier overflow, applies incomingHealMult & blockResourceRestore, and dispatches after_heal', () => {
  const state = makeProtocolBattle({
    statusTemplates: {
      guaranteed_crit_buff: {
        id: 'guaranteed_crit_buff',
        name: '必暴标记',
        category: 'buff',
        remainingTurns: 3,
        mods: [{ flags: ['guaranteed_crit'] }],
      },
      anti_heal_curse: {
        id: 'anti_heal_curse',
        name: '禁疗咒印',
        category: 'debuff',
        remainingTurns: 3,
        mods: [{ flags: ['blockResourceRestore'] }],
      },
    },
    skills: {
      crit_fire_shot: {
        name: '爆炎矢',
        ap: 1,
        slot: 'attack',
        range: 4,
        shape: 'single',
        target: 'enemy',
        power: 40,
        damage: { count: 1, sides: 4, stat: 'int', type: 'fire' },
      },
    },
    units: [
      {
        id: 'pyro', name: '火法', team: 'blue', tier: 2, x: 2, y: 2, agi: 20, roll: 18, noWeapon: true,
        stats: { str: 5, agi: 20, con: 8, int: 10, spi: 8 },
        skills: ['crit_fire_shot'],
      },
      {
        id: 'elem', name: '熔火灵', team: 'red', tier: 2, x: 4, y: 2, facing: [-1, 0], hp: 50, maxHp: 500, agi: 8, roll: 5,
        vars: { healHooks: 0, dmgHooks: 0, lastHeal: 0 },
        mods: [{ stat: 'incomingHealMult', mult: 1.5 }],
        rules: [
          {
            id: 'absorb-fire',
            hook: 'before_commit',
            filter: "target.id == self.id && event.commitKind == 'damage' && event.damageType == 'fire'",
            program: [{ op: 'mutate_event', patch: { convertToHealRatio: 0.5 } }],
          },
          {
            id: 'on-healed',
            hook: 'after_heal',
            filter: 'target.id == self.id',
            program: [
              { op: 'let', scope: 'owner', name: 'healHooks', value: 'self.vars.healHooks + 1' },
              { op: 'let', scope: 'owner', name: 'lastHeal', value: 'event.healing' },
            ],
          },
          {
            id: 'on-damaged',
            hook: 'after_damage',
            filter: 'target.id == self.id',
            program: [{ op: 'let', scope: 'owner', name: 'dmgHooks', value: 'self.vars.dmgHooks + 1' }],
          },
        ],
      },
    ],
  });

  grantStatus(state, state.units.pyro, 'guaranteed_crit_buff', { sourceId: 'pyro' });
  const logsCrit = applyAction(state, { type: 'skill', skillId: 'crit_fire_shot', x: 4, y: 2, targetId: 'elem' });
  const rollCrit = logsCrit.find(l => l.type === 'roll');
  assert.ok(rollCrit && rollCrit.detail.rating.multiplier >= 1.3, 'strike should have landed a critical rating');
  assert.equal(state.units.elem.vars.dmgHooks, 0, 'after_damage must NOT fire when converted to heal');
  assert.equal(state.units.elem.vars.healHooks, 1, 'after_heal MUST fire when converted to heal');
  assert.equal(state.units.elem.vars.lastHeal, 240, 'crit ratingMultiplier must be stripped before convertToHealRatio');
  assert.equal(state.units.elem.hp, 290);

  applyAction(state, { type: 'end' });
  applyAction(state, { type: 'end' });
  grantStatus(state, state.units.pyro, 'guaranteed_crit_buff', { sourceId: 'pyro' });
  grantStatus(state, state.units.elem, 'anti_heal_curse', { sourceId: 'pyro' });
  applyAction(state, { type: 'skill', skillId: 'crit_fire_shot', x: 4, y: 2, targetId: 'elem' });
  assert.equal(state.units.elem.vars.lastHeal, 0);
  assert.equal(state.units.elem.hp, 290);
  validateState(state);
});

test('Wave 3.6: after_resource fires on payAction (MP depletion surge & HP sacrifice <50% threshold before strike) and on resource opcode', () => {
  const state = makeProtocolBattle({
    statusTemplates: {
      blood_fury: {
        id: 'blood_fury',
        name: '血怒狂暴',
        category: 'buff',
        remainingTurns: 3,
        mods: [{ stat: 'damageFlat', flat: 50 }],
      },
    },
    skills: {
      blood_mana_strike: {
        name: '血祭奥冲',
        ap: 1,
        slot: 'attack',
        mp: 10,
        resourceCost: { hp: 15 },
        range: 4,
        shape: 'single',
        target: 'enemy',
        mods: [{ flags: ['guaranteed_hit'] }],
        damage: { count: 1, sides: 4, stat: 'int', type: 'energy' },
      },
      drain_sp: {
        name: '抽髓截气',
        ap: 1,
        slot: 'action',
        range: 4,
        shape: 'single',
        target: 'enemy',
        rules: [{
          id: 'sub-sp',
          hook: 'active',
          program: [{ op: 'resource', target: 'target', pool: 'sp', mode: 'sub', amount: 12 }],
        }],
      },
    },
    units: [
      {
        id: 'warlock', name: '血术士', team: 'blue', tier: 2, x: 2, y: 2, agi: 20, roll: 18,
        hp: 55, maxHp: 100, mp: 10, maxMp: 40, sp: 40, maxSp: 40,
        stats: { str: 6, agi: 20, con: 8, int: 10, spi: 8 },
        vars: { surgeCount: 0, hpSacDelta: 0 },
        rules: [
          {
            id: 'empty-mp-surge',
            hook: 'after_resource',
            filter: "target.id == self.id && pool == 'mp' && event.change < 0 && self.mp == 0",
            usesPerTurn: 1,
            program: [
              { op: 'let', scope: 'owner', name: 'surgeCount', value: 'self.vars.surgeCount + 1' },
              { op: 'resource', target: 'self', pool: 'mp', mode: 'add', amount: 6 },
            ],
          },
          {
            id: 'half-hp-sacrifice',
            hook: 'after_resource',
            filter: "target.id == self.id && pool == 'hp' && event.previous >= 50 && self.hp < 50",
            program: [
              { op: 'let', scope: 'owner', name: 'hpSacDelta', value: 'event.change' },
              { op: 'apply_status', target: 'self', statusId: 'blood_fury', turns: 3 },
            ],
          },
        ],
        skills: ['blood_mana_strike', 'drain_sp'],
      },
      {
        id: 'victim', name: '受试者', team: 'red', tier: 2, x: 4, y: 2, facing: [-1, 0], hp: 5000, mp: 30, sp: 30, agi: 6, roll: 5,
        vars: { spLost: 0 },
        rules: [{
          id: 'track-sp-loss',
          hook: 'after_resource',
          filter: "target.id == self.id && event.pool == 'sp' && event.change < 0",
          program: [{ op: 'let', scope: 'owner', name: 'spLost', value: '0 - event.change' }],
        }],
      },
    ],
  });

  const baseDmg = preview(state, { type: 'skill', skillId: 'blood_mana_strike', x: 4, y: 2, targetId: 'victim' }).damageMin;
  const logs = applyAction(state, { type: 'skill', skillId: 'blood_mana_strike', x: 4, y: 2, targetId: 'victim' });
  const dmgLog = logs.find(l => l.type === 'damage');
  assert.equal(state.units.warlock.vars.surgeCount, 1, 'MP reaching 0 on payAction triggers empty-mp-surge');
  assert.equal(state.units.warlock.mp, 6, 'empty-mp-surge restores 6 MP');
  assert.equal(state.units.warlock.hp, 40, 'HP cost deducted 15 HP');
  assert.equal(state.units.warlock.vars.hpSacDelta, -15);
  assert.ok(state.units.warlock.statuses.blood_fury, 'blood_fury applied when HP crossed below 50%');
  assert.ok(dmgLog.detail.amount > baseDmg, 'blood_fury applied before the strike boosted this very strike damage');

  applyAction(state, { type: 'skill', skillId: 'drain_sp', x: 4, y: 2, targetId: 'victim' });
  assert.equal(state.units.victim.sp, 18);
  assert.equal(state.units.victim.vars.spLost, 12, 'resource opcode triggers after_resource with event.change = -12');
  validateState(state);
});
