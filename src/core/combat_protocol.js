// Authoritative, deterministic combat-protocol calculations.
// This module is deliberately pure: callers provide rolls and state, so previews never consume RNG.
export const BL_SIZE_TABLE = Object.freeze([
  { id: 'tiny', name: '微型', max: .6, value: 2, martial: -8, melee: .7 },
  { id: 'small', name: '小型', max: 1.3, value: 1, martial: -4, melee: .85 },
  { id: 'medium', name: '中型', max: 2.6, value: 0, martial: 0, melee: 1 },
  { id: 'large', name: '大型', max: 5.5, value: -1, martial: 4, melee: 1.2 },
  { id: 'huge', name: '巨型', max: 10, value: -2, martial: 8, melee: 1.4 },
  { id: 'gargantuan', name: '超巨型', max: Infinity, value: -4, martial: 12, melee: 1 },
]);
export const RATING_TABLE = Object.freeze([
  { min: 30, name: '超暴击', multiplier: 2 }, { min: 25, name: '强暴击', multiplier: 1.6 },
  { min: 20, name: '平暴击', multiplier: 1.3 }, { min: 11, name: '有效', multiplier: 1 },
  { min: 8, name: '勉强', multiplier: .8 }, { min: 4, name: '擦伤', multiplier: .3 },
  { min: null, name: '失手', multiplier: 0 },
]);
export const TIER_CELL_M = Object.freeze([null, 2, 2, 5, 15, 50, 250, 1000]);
// Native-tier cells per turn: [base, agility threshold, slope, maximum].
const MOVE_CURVES = [
  null,
  [2, 2, 1 / 3, 4.5],
  [2.5, 2, 0.40, 5.5],
  [2.25, 5, 0.25, 5],
  [2, 8, 0.25, 5],
  [2, 10, 0.25, 4.5],
  [2, 12, 0.25, 4],
  [2, 13, 0.25, 3.75],
];
export function defaultMoveFromAgi(agi, tier = 1) {
  if (agi == null) return 3;
  const value = Number(agi);
  if (!Number.isFinite(value)) return 3;
  const [base, zero, slope, max] = MOVE_CURVES[clampTier(tier)];
  const raw = base + Math.max(0, value - zero) * slope;
  return Math.max(base, Math.min(max, Math.round(raw * 4) / 4));
}
export function boardMoveCellsFromMoveM(moveM, scale) {
  const cellM = Math.max(1e-9, Number(scale?.cellM) || 2);
  const maxBoardSteps = (scale?.width ?? 10) + (scale?.height ?? 10);
  const permille = Math.round((Math.max(0, Number(moveM) || 0) / cellM) * 1000);
  return Math.min(maxBoardSteps, Math.floor(permille / 1000));
}
export const QUALITY_TIER = Object.freeze({ 普通: 1, 优良: 2, 稀有: 3, 史诗: 4, 传说: 5, 神话: 6 });
export const QUALITY_AUTHORITY = Object.freeze({ ...QUALITY_TIER, 唯一: 8 });
export const ASCENSION_AUTHORITY = Object.freeze({ faint_element: 4.5, full_element: 5, faint_authority: 5.5, full_authority: 6, faint_law: 6.5, full_law: 7, divine_seat: 7.5, divine_kingdom: 7.8 });
export const SHAPE_COVERAGE = Object.freeze({ single: 1, circle: 1, rect: 1, fan: .8, ring: .8, cone: .6, line: .5 });
export const shapeCoverageFor = shape => SHAPE_COVERAGE[shape] ?? 1;
const clampTier = tier => Math.max(1, Math.min(7, Math.trunc(Number(tier) || 1)));
export function tierFromCellM(cellM) {
  const value = Number(cellM);
  if (!Number.isFinite(value) || value <= 2) return 1;
  if (value < 15) return 3;
  if (value < 50) return 4;
  if (value < 250) return 5;
  if (value < 1000) return 6;
  return 7;
}
export function scaleRatio(effectiveTier, cellM) {
  const rawRatio = (TIER_CELL_M[clampTier(effectiveTier)] ?? TIER_CELL_M[1]) / Math.max(1e-9, Number(cellM) || 1);
  return rawRatio <= 5 ? rawRatio : 5 + Math.sqrt(rawRatio - 5);
}
export function resolveEffectiveTier(carrierKind, quality, unitTier) {
  const actorTier = clampTier(unitTier);
  if (!quality || quality === '唯一') return actorTier;
  const qualityTier = QUALITY_TIER[quality];
  if (!qualityTier) return actorTier;
  return carrierKind === 'skill' ? Math.max(qualityTier, actorTier) : Math.min(qualityTier, actorTier);
}
export function resolveAuthorityRank(carrier = {}, ownerUnit = {}) {
  const unitTier = clampTier(ownerUnit.tier ?? carrier.sourceTier ?? 1);
  const savedRank = Number(carrier.authorityRank);
  const savedSourceTier = Number(carrier.sourceTier);
  const validSavedRank = Number.isFinite(savedRank) && (Number.isInteger(savedRank) && savedRank >= 1 && savedRank <= 8 || Object.values(ASCENSION_AUTHORITY).includes(savedRank));
  if (validSavedRank && Number.isInteger(savedSourceTier) && savedSourceTier >= 1 && savedSourceTier <= 7) return { authorityRank: savedRank, unitTier: savedSourceTier };
  const authorityRank = carrier.quality === '唯一' ? 8
    : ASCENSION_AUTHORITY[carrier.ascensionTier] ?? QUALITY_AUTHORITY[carrier.quality] ?? Math.max(1, Math.min(7, Math.trunc(Number(carrier.authorityRank ?? carrier.tier ?? unitTier) || unitTier)));
  return { authorityRank, unitTier };
}
export function scaledCells(raw, effectiveTier, cellM, { max = Infinity, floor = false } = {}) {
  const cells = Number(raw || 0) * scaleRatio(effectiveTier, cellM);
  return Math.max(0, Math.min(max, floor ? Math.floor(cells + 1e-9) : cells));
}
export const scaledMoveCells = (raw, effectiveTier, cellM, options = {}) =>
  scaledCells(raw, effectiveTier, cellM, { ...options, floor: true });

