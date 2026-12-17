// Expression identifiers and queries expose a bounded, read-only combat context.
import { resolveEffectiveTier, scaleRatio } from './combat_protocol.js';
import { activeTurnOwnerId, canRouteActor, currentTurnSerial, isLinkedMode } from './turn-routing.js';
import { ownDataValue } from './util.js';
import { hasCreatureType } from './creature-types.js';
import { facingArc, hasLOS } from './spatial.js';

const variables = new Map();
const families = [];
const queries = new Map();
const register = (name, description, read) => variables.set(name, { description, read });
const family = (name, pattern, description, read) => families.push({ name, pattern, description, read });
const query = (name, args, signature, description, read, acceptsMissing = false) => queries.set(name, { args, signature, description, read, acceptsMissing });
const own = ownDataValue;
const path = (record, ...keys) => keys.reduce(own, record);
const scalar = value => Number.isFinite(value) || typeof value === 'boolean' || typeof value === 'string' ? value : null;
const idPattern = '[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}';
const blockedKeys = new Set(['__proto__', 'prototype', 'constructor']);
const safeKey = key => !blockedKeys.has(key);
const callback = (context, key, ...args) => {
  const read = own(context, key);
  return typeof read === 'function' ? read(...args, context) : undefined;
};
const unitFields = {
  str: '力量', agi: '敏捷', con: '体质', int: '智力', spi: '精神', tier: '层级',
  hp: '当前生命', maxHp: '生命上限', initialMaxHp: '初始生命上限', mp: '当前法力', maxMp: '法力上限', initialMaxMp: '初始法力上限', sp: '当前体力', maxSp: '体力上限', initialMaxSp: '初始体力上限'
};
const vmUnitFields = {
  id: '实体 ID', armor: '护甲', x: '横坐标', y: '纵坐标', z: '实际高度',
  altitude: '离地高度', mc: '巨型系数', count: '集群存活数(单体1)', maxCount: '集群初始数(单体1)', unitMaxHp: '单兵生命上限',
  alive: '是否存活且在场', team: '阵营（blue/red）', summoned: '是否为召唤物',
  construct: '是否造物', invulnerable: '是否免伤', noCellCost: '不占格',
  sourceId: '召唤者或候选实体创建者 ID', summonGroup: '召唤分组键', level: '等级（缺省取层级或 1）',
  sourceSkillId: '生成该召唤物的技能 ID（无记录时为 null）',
  name: '单位名称', templateId: '模板 ID', moved: '本回合累计位移格数',
  ap: '当前剩余行动点', apMax: '本回合行动点上限（缺省 2）', reactionAvailable: '本回合反应是否可用',
  inTurn: '是否处于自己的行动回合（含可行动的随主与共享回合成员，不按剩余 AP 判断）',
  inExtraTurn: '是否为当前额外回合的宿主',
  stance: '当前架势，无架势时为 null', fled: '是否已逃离战场', moraleState: '士气状态（steady/shaken/routed）',
  facing: '当前朝向 N/S/E/W', lastMoveDir: '最近一次水平位移主方向 N/S/E/W，无记录时为 null'
};
const unitScopes = { self: '效果主体', attacker: '事件攻击者', opponent: '事件对手', target: '当前目标', source: '效果来源', candidate: '当前筛选实体' };
const entityScopes = new Set([...Object.keys(unitScopes), 'status', 'zone']);
const tagScopes = new Set([...entityScopes, 'skill', 'item', 'event']);
const statusFields = { id: '状态实例 ID', templateId: '状态模板 ID', category: '状态类别', originClass: '状态来源分类', tier: '状态层级', stacks: '状态层数', remainingTurns: '剩余回合',
  sourceId: '状态来源单位 ID', durationType: '状态持续类型' };
const tapeFields = { turnSerial: '记录所属的独立回合序号', round: '记录轮数', turn: '记录时的行动者索引', actorId: '行动者 ID', team: '行动者阵营', actionType: '行动类型', skillId: '技能 ID' };
const refTypes = new Set(['unit', 'status', 'zone', 'item']);
const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);
const frameValue = (context, id) => path(context, 'vars', id);

function frameEntity(context, id, kind) {
  const value = frameValue(context, id);
  if (value == null) return undefined;
  const resolveEntity = own(context, 'resolveEntity');
  const resolved = typeof resolveEntity === 'function' ? resolveEntity(value, kind) : undefined;
  if (isObject(resolved)) return resolved;
  const type = own(value, 'type');
  return isObject(value) && !refTypes.has(type) && type !== 'literal' ? value : undefined;
}

