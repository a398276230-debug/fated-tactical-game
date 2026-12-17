import { STATUSES, PHYSICAL_STATUSES, TACTICAL_STATUSES } from '../presets/status-defaults.js';
import { ZONE_LAYERS, ZONE_MEDIA, SURFACE_MEDIA, CLOUD_MEDIA } from './element-media.js';
import { compileExpr, validExpr } from './formula.js';

const enumOf = (...values) => ({ enum: values });
const ref = name => ({ $ref: `#/$defs/${name}` });
const either = (...anyOf) => ({ anyOf });
const variants = (...oneOf) => ({ oneOf });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const list = (items, minItems = 0) => ({ type: 'array', items, minItems });
const needs = (...required) => ({ required });
const when = (field, condition, then) => ({ if: { properties: { [field]: condition }, required: [field] }, then });
const withRules = (schema, ...allOf) => ({ ...schema, allOf });
const literal = value => ({ const: value });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) });
const number = { type: 'number' };
const bool = { type: 'boolean' };
const text = { type: 'string', pattern: '\\S' };
const reserved = [...Object.getOwnPropertyNames(Object.prototype), 'prototype'];
const idPattern = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const id = { type: 'string', pattern: `^${idPattern}$`, not: enumOf(...reserved) };
const sourceSkillId = either(id, { type: 'string', pattern: `^equip:${idPattern}:${idPattern}$` });
const variable = { type: 'string', pattern: `^vars\\.${idPattern}$`, not: enumOf(...reserved.map(key => `vars.${key}`)) };
const tag = { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' };
const statusId = { ...id, format: 'tactical-status-id' };
const dynamicStatusId = either(statusId, variable);
const formula = { ...text, format: 'tactical-expr' };
const expr = ref('expr');
const numericExpr = either(number, formula);
const booleanExpr = either(bool, formula);
const entityId = either(id, variable);
export const MAX_SLOT_QUOTA_PER_TURN = 4;
export const MAX_EXTRA_TURNS_PER_UNIT_ROUND = 2;
export const MAX_EXTRA_TURNS_PER_ROUND = 6;

export const EVENT_SCALAR_KEYS = Object.freeze([
  'actionType', 'actorId', 'absorbed', 'advantageDelta', 'attackerId', 'authorityRank', 'backstab', 'baseDC', 'stat',
  'bonusDelta', 'backX', 'backY', 'cancel', 'canceled', 'chainDepth', 'change', 'checkKind', 'commitKind', 'consumeCostOnCancel',
  'costScale', 'critical', 'damageScale', 'damageType', 'dc', 'dcDelta', 'deadId', 'dealt', 'defenderId', 'delta', 'overkill',
  'direct', 'distance', 'finalAmount', 'finalDC', 'flank', 'forceOutcome', 'fromX', 'fromY', 'healing', 'hit', 'isSingle', 'isArea', 'isRanged', 'moveKind', 'steps', 'shared', 'sharedFromId',
  'automatic', 'followup', 'hostile', 'ignoreDodge', 'ignoreLOS', 'immunityOwnerId', 'initiativeBonus', 'instantDeath', 'intent', 'killed', 'killedId',
  'killerId', 'kind', 'melee', 'minRating', 'naturalRoll', 'opportunityAttack', 'other', 'passed', 'pool', 'poolId',
  'power', 'preRolled', 'preserveLife', 'preventDeath', 'rating', 'ratingDelta', 'ratingMultiplier', 'rawAmount', 'rawNatural',
  'reason', 'redirectTarget', 'replaceNaturalRoll', 'replaceTarget', 'round', 'saved', 'skillId', 'sourceId',
  'sourceRuleId', 'sourceSkillId', 'sourceTier', 'statusId', 'shareTo', 'shareRatio', 'targetId', 'toX', 'toY', 'triggered', 'turns', 'type',
  'unitId', 'weaponId', 'infiniteAmmo', 'weaponTemplateId', 'instanceId', 'eventRef',
  'apCost', 'hpCost', 'mpCost', 'spCost', 'slot', 'poolCost', 'poolCostId', 'itemId', 'centerX', 'centerY',
  'category', 'tier', 'roll', 'total', 'previous', 'extraTurn', 'soloTurn',
  'hasHeal', 'hasDamage', 'redirected', 'nHit', 'casualties',
  'shieldAbsorbed', 'shieldBroken', 'requestedSteps', 'movedSteps', 'blockedSteps', 'collisionKind', 'collidedUnitId',
  'noReaction', 'unattributed',
]);
import { BUILTIN_DAMAGE_TYPES } from './elements.js';

export const damageTypes = BUILTIN_DAMAGE_TYPES;
const damageType = { type: 'string', pattern: `^${idPattern}$`, format: 'tactical-damage-type' };
const attribute = enumOf('str', 'agi', 'con', 'int', 'spi');
const slot = enumOf('attack', 'action', 'move', 'cast', 'reaction', 'fly', 'teleport');
const point2 = object({ x: number, y: number }, ['x', 'y']);
const point = object({ x: number, y: number, z: number }, ['x', 'y']);
const scopes = ['self', 'source', 'target', 'attacker', 'collidedUnit'];
const pointRef = either(object({ x: numericExpr, y: numericExpr, z: numericExpr }, ['x', 'y']), enumOf(...scopes, 'center'), variable);
const redirectRef = either(entityId, formula);
const selector = ref('selector');
const target = ref('targetRef');
const program = ref('program');
const chooseOptions = list(object({ id, label: text }, ['id', 'label']), 1);
const mapOf = (key, value) => ({ type: 'object', propertyNames: key, additionalProperties: value });

const eventPatchFields = {
  before_action: { cancel: booleanExpr, consumeCostOnCancel: booleanExpr, costScale: numericExpr, origin: pointRef, ignoreLOS: booleanExpr },
  before_target: { cancel: booleanExpr, redirectTarget: redirectRef, replaceTarget: object({ from: redirectRef, to: redirectRef }, ['from', 'to']), damageScale: numericExpr },
  before_check: { dcDelta: numericExpr, bonusDelta: numericExpr, advantageDelta: numericExpr, ignoreDodge: booleanExpr, ratingDelta: numericExpr, minRating: text, forceOutcome: enumOf('pass', 'fail', 'hit', 'miss', 'crit') },
  after_natural_roll: { replaceNaturalRoll: numericExpr },
  before_commit: { cancel: booleanExpr, finalAmount: numericExpr, preserveLife: booleanExpr, damageType, shareTo: redirectRef, shareRatio: numericExpr, redirectTarget: redirectRef, convertToHealRatio: either({ ...number, minimum: 0, maximum: 2 }, formula) },
  before_status: { cancel: booleanExpr, redirectTarget: redirectRef },
  on_lethal_p2: { preventDeath: booleanExpr },
};
export const vmHooks = Object.freeze([
  'active', 'before_action', 'before_target', 'before_check', 'after_natural_roll', 'after_check', 'before_commit', 'before_status',
  'on_lethal_p1', 'on_lethal_p2', 'after_action', 'after_move', 'after_hit', 'after_damage', 'after_heal', 'after_resource',
  'after_status_applied', 'after_status_removed', 'on_status_immunized', 'on_summon_evict',
  'on_death', 'on_ally_death', 'on_kill', 'turn_start', 'turn_end', 'round_start', 'round_end',
]);
const hook = enumOf(...vmHooks);
const patchSchemas = Object.fromEntries(Object.entries(eventPatchFields).map(([name, fields]) => [
  name, { ...object(fields), minProperties: 1 },
]));

export const opNotes = Object.freeze({
  let: 'name 写裸名称（如 bonus），帧内读取写 vars.bonus。默认写当前帧，scope:owner 写入当前规则载体（装备读 item.vars.<名>、技能读 skill.vars.<名>、状态读 status.vars.<名>、区域读 zone.vars.<名>、仅单位自身规则读 self.vars.<名>）。',
  if: '按 cond 选择 then 或 else 指令序列。未提供 else 时为假即跳过。',
  for_each: '对 Selector 的结果快照逐项执行 body。bind 写裸名称，如 victim；body 内通过 vars.victim 选实体、vars.victim.hp 读字段。省略 bind 时，遍历单位的子帧 target 是当前单位。',
  check: 'chance 必填 dc（d100 不高于阈值即通过）。走统一检定和随机数管线，按结果进入 onPass 或 onFail；out 写裸名称；后续通过 vars.<名称> 读取。rawNatural:true 使用原始自然骰，忽略 after_natural_roll 的骰面替换。',
  ask: '向 chooser 请求选择，玩家可挂起结算，AI 或预览按 aiPolicy 自动选择：first 保留候选顺序，数值 max/min 取端点；进攻格/安全格分别靠近/远离最近存活敌人；highest_threat 优先存活敌人，同类按最高进攻属性排序；多选取排序前 maxSelect 个。选格和选实体用 select，选项用 options，数值用 min/max。entity 的 maxSelect 开启多选，将 ID 数组写入 out，for_each 以 {from:"vars.<名称>"} 遍历。out 写裸名称，单选实体可用 vars.<名称> 作目标。',
  damage: '走完整伤害和致死管线（instantDeath:true 绕过护甲与减伤直接扣光目标生命并正常结算击杀），out 记录实际扣血量，写裸名称、读 vars.<名称>。裸扣资源使用 resource。',
  heal: '直接治疗存活或仍在 on_lethal_p1/p2 结算中的单位（已落盘恢复生命，勿再叠加 resource 改 hp），经过治疗倍率与落盘拦截。恢复其他池使用 resource。',
  resource: `直接改资源池并经过落盘拦截。pool 与 otherPool 支持池 ID 或 vars.<名称>，pool 也可用引用数组；数值表达式用 resource(self, vars.<名称>) 读取动态余额。内置池 hp/mp/sp 或伪池 attack/action/move/reaction：attack/action 为本回合未用槽位，add 先退还已用槽，溢出时扩容并同步增加 AP，每类最多 ${MAX_SLOT_QUOTA_PER_TURN} 槽，set 不扩容，move 为本回合剩余移动格（与实际移动共享预算，turn_start 用 add 可追加），reaction 与借机攻击、援护共用 0/1 反应预算。伪池用 add/sub/set；sub 配 requireFull:true 时，余额不足则不扣减并中止调用帧后续指令。add_max/sub_max/set_max 改 HP/MP/SP 上限并同步镜像，minRemain 可限制最低上限；swap 使用单个 pool 和 otherPool。`,
  link_pool: '用 units 选择单位，将指定的 HP/MP/SP 池合并共享或拆回独立池。',
  apply_status: '施加已注册的状态模板，vars 求值后存入状态。ignoreImmunity:true 明确激活免疫穿透，并按载体位格、角色层级、同层 contest 裁定；否则 before_status 免疫始终生效。',
  remove_status: '在目标持有的状态中用 where 筛选可移除项。durationType:"persistent" 常驻状态与 undispellable 状态均受保护，移除或消耗它们（含自身消耗常驻计数层数）必须显式填 force:true（自身移除自身常驻状态填 force:true 直接成功，对他人生效按来源位格裁定）；outCount 写裸名称。',
  mutate_event: '仅在有可写字段的拦截钩子改写当前事件。patch 的键必须属于当前 Rule.hook。before_commit 可用 shareTo（单位 ID 或公式）与 shareRatio（0 到 1）分担原始伤害；派生伤害保留攻击者并标记 event.shared，不再次分担。',
  move: '统一移动、瞬移、推拉与高度变化。push/pull 逐格判碰撞，altitude 可用 deltaZ 或 land。distance 默认用格；原词条 [位移: X] 用 distance:X、distanceUnit:"position"，按施放载体换算。teleport 声明 distance 时也校验位移上限。ignoreLocks:true 允许 step/teleport 牵引受移动或瞬移锁限制的单位，仍校验落点。',
  spawn: '按 entityKind 提供对应的 spec；at 指定落点。单位 templateId 可配 spawnPanel 覆写，copyOf 与二者互斥。group 在 summoner（默认 self）名下跨技能共享；stackPolicy 可为 replace（默认）、fifo 或 cap，maxActive 限制存活数量。remainingTurns 默认按大轮递减，durationUnit:"anchor_turns" 改按 durationAnchor（默认 turnAnchor 或召唤者）回合末递减。turnMode 可用 independent、linked_group、linked_each 或 none；turnAnchor 默认召唤者。',
  despawn: '用 select 清除指定的 zone、cover、terrain 或 unit；unit 通常配 where: "candidate.summoned == true" 只移除召唤物，不触发死亡/亡语。筛选敌方区域时用 candidate.team != null && candidate.team != self.team；terrain 只清除 VM 生成的地形层。',
  revive: '只对未被 blockRevive 禁止的阵亡单位生效；hpPercent/mpPercent/spPercent 以 1 为满额。',
  perform: '压入独立子动作；skill 用技能 ID 或 vars.<名称>，replay 用 tapeRecord 引用磁带记录。overrides.origin 可改生效原点；跨距离或阻隔需显式设置 ignoreRange 或 ignoreLOS。',
  grant_turn: `为目标排入额外独立回合，默认 after_current，round_end 在本轮常规回合结束后执行。solo:true 仅本人行动。默认禁止自身额外回合再授予自身，allowChain:true 可放开，每轮仍限每人 ${MAX_EXTRA_TURNS_PER_UNIT_ROUND} 次、全场 ${MAX_EXTRA_TURNS_PER_ROUND} 次。本回合加槽用 resource，立即执行子动作用 perform。`,
});
function opcode(op, properties, required, ...conditions) {
  if (!Object.hasOwn(opNotes, op) || !opNotes[op].trim()) throw new Error(`VM 指令 ${op} 缺少用法说明`);
  const schema = { ...object({ op: literal(op), enabled: { ...bool, default: true }, label: text, ...properties }, ['op', ...required]), description: opNotes[op] };
  return conditions.length ? withRules(schema, ...conditions) : schema;
}

const intentEnum = enumOf('normal', 'function', 'core', 'kill', 'concept');
const controlPolicy = { ...object({ intentLock: intentEnum, allowFriendlyTarget: bool, moraleLock: literal('steady'),
  mindControl: enumOf('berserk', 'charm'), forbidTargetSource: bool, suppressEquipment: bool, suppressPassives: bool }), minProperties: 1 };
export const statNames = Object.freeze([...attribute.enum, 'movement', 'incomingDistanceOffset', 'armor', 'armorPierce', 'armorPiercePercent', 'damageMult', 'finalDamageMult',
  'incomingDamageMult', 'damageFlat', 'damageReduction', 'damageReductionFlat', 'dr', 'healingMult', 'incomingHealMult', 'costMult', 'costFlat',
  'checkBonus', 'dcBonus', 'resistBonus', 'dodge', 'advantage', 'initiativeFlat', 'critDamageBonus', 'critThresholdFlat', 'apMax', 'incomingAccuracy', 'intentBonus', 'intentDifficulty', 'shatter', 'power', 'hits', 'attackDistanceOffset']);
const stat = enumOf(...statNames);
export const skillShapes = Object.freeze(['single', 'circle', 'ring', 'fan', 'cone', 'line']);
export const selectorAreaShapes = Object.freeze([...skillShapes, 'rect']);
export const zoneAreaShapes = Object.freeze(['single', 'circle', 'ring', 'rect', 'cells', 'board']);
export const skillTargets = Object.freeze(['enemy', 'ally', 'self', 'any', 'corpse', 'cell']);
export const lockSlots = Object.freeze(['attack', 'action', 'move', 'cast', 'reaction', 'fly', 'teleport']);
export const carrierFlags = Object.freeze(['undispellable', 'concept_immune']);
export const statModFlags = Object.freeze(['preserveLife', 'blockRevive', 'blockResourceRestore', 'untargetableSingle', 'harmless', 'guaranteed_hit', 'guaranteed_crit', 'guaranteed_miss', 'hidden', 'intercept', 'taunted', 'infiniteAmmo', 'trueSight']);
export const stackModes = Object.freeze(['refresh', 'stack', 'replace', 'extend']);
export const durationTypes = Object.freeze(['battle_turns', 'until_removed', 'persistent']);
const ratioStats = enumOf('damageReduction', 'dr', 'armorPiercePercent', 'shatter');
export const flatOnlyStats = Object.freeze(['incomingDistanceOffset', 'armorPierce', 'damageFlat', 'damageReductionFlat', 'costFlat',
  'dcBonus', 'resistBonus', 'advantage', 'dodge', 'checkBonus', 'initiativeFlat', 'critDamageBonus', 'critThresholdFlat', 'incomingAccuracy', 'intentBonus', 'intentDifficulty', 'hits', 'attackDistanceOffset']);
const multiplierStats = enumOf('incomingDamageMult', 'damageMult', 'finalDamageMult', 'healingMult', 'incomingHealMult', 'costMult');
const ratioFlat = either({ ...number, minimum: -1, maximum: 1 }, formula);
const statMod = withRules(object({
  stat, flat: numericExpr, mult: numericExpr, additivePercent: numericExpr, independent: bool, damageType, checkKind: { ...text, not: literal('dodge') }, statusId: id,
  locks: list(slot, 1), flags: list(enumOf(...statModFlags), 1),
  controlPolicy, when: booleanExpr, pool: id, forbidAction: literal(true), forbidReason: { ...text, minLength: 1, maxLength: 120 },
  costRedirect: object({ from: id, to: id, ratio: { type: 'number', exclusiveMinimum: 0, maximum: 100 } }, ['from', 'to']),
}), either(needs('stat'), needs('locks'), needs('flags'), needs('controlPolicy'), needs('forbidAction'), needs('costRedirect')),
when('forbidReason', {}, needs('forbidAction')),
when('flat', {}, needs('stat')), when('mult', {}, needs('stat')), when('additivePercent', {}, needs('stat')),
when('independent', {}, withRules(needs('stat'), { properties: { stat: enumOf('checkBonus', 'dodge', 'initiativeFlat', 'critThresholdFlat') } })),
when('stat', ratioStats, { properties: { flat: ratioFlat }, not: needs('additivePercent') }),
when('stat', multiplierStats, { not: needs('flat') }),
when('stat', enumOf(...flatOnlyStats), { not: { anyOf: [needs('mult'), needs('additivePercent')] } }));
const overrides = object({ free: bool, ignoreSlots: bool, ignoreRange: bool, ignoreLOS: bool, intent: intentEnum, scale: numericExpr, origin: pointRef });
const expireRule = object({ hook, filter: booleanExpr }, ['hook']);
export const vmExpiry = either(expireRule, list(expireRule, 1));
const spawnRadius = either({ type: 'number', minimum: 0 }, formula);
const area = object({
  shape: enumOf('single', 'circle', 'ring', 'fan', 'cone', 'line', 'rect'),
  origin: pointRef, center: pointRef,
  radius: spawnRadius, innerRadius: spawnRadius,
  width: spawnRadius, angle: { type: 'number', minimum: 0 },
}, ['shape']);
const spawnTier = either(integer(1, 7), formula);
const spawnTurns = either(integer(1, 100), formula);
const spawnArea = { ...area, properties: { ...area.properties, radius: spawnRadius } };
const zoneZ = integer(-4, 20);
const zoneArea = withRules(object({
  shape: enumOf('single', 'circle', 'ring', 'rect', 'cells', 'board'), anchorUnitId: entityId, origin: pointRef, center: pointRef,
  radius: spawnRadius, innerRadius: spawnRadius, z1: zoneZ, z2: zoneZ,
  rect: object({ x1: number, y1: number, x2: number, y2: number }, ['x1', 'y1', 'x2', 'y2']), cells: list(point2, 1),
}, ['shape']), when('shape', enumOf('circle', 'ring'), needs('radius')),
when('shape', literal('rect'), needs('rect')), when('shape', literal('cells'), needs('cells')));
const scalarOrExpr = either(number, bool, { type: 'string', maxLength: 1024 });
const poolDefinition = object({ name: text, cap: numericExpr, initial: numericExpr }, ['cap']);
const unitPools = mapOf(id, poolDefinition);
const ascensionTier = enumOf('faint_element', 'full_element', 'faint_authority', 'full_authority', 'faint_law', 'full_law', 'divine_seat', 'divine_kingdom');
const baseCarrier = { name: text, tags: list(tag), tier: integer(1, 7), ascensionTier, vars: mapOf(id, scalarOrExpr), flags: list(enumOf('undispellable', 'concept_immune'), 1), mods: list(ref('statMod')), rules: list(ref('rule')), shareRulesTo: ref('pureSelector'), sourceScoped: bool };
const carrier = { ...baseCarrier, unitPools };
export const carrierFields = Object.freeze(Object.keys(carrier).filter(key => key !== 'name'));
export const statusPatchFields = Object.freeze(['remainingTurns', 'durationType', 'stackMode', 'stacks', 'expireOn', 'grantedAction', ...carrierFields]);
export const validCarrierScalar = value => Number.isFinite(value) || typeof value === 'boolean' || (typeof value === 'string' && value.length <= scalarOrExpr.anyOf[2].maxLength);
const lifecycleFlags = { bindToSource: bool, concentration: bool };
const summonDuration = enumOf('rounds', 'anchor_turns');
const spawnPanelFields = {
  attribute, tier: spawnTier,
  stats: object(Object.fromEntries(attribute.enum.map(name => [name, either(integer(0, 20), formula)])), attribute.enum),
  maxHp: numericExpr, maxMp: numericExpr, maxSp: numericExpr, armor: numericExpr, size: integer(1, 5),
  bodyLengthM: { type: 'number', minimum: 0.01, maximum: 1e9 }, mc: integer(1, 64), move: numericExpr,
  skills: { ...list(id), maxItems: 32, uniqueItems: true }, gear: { ...list(id), maxItems: 12 },
  mainHand: id, offHand: id, shield: id,
  construct: bool, invulnerable: bool, noCellCost: bool, unattributedDamage: bool, removeOnOwnerHardControl: bool,
};
export const summonTemplatePanelFields = Object.freeze(Object.keys(spawnPanelFields));
const spawnSpecs = {
  unit: withRules(object({
    ...carrier, ...lifecycleFlags, tier: spawnTier, templateId: id, copyOf: target, count: either(integer(1, 10), formula), clusterCount: either(integer(2, 1000), formula), remainingTurns: spawnTurns,
    group: id, stackPolicy: enumOf('replace', 'fifo', 'cap'), maxActive: either(integer(1, 50), formula), summoner: target,
    durationUnit: summonDuration, durationAnchor: target, spawnPanel: object(spawnPanelFields),
    turnMode: enumOf('independent', 'linked_group', 'linked_each', 'none'), turnAnchor: target,
    construct: bool, invulnerable: bool, noCellCost: bool, unattributedDamage: bool, removeOnOwnerHardControl: bool,
  }), when('copyOf', {}, { not: either(needs('templateId'), needs('spawnPanel')) })),
  zone: withRules(object({ ...baseCarrier, ...lifecycleFlags, tier: spawnTier, templateId: id, area: zoneArea, follow: bool,
    remainingTurns: spawnTurns, persistent: bool, layer: enumOf(...ZONE_LAYERS), medium: enumOf(...ZONE_MEDIA), blocksLOS: bool,
    moveCost: integer(1, 4) }, ['area']),
  when('medium', enumOf(...SURFACE_MEDIA), { ...needs('layer'), properties: { layer: literal('surface') } }),
  when('medium', enumOf(...CLOUD_MEDIA), { ...needs('layer'), properties: { layer: literal('cloud') } })),
  terrain: withRules(object({ kind: enumOf('floor', 'wall', 'slope'), height: number, mode: enumOf('set', 'raise', 'lower'), area: spawnArea, remainingTurns: spawnTurns, persistent: bool }), either(needs('kind'), needs('height')), when('mode', {}, needs('height'))),
  cover: object({ name: text, hp: integer(1), cover: integer(0, 12), material: text, area: spawnArea, remainingTurns: spawnTurns, persistent: bool }),
  item: object({ templateId: id, count: either(integer(1), formula) }, ['templateId']),
};

export const askPolicies = Object.freeze({
  number: Object.freeze(['min', 'max', 'first']),
  cell: Object.freeze(['best_offensive_cell', 'safest_cell', 'first']),
  entity: Object.freeze(['highest_threat', 'first']),
  option: Object.freeze(['first']),
});
const opcodeSchemas = [
  opcode('let', { name: id, value: either(expr, enumOf(...scopes), variable), scope: enumOf('frame', 'owner') }, ['name', 'value']),
  opcode('if', { cond: booleanExpr, then: program, else: program }, ['cond', 'then']),
  opcode('for_each', { select: selector, bind: id, body: program }, ['select', 'body']),
  opcode('check', { kind: enumOf('save', 'contest', 'd20', 'chance', 'attack'), stat: either(attribute, list(attribute, 1)), defenderStat: attribute,
    dc: numericExpr, mode: enumOf('all', 'any'), statusId: dynamicStatusId, rawNatural: bool, tags: list(tag), onPass: program, onFail: program, out: id }, ['kind'], when('kind', literal('chance'), needs('dc'))),
  opcode('ask', { chooser: target, kind: enumOf('cell', 'entity', 'option', 'number'), prompt: text, out: id,
    aiPolicy: enumOf('max', 'min', 'best_offensive_cell', 'safest_cell', 'highest_threat', 'first'), select: selector,
    options: chooseOptions, min: numericExpr, max: numericExpr, maxSelect: integer(1, 200) }, ['chooser', 'kind', 'prompt', 'out', 'aiPolicy'],
  when('maxSelect', {}, { properties: { kind: literal('entity') } }),
  ...Object.entries(askPolicies).map(([kind, policies]) => when('kind', literal(kind), { properties: { aiPolicy: enumOf(...policies) } })),
  when('kind', enumOf('cell', 'entity'), withRules(needs('select'), { not: either(needs('options'), needs('min'), needs('max')) })),
  when('kind', literal('option'), withRules(needs('options'), { not: either(needs('select'), needs('min'), needs('max')) })),
  when('kind', literal('number'), withRules(needs('min', 'max'), { not: either(needs('options'), needs('select')) }))),
  opcode('damage', { target, amount: numericExpr, damageType, ignoreArmor: bool, lethal: bool, instantDeath: bool, direct: bool, noReaction: bool, out: id }, ['target', 'amount', 'damageType']),
  opcode('heal', { target, amount: numericExpr, out: id }, ['target', 'amount']),
  opcode('resource', { target, pool: either(entityId, list(entityId, 1)), mode: enumOf('add', 'sub', 'set', 'swap', 'add_max', 'sub_max', 'set_max'), amount: numericExpr, otherPool: entityId,
    local: bool, minRemain: numericExpr, requireFull: bool, out: id }, ['target', 'pool', 'mode'],
  when('mode', literal('swap'), withRules({ ...needs('otherPool'), properties: { pool: entityId } }, { not: needs('amount') })),
  when('mode', enumOf('add', 'sub', 'set', 'add_max', 'sub_max', 'set_max'), { ...needs('amount'), not: needs('otherPool') })),
  opcode('link_pool', { units: selector, pools: list(enumOf('hp', 'mp', 'sp'), 1), mode: enumOf('link', 'unlink') }, ['units', 'pools', 'mode']),
  opcode('apply_status', { target, statusId: dynamicStatusId, ignoreImmunity: bool, originClass: enumOf('physical','magic','mental','environment','mechanism','other'), sourceScoped: bool, turns: numericExpr, stacks: numericExpr, stackMode: enumOf('refresh', 'stack', 'replace', 'extend'),
    extendTurns: numericExpr, vars: carrier.vars, expireOn: ref('expiry'), ...lifecycleFlags }, ['target', 'statusId']),
  opcode('remove_status', { target, where: booleanExpr, stacks: numericExpr, force: bool, reason: enumOf('dispelled', 'cleansed', 'expired'), outCount: id }, ['target', 'where']),
  opcode('mutate_event', { patch: either(...Object.keys(patchSchemas).map(name => ref(`patch_${name}`))) }, ['patch']),
  opcode('move', { target, mode: enumOf('teleport', 'step', 'approach', 'push', 'pull', 'altitude'),
    to: pointRef, distance: numericExpr, distanceUnit: enumOf('cell', 'position'), deltaZ: numericExpr, land: bool, ignoreLocks: bool, collisionDamage: numericExpr, onCollide: program }, ['target', 'mode'],
  when('mode', literal('approach'), needs('to', 'distance')),
  when('mode', literal('altitude'), { not: either(needs('to'), needs('distance')) }),
  when('mode', enumOf('teleport', 'step', 'approach', 'altitude'), { not: either(needs('collisionDamage'), needs('onCollide')) })),
  opcode('spawn', { entityKind: enumOf(...Object.keys(spawnSpecs)), spec: { type: 'object' }, at: pointRef, out: id }, ['entityKind', 'spec'],
  ...Object.keys(spawnSpecs).map(kind => when('entityKind', literal(kind), { properties: { spec: ref(`spawn_${kind}`) } }))),
  opcode('despawn', { entityKind: enumOf('zone', 'cover', 'terrain', 'unit'), select: selector }, ['entityKind', 'select']),
  opcode('revive', { target, hpPercent: numericExpr, mpPercent: numericExpr, spPercent: numericExpr, hpFlat: numericExpr }, ['target']),
  opcode('perform', { actor: target, actionKind: enumOf('skill', 'attack', 'replay'), skillId: entityId, tapeRecord: variable, target, overrides }, ['actor', 'actionKind'],
  when('actionKind', literal('skill'), { ...needs('skillId'), not: needs('tapeRecord') }),
  when('actionKind', literal('replay'), { ...needs('tapeRecord'), not: needs('skillId') }),
  when('actionKind', literal('attack'), { not: either(needs('skillId'), needs('tapeRecord')) })),
  opcode('grant_turn', { target, timing: { ...enumOf('after_current', 'round_end'), default: 'after_current' },
    solo: { ...bool, default: false }, allowChain: { ...bool, default: false } }, ['target']),
];
export const vmOpcodes = Object.freeze(opcodeSchemas.map(schema => schema.properties.op.const));

// Walk only instruction branches. Rules declared on spawned entities start their own hook context.
const instructionBranches = ['then', 'else', 'body', 'onPass', 'onFail', 'onCollide'];
const guardedHooks = [...Object.keys(patchSchemas), 'readOnly'];
const hookGuard = name => ref(`opcodeGuard_${name}`);
const guardedProgram = name => list(hookGuard(name));
const selectorSpec = picks => withRules(object({
  from: either(enumOf(...scopes, 'action_targets', 'units', 'statuses', 'zones', 'covers', 'terrain', 'cells', 'tape'), variable),
  options: list(id, 1), of: either(enumOf(...scopes), variable), area, where: booleanExpr,
  pick: variants(literal('all'), ...picks.map(key => object({ [key]: integer(1) }, [key]))),
}), either(needs('from'), needs('options')), when('of', {}, { properties: { from: literal('statuses') } }));
const defs = {
  expr: either(number, bool, formula),
  tag,
  selector: selectorSpec(['first', 'random', 'nearest']),
  pureSelector: selectorSpec(['first', 'nearest']),

  targetRef: either(enumOf(...scopes), variable, selector),
  expireRule,
  expiry: either(ref('expireRule'), list(ref('expireRule'), 1)),
  statMod,
  controlPolicy,
  ...Object.fromEntries(Object.entries(patchSchemas).map(([name, schema]) => [`patch_${name}`, schema])),
  ...Object.fromEntries(Object.entries(spawnSpecs).map(([name, schema]) => [`spawn_${name}`, schema])),
  ...Object.fromEntries(guardedHooks.map(name => {
    const properties = Object.fromEntries(instructionBranches.map(branch => [branch, guardedProgram(name)]));
    return [`opcodeGuard_${name}`, name === 'readOnly'
      ? { properties, not: needs('patch') }
      : { properties: { ...properties, patch: ref(`patch_${name}`) } }];
  })),
  opcode: variants(...opcodeSchemas),
  program: list(ref('opcode')),
  rule: withRules(object({ id, hook, program, label: text, enabled: { ...bool, default: true },
    priority: { type: 'integer' }, dedupeKey: text, usesPerBattle: integer(1), usesPerTurn: integer(1), usesPerRound: integer(1),
    cooldownTurns: integer(1, 100), listenScope: enumOf('participants', 'board'), filter: booleanExpr }, ['id', 'hook', 'program']),
  ...Object.keys(patchSchemas).map(name => when('hook', literal(name), { properties: { program: guardedProgram(name) } })),
  when('hook', { not: enumOf(...Object.keys(patchSchemas)) }, { properties: { program: guardedProgram('readOnly') } })),
};

const root = (title, name) => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', title, ...ref(name), $defs: defs });
export const vmSchema = root('Fated Tactical VM Rule', 'rule');
export const vmOpcodeSchema = root('Fated Tactical VM Opcode', 'opcode');
export const vmProgramSchema = root('Fated Tactical VM Program', 'program');
export const vmSelectorSchema = root('Fated Tactical VM Selector', 'selector');
export const vmStatModSchema = root('Fated Tactical VM StatMod', 'statMod');

// Interpret the same definitions in the runtime. External validators can register the two custom formats.
function matches(value, schema, context, depth = 0) {
  if (depth > 512) return false;
  const next = (item, rule) => matches(item, rule, context, depth + 1);
  if (schema.$ref && !next(value, defs[schema.$ref.split('/').at(-1)])) return false;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.not && next(value, schema.not)) return false;
  if (schema.anyOf && !schema.anyOf.some(rule => next(value, rule))) return false;
  if (schema.oneOf && schema.oneOf.filter(rule => next(value, rule)).length !== 1) return false;
  if (schema.allOf && !schema.allOf.every(rule => next(value, rule))) return false;
  if (schema.if && next(value, schema.if) && !next(value, schema.then)) return false;
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'number' || schema.type === 'integer') {
    return Number.isFinite(value) && (schema.type !== 'integer' || Number.isInteger(value))
      && (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum)
      && (schema.exclusiveMinimum === undefined || value > schema.exclusiveMinimum);
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string' || (schema.minLength !== undefined && value.length < schema.minLength)
      || (schema.maxLength !== undefined && value.length > schema.maxLength)
      || (schema.pattern && !new RegExp(schema.pattern, 'u').test(value))) return false;
    if (schema.format === 'tactical-expr') return validExpr(value);
    if (schema.format === 'tactical-status-id') return Object.hasOwn(context.statusTemplates ?? {}, value)
      || (context.declaredStatusTemplatesOnly ? value === 'suppressed' : Object.hasOwn(STATUSES, value) || Object.hasOwn(PHYSICAL_STATUSES, value) || Object.hasOwn(TACTICAL_STATUSES, value));
    if (schema.format === 'tactical-damage-type') return damageTypes.includes(value) || Object.hasOwn(context.customElements ?? {}, value);
    return true;
  }
  if (schema.type === 'array') {
    return Array.isArray(value) && value.length >= schema.minItems && Array.from(value).every(item => next(item, schema.items));
  }
  const plainObject = value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
  if (schema.type === 'object' && !plainObject) return false;
  if (plainObject) {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    const entries = Object.entries(value);
    if (entries.length < (schema.minProperties ?? 0)) return false;
    return entries.every(([key, item]) => {
      if (schema.propertyNames && !next(key, schema.propertyNames)) return false;
      if (Object.hasOwn(schema.properties ?? {}, key)) return next(item, schema.properties[key]);
      if (schema.additionalProperties === false) return false;
      return !schema.additionalProperties || next(item, schema.additionalProperties);
    });
  }
  return true;
}