export function scaledTemplate(state, unit, template, kind) {
  if (!template) return template;
  const tier = resolveEffectiveTier(kind, template.quality, unit.tier);
  const cellM = state.scale?.cellM ?? 2;
  const result = { ...template };
  if (template.target === 'self') result.range = 0;
  else if (template.rawRange != null) result.range = scaledCells(template.rawRange, tier, cellM, { max: 64, floor: true });
  const ratio = scaleRatio(tier, cellM);
  const radiusMax = ratio > 1
    ? Math.max(template.rawRadius ?? 0, Math.ceil(Math.min(state.scale?.width ?? 10, state.scale?.height ?? 10) * 0.6))
    : 30;
  for (const [rawKey, key] of [['rawRadius', 'radius'], ['rawInnerRadius', 'innerRadius'], ['rawWidth', 'width']]) {
    if (template[rawKey] != null) result[key] = scaledCells(template[rawKey], tier, cellM, { max: key === 'radius' ? radiusMax : 30 });
  }
  return result;
}
export const DISTANCE_TABLE = Object.freeze([
  { name: '贴身', min: 0, max: 0, hit: 4, range: 6 }, { name: '近程', min: 1, max: 2, hit: 0, range: 2 },
  { name: '中程', min: 3, max: 5, hit: -2, range: 0 }, { name: '远程', min: 6, max: 10, hit: -4, range: 0 },
  { name: '超距', min: 11, max: null, hit: -6, range: 0 },
]);
export const UNIT_STATS = Object.freeze(['str', 'agi', 'con', 'int', 'spi']);
import { BUILTIN_DAMAGE_TYPES, attributeReductionForElement, elementMitigationCategory, typedArmorForElement } from './elements.js';