function unitField(context, unit, field) {
  const value = own(unit, field);
  if (field === 'stacks' && unit != null) return value ?? 0;
  if (field === 'alive') {
    const hp = own(unit, 'hp');
    return value ?? (Number.isFinite(hp) ? hp > 0 && !own(unit, 'fled') : undefined);
  }
  if (unit != null) {
    if (field === 'inTurn') {
      const state = context.state, id = own(unit, 'id');
      if (!state || !id || state.outcome) return false;
      const owner = activeTurnOwnerId(state);
      const anchor = isLinkedMode(unit) ? unit.turnAnchorId : id;
      return (id === owner || anchor === owner || Boolean(state.vm?.sharedTurn)) && canRouteActor(state, id);
    }
    if (field === 'inExtraTurn') {
      const ownerId = path(context, 'state', 'vm', 'activeExtraTurn', 'unitId');
      return ownerId != null && ownerId === own(unit, 'id');
    }
    if (field === 'count') {
      const cluster = own(unit, 'cluster');
      if (cluster) return own(cluster, 'count') ?? 0;
      const hp = own(unit, 'hp');
      return (own(unit, 'alive') ?? (Number.isFinite(hp) ? hp > 0 && !own(unit, 'fled') : false)) ? 1 : 0;
    }
    if (field === 'maxCount') return path(unit, 'cluster', 'maxCount') ?? 1;
    if (field === 'unitMaxHp') return path(unit, 'cluster', 'unitMaxHp') ?? own(unit, 'maxHp');
    if (field === 'apMax') return value ?? 2;
    if (field === 'reactionAvailable') return value !== false;
    if (field === 'fled' || field === 'construct' || field === 'invulnerable' || field === 'noCellCost') return Boolean(value);
  }
  if (field === 'level' && unit != null) return value ?? own(unit, 'tier') ?? 1;
  if ((field === 'moved' || field === 'altitude') && unit != null) return value ?? 0;
  if (field === 'facing' && Array.isArray(value)) {
    const [x, y] = value;
    return Math.abs(x) >= Math.abs(y) && x ? (x > 0 ? 'E' : 'W') : y ? (y > 0 ? 'S' : 'N') : null;
  }
  if (field === 'z' && unit != null) return callback(context, 'elevation', unit) ?? value;
  return path(unit, 'stats', field) ?? value;
}

function* records(collection) {
  for (const key of Object.keys(collection ?? {})) yield own(collection, key);
}

function statusOf(unit, id) {
  const statuses = own(unit, 'statuses');
  const direct = own(statuses, id);
  if (direct != null && !Array.isArray(statuses)) return direct;
  for (const status of records(statuses)) {
    if (own(status, 'templateId') === id || own(status, 'id') === id) return status;
  }
  return undefined;
}

function dynamicFamily(prefix, description, read) {
  family(`${prefix}.<id>`, new RegExp(`^${prefix.replaceAll('.', '\\.')}\\.(${idPattern})$`), description, read);
}

function hpRatio(unit) {
  const maxHp = own(unit, 'maxHp');
  return maxHp == null || maxHp === 0 ? 0 : numeric((a, b) => a / b, own(unit, 'hp'), maxHp);
}

const entityFamilies = {
  resource: ['资源余额，使用资源 ID，缺省为 0', (context, entity, id) => callback(context, 'resource', entity, id)
    ?? path(own(context, 'state'), 'pools', path(entity, 'pools', id), 'current') ?? path(entity, 'resources', id) ?? own(entity, id) ?? 0],
  stacks: ['状态层数，使用状态 ID；模板 ID 汇总所有实例', (_context, entity, id) => (() => {
    const exact = own(path(entity, 'statuses'), id);
    if (exact && own(exact, 'templateId') !== id) return own(exact, 'stacks') ?? 0;
    return [...records(path(entity, 'statuses'))].filter(status => own(status, 'templateId') === id || own(status, 'id') === id).reduce((sum, status) => sum + (Number(own(status, 'stacks')) || 0), 0);
  })()],
  vars: ['变量', (context, entity, id) => path(entity, 'vars', id)]
};
const allUnitFields = { ...unitFields, ...vmUnitFields };
for (const [scope, label] of Object.entries(unitScopes)) {
  for (const [field, meaning] of Object.entries(allUnitFields)) {
    register(`${scope}.${field}`, `${label}的${meaning}`, context => unitField(context, own(context, scope), field));
  }
  register(`${scope}.hpRatio`, `${label}的生命比例（0…1）`, context => hpRatio(own(context, scope)));
  for (const [field, [meaning, read]] of Object.entries(entityFamilies)) {
    dynamicFamily(`${scope}.${field}`, `${label}的${meaning}`, (context, id) => read(context, own(context, scope), id));
  }
}

dynamicFamily('item.resource', '当前装备实例的资源池余额，缺省为 0', (context, id) =>
  callback(context, 'itemResource', own(context, 'item'), id) ?? 0);

