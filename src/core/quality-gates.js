const range = (min, max) => Object.freeze([min, max]);
const row = (maxAffixes, flatDamage, flatReduction, percent, resource, materialDcMod, saveBaseDc, saveBaseDcDefault, moveLimit) => Object.freeze({ maxAffixes, flatDamage: range(...flatDamage), flatReduction: range(...flatReduction), percent: range(...percent), resource: range(...resource), materialDcMod: range(...materialDcMod), saveBaseDc: range(...saveBaseDc), saveBaseDcDefault, moveLimit });
export const QUALITY_BUDGET_TABLE = Object.freeze({
  普通: row(1,[5,20],[3,10],[.03,.05],[45,75],[0,0],[0,0],0,1),
  优良: row(2,[25,60],[15,30],[.06,.08],[150,250],[1,2],[1,3],2,2),
  稀有: row(2,[70,150],[40,80],[.09,.12],[420,700],[3,5],[4,7],5,3),
  史诗: row(3,[180,350],[100,200],[.13,.16],[1100,1800],[6,9],[8,13],10,4),
  传说: row(3,[400,700],[200,400],[.17,.25],[2600,4400],[10,15],[14,20],17,5),
  神话: row(3,[800,1200],[400,800],[.25,.30],[5700,9600],[16,25],[21,30],25,6),
});
export const QUALITY_FLAT_MOD_TABLE = Object.freeze({
  hitDodgeSpecificStatus: Object.freeze([null,null,range(1,2),range(3,5),range(6,8),range(8,10)]),
  statCheck: Object.freeze([null,null,null,range(1,2),range(3,4),range(5,6)]),
  flee: Object.freeze([null,null,null,range(1,2),range(3,4),range(5,6)]),
  initiative: Object.freeze([null,null,null,range(1,3),range(3,5),range(5,8)]),
  generalStatus: Object.freeze([null,null,range(1,2),range(2,3),range(4,5),range(6,8)]),
});
export const PERCENT_BAND_FACTORS = Object.freeze({ multiplier: 1, totalInstant: 1, totalPerTurn: .5, throughput: 1.5 });
export const RESOURCE_BAND_FACTORS = Object.freeze({ base: 1, perTurn: .5, instant: 1.5, consumable: 2 });
export const QUALITY_DURATION_TABLE = Object.freeze({
  buffDebuffDotHot: Object.freeze([null,range(1,3),range(2,3),range(2,4),range(3,5),range(4,6)]),
  environment: Object.freeze([null,null,range(1,3),range(2,3),range(2,4),range(3,5)]),
  weakControl: Object.freeze([null,null,null,range(1,3),range(2,3),range(2,4)]),
  strongControl: Object.freeze([null,null,null,null,range(1,3),range(2,3)]),
});
export const QUALITY_SPECIAL_UNLOCKS = Object.freeze({
  dr: Object.freeze([null,null,null,range(.02,.05),range(.06,.10),range(.11,.15)]),
  armorPiercePercent: Object.freeze([null,null,null,range(.05,.08),range(.09,.15),range(.16,.20)]),
  critDamageBonus: '史诗', temporarySummon: '史诗', deathSave: '传说',
  guaranteed_hit: '神话', guaranteed_miss: '神话', concept_immune: '神话', resourceReset: '神话', fullDamageConversion: '神话',
});
export const SAVE_DC_TIERS = Object.freeze({ ordinary: Object.freeze({ tierOffset: 10, statScale: 1 }), weakControl: Object.freeze({ tierOffset: 5, statScale: .5 }), overLimitOrStrongControl: Object.freeze({ tierOffset: 0, statScale: .5 }) });
export function saveDcFor({ quality, band = 'ordinary', casterStat = 0, baseDc } = {}) {
  const base = baseDc ?? QUALITY_BUDGET_TABLE[quality]?.saveBaseDcDefault;
  const tier = SAVE_DC_TIERS[band];
  if (!tier || !Number.isFinite(base) || !Number.isFinite(Number(casterStat))) throw new TypeError('invalid save DC inputs');
  return base + tier.tierOffset + tier.statScale * Number(casterStat);
}
export function auditQualityBudget(patch, baseline, sentWarnings = []) {
  if (!Array.isArray(patch) || !baseline || typeof baseline !== 'object' || !Array.isArray(sentWarnings)) throw new TypeError('invalid quality audit inputs');
  const notices = [], violations = [];
  for (const operation of patch) {
    if (!operation || typeof operation.path !== 'string' || !['add','replace'].includes(operation.op)) continue;
    const parts = operation.path.split('/').slice(1).map(unescapePointer);
    const [root, id] = parts;
    if (!['skills','equipment','items','statusTemplates','zones'].includes(root) || !id) continue;
    const base = baseline[root]?.[id];
    const source = root === 'items' ? baseline.equipment?.[base?.templateId] : base;
    const quality = source?.quality;
    if (!QUALITY_BUDGET_TABLE[quality]) continue;
    const next = structuredClone(baseline);
    applyPointerOperation(next, operation, parts);
    const carrier = root === 'items' ? next.equipment?.[next.items?.[id]?.templateId] : next[root]?.[id];
    if (!carrier) continue;
    const checkPath = parts.slice(2);
    const metricContext = checkPath.at(-1) === 'flat' && checkPath[0] === 'mods' ? carrier.mods?.[Number(checkPath[1])]?.stat : null;
    for (const check of budgetChecks(carrier, source, checkPath, operation.value, metricContext)) {
      if (check.allowed) continue;
      const evidence = findEvidence(sentWarnings, id, operation.path, check.metric, check.actual);
      const record = { path: operation.path, entry: carrier.name ?? carrier.id ?? id, source: evidence ? 'source' : 'normalization', metric: check.metric, actual: check.actual, range: check.range, evidence: evidence?.rawExcerpt ?? null };
      if (evidence) notices.push({ ...record, kind: 'auto_adjusted', subkind: 'quality_overbudget', message: `「${record.entry}」原文明写数值超出${quality}品质常规区间，已按原设定保留` });
      else violations.push(record);
    }
  }
  return { notices, violations };
}
const unescapePointer = part => part.replaceAll('~1','/').replaceAll('~0','~');
function applyPointerOperation(root, operation, parts) {
  const parent = parts.slice(0, -1).reduce((value, key) => value?.[key], root);
  if (!parent) return;
  const key = parts.at(-1);
  if (operation.op === 'remove') delete parent[key];
  else parent[key] = structuredClone(operation.value);
}
function budgetChecks(carrier, source, path, value, metricContext) {
  const checks = [], leaf = path.at(-1), metric = metricContext ?? leaf, scalar = typeof value === 'number' ? value : null;
  const quality = carrier.quality, tier = ['普通','优良','稀有','史诗','传说','神话'].indexOf(quality);
  const tableKey = ({ damageFlat:'flatDamage', damageReductionFlat:'flatReduction', flatDamage:'flatDamage', flatReduction:'flatReduction' })[metric] ?? metric;
  const range = QUALITY_BUDGET_TABLE[quality][tableKey];
  if (scalar != null && Array.isArray(range)) checks.push({ metric, actual: scalar, range, allowed: scalar >= range[0] && scalar <= range[1] * 2 });
  if (['dr','armorPiercePercent'].includes(metric) && scalar != null) {
    const unlock = QUALITY_SPECIAL_UNLOCKS[metric]?.[tier];
    checks.push({ metric, actual: scalar, range: unlock, allowed: Array.isArray(unlock) && scalar >= unlock[0] && scalar <= unlock[1] * 2 });
  }
  if (['guaranteed_hit','guaranteed_miss','concept_immune'].includes(metric) && value === true) checks.push({ metric, actual: true, range: QUALITY_SPECIAL_UNLOCKS[metric], allowed: tier >= 5 });
  if (carrier.quality === '唯一' || carrier.ascensionTier) return [];
  return checks;
}
function findEvidence(warnings, id, path, metric, value) {
  return warnings.find(warning => {
    const sourcePath = warning.originPath ?? warning.path ?? '';
    if (!(sourcePath.includes(`/${id}`) || warning.entryId === id || warning.unitId === id)) return false;
    const text = `${warning.rawExcerpt ?? ''} ${warning.message ?? ''} ${warning.userSummary ?? ''}`;
    const amount = metric.toLowerCase().includes('percent') || metric.toLowerCase().includes('mult') ? `${Number(value) * 100}%` : String(value);
    return text.includes(amount) && (metric.toLowerCase().includes('percent') ? /%/.test(text) : true);
  });
}
export function auditControlEconomy(carriers = []) {
  if (!Array.isArray(carriers)) throw new TypeError('carriers must be an array');
  const byOwner = new Map();
  for (const carrier of carriers) {
    if (!carrier || typeof carrier !== 'object') continue;
    const owner = carrier.ownerId ?? carrier.unitId ?? 'unknown';
    const row = byOwner.get(owner) ?? { strong: new Set(), total: new Set() };
    const id = carrier.templateId ?? carrier.id ?? carrier.name ?? JSON.stringify(carrier);
    if (isControl(carrier)) row.total.add(id);
    if (isStrongControl(carrier)) row.strong.add(id);
    byOwner.set(owner, row);
  }
  const notices = [];
  for (const [ownerId, row] of byOwner) {
    if (row.strong.size > 1) notices.push({ ownerId, kind: 'control_economy_notice', metric: 'strongControl', actual: row.strong.size, limit: 1 });
    if (row.total.size > 3) notices.push({ ownerId, kind: 'control_economy_notice', metric: 'totalControl', actual: row.total.size, limit: 3 });
  }
  return notices;
}
const isControl = carrier => carrier.category === 'control' || carrier.controlPolicy?.mindControl || carrier.controlPolicy?.forbidTargetSource || carrier.mods?.some(mod => mod.locks || mod.forbidAction || mod.flags?.includes('taunted'));
const isStrongControl = carrier => ['stun','freeze','incapacitated'].includes(carrier.id) || (carrier.mods ?? []).some(mod => ['attack','action','move'].every(lock => mod.locks?.[lock] === true));