function exprCheck(value, options = {}) {
  if (typeof value === 'string') {
    const compiled = compileExpr(value);
    if (compiled && [...compiled.dependencies].some(path => path.startsWith('event.')
      && !EVENT_SCALAR_KEYS.includes(path.slice('event.'.length))
      && !(options.extraEventKeys ?? []).includes(path.slice('event.'.length)))) return false;
    return true;
  }
  if (Array.isArray(value)) return value.every(item => exprCheck(item, options));
  if (value && typeof value === 'object') return Object.values(value).every(item => exprCheck(item, options));
  return true;
}
const valid = (value, name, options) => Boolean(matches(value, defs[name], options) && exprCheck(value, options));
const validHook = (value, options, guard) => options.hook === undefined || (vmHooks.includes(options.hook)
  && matches(value, guard(Object.hasOwn(patchSchemas, options.hook) ? options.hook : 'readOnly'), options));
export const validVmOpcode = (value, options = {}) => valid(value, 'opcode', options) && validHook(value, options, hookGuard);
export const validVmProgram = (value, options = {}) => valid(value, 'program', options) && validHook(value, options, guardedProgram);
export const validVmRule = (value, options = {}) => valid(value, 'rule', options);

export function vmRuleError(rule, options = {}) {
  if (validVmRule(rule, options)) return undefined;
  const unknownEvent = typeof rule === 'object' && rule ? [...JSON.stringify(rule).matchAll(/\bevent\.([A-Za-z_][A-Za-z0-9_]*)/g)]
    .find(([, key]) => !EVENT_SCALAR_KEYS.includes(key) && !(options.extraEventKeys ?? []).includes(key)) : null;
  if (unknownEvent) return `未知事件字段 event.${unknownEvent[1]}`;
  const settings = { ...options, hook: rule?.hook };
  function invalidInstruction(program, path, depth = 0) {
    if (!Array.isArray(program) || depth > 64) return path;
    for (const [index, instruction] of program.entries()) {
      if (validVmOpcode(instruction, settings)) continue;
      const at = `${path}/${index}`;
      const schema = opcodeSchemas.find(schema => schema.properties.op.const === instruction?.op);
      if (!schema) return `${at}/op`;
      for (const field of schema.required) if (!Object.hasOwn(instruction, field)) return `${at}/${field}`;
      for (const [field, value] of Object.entries(instruction)) {
        if (instructionBranches.includes(field) && Object.hasOwn(schema.properties, field)) {
          if (!validVmProgram(value, settings)) return invalidInstruction(value, `${at}/${field}`, depth + 1);
        } else if (!Object.hasOwn(schema.properties, field) || !matches(value, schema.properties[field], options)) {
          return `${at}/${field}${field === 'statusId' && matches(value, id, options) ? `（状态 ${value} 未注册）` : ''}`;
        }
      }
      if (instruction.op === 'mutate_event') return `${at}/patch（当前 hook 不允许此改写）`;
      return `${at}（${instruction.op} 字段组合无效）`;
    }
    return path;
  }
  const schema = defs.rule;
  for (const field of schema.required) if (!rule || !Object.hasOwn(rule, field)) return field;
  for (const [field, value] of Object.entries(rule)) {
    if (field === 'program') continue;
    if (!Object.hasOwn(schema.properties, field) || !matches(value, schema.properties[field], options)) return field;
  }
  return invalidInstruction(rule.program, 'program');
}
export const validVmExpiry = (value, options = {}) => valid(value, 'expiry', options);
export const validVmPureSelector = (value, options = {}) => valid(value, 'pureSelector', options);
export const validVmSelector = (value, options = {}) => valid(value, 'selector', options);
export const validVmStatMod = (value, options = {}) => valid(value, 'statMod', options) &&
  (!value.costRedirect || value.costRedirect.from !== value.costRedirect.to);