dynamicFamily('vars', '当前栈帧的局部变量，带 ID 的实体引用返回其 ID', (context, id) => {
  const value = frameValue(context, id);
  const type = own(value, 'type');
  return type === 'literal' ? own(value, 'value') : refTypes.has(type) ? own(value, 'id') : value;
});
const frameEntityFields = { ...statusFields, ...tapeFields, ...allUnitFields, hpRatio: '生命比例（0…1）' };
for (const [field, meaning] of Object.entries(frameEntityFields)) {
  family(`vars.<id>.${field}`, new RegExp(`^vars\\.(${idPattern})\\.${field}$`), `局部实体的${meaning}`, (context, id) => {
    const entity = frameEntity(context, id);
    if (entity == null) return undefined;
    if (field === 'hpRatio') return hpRatio(entity);
    return Object.hasOwn(allUnitFields, field) ? unitField(context, entity, field) : own(entity, field);
  });
}
for (const [field, [meaning, read]] of Object.entries(entityFamilies)) {
  family(`vars.<id>.${field}.<id>`, new RegExp(`^vars\\.(${idPattern})\\.${field}\\.(${idPattern})$`), `局部实体的${meaning}`, (context, id, key) => {
    const entity = frameEntity(context, id);
    return entity == null ? undefined : read(context, entity, key);
  });
}
for (const [scope, label] of Object.entries({ status: '状态', zone: '区域', skill: '持有技能', item: '装备' })) {
  dynamicFamily(`${scope}.vars`, `${label}实例的变量`, (context, id) => path(context, scope, 'vars', id));
}
register('skill.id', '当前规则所属技能的 ID（非技能载体时为 null；限定本技能触发写 event.skillId == skill.id）', context => path(context, 'skill', 'id'));
for (const [field, description] of Object.entries({ ap: '基础行动点消耗', mp: '基础法力消耗', sp: '基础体力消耗', range: '基础射程', tier: '层级，未声明时为 null' })) {
  register(`skill.${field}`, `当前规则所属技能的${description}`, context => path(context, 'skill', field));
}
register('candidate.terrain', '当前候选格的地形种类', context => path(context, 'candidate', 'kind'));
register('candidate.cover', '当前候选掩体的减免值或类型', context => path(context, 'candidate', 'cover'));
register('candidate.material', '当前候选掩体的材质', context => path(context, 'candidate', 'material'));
register('item.id', '当前规则所属装备实例的 ID（非装备载体时为 null）', context => path(context, 'item', 'id'));
register('item.templateId', '当前规则所属装备模板的 ID（非装备载体时为 null）', context => path(context, 'item', 'templateId'));
register('zone.x', '区域中心横坐标', context => path(context, 'zone', 'area', 'center', 'x'));
register('zone.y', '区域中心纵坐标', context => path(context, 'zone', 'area', 'center', 'y'));
register('event.extraTurn', '当前是否为额外回合', context => path(context, 'event', 'extraTurn')
  ?? (path(context, 'state', 'vm', 'activeExtraTurn') != null));
register('event.soloTurn', '当前是否为独占额外回合', context => path(context, 'event', 'soloTurn')
  ?? (path(context, 'state', 'vm', 'activeExtraTurn', 'solo') === true));
register('event.triggered', '动作是否由 perform 触发', context => path(context, 'event', 'triggered'));
register('event.chainDepth', 'perform 动作嵌套层数', context => path(context, 'event', 'chainDepth'));
register('zone.remainingTurns', '区域剩余回合', context => path(context, 'zone', 'remainingTurns'));
register('zone.persistent', '区域是否常驻', context => path(context, 'zone', 'persistent'));
register('zone.team', '区域创建时的阵营；无阵营时为 null', context => path(context, 'zone', 'team'));
register('zone.sourceId', '区域创建者 ID', context => path(context, 'zone', 'sourceId'));
for (const [scope, fields] of Object.entries({ status: statusFields, tape: tapeFields })) {
  for (const [field, description] of Object.entries(fields)) {
    register(`${scope}.${field}`, description, context => path(context, scope, field));
    // Selector predicates always bind their row as candidate, including rows
    // from statuses and the replay tape. Keep these fields closed and read-only.
    if (!variables.has(`candidate.${field}`)) {
      register(`candidate.${field}`, `当前筛选实体的${description}`, context => own(context.candidate, field));
    }
  }
}
register('turnSerial', '当前回合序号', context => context.state ? currentTurnSerial(context.state) : own(context, 'turnSerial'));
register('round', '当前轮数', context => own(context, 'round'));
register('turn', '当前行动者在先攻顺序中的索引（从 0 开始）', context => own(context, 'turn'));
register('timeOfDay', '战场时段（dawn/day/dusk/night）', context => own(context, 'timeOfDay'));
register('pool', '资源指令当前处理的资源池键', context => own(context, 'pool'));
register('distance', '效果主体到当前目标的三维距离', context => readDistance(context, own(context, 'self'), own(context, 'target')));
register('cellM', '单格边长（米）', context => own(context, 'cellM') ?? 2);
register('boardW', '棋盘列数', context => own(context, 'boardW') ?? 10);
register('boardH', '棋盘行数', context => own(context, 'boardH') ?? 10);
register('distanceM', '效果主体到当前目标的三维米距', context => numeric((a, b) => a * b,
  readDistance(context, own(context, 'self'), own(context, 'target')), own(context, 'cellM') ?? 2));
