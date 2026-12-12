import { collectMvu } from './converter.js';
import { BAG_KEYS, resolveCharPanel, resolveSummonSource, sourceId } from './converter-parse.js';
import { sha256Hex } from './crypto.js';

// Strip combat cursor/placement at the character boundary only: a skill's AP cost is source data.
const transient = new Set(['x','y','z','xyz','position','pos','coordinates','facing','ap','used','round','turn','initiativeRoll','reactionAvailable','moved','moveCarryPermille','moveCarryInPermille','moveSpentPermille','moveBonusPermille','moveBanked','位置','坐标','行动点','回合','朝向']);
const clean = record => Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !transient.has(key) && !key.startsWith('__source')));
const ordered = v => Array.isArray(v) ? v.map(ordered) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, ordered(v[k])])) : v;
export const stableSourceJson = value => JSON.stringify(ordered(value));
const aliases = r => [r?.id,r?.uid,r?.characterId,r?.instanceId,r?.ID,r?.name,r?.displayName,r?.characterName,r?.名称,r?.姓名,r?.角色名,r?.__sourceKey].filter(Boolean);
export async function characterRecords(sources, hydrated) {
  const mvu = collectMvu(sources.mvuData), battle = sources.battleInit;
  const participants = battle.units ?? battle.participants ?? [];
  const rows = await Promise.all((hydrated?.roster ?? []).map(async (unit, i) => {
    const mapping = hydrated.sourceMap?.[unit.id] ?? {};
    const p = participants.find?.(p => p.id === unit.id) ?? participants[unit.id] ?? participants[i];
    const names = new Set([unit.id, unit.name, p?.name, mapping.sourceId, mapping.sourceName].filter(Boolean));
    const matches = r => aliases(r).some(x => names.has(x));
    const samePath = mvu.find(r => mapping.path && JSON.stringify(r.__sourcePath) === JSON.stringify(mapping.path));
    const mv = samePath ?? mvu.find(matches);
    if (mv) aliases(mv).forEach(name => names.add(name));
    const chars = sources.charInfo ?? [];
    const char = p ? (mapping.sourceId && resolveCharPanel(chars, record => sourceId(record) === mapping.sourceId))
      || resolveCharPanel(chars, matches) : chars.find(matches);
    const sourceKind = unit.source === 'MVU' || mv && !char ? 'mvu' : char ? 'char_info' : 'battle_init';
    const defs = (table, ids) => Object.fromEntries(ids.filter(id => typeof id === 'string' && Object.hasOwn(table ?? {}, id)).map(id => [id,table[id]]));
    const summonRows = (battle.summons ?? []).filter(row => row.ownerId === unit.id || row.ownerId === p?.id);
    const raw = { ...(mv && {mvu:clean(mv)}), ...(char && {char_info:clean(char)}), battle_init: clean(p), ...(summonRows.length && {summons: summonRows.map(row => ({ declaration: row,
      ...(row.source === 'char_info' && { record: clean(resolveSummonSource(row, unit.source === 'MVU' ? mv : char, mvu, chars)) }) }))}),
      equipment: defs(battle.equipment,[p?.mainHand,p?.offHand,p?.shield,...(Array.isArray(p?.gear)?p.gear:[])]), skills: defs(battle.skills,Array.isArray(p?.skills)?p.skills:[]) };
    const entries = hydrated?.entrySources?.[unit.id] ?? {};
    const hasSeparateBagEntries = unit.team === 'blue' && !unit.summoned && (Object.keys(unit.inventory ?? {}).length
      || unit.bagWeapons?.length || unit.skills?.some(id => entries[`skills:${id}`]?.id?.startsWith?.('bag:')));
    const stripEntries = (source, stripBag = false) => Object.fromEntries(Object.entries(source ?? {})
      .filter(([key]) => !['equipment', 'equipments', 'items', '装备', 'skills', 'abilities', '技能', '背包', 'mainHand', 'offHand', 'shield', 'gear'].includes(key)
        && !(stripBag && BAG_KEYS.includes(key))));
    const entryValues = { unit: [stripEntries(raw.mvu, hasSeparateBagEntries && sourceKind === 'mvu'),
      stripEntries(raw.char_info, hasSeparateBagEntries && sourceKind === 'char_info'), stripEntries(raw.battle_init)], ...entries };
    const entryHashes = {};
    for (const [entryKey, value] of Object.entries(entryValues)) {
      entryHashes[entryKey] = await sha256Hex(JSON.stringify(ordered(value)));
    }
    return [unit.id,{raw,sourceKind,entryHashes,entryValues,hash:await sha256Hex(JSON.stringify(ordered(raw)))}];
  }));
  return Object.fromEntries(rows);
}
