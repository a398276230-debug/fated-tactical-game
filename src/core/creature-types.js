const types = [
  ['魔物', 'monster', '魔兽', '怪兽', '异兽', '凶兽'], ['不死', 'undead', '亡灵', '骷髅', '僵尸'],
  ['龙类', 'dragon', '巨龙', '龙裔'], ['构装', 'construct', '魔像', '傀儡'],
  ['恶魔', 'demon', '邪魔'], ['灵体', 'spirit', '幽灵', '精灵体'], ['野兽', 'beast', '猛兽'],
  ['人形', 'humanoid', '人类', '魔族'], ['神明', 'divine', '神祇', '神灵'], ['异怪', 'aberration', '畸怪'],
];
const exact = new Map(types.flatMap(([canonical, ...aliases]) => [canonical, ...aliases].map(alias => [alias, canonical])));
const split = value => value.split(/[-/／（）()、]/u).map(part => part.trim()).filter(Boolean);
const key = value => value.toLowerCase();
const canonical = token => exact.get(key(token)) ?? types.find(([name, , ...aliases]) =>
  [name, ...aliases].some(root => token.includes(root)))?.[0];
const strings = values => values.flat().filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean);

export function creatureTokens(...values) {
  const raw = strings(values);
  const parts = raw.flatMap(split);
  const categories = parts.map(canonical).filter(Boolean);
  const result = new Map();
  const add = (value, limit) => {
    const token = value.slice(0, 100);
    if (result.size < limit && !result.has(key(token))) result.set(key(token), token);
  };
  const required = new Set(categories);
  for (const original of raw) {
    const equivalent = exact.get(key(original));
    // Preserve 魔族 as an independent search token even though it contributes 人形.
    if (equivalent && original !== '魔族' && original !== equivalent && /^[a-z]+$/iu.test(original)) {
      if ([...result.values()].some(value => exact.get(key(value)) === equivalent && value !== '魔族')) continue;
      required.delete(equivalent);
    } else required.delete(original);
    add(original, Math.max(1, 12 - required.size));
  }
  for (const category of categories) {
    if (![...result.values()].some(value => value === category || /^[a-z]+$/iu.test(value) && exact.get(key(value)) === category)) add(category, 12);
  }
  for (const part of parts) {
    if (/^[a-z]+$/iu.test(part) && exact.has(key(part))) continue;
    add(part, 12);
  }
  return [...result.values()];
}

export function hasCreatureType(unit, query) {
  if (!unit || typeof unit.id !== 'string' || typeof unit.team !== 'string' || typeof query !== 'string' || !query.trim()) return false;
  const token = key(query.trim());
  const category = exact.get(token);
  const candidates = strings([unit.creatureType]);
  if (candidates.some(value => key(value) === token || split(value).some(part => key(part) === token))) return true;
  const isCategory = category === token || types.some(([name, english]) => name === category && english === token);
  if (isCategory && candidates.flatMap(split).some(part => canonical(part) === category)) return true;
  return strings([unit.tags]).some(tag => key(tag) === token || isCategory && exact.get(key(tag)) === category);
}