register('weapon.attack', '事件武器模板的攻击力', context => own(callback(context, 'weapon'), 'attack'));
register('weapon.range', '事件武器模板的基础射程', context => own(callback(context, 'weapon'), 'range'));
for (const [name, description] of Object.entries({
  automatic: '原生打击是否自动命中（无需命中骰，豁免另计）',
  followup: '是否为双持副手追击',
  hostile: '动作计划是否为敌对行动',
  skillId: '本次行动施放的技能 ID（非技能为 null；限定本技能写 event.skillId == skill.id）',
  actionType: '行动类型（attack/skill/move/sprint/disengage/interact/brace/block/charge/scan/flee/reload/switch_weapon/use_item）',
  apCost: '行动点消耗', slot: '占用行动槽，无为 null',
  hpCost: '生命消耗', mpCost: '法力消耗', spCost: '体力消耗',
  poolCost: '自定义池或物品池消耗', poolCostId: '消耗的池 ID，无为 null',
  itemId: '关联物品实例 ID',
  hasHeal: '动作是否含治疗', hasDamage: '动作是否含伤害', redirected: '目标是否已重定向',
  nHit: '范围命中集群人数', casualties: '本次伤害集群减员数',
  category: '事件状态类别', tier: '事件状态层级', roll: '检定骰面', total: '检定总值',
  intent: '敌对打击意图（normal/function/core/kill/concept，检定失败后为 normal）',
  infiniteAmmo: '本次攻击声明时是否免耗弹药', weaponId: '本次使用的武器实例 ID',
  actorId: '本次事件的发起单位 ID', targetId: '本次事件的主目标单位 ID',
  damageType: '已登记伤害类型 ID（14 种内置或 customElements）', direct: '是否为直接伤害（true/false）',
  commitKind: 'before_commit 提交类别（damage/heal/resource）', pool: 'before_commit 目标资源池键（hp/mp/sp 等）',
  stat: '本次检定的单项属性（str/agi/con/int/spi 或 null）', overkill: '致命伤害扣除护盾与剩余生命后的溢出量',
  rawAmount: '本次提交减免前的原始数值', finalAmount: '本次提交的最终数值',
  sourceRuleId: '产生本笔提交的 VM 规则 ID（不是技能 ID）',
  power: '技能威力', dealt: '本次实际扣除的 HP', absorbed: '本次被护盾吸收的伤害',
  previous: '本次提交变更前的数值', change: '资源净变化量', healing: '本次治疗量', statusId: '触发本次检定或事件的状态 ID',
  checkKind: '检定类型（attack/save/contest/skill/chance/d20/authority/flee/flee_chase）',
  passed: '检定是否通过（true/false）', hit: '攻击检定是否命中（true/false）', critical: '是否暴击（true/false）', saved: '豁免是否通过（true/false）',
  baseDC: 'VM 检定初始 DC', finalDC: 'VM 检定完成时计入修饰后的 DC'
})) register(`event.${name}`, description, context => path(context, 'event', name));
register('event.centerX', '本次行动落点的横坐标', context => path(context, 'event', 'centerX') ?? path(context, 'event', 'center', 'x'));
register('event.centerY', '本次行动落点的纵坐标', context => path(context, 'event', 'centerY') ?? path(context, 'event', 'center', 'y'));
register('event.rating', '命中或检定评级（攻击检定为 超暴击/强暴击/平暴击/有效/勉强/擦伤/失手；VM check 为 hit/miss/crit）', context => {
  const rating = path(context, 'event', 'rating');
  return typeof rating === 'string' ? rating : own(rating, 'name');
});
register('event.ratingMultiplier', '攻击命中评级倍率（伤害提交时含暴击修正）', context => path(context, 'event', 'ratingMultiplier') ?? own(path(context, 'event', 'rating'), 'multiplier'));
// Existing authored check filters used event.kind before checkKind was documented.
register('event.kind', '事件类型，检定中等同于 event.checkKind', context => path(context, 'event', 'kind') ?? path(context, 'event', 'checkKind'));
register('event.authorityRank', '提交效果的来源载体位格，唯一为 8', context => path(context, 'event', 'authorityRank'));
register('event.naturalRoll', '未经替换的自然骰面，适用于 after_natural_roll', context => path(context, 'event', 'naturalRoll'));
register('event.sourceTier', '提交效果的来源角色层级', context => path(context, 'event', 'sourceTier'));
register('event.sourceSkillId', '仅 on_summon_evict 旧召唤物来源技能 ID（普通伤害/命中用 event.skillId）', context => path(context, 'event', 'sourceSkillId'));
family('event.<field>', /^event\.([A-Za-z_][A-Za-z0-9_]{0,63})$/, '活跃事件的自有标量字段', (context, key) => path(context, 'event', key));