export const DAMAGE_TYPES = BUILTIN_DAMAGE_TYPES;
export const STANCES = Object.freeze(['light_blade', 'dual_wield', 'attunement', 'greatsword', 'sword_shield', 'ranged', 'unarmed']);
export const MORALE_STATES = Object.freeze(['steady', 'shaken', 'routed']);
export const INTENTS = Object.freeze({ normal: { name: '常规', difficulty: 0, multiplier: 1 },
  function: { name: '机能限制', difficulty: 5, multiplier: 1.1 }, core: { name: '核心要害', difficulty: 10, multiplier: 1.4 },
  kill: { name: '抹杀', difficulty: 15, multiplier: 1.7 }, concept: { name: '概念破碎', difficulty: 20, multiplier: 2 } });
export const MORALE = Object.freeze({ spar: { threshold: .4, check: false }, arena: { threshold: .3, check: false },
  suppress: { threshold: .5, check: false }, deathmatch: { threshold: .1, check: true }, standard: { threshold: .3, check: true }, guard: { threshold: .35, check: true } });
export const isRangedMain = item => Boolean(item && (item.ranged === true || item.weaponClass === 'ranged' || item.kind === 'ranged'));
export const stanceFor = (slots = {}) => {
  const main = slots.mainHand ?? slots.weapon ?? null, off = slots.offHand ?? null, shield = slots.shield ?? null;
  if (shield) return 'sword_shield';
  if (!main) return 'unarmed';
  if (off?.kind === 'consumable') return 'attunement';
  if (!isRangedMain(main) && (main.heavy || main.twoHanded)) return 'greatsword';
  if (off) return 'dual_wield';
  return isRangedMain(main) ? 'ranged' : 'light_blade';
};
export const stanceLabel = Object.freeze({ light_blade: '轻剑', dual_wield: '双持', attunement: '同调', greatsword: '重剑', sword_shield: '剑盾', ranged: '射击', unarmed: '无械' });
export const STANCE_RULES = Object.freeze({
  light_blade: { armorPenetration: .08, closeRange: true },
  dual_wield: { offHandDamage: .5, comboOffHandDamage: .75, followUp: true },
  attunement: { itemCharges: 2 },
  greatsword: { offensiveDamage: 1.5, defensiveDamage: 1.2, defensiveReduction: .15, armorPenetration: .05 },
  sword_shield: { blockReduction: .25, heavyBlockReduction: .45 },
  ranged: { rangedPenaltyOffset: 2 },
  unarmed: {},
});
export function stanceRules(stance) { return STANCE_RULES[stance] ?? STANCE_RULES.unarmed; }
export function sizeFor(bodyLengthM) { return BL_SIZE_TABLE.find(x => Number.isFinite(bodyLengthM) && bodyLengthM < x.max) ?? BL_SIZE_TABLE[2]; }
export function sizeClassFor(bodyLengthM) { return Math.min(5, 3 - sizeFor(bodyLengthM).value); }
function sizeForUnit(unit = {}) { return unit.bodyLengthM == null ? (BL_SIZE_TABLE.find(x => x.id === unit.sizeId) ?? BL_SIZE_TABLE[2]) : sizeFor(unit.bodyLengthM); }
// Keep the descriptor-facing table's closed integer endpoints unchanged. For continuous distances,
// d=0 is the exact 贴身 point; d in (0,1) maps to 近程, and d >= 1 is floored into
// the table's effective half-open ranges [1,3), [3,6), [6,11), and [11,+∞).
export function distanceTier(distance) {
  const value = Number(distance);
  if (value === 0) return DISTANCE_TABLE[0];
  const normalized = value > 0 && value < 1 ? 1 : Math.floor(value);
  return DISTANCE_TABLE.find(entry => normalized >= entry.min && (entry.max == null || normalized <= entry.max)) ?? DISTANCE_TABLE.at(-1);
}
export function ratingFor(total, critShift = 0) {
  const shift = Number.isFinite(critShift) ? Math.trunc(critShift) : 0;
  if (!shift) return RATING_TABLE.find(x => x.min === null || total >= x.min);
  return RATING_TABLE.find(x => x.min === null || total >= (x.min >= 20 ? Math.max(11, x.min - shift) : x.min));
}
export function initiative({ agility = 0, percent = 0, d20 = 0, attack = [], action = [], flat = 0 } = {}) { return agility * (1 + percent) + d20 + Math.max(0, ...attack, 0) + Math.max(0, ...action, 0) + flat; }
export function bodySizeLabel(unit) {
  const meters = unit.bodyLengthM ?? 1.7;
  return `${sizeFor(meters).name} (${meters}m${unit.mc >= 2 ? ` · MC ${unit.mc}` : ''})`;
}
export function sizeHitModifier(attacker, defender) { const a = sizeForUnit(attacker), d = sizeForUnit(defender); return (defender.mc ?? 1) >= 2 ? a.value + 2 * ((defender.mc ?? 1) - 1) : a.value - d.value; }
export function meleeMultiplier(unit = {}) { const s = sizeForUnit(unit); return (unit.mc ?? 1) >= 2 ? 1 : s.melee; }
export function intentCheck(intent = 'normal', attackerTier = 1, defenderTier = 1, attackerD20 = 10, defenderD20 = 10, ratingBonus = 0) {
  const spec = typeof intent === 'string' ? INTENTS[intent] ?? INTENTS.normal : intent;
  const special = spec.name !== INTENTS.normal.name;
  if (!special) return { required: false, success: true, ...spec };
  // The tier wall is a rule of special intent itself; do not let a negative
  // difficulty modifier turn a two-tier gap into an ordinary contest.
  if (attackerTier < defenderTier - 1) return { required: true, success: false, forced: true, ...spec };
  return { required: true, success: attackerTier * 5 + attackerD20 + ratingBonus >= defenderTier * 5 + defenderD20 + spec.difficulty, ...spec };
}
export function typedArmor(type, defense, customElements) {
  return typedArmorForElement(type, defense, customElements);
}
export function damageAttributeReduction(type, { con = 0, str = 0, agi = 0, spi = 0, int = 0 } = {}, customElements) {
  return attributeReductionForElement(type, { con, str, agi, spi, int }, customElements);
}
export function mergeCappedSources(values = [], positiveCap = 1) {
  const finite = values.map(Number).filter(Number.isFinite);
  const positive = finite.filter(value => value > 0).sort((a, b) => b - a).slice(0, Math.max(0, positiveCap));
  const negative = finite.filter(value => value < 0);
  return positive.reduce((sum, value) => sum + value, 0) + (negative.length ? Math.min(...negative) : 0);
}
export const topThreeSum = values => mergeCappedSources(values, 3);
export const maxOneWithMinNeg = values => mergeCappedSources(values, 1);
export function damagePipeline({ initial = 0, bonus = 0, reductions = [], type = 'physical', defense = 0, penetration = 0, attributes = {}, flatReduction = 0, dr = 0, damageMultiplier = 1, customElements } = {}) {
  const category = elementMitigationCategory(type, customElements);
  const ignoresMitigation = category === 'true';
  const reduction = ignoresMitigation ? 0 : Math.min(1, topThreeSum(reductions));
  const effectiveDefense = typedArmor(type, Math.max(0, defense * (1 - penetration)), customElements);
  const armor = 2000 / (effectiveDefense + 2000);
  const attributeReduction = damageAttributeReduction(type, attributes, customElements);
  const composed = (initial + bonus) * damageMultiplier * (1 - reduction);
  const afterArmor = ignoresMitigation ? composed : composed * armor;
  const result = Math.max(0, afterArmor * (1 - attributeReduction) - (ignoresMitigation ? 0 : flatReduction));
  return { initial, bonus, reduction, effectiveDefense, armorMultiplier: armor, attributeReduction, beforeDR: result, damage: result * (1 - (ignoresMitigation ? 0 : Math.max(0, Math.min(1, dr)))) };
}
export function clusterAttackCount(unit, { disrupted = false } = {}) {
  if (!unit?.cluster || !(unit.maxHp > 0) || !(unit.hp > 0)) return 1;
  const ratio = unit.hp / unit.maxHp;
  const base = ratio >= 0.8 - 1e-9 ? 3 : ratio >= 0.5 - 1e-9 ? 2 : 1;
  return disrupted ? Math.max(1, base - 1) : base;
}
export function areaResolution({ baseDamage, mc = 1, coverage = 1, rangeTier = 1, members = 1, colossus = false } = {}) {
  const nHit = Math.max(1, Math.min(members, Math.ceil(members * Math.min(rangeTier, 10) / 10 * coverage)));
  const per = colossus ? baseDamage * mc * coverage : baseDamage;
  return { nHit, damage: per * nHit, perTarget: per };
}
export function resolveClusterAreaScale(state, target, areaSpec) {
  const shape = areaSpec?.shape ?? 'single';
  if (!areaSpec || shape === 'single' || !target) {
    return { shapeCoverage: 1, colossusAreaScale: 1, nHit: 1, areaTotalScale: 1 };
  }
  const coverage = shapeCoverageFor(shape);
  const rCells = Number.isFinite(areaSpec.radius) ? areaSpec.radius
    : shape === 'board' ? 10
    : areaSpec.rect ? Math.max(1, (Math.abs(areaSpec.rect.x2 - areaSpec.rect.x1) + Math.abs(areaSpec.rect.y2 - areaSpec.rect.y1) + 2) / 4)
    : Array.isArray(areaSpec.cells) ? Math.max(1, Math.sqrt(areaSpec.cells.length))
    : Number.isFinite(areaSpec.range) && areaSpec.range > 0 ? areaSpec.range : 1.5;
  const cellM = Math.max(1e-9, Number(state?.scale?.cellM) || 2);
  const targetTierM = TIER_CELL_M[clampTier(target.tier ?? 1)] ?? 2;
  const xRel = rCells * (cellM / targetTierM);
  const members = Math.max(1, target.cluster?.count ?? 1);
  const colossus = (target.mc ?? 1) >= 2;
  const res = areaResolution({ baseDamage: 1, mc: target.mc ?? 1, coverage, rangeTier: xRel, members, colossus });
  const colossusAreaScale = colossus ? Math.round((target.mc ?? 1) * coverage * 1000) / 1000 : 1;
  const areaTotalScale = Math.round(colossusAreaScale * res.nHit * 1000) / 1000;
  return { shapeCoverage: coverage, colossusAreaScale, nHit: res.nHit, areaTotalScale };
}
export const moraleTypes = Object.freeze({标准:'standard',切磋:'spar',竞技:'arena',压制:'suppress',死斗:'deathmatch',守卫:'guard'});
export const moraleTypeFor = value => Object.hasOwn(MORALE,value) ? value : Object.hasOwn(moraleTypes,value) ? moraleTypes[value] : null;
export const moraleLabels = Object.freeze({steady:'坚守',shaken:'动摇',routed:'溃逃'});
export const moraleModifiers = Object.freeze({shaken:Object.freeze({accuracy:-2}),routed:Object.freeze({accuracy:-4})});
export function moraleResult({ type = 'standard', hp, maxHp, d20 } = {}) {
  const {threshold,check} = MORALE[type] ?? MORALE.standard;
  const triggered = maxHp > 0 && hp / maxHp < threshold;
  const roll = triggered && check ? d20 ?? null : null;
  return {threshold,check,triggered,roll,outcome: !triggered ? 'steady' : !check ? 'shaken' : roll !== null && roll < 12 ? 'routed' : 'steady'};
}
export function nonLethalHp(hp, nonLethal) { return nonLethal ? Math.max(1, hp) : Math.max(0, hp); }
export function normalizeEquipment(unit = {}) { return { mainHand: unit.mainHand ?? unit.weapon ?? null, offHand: unit.offHand ?? null, shield: unit.shield ?? null }; }