export function vmStatModError(mod, options = {}) {
  if (validVmStatMod(mod, options)) return undefined;
  if (mod?.checkKind === 'dodge') return 'VM 修饰不支持 checkKind:"dodge"（引擎不存在独立闪避检定）；受击闪避加减值请直接写 {stat:"dodge", flat:...} 并省略 checkKind';
  if (mod && ratioStats.enum.includes(mod.stat) && (Object.hasOwn(mod, 'additivePercent')
    || typeof mod.flat === 'number' && !matches(mod.flat, ratioFlat, {}))) {
    return `VM 修饰 ${mod.stat} 基值为 0，不能用 additivePercent；请用 flat 填写 -1..1 的小数（如 0.3 代表 30%）或数值表达式`;
  }
  if (mod && multiplierStats.enum.includes(mod.stat) && Object.hasOwn(mod, 'flat')) {
    return `VM 修饰 ${mod.stat} 基值为 1，不能用 flat；请用 mult（如 1.3）或 additivePercent（如 0.3）`;
  }
  if (mod && flatOnlyStats.includes(mod.stat) && (Object.hasOwn(mod, 'mult') || Object.hasOwn(mod, 'additivePercent'))) {
    return `VM 修饰 ${mod.stat} 只接受 flat 加值`;
  }
  if (!mod || typeof mod !== 'object' || Array.isArray(mod)) return 'VM 修饰必须是对象';
  for (const [key, value] of Object.entries(mod)) {
    if (!Object.hasOwn(statMod.properties, key)) return `VM 修饰 ${key}：未知字段`;
    const field = statMod.properties[key];
    if (!matches(value, field, options) || !exprCheck(value, options)) {
      const choices = field.enum ?? field.items?.enum;
      return `VM 修饰 ${key}=${JSON.stringify(value)} 无效；${choices ? `可选值：${choices.join('、')}` : '请检查字段类型、结构或表达式'}`;
    }
  }
  const numeric = ['flat', 'mult', 'additivePercent'].find(key => Object.hasOwn(mod, key));
  if (numeric && !Object.hasOwn(mod, 'stat')) return `VM 修饰 ${numeric} 缺少 stat`;
  if (mod.forbidReason !== undefined && mod.forbidAction !== true) return 'forbidReason 需要配合 forbidAction: true';
  if (mod.costRedirect && mod.costRedirect.from === mod.costRedirect.to) return 'costRedirect 的 from 与 to 不能相同';
  return 'VM 修饰至少需要 stat、locks、flags、controlPolicy、forbidAction 或 costRedirect 之一';
}
export const validVmTargetRef = (value, options = {}) => valid(value, 'targetRef', options);
export const validVmTag = value => valid(value, 'tag', {});
export const validVmSourceSkillId = value => matches(value, sourceSkillId, {});

export function normalizeGrantedProgram(program) {
  if (!Array.isArray(program)) return program;
  return program.map(step => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
    let next = step;
    if (step.op === 'remove_status' && typeof step.statusId === 'string' && step.where === undefined) {
      const { statusId, ...rest } = step;
      next = {
        ...rest,
        target: rest.target ?? 'target',
        where: `status.id == '${statusId}' || status.templateId == '${statusId}'`,
        ...(rest.force === undefined && { force: true }),
      };
    }
    const copy = { ...next };
    for (const branch of instructionBranches) {
      if (Array.isArray(copy[branch])) copy[branch] = normalizeGrantedProgram(copy[branch]);
    }
    return copy;
  });
}