function readDistance(context, from, to) {
  if (typeof own(context, 'distance') === 'function') return callback(context, 'distance', from, to);
  if (from == null || to == null) return null;
  const coords = entity => ['x', 'y', 'z'].map(axis => axis === 'z'
    ? callback(context, 'elevation', entity) ?? own(entity, 'z') ?? own(entity, 'altitude') ?? 0
    : own(entity, axis));
  const a = coords(from), b = coords(to);
  return a.every(Number.isFinite) && b.every(Number.isFinite) ? Math.hypot(...b.map((value, i) => value - a[i])) : null;
}

const numeric = (fn, ...args) => args.every(Number.isFinite) ? scalar(fn(...args)) : null;
query('min', ['value', 'value'], 'min(a, b, ...)', '取至少两个数中的最小值', args => numeric(Math.min, ...args));
query('max', ['value', 'value'], 'max(a, b, ...)', '取至少两个数中的最大值', args => numeric(Math.max, ...args));
query('floor', ['value'], 'floor(value)', '向下取整', ([value]) => numeric(Math.floor, value));
query('ceil', ['value'], 'ceil(value)', '向上取整', ([value]) => numeric(Math.ceil, value));
query('abs', ['value'], 'abs(value)', '取绝对值', ([value]) => numeric(Math.abs, value));
query('cells_m', ['value'], 'cells_m(meters)', '按战场比例尺把米数换算为格数，保留小数', ([meters], context) =>
  numeric((a, b) => a / b, meters, own(context, 'cellM') ?? 2));
query('scale_cells', ['value'], 'scale_cells(n)', '把词条小数值按规则载体的有效层级换算为格数，保留小数', ([n], context) => {
  const tier = own(context, 'effectiveTier') ?? resolveEffectiveTier('unit', null, path(context, 'self', 'tier'));
  return numeric((value, ratio) => value * ratio, n, scaleRatio(tier, own(context, 'cellM') ?? 2));
});
query('clamp', ['value', 'value', 'value'], 'clamp(value, lo, hi)', '将数值钳制在上下限之间', ([value, lo, hi]) => numeric((x, min, max) => Math.min(max, Math.max(min, x)), value, lo, hi));
query('distance', ['unit', 'unit'], 'distance() / distance(unitA, unitB)', '读取两单位的三维距离，无参时默认 self 到 target', ([a, b], context) => readDistance(context, a, b));
query('facing_arc', ['entity', 'entity'], 'facing_arc(observer, point)', '读取 point 相对 observer 朝向的扇区：front、side 或 back', ([observer, point]) =>
  observer && point && Number.isFinite(observer.x) && Number.isFinite(observer.y)
    && Number.isFinite(point.x) && Number.isFinite(point.y) ? facingArc(observer, point) : null);
query('has_los', ['entity', 'entity'], 'has_los(observer, point)', '检查两个实体或坐标间视线是否通畅', ([observer, point], context) => {
  const result = callback(context, 'hasLOS', observer, point);
  return typeof result === 'boolean' ? result : Boolean(context?.state?.grid && observer && point && hasLOS(context.state, observer, point));
});

const booleanQuery = value => typeof value === 'boolean' ? value : null;
const statusPresent = (context, entity, id) => booleanQuery(callback(context, 'hasStatus', entity, id) ?? (statusOf(entity, id) != null));
function tagged(entity, tag) {
  const tags = own(entity, 'tags');
  if (!Array.isArray(tags)) return false;
  for (const entry of records(tags)) if (entry === tag) return true;
  return false;
}
const withId = read => ([entity, id], context) => typeof id === 'string' && safeKey(id) ? booleanQuery(read(context, entity, id)) : null;
query('resource', ['unit', 'value'], 'resource(unit, poolId)', '读资源池当前余额，池 ID 可为字符串或 vars.<名称>', ([entity, id], context) =>
  typeof id === 'string' && safeKey(id) ? entityFamilies.resource[1](context, entity, id) : null);
query('has_creature_type', ['unit', 'value'], "has_creature_type(opponent, '魔物')", '查询单位物种', ([unit, type]) => hasCreatureType(unit, type), true);
query('has_status', ['unit', 'value'], "has_status(unit, 'statusId')", '查询单位是否持有状态', withId(statusPresent));
query('has_tag', ['tagEntity', 'value'], "has_tag(entity, 'tag')", '查询单位、状态、区域、技能、装备或事件是否带有标签', withId((context, entity, tag) => callback(context, 'hasTag', entity, tag) ?? tagged(entity, tag)));
query('in_zone', ['unit', 'value'], "in_zone(unit, 'tagOrTemplateId')", '查询单位是否在指定区域内', withId((context, entity, id) => callback(context, 'inZone', entity, id)));
query('is_immune', ['unit', 'value'], "is_immune(unit, 'statusIdOrTag')", '只读干跑免疫拦截', withId((context, entity, id) => {
  const read = own(context, 'isImmune');
  return typeof read === 'function' ? read(entity, id, { dryRun: true }, context) : null;
}));
query('any_unit_has_status', ['value'], "any_unit_has_status('statusId')", '查询战场上是否有任意单位持有状态', ([id], context, runtime) => {
  if (typeof id !== 'string' || !safeKey(id) || own(context, 'units') == null) return null;
  for (const unit of records(own(context, 'units'))) {
    if (!runtime.step()) return null;
    const present = statusPresent(context, unit, id);
    if (present !== false) return present;
  }
  return false;
});
query('count_units', ['predicate'], 'count_units(predicate)', '按 candidate 逐个计算谓词，也可传入带引号的表达式文本', ([expr], context, runtime) => {
  const units = own(context, 'units');
  return units == null ? null : aggregate(units, expr, context, runtime, false);
});
query('count', ['value'], "count('selector')", '读取纯选择器回调返回的实体数量', ([key], context) => selected(context, key)?.length);
query('sum', ['value', 'expr'], "sum('selector', expr)", '逐个绑定 candidate 并求和，如 sum(\'selector\', candidate.hp)', ([key, expr], context, runtime) => {
  const candidates = selected(context, key);
  return candidates == null ? null : aggregate(candidates, expr, context, runtime, true);
});

function selected(context, key) {
  if (typeof key !== 'string' || !safeKey(key)) return null;
  const candidates = callback(context, 'select', key);
  return Array.isArray(candidates) ? candidates : null;
}

function aggregate(collection, expr, context, runtime, sum) {
  let total = 0;
  const fields = Object.getOwnPropertyDescriptors(context);
  for (const candidate of records(collection)) {
    if (!runtime.step()) return null;
    if (candidate == null) continue;
    fields.candidate = { value: candidate, enumerable: true };
    const value = runtime.visit(expr, Object.create(null, fields));
    if (sum ? !Number.isFinite(value) : typeof value !== 'boolean') return null;
    total += sum ? value : Number(value);
    if (!Number.isFinite(total)) return null;
  }
  return total;
}

export const formulaVariableNames = () => [...variables.keys(), ...families.map(entry => entry.name)];
export const formulaQueryNames = () => [...queries.keys()];
const foldedUnitKeys = new Set([
  ...Object.keys(unitScopes).flatMap(scope => [...Object.keys(allUnitFields), 'hpRatio'].map(field => `${scope}.${field}`)),
  ...Object.keys(statusFields).map(field => `candidate.${field}`),
  ...Object.keys(tapeFields).map(field => `candidate.${field}`),
]);
const foldedFamilyPrefixes = [...Object.keys(unitScopes).map(scope => `${scope}.`), 'vars.<id>.'];
export const formulaReference = (() => {
  const scopeList = Object.entries(unitScopes).map(([k, v]) => `${k}=${v}`).join(' / ');
  const unitHeader = `单位与局部实体作用域 <U>（<U> 取 ${scopeList} 或实体变量 vars.<id> 如 vars.<id>.hp；对称支持 <U>.resource.<id> 资源余额、<U>.stacks.<id> 状态总层数、<U>.vars.<id> 实例变量如 candidate.vars.<id>；statuses/tape 筛选行亦将 status.*/tape.* 字段绑定至 candidate.*）`;
  const unitEntries = [...Object.entries(allUnitFields), ['hpRatio', '生命比例（0…1）']]
    .map(([field, meaning]) => `<U>.${field}（${meaning}）`);
  const restVars = [...variables]
    .filter(([name]) => !foldedUnitKeys.has(name))
    .map(([name, { description }]) => `${name}（${description}）`);
  const restFamilies = families
    .filter(({ name }) => !foldedFamilyPrefixes.some(prefix => name.startsWith(prefix)))
    .map(({ name, description }) => `${name}（${description}）`);
  return [unitHeader, ...unitEntries, ...restVars, ...restFamilies].join('，');
})();
export const formulaFunctionReference = [...queries.values()].map(({ signature, description }) => `${signature}（${description}）`).join('，');

function resolveVariable(name) {
  const exact = variables.get(name);
  if (exact) return exact.read;
  for (const { pattern, read } of families) {
    const match = pattern.exec(name);
    const keys = match?.slice(1);
    if (keys?.every(safeKey)) return context => read(context, ...keys);
  }
  return null;
}

const numericLiteral = /(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/;
// Custom IDs may contain hyphens. Delimit subtraction after an ID with whitespace or parentheses.
const frameVariable = new RegExp(`^vars\\.(${idPattern})$`);
const frameIdentifier = new RegExp(`vars\\.${idPattern}(?:\\.(?:(?:resource|stacks|vars)\\.${idPattern}|[A-Za-z_][\\w.]*))?`);
const dynamicIdentifier = new RegExp(`[A-Za-z]+\\.(?:resource|stacks|vars)\\.${idPattern}`);
const identifier = /[A-Za-z_][\w.]*/;
const quoted = /'(?:[^'\\\r\n]|\\(?:['"\\/bfnrt]|u[0-9a-fA-F]{4}))*'|"(?:[^"\\\r\n]|\\(?:['"\\/bfnrt]|u[0-9a-fA-F]{4}))*"/;
const quotedToken = new RegExp(`^(?:${quoted.source})$`);
const escapedCharacters = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const decodeString = token => token.slice(1, -1).replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escape) =>
  escape.length > 1 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : escapedCharacters[escape] ?? escape);
const lexer = (...patterns) => new RegExp([...patterns.map(pattern => pattern.source), '[^\\s]'].join('|'), 'g');
const vmTokens = lexer(frameIdentifier, dynamicIdentifier, numericLiteral, identifier, quoted, /&&|\|\||<=|>=|==|!=/);
const precedence = new Map([
  ['||', 1], ['&&', 2], ['==', 3], ['!=', 3], ['<', 4], ['<=', 4], ['>', 4], ['>=', 4],
  ['+', 5], ['-', 5], ['*', 6], ['/', 6], ['%', 6]
]);
const VM_LIMITS = { length: 1024, tokens: 256 };

function parse(text, dependencies) {
  if (!text.length || text.length > VM_LIMITS.length) throw new SyntaxError('Invalid expression length');
  const tokens = text.match(vmTokens) ?? [];
  if (tokens.length > VM_LIMITS.tokens) throw new SyntaxError('Too many expression tokens');
  let index = 0;
  const take = token => {
    if (tokens[index] !== token) return false;
    index++;
    return true;
  };
  const expect = token => {
    if (!take(token)) throw new SyntaxError(`Expected ${token}`);
  };

  function readCall(name) {
    const entry = queries.get(name);
    if (!entry) throw new SyntaxError(`Unknown query: ${name}`);
    const args = [];
    if (name === 'distance' && take(')')) {
      args.push(readScope('self', 'unit'), readScope('target', 'unit'));
    } else {
      for (const [i, kind] of entry.args.entries()) {
        if (i > 0) expect(',');
        if (kind === 'entity' || kind === 'unit' || kind === 'tagEntity') {
          args.push(readScope(tokens[index++], kind));
          continue;
        }
        let expr = expression();
        // count_units also accepts source text for the candidate predicate.
        if (kind === 'predicate' && expr[0] === 'literal' && typeof expr[1] === 'string') {
          expr = parse(expr[1], dependencies);
        }
        args.push(kind === 'value' ? expr : ['deferred', expr]);
      }
      if (name === 'min' || name === 'max') while (take(',')) args.push(expression());
      expect(')');
    }
    return ['call', entry.read, args, entry.acceptsMissing];
  }

  function readScope(scope, kind) {
    const frameId = frameVariable.exec(scope)?.[1];
    if (frameId && safeKey(frameId)) {
      dependencies.add(scope);
      return ['frameScope', frameId, kind === 'tagEntity' ? 'entity' : kind];
    }
    const allowed = kind === 'unit' ? Object.hasOwn(unitScopes, scope) : (kind === 'tagEntity' ? tagScopes : entityScopes).has(scope);
    if (!allowed) throw new SyntaxError(`Expected ${kind} scope`);
    dependencies.add(scope);
    return ['scope', scope];
  }

  function atom() {
    const token = tokens[index++];
    if (token === '-' || token === '+' || token === '!') return ['unary', token, atom()];
    if (token === '(') {
      const inner = expression();
      expect(')');
      return inner;
    }
    if (token && /^(?:\d|\.\d)/.test(token) && Number.isFinite(Number(token))) return ['literal', Number(token)];
    if (token === 'true' || token === 'false') return ['literal', token === 'true'];
    if (token === 'null') return ['literal', explicitNull];
    if (token && quotedToken.test(token)) return ['literal', decodeString(token)];
    if (take('(')) return readCall(token);
    const read = resolveVariable(token);
    if (!read) throw new SyntaxError(`Unknown expression operand: ${token}`);
    dependencies.add(token);
    return ['variable', read];
  }

  function expression(min = 0) {
    let left = atom();
    for (;;) {
      const op = tokens[index];
      const level = precedence.get(op);
      if (level === undefined || level < min) break;
      index++;
      left = ['binary', op, left, expression(level + 1)];
    }
    if (min === 0 && take('?')) {
      const yes = expression();
      expect(':');
      return ['conditional', left, yes, expression()];
    }
    return left;
  }

  const tree = expression();
  if (index !== tokens.length) throw new SyntaxError('Unexpected expression token');
  return tree;
}

const operations = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b,
  '/': (a, b) => a / b, '%': (a, b) => a % b,
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b
};

// Keep explicit null and absent reads distinguishable from invalid computations.
const explicitNull = Symbol('explicit null');
const unavailable = value => value == null || value === explicitNull;

function evaluate(tree, context) {
  let remaining = 100_000;
  const step = () => remaining-- > 0;
  const runtime = { visit, step };
  function visit(node, current) {
    if (!step()) return null;
    const [kind, first, second, third] = node;
    switch (kind) {
      case 'literal': return first;
      case 'scope': return own(current, first) ?? null;
      case 'frameScope': return frameEntity(current, first, second);
      case 'deferred': return first;
      case 'variable': {
        const value = first(current);
        if (value === null) return explicitNull;
        return value === undefined ? undefined : scalar(value);
      }
      case 'call': {
        const args = [];
        for (const arg of second) {
          const value = visit(arg, current);
          if (!third && unavailable(value)) return null;
          args.push(value === explicitNull ? null : value);
        }
        return scalar(first(args, current, runtime));
      }
      case 'conditional': {
        const condition = visit(first, current);
        return unavailable(condition) ? null : visit(condition ? second : third, current);
      }
      case 'unary': {
        const value = visit(second, current);
        if (unavailable(value)) return null;
        if (first === '!') return !value;
        return numeric(first === '-' ? x => -x : x => +x, value);
      }
      case 'binary': {
        const a = visit(second, current);
        if (a === null) return null;
        const equality = first === '==' || first === '!=';
        if (!equality && unavailable(a)) return null;
        if (first === '&&' && !a) return false;
        if (first === '||' && a) return true;
        const b = visit(third, current);
        if (b === null) return null;
        if (equality) {
          if ((a === undefined || b === undefined) && a !== explicitNull && b !== explicitNull) return null;
          const equal = (a ?? explicitNull) === (b ?? explicitNull);
          return first === '==' ? equal : !equal;
        }
        if (unavailable(b)) return null;
        if (first === '&&' || first === '||') return Boolean(b);
        return numeric(operations[first], a, b);
      }
    }
    return null;
  }
  return scalar(visit(tree, context));
}

const cache = new Map();
function compile(value) {
  if (typeof value !== 'string') return value === null || scalar(value) !== null
    ? { tree: ['literal', value === null ? explicitNull : value], dependencies: new Set() } : null;
  if (value.length > VM_LIMITS.length) return null;
  if (cache.has(value)) return cache.get(value);
  const dependencies = new Set();
  let compiled = null;
  try {
    compiled = { tree: parse(value, dependencies), dependencies };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (cache.size >= 512) cache.clear();
  cache.set(value, compiled);
  return compiled;
}

// Numbers, booleans and null are direct literals. Strings are expression source;
// write single or double quotes in the source for a string literal. Missing or invalid values return null.
// resolveEntity(value, kind) resolves a frame variable for entity reads; kind is 'unit',
// 'entity', or undefined for a field read.
// All callbacks are synchronous and read-only. Resource, stack, status, tag and
// zone callbacks receive (entity, key, context). Distance receives (from, to, context)
// and elevation receives (entity, context). isImmune receives (entity, key, { dryRun: true }, context).
// select(key, context) resolves a selector reference to a deterministic array without
// advancing RNG. units is an array or ID-keyed record for battlefield-wide queries.
export const validExpr = value => compile(value) !== null;
export const exprUses = (value, name) => compile(value)?.dependencies.has(name) ?? false;
export function compileExpr(value) {
  const compiled = compile(value);
  if (!compiled) return null;
  return { dependencies: new Set(compiled.dependencies), evaluate: context => evaluate(compiled.tree, context) };
}
export function evaluateExpr(value, context) {
  const compiled = compile(value);
  return compiled ? evaluate(compiled.tree, context) : null;
}
