// 静态呈现：棋盘、HUD、抽屉内容。动画演出在 animation.js，文字叙述在 narrate.js。
import { resourceLabel } from '../core/resource_names.js';
const effectLabel = rule => rule.label ?? rule.id;
import { currentUnit, preview as rulesPreview, corpses, unitStandingStats, movementBudget, isAiControlled } from '../core/combat.js';
import { elevation } from '../core/spatial.js';
import { linkedTurnMembers, linkedUnitsOf, sharedSquadUnits } from '../core/turn-routing.js';
import { createScopedPreviewCache } from './preview-cache.js';
import { unitSkipped } from '../core/vm-carriers.js';
import { zoneContains } from '../core/vm-select.js';
import { bodySizeLabel, clusterAttackCount, moraleLabels, moraleTypes, stanceLabel } from '../core/combat_protocol.js';
import { narrateAll, STAT_NAMES, ORIGIN_CLASS_NAMES } from './narrate.js';
import { elementLabel } from '../core/elements.js';
import { isMedium, mediaCells } from '../core/element-media.js';
import { surfaceReactionLines } from './target_card.js';

const MEDIUM_MARKS = Object.freeze({
  water: '水', ice: '冰', oil: '油', fire: '火', acid: '酸', electrified_water: '电水',
  steam: '汽', smoke: '烟', poison_cloud: '毒雾', electrified_steam: '雷雾',
});

const AP_CRYSTAL_DOM_LIMIT = 8;
const STATUS_ICON = { buff: '↑', debuff: '↓', control: '⊘', dot: '✹', hot: '✚', shield: '⬡' };
const SHAPES = { circle: '圆形范围', ring: '环形范围', cone: '锥形范围', fan: '扇形范围', line: '直线范围' };
const ARROWS = { '-1,-1': '↙', '0,-1': '↓', '1,-1': '↘', '-1,0': '←', '1,0': '→', '-1,1': '↖', '0,1': '↑', '1,1': '↗' };
export const ACTION_LABELS = { use_item: '使用道具', move: '移动', sprint: '疾跑', disengage: '撤离', jump: '纵跃', dip: '武器蘸取', overwatch: '守望', help: '急救拉起', reaction_policy: '反应策略', attack: '普攻', interact: '互动', brace: '架势防御',
  free_ally: '解除压制', suppress: '压制', block: '格挡', shield_bash: '盾击', charge: '蓄力', lock_on: '锁定', scan: '探察', grapple: '擒抱', disarm: '缴械', trip: '绊摔', push: '推撞',
  granted_action: '状态交互', skip_preempt: '跳过先制 (+40)',
  flee: '逃跑', reload: '装填', end: '结束回合' };
export const ACTION_HINTS = { move: '自由走位（0 AP，消耗移动力）', sprint: '充能疾跑，耗 1 AP（动作槽）', disengage: '安全撤离，耗 1 AP（免借机）', attack: '用武器攻击', interact: '使用场景设施',
  jump: '跨越中间格并在落点结算媒介', dip: '从相邻媒介附着两回合', overwatch: '等待敌人进入射程后反应射击', help: '拉起相邻倒地队友', reaction_policy: '切换自动、询问或保留',
  free_ally: '用攻击槽直接解救相邻队友', suppress: '一格内命中后进行力量对抗，不造成伤害', brace: '本回合减伤', block: '举盾格挡', charge: '为下一击蓄力', scan: '侦察周围', lock_on: '下次攻击更准', grapple: '对抗检定，擒住对方',
  disarm: '对抗检定，打落武器', trip: '对抗检定，绊倒对方', push: '对抗检定，推开对方', flee: '尝试脱离战斗', use_item: '使用副手道具',
  granted_action: '执行状态派生的交互或解控动作', skip_preempt: '放弃先制预支，进入常规行动轴',
  reload: '补充弹药', end: '保留剩余 AP' };

function formatTelegraphTip(state, tg) {
  const casterName = state?.units?.[tg.actorId]?.name ?? tg.actorId;
  const skillName = tg.skillName ?? state?.skills?.[tg.skillId]?.name ?? tg.skillId;
  const conds = [
    tg.interruptOn?.shieldBreak ? '破盾' : '',
    tg.interruptOn?.hardControl !== false ? '强控' : '',
    tg.interruptOn?.damageThreshold > 0 ? `受击≥${tg.interruptOn.damageThreshold}` : '',
  ].filter(Boolean).join(' / ') || '击杀';
  return `[预警] ${casterName} -> ${skillName} | 结算刻度: 先攻 ${tg.resolveInitiative} | 打断条件: ${conds}`;
}

const sign = n => (n > 0 ? `+${n}` : `${n}`);
const pct = n => `${Math.round(n * 100)}%`;
const interval = pair => (pair?.length === 2 ? (pair[0] === pair[1] ? `${pair[0]}` : `${pair[0]}–${pair[1]}`) : null);
const side = team => (team === 'blue' ? '我方' : '敌方');
const ratio = (v, max) => (max > 0 ? Math.min(1, Math.max(0, v / max)) : 0);
const has = (table, id) => table && id != null && Object.hasOwn(table, id);
const get = (table, id) => (has(table, id) ? table[id] : undefined);
const values = table => Object.values(table ?? {});
const key = (x, y) => `${x},${y}`;
const hasTauntFlag = (state, s) => {
  if (!s) return false;
  const tpl = get(state?.statusTemplates, s.templateId ?? s.id);
  const mods = [...(s.mods ?? []), ...(tpl?.mods ?? [])];
  return mods.some(m => Array.isArray(m?.flags) && m.flags.includes('taunted'));
};
const tauntStatusesOf = (state, unit) => values(unit?.statuses).filter(s => hasTauntFlag(state, s));
const sourceUnitName = (state, sourceId) => get(state?.units, sourceId)?.name ?? sourceId ?? '';
const liveTaunterIdsOf = (state, unit) => [...new Set(tauntStatusesOf(state, unit).map(s => s.sourceId).filter(id => {
  const src = get(state?.units, id);
  return src ? (src.hp > 0 && !src.fled) : Boolean(id);
}))];
const HOSTILE_ACTIONS = new Set(['attack', 'skill', 'suppress', 'grapple', 'disarm', 'trip', 'push', 'shield_bash', 'interact']);
const statusText = (s, state) => `${hasTauntFlag(state, s) ? '⚑' : STATUS_ICON[s.category] ?? '◆'} ${s.name ?? s.templateId ?? s.id}${s.stacks > 1 ? ` ×${s.stacks}` : ''}`;
const duration = s => (Number.isInteger(s.remainingTurns) ? `剩 ${s.remainingTurns} 回合` : s.durationType === 'persistent' ? '常驻' : s.durationType === 'until_removed' ? '持续至解除' : '');
const terrainLabel = t => (t.kind === 'wall' ? '墙体，挡住移动和视线' : t.kind === 'slope' ? '坡道' : t.z > 0 ? `高台（高 ${t.z}）` : t.z < 0 ? `低地（${t.z}）` : '平地');
const typedDefenseText = (unit, customElements) => {
  const rows = [...(unit.mods ?? []), ...Object.values(unit.statuses ?? {}).flatMap(status => status.mods ?? [])];
  const byType = new Map();
  for (const mod of rows) {
    if (!mod.damageType || !['damageReduction', 'dr', 'incomingDamageMult'].includes(mod.stat)) continue;
    const value = mod.stat === 'incomingDamageMult' ? (mod.mult ?? 1) - 1 : mod.flat ?? 0;
    if (!value) continue;
    const current = byType.get(mod.damageType) ?? { resistance: 0, vulnerability: 0, immunity: false };
    if (mod.stat === 'dr' && value >= 1) current.immunity = true;
    else if (mod.stat === 'incomingDamageMult' && value > 0 || mod.stat !== 'incomingDamageMult' && value < 0) current.vulnerability += Math.abs(value);
    else current.resistance += Math.abs(value);
    byType.set(mod.damageType, current);
  }
  return [...byType].map(([type, row]) => `${elementLabel(type, customElements)} ${row.immunity ? '免疫' : row.vulnerability ? `易伤 +${pct(row.vulnerability)}` : `抗性 ${pct(row.resistance)}`}`);
};

export function createRenderer(root, portraitFor = () => [], preview = rulesPreview) {
  const doc = root.ownerDocument;
  const previewCached = createScopedPreviewCache((scope, command) => preview(scope.state, command));
  let previewScope;
  const $ = id => root.querySelector(`[id="${id}"]`);
  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  };
  const cells = new Map();
  let dims = '', last = null, baseline = { move: new Set(), attack: new Set(), interact: new Set() }, logCount = -1;

  function initBoard(state) {
    const h = state.grid.length, w = state.grid[0].length;
    if (dims === key(w, h)) return;
    dims = key(w, h);
    const board = $('board'), frame = $('board-frame');
    frame.style.setProperty('--cols', w); frame.style.setProperty('--rows', h);
    board.replaceChildren(); cells.clear();
    for (let y = h - 1; y >= 0; y--) for (let x = 0; x < w; x++) {
      const cell = el('button', 'tactical-cell');
      cell.type = 'button';
      Object.assign(cell.dataset, { x, y });
      const coord = el('span', 'tactical-cell-coord', key(x, y)), z = el('span', 'tactical-cell-tz');
      const units = el('span', 'tactical-cell-units'), features = el('span', 'tactical-cell-features');
      cell.append(coord, z, units, features);
      cells.set(key(x, y), { cell, z, units, features });
      board.append(cell);
    }
  }

  function token(name, initial, z, cls, faction) {
    const node = el('span', `axis-unit ${cls ?? ''}`.trim());
    if (faction) node.dataset.faction = faction;
    const head = el('span', 'axis-token-head');
    const badge = el('span', 'axis-z-badge', sign(z));
    badge.dataset.zSign = z > 0 ? 'pos' : z < 0 ? 'neg' : 'zero';
    head.append(el('span', 'axis-unit-fallback-avatar', initial), badge);
    node.append(head, el('span', 'axis-unit-name', name));
    return { node, head };
  }

  function unitToken(state, unit, z, chosen, isActive, taunterSet) {
    const { node, head } = token(unit.name, Array.from(unit.name)[0] ?? '?', z, isActive ? 'is-active' : '', unit.team);
    node.dataset.unitId = unit.id;
    node.setAttribute('aria-pressed', String(chosen));
    if (isActive && state.vm?.activeExtraTurn?.unitId === unit.id) {
      node.dataset.extraTurn = 'active';
      if (state.vm.activeExtraTurn.solo === true) node.dataset.extraSolo = 'true';
    }
    const taunts = tauntStatusesOf(state, unit);
    if (taunts.length) node.dataset.taunted = 'true';
    if (taunterSet?.has(unit.id)) node.dataset.taunterTarget = 'true';
    const portraits = portraitFor(unit.id);
    if (portraits.length) {
      const image = el('img', 'axis-unit-portrait');
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      let index = 0;
      image.onload = () => { image.hidden = false; };
      image.onerror = () => {
        image.hidden = true;
        if (++index < portraits.length) image.src = portraits[index];
        else image.remove();
      };
      image.hidden = true;
      image.src = portraits[0];
      head.prepend(image);
    }
    if (unit.cluster) {
      node.dataset.cluster = 'true';
      node.dataset.clusterCount = String(unit.cluster.count);
      const strikes = clusterAttackCount(unit);
      head.style.boxShadow = '2px -2px 0 rgba(248,250,252,0.22), 4px -4px 0 rgba(15,23,42,0.45)';
      const cBadge = el('span', 'ft-cluster-badge', `×${unit.cluster.count}`);
      cBadge.dataset.clusterBadge = `${unit.cluster.count}/${unit.cluster.maxCount}`;
      cBadge.title = `集群兵力 ${unit.cluster.count}/${unit.cluster.maxCount} · 普攻齐射 ×${strikes}`;
      Object.assign(cBadge.style, {
        position: 'absolute', left: '2px', top: '2px', padding: '0 4px', borderRadius: '4px',
        fontSize: '10px', fontWeight: '700', lineHeight: '14px', background: 'rgba(15,23,42,0.88)',
        color: '#f8fafc', border: '1px solid rgba(248,250,252,0.35)', zIndex: '3', pointerEvents: 'none',
      });
      head.append(cBadge);
    }
    const unitTelegraphs = (state.telegraphs ?? []).filter(tg => tg.actorId === unit.id);
    if (unitTelegraphs.length) {
      const tgTip = unitTelegraphs.map(tg => formatTelegraphTip(state, tg)).join('\n');
      const tBadge = el('span', 'ft-telegraph-badge', unitTelegraphs.some(tg => !tg.isFallbackOnly) ? '! 预警' : '◈ 警戒');
      tBadge.dataset.telegraphActor = 'true';
      tBadge.title = tgTip;
      Object.assign(tBadge.style, {
        position: 'absolute', right: '2px', bottom: '2px', padding: '0 4px', borderRadius: '4px',
        fontSize: '10px', fontWeight: '700', lineHeight: '14px', background: 'rgba(127,29,29,0.92)',
        color: '#fef2f2', border: '1px solid rgba(251,191,36,0.75)', zIndex: '4',
      });
      node.dataset.telegraphCasting = 'true';
      head.append(tBadge);
    }
    head.append(el('span', 'axis-facing-pip', ARROWS[unit.facing?.join(',')] ?? '·'));
    if (unit.invulnerable) node.dataset.invulnerable = 'true';
    const bars = el('span', 'token-meters');
    for (const stat of ['hp', 'mp', 'sp']) {
      const meter = el('span', `token-meter ${stat}`), fill = el('i');
      if (unit.invulnerable && stat === 'hp') {
        meter.hidden = true;
        fill.style.setProperty('--resource-ratio', '0');
      } else {
        fill.style.setProperty('--resource-ratio', ratio(unit[stat], unit[`max${stat[0].toUpperCase()}${stat[1]}`]));
      }
      meter.append(fill); bars.append(meter);
    }
    node.append(bars);
    const marks = values(unit.statuses);
    if (marks.length) {
      const firstId = marks[0].templateId ?? marks[0].id;
      const isTaunt = hasTauntFlag(state, marks[0]);
      const mark = marks.length > 1 ? `◆${marks.length}` : firstId === 'downed' ? `🆘${marks[0].remainingTurns}` : firstId === 'overwatch' ? '⌖' : firstId === 'dipped' ? '✦' : isTaunt ? '⚑' : STATUS_ICON[marks[0].category] ?? '◆';
      const badge = el('span', 'token-statuses', mark);
      badge.dataset.statusId = firstId;
      node.append(badge);
    }
    return node;
  }

  function featureToken(f, z, isCover) {
    const initial = Array.from(isCover ? f.material || '掩' : f.kind === 'barrel' ? '桶' : '祭')[0];
    const { node } = token(f.name ?? f.id, initial, z, isCover ? `tactical-cover${f.hp ? '' : ' is-broken'}` : `tactical-interact${f.spent ? ' is-spent' : ''}`);
    if (isCover) {
      node.dataset.cover = f.id;
      const bar = el('span', 'tactical-cover-bar'), fill = el('i');
      fill.style.width = pct(ratio(f.hp, f.maxHp));
      bar.append(fill); node.append(bar);
    } else node.dataset.interact = f.id;
    return node;
  }

  const coverText = c => `${c.name}：${c.material}掩体，耐久 ${c.hp}/${c.maxHp}，躲在后面命中 −${c.cover}${c.hp ? '' : '（已坍塌）'}`;
  const interactiveText = i => `${i.name}：${i.kind === 'barrel' ? '武器射程内可引爆（攻击槽），波及周围' : '相邻激活（动作槽）'}${i.spent ? '（已用过）' : ''}`;

  function cliffs(state, x, y, tile) {
    if (tile.kind !== 'floor') return [];
    return [['top', x, y + 1], ['bottom', x, y - 1], ['left', x - 1, y], ['right', x + 1, y]]
      .filter(([, nx, ny]) => { const n = state.grid[ny]?.[nx]; return n?.kind === 'floor' && Math.abs(n.z - tile.z) >= 2; })
      .map(([d]) => d);
  }

  function group(list) {
    const map = new Map();
    for (const item of list) { const k = key(item.x, item.y); if (!map.has(k)) map.set(k, []); map.get(k).push(item); }
    return map;
  }

  function renderBoard(state, { selected, action, hover, preview, current, askLocked, askCells, entityChoices, taunterSet, actionTaunterSet }) {
    initBoard(state);
    const moving = ['move', 'sprint', 'disengage', 'jump'].includes(action?.type);
    const unitsAt = group(values(state.units).filter(u => u.hp > 0 && !u.fled));
    const bodiesAt = group(corpses(state)), coversAt = group(values(state.covers)), itemsAt = group(values(state.interactives));
    const tauntBlockedCells = !moving && preview?.ok === false && preview?.tauntBlocked && Array.isArray(preview.cells) ? preview.cells : [];
    const isTauntBlockedAoe = tauntBlockedCells.length > 0;
    const affected = new Set((!moving && (preview?.ok ? preview.cells : tauntBlockedCells) || []).map(p => key(p.x, p.y)));
    const reactions = preview?.ok ? preview.surfaceImpact?.reactions ?? [] : [];
    const reactionsAt = group(reactions.flatMap(({ label, cells }) => cells.map(cell => ({ ...cell, label }))));
    const mediaAt = group(values(state.zones).filter(isMedium).flatMap(zone =>
      mediaCells(state, zone).map(at => ({ ...at, medium: zone.medium, name: zone.name }))));
    const telegraphsAt = group((state.telegraphs ?? []).filter(tg => !tg.isFallbackOnly && Array.isArray(tg.previewCells))
      .flatMap(tg => tg.previewCells.map(pt => ({ x: pt.x, y: pt.y, tg, tip: formatTelegraphTip(state, tg) }))));
    const path = new Set((moving && preview?.ok && preview.path || []).map(p => key(p.x, p.y)));
    const risks = new Set((moving && preview?.opportunities || []).map(o => key(o.from.x, o.from.y)));
    const hoverKey = hover ? key(hover.x, hover.y) : null;
    const origin = state.units[selected] ?? current;
    const originZ = origin ? elevation(state, origin) : 0;
    let inspection = '';
    for (const [xy, slot] of cells) {
      const { cell } = slot;
      const x = Number(cell.dataset.x), y = Number(cell.dataset.y), tile = state.grid[y][x];
      const stack = unitsAt.get(xy) ?? [], unit = stack[0], cover = coversAt.get(xy)?.[0], item = itemsAt.get(xy)?.[0];
      const media = mediaAt.get(xy) ?? [];
      const cellTelegraphs = telegraphsAt.get(xy) ?? [];
      const reactionNames = [...new Set((reactionsAt.get(xy) ?? []).map(reaction => reaction.label))];
      const chosen = stack.some(u => selected === u.id || action?.targetId === u.id), isHover = hoverKey === xy, edges = cliffs(state, x, y, tile);
      const reach = baseline.move.has(xy);
      const entityOption = stack.some(u => entityChoices?.eligible.has(u.id));
      const entitySelected = stack.some(u => entityChoices?.selected.has(u.id));
      const answerable = askCells?.has(xy) || entityOption;
      const hasRequiredTaunter = stack.some(u => actionTaunterSet?.has(u.id));
      const isCovered = affected.has(xy);
      const className = ['tactical-cell', tile.kind !== 'floor' ? `terrain-${tile.kind}` : tile.z ? 'terrain-plateau' : '', ...edges.map(c => `cliff-${c}`),
        chosen ? 'is-selected' : '', isHover ? 'is-hovered' : '', isHover && preview?.ok === false ? 'is-invalid' : '',
        reach ? 'is-reachable' : '', (action?.type === 'interact' ? baseline.interact : baseline.attack).has(xy) || (item && baseline.interact.has(xy)) ? 'is-in-range' : '',
        reach && (tile.kind === 'slope' || tile.z !== originZ) ? 'is-elevated-reach' : '',
        isCovered ? 'axis-covered' : '', cellTelegraphs.length ? 'is-telegraph-danger' : '', hasRequiredTaunter ? 'is-taunt-required' : '', reactionNames.length ? 'is-surface-impact' : '',
        path.has(xy) ? 'is-path' : '', risks.has(xy) ? 'is-opportunity' : '',
        answerable ? 'is-ask-option' : '', entitySelected ? 'is-ask-selected' : ''].filter(Boolean).join(' ');
      const disabled = askLocked && (!answerable || entityOption && !entitySelected && entityChoices.selected.size >= entityChoices.limit);
      const label = [`(${xy}) ${terrainLabel(tile)}`, edges.length ? '陡崖边' : '',
        stack.length ? stack.map(u => `${side(u.team)}${u.name}${u.cluster ? ` (${u.cluster.count}/${u.cluster.maxCount})` : ''}，生命 ${u.hp}/${u.maxHp}`).join('；') : '',
        cover ? coverText(cover) : '', item ? interactiveText(item) : '', ...media.map(zone => zone.name), ...cellTelegraphs.map(t => t.tip), ...reactionNames,
        reach ? '可以走到这里' : '', answerable ? '可选择此格' : ''].filter(Boolean).join(' · ');
      if (isHover) inspection = label;
      const bodies = bodiesAt.get(xy) ?? [];
      const activeExtra = state.vm?.activeExtraTurn;
      const hasExtraHost = Boolean(activeExtra && stack.some(u => u.id === activeExtra.unitId));
      const signature = JSON.stringify([tile, stack, cover, item, chosen, action?.targetId, stack.some(u => u.id === current?.id), hasExtraHost ? [activeExtra.id, Boolean(activeExtra.solo)] : null, bodies.map(b => b.id), stack.map(u => [u.id, portraitFor(u.id), taunterSet?.has(u.id) ?? false, tauntStatusesOf(state, u).length > 0, u.cluster ? [u.cluster.count, u.cluster.maxCount] : null, (state.telegraphs ?? []).filter(tg => tg.actorId === u.id).map(tg => tg.id)]), media.map(zone => [zone.medium, zone.name]), cellTelegraphs.map(t => [t.tg.id, t.tip]), className, disabled, label, answerable]);
      if (slot.signature === signature) continue;
      slot.signature = signature;
      cell.disabled = disabled;
      cell.className = className;
      if (isCovered && isTauntBlockedAoe) cell.dataset.rangePattern = '2';
      else delete cell.dataset.rangePattern;
      if (cellTelegraphs.length) {
        cell.dataset.telegraph = 'danger';
        cell.title = cellTelegraphs.map(t => t.tip).join('\n');
        cell.style.backgroundImage = 'repeating-linear-gradient(135deg, rgba(220,38,38,0.26) 0 6px, rgba(245,158,11,0.16) 6px 12px)';
        cell.style.boxShadow = 'inset 0 0 0 2px rgba(239,68,68,0.82)';
      } else {
        if (cell.dataset.telegraph) {
          delete cell.dataset.telegraph;
          cell.removeAttribute('title');
          cell.style.backgroundImage = '';
          cell.style.boxShadow = '';
        }
      }
      cell.dataset.terrainType = tile.kind;
      cell.dataset.terrainZ = tile.z;
      cell.dataset.terrainElev = tile.z < 0 ? 'neg' : tile.z >= 2 ? 'pos2' : 'pos1';
      for (const [name, v] of [['unitId', unit?.id], ['coverId', cover?.id], ['interactiveId', item?.id]]) {
        if (v) cell.dataset[name] = v; else delete cell.dataset[name];
      }
      cell.setAttribute('aria-pressed', String(entityChoices ? !!entitySelected : chosen));
      cell.setAttribute('aria-label', label);
      if (answerable) cell.setAttribute('aria-describedby', 'pending-ask-prompt');
      else cell.removeAttribute('aria-describedby');
      slot.z.textContent = tile.kind !== 'wall' && tile.z ? `z${sign(tile.z)}` : '';
      const dead = bodies.map(body => {
        const { node } = token(body.name, '†', tile.z, 'tactical-corpse', body.team);
        node.dataset.corpseId = body.id;
        Object.assign(node.style, { filter: 'grayscale(1)', opacity: '.55', pointerEvents: 'none' });
        node.setAttribute('aria-label', `${body.name}的尸体`);
        return node;
      });
      slot.units.dataset.stack = String(stack.length);
      slot.units.replaceChildren(...dead, ...stack.map(u => unitToken(state, u, tile.z, action ? action.targetId === u.id : selected === u.id, u.id === current?.id, taunterSet)),
        ...[cover && featureToken(cover, tile.z, true), item && featureToken(item, tile.z, false)].filter(Boolean));
      const marks = media.map(zone => {
        const mark = el('span', 'ft-medium-mark', MEDIUM_MARKS[zone.medium]);
        mark.dataset.medium = zone.medium;
        mark.title = zone.name;
        mark.setAttribute('aria-hidden', 'true');
        return mark;
      });
      slot.features.replaceChildren(...marks, ...(tile.kind !== 'floor' ? [el('span', 'tactical-cell-tag', tile.kind === 'wall' ? '#' : '坡')] : []));
    }
    $('terrain-inspector').textContent = inspection;
  }

  function bar(stat, cur, max, label = `${stat.toUpperCase()} ${cur}/${max}`) {
    const node = el('span', `ft-bar ${stat}`);
    node.style.setProperty('--ratio', ratio(cur, max));
    node.append(el('i'), el('span', '', label));
    return node;
  }

  function appendMovementCarry(bars, unit, state) {
    const mb = movementBudget(state, unit);
    if (!(mb.subCell && mb.maxCells === 0)) bars.append(bar('move', state.outcome ? 0 : mb.remainingCells, Math.max(1, mb.maxCells), `移动 ${state.outcome ? 0 : mb.remainingCells}/${mb.maxCells} 格`));
    if (mb.subCell && mb.scaleSuppressed && !mb.currentCarryPermille) {
      bars.append(el('span', '', '尺度压制（限同格）'));
    } else if (mb.currentCarryPermille || mb.subCell) {
      bars.append(bar('sp', mb.currentCarryPermille, 1000, `蓄步 ${mb.currentCarryPermille / 10}%`));
    }
  }

  function queuedExtraTurnsByUnit(state) {
    const map = new Map();
    for (const ticket of state.vm?.extraTurnQueue ?? []) {
      const unit = ticket?.unitId ? get(state.units, ticket.unitId) : null;
      if (!unit || unit.hp <= 0 || unit.fled) continue;
      if (!map.has(ticket.unitId)) map.set(ticket.unitId, []);
      map.get(ticket.unitId).push(ticket);
    }
    return map;
  }

  function formatQueuedBadge(tickets) {
    const count = tickets.length;
    const afterCount = tickets.filter(t => t.timing !== 'round_end').length;
    const roundEndCount = tickets.filter(t => t.timing === 'round_end').length;
    const soloCount = tickets.filter(t => t.solo === true).length;
    const timingKey = afterCount && roundEndCount ? 'mixed' : roundEndCount ? 'round_end' : 'after_current';
    const shortLabel = timingKey === 'mixed'
      ? `待×${count}·插队/轮末`
      : timingKey === 'round_end'
        ? `待×${count}·轮末`
        : `待×${count}·插队`;
    const parts = [
      afterCount ? `插队 ${afterCount} 次` : '',
      roundEndCount ? `轮末 ${roundEndCount} 次` : '',
      soloCount ? `含独占 ${soloCount} 次` : '',
    ].filter(Boolean);
    return {
      count,
      timingKey,
      shortLabel,
      detailTitle: `待执行额外回合 ×${count}${parts.length ? `（${parts.join('，')}）` : ''}`,
    };
  }

  function effectiveBudget(state, unit, owner) {
    if (!unit) return { ap: 0, apMax: 2, attackLeft: 0, actionLeft: 0, attackQuota: 1, actionQuota: 1, ended: false, unstarted: false };
    const anchorId = unit.turnAnchorId ?? unit.id;
    const shared = !state.vm?.activeExtraTurn ? state.vm?.sharedTurn : null;
    const ended = Boolean(shared?.ended?.includes(anchorId));
    const unstarted = Boolean(!state.vm?.activeExtraTurn && owner && anchorId !== owner.id
      && !shared?.started?.includes(anchorId));
    const overflow = Math.max(0, (unit.turnQuota?.attack ?? 1) - 1) + Math.max(0, (unit.turnQuota?.action ?? 1) - 1);
    const rawApMax = Math.max(0, Number.isFinite(unit.apMax) ? unit.apMax : 2);
    if (state.outcome || ended) {
      const apMax = unstarted ? Math.max(0, rawApMax - overflow) : rawApMax;
      return { ap: 0, apMax, attackLeft: 0, actionLeft: 0, attackQuota: 1, actionQuota: 1, ended, unstarted };
    }
    if (unstarted) {
      const apMax = Math.max(0, rawApMax - overflow);
      return { ap: apMax, apMax, attackLeft: 1, actionLeft: 1, attackQuota: 1, actionQuota: 1, ended: false, unstarted: true };
    }
    const ap = Math.max(0, Number.isFinite(unit.ap) ? unit.ap : 0);
    const attackQuota = Math.max(1, Math.min(4, unit.turnQuota?.attack ?? 1));
    const actionQuota = Math.max(1, Math.min(4, unit.turnQuota?.action ?? 1));
    const attackLeft = Math.max(0, attackQuota - (unit.used?.attack ?? 0));
    const actionLeft = Math.max(0, actionQuota - (unit.used?.action ?? 0));
    return { ap, apMax: rawApMax, attackLeft, actionLeft, attackQuota, actionQuota, ended: false, unstarted: false };
  }

  function renderTurnOrder(state, current, selected) {
    const node = $('turn-order');
    const old = new Map([...node.children].map(b => [b.dataset.unitId, b]));
    const activeExtra = state.vm?.activeExtraTurn ?? null;
    const queuedMap = queuedExtraTurnsByUnit(state);
    const orderIds = state.order ?? [];
    const inOrder = new Set(orderIds);
    const entries = [];
    if (current && !inOrder.has(current.id)) entries.push({ id: current.id, offOrder: 'active' });
    for (const id of orderIds) entries.push({ id, offOrder: null });
    for (const id of queuedMap.keys()) {
      if (!inOrder.has(id) && id !== current?.id) entries.push({ id, offOrder: 'queued' });
    }
    const chips = entries.map(({ id, offOrder }) => {
      const u = get(state.units, id);
      if (!u) return null;
      const chip = old.get(id) ?? Object.assign(el('button'), { type: 'button' });
      chip.className = `turn-chip${u.hp <= 0 ? ' is-defeated' : ''}`;
      chip.dataset.unitId = id; chip.dataset.faction = u.team;
      delete chip.dataset.extraTurn;
      delete chip.dataset.extraSolo;
      delete chip.dataset.extraQueued;
      delete chip.dataset.offOrder;
      if (offOrder) chip.dataset.offOrder = offOrder;
      chip.replaceChildren(el('span', 'chip-face', Array.from(u.name)[0]), el('span', '', u.name.split(' · ')[0]));
      if (u.cluster) {
        const cPill = el('span', 'ft-linked-count ft-cluster-pill', `${u.cluster.count}/${u.cluster.maxCount}`);
        cPill.dataset.clusterCount = String(u.cluster.count);
        chip.append(cPill);
      }
      const count = linkedUnitsOf(state, id).length;
      if (count) chip.append(el('span', 'ft-linked-count', `+${count}`));
      const titleParts = [`${side(u.team)} ${u.name}${u.cluster ? ` (${u.cluster.count}/${u.cluster.maxCount})` : ''}`, `生命 ${u.hp}/${u.maxHp}`];
      const isExtraActive = Boolean(activeExtra && activeExtra.unitId === id);
      if (isExtraActive) {
        chip.dataset.extraTurn = 'active';
        const activeBadge = el('span', 'ft-extra-badge is-active', '⚡ 额外回合');
        activeBadge.dataset.extraBadge = 'active';
        chip.append(activeBadge);
        if (activeExtra.solo === true) {
          chip.dataset.extraSolo = 'true';
          const soloBadge = el('span', 'ft-extra-solo', '独占');
          soloBadge.dataset.extraSolo = 'true';
          chip.append(soloBadge);
          titleParts.push('额外回合进行中（独占）');
        } else {
          titleParts.push('额外回合进行中');
        }
      }
      const queued = queuedMap.get(id) ?? [];
      if (queued.length) {
        const info = formatQueuedBadge(queued);
        chip.dataset.extraQueued = String(info.count);
        const queuedBadge = el('span', 'ft-extra-badge is-queued', info.shortLabel);
        queuedBadge.dataset.extraBadge = 'queued';
        queuedBadge.dataset.extraCount = String(info.count);
        queuedBadge.dataset.extraTiming = info.timingKey;
        queuedBadge.title = info.detailTitle;
        chip.append(queuedBadge);
        titleParts.push(info.detailTitle);
      }
      const taunts = tauntStatusesOf(state, u);
      if (taunts.length) {
        chip.dataset.taunted = 'true';
        const srcNames = [...new Set(taunts.map(s => sourceUnitName(state, s.sourceId)).filter(Boolean))].join('、');
        titleParts.push(`被【${srcNames || '敌方'}】嘲讽`);
      } else {
        delete chip.dataset.taunted;
      }
      chip.title = titleParts.join(' · ');
      chip.setAttribute('aria-current', String(id === current?.id));
      chip.setAttribute('aria-pressed', String(id === selected));
      return chip;
    }).filter(Boolean);
    node.replaceChildren(...chips);
    node.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  }

  function renderSquad(state, owner, actor, ui) {
    const node = $('linked-squad');
    const collaborate = $('linked-collaborate');
    const soloExtra = state.vm?.activeExtraTurn?.solo === true;
    const inExtra = Boolean(state.vm?.activeExtraTurn);
    const rawMembers = owner && !state.outcome && !isAiControlled(state, owner) && !soloExtra
      ? (inExtra
        ? [owner, ...linkedTurnMembers(state, owner.id)]
        : sharedSquadUnits(state))
      : [];
    const members = rawMembers.filter(unit => unit.team === owner?.team && !isAiControlled(state, unit));
    const linkablePets = owner && !state.outcome && !isAiControlled(state, owner) && !soloExtra
      ? linkedTurnMembers(state, owner.id).filter(unit => unit.team === owner.team && !isAiControlled(state, unit))
      : [];
    node.hidden = soloExtra || members.length < 2;
    collaborate.hidden = soloExtra || !linkablePets.length;
    node.inert = !!ui.busy || !!ui.askLocked;
    collaborate.disabled = node.inert || soloExtra || !linkablePets.length;
    collaborate.setAttribute('aria-pressed', String(!soloExtra && !!ui.autoCollaborate));
    if (node.hidden) {
      if (node.children.length) node.replaceChildren();
      return;
    }
    const previous = new Map([...node.children].map(button => [button.dataset.actorId, button]));
    const buttons = members.map(unit => {
      const button = previous.get(unit.id) ?? Object.assign(el('button', 'game-button'), { type: 'button' });
      button.dataset.actorId = unit.id;
      button.setAttribute('aria-pressed', String(unit.id === actor?.id));
      const move = rulesPreview(state, { type: 'move', actorId: unit.id });
      const budget = effectiveBudget(state, unit, owner);
      const { ap, apMax, attackLeft, actionLeft, ended } = budget;
      const remaining = !ended && move.ok ? move.moveRemaining ?? 0 : 0;
      const skipped = unit.statuses?.downed || unitSkipped(state, unit);
      button.disabled = ended || skipped || unit.hp <= 0 || unit.fled;
      button.className = `game-button${ended ? ' is-ended' : ''}${skipped ? ' is-skipped' : ''}`;
      button.title = `${unit.name} · ${ap}/${apMax} AP · 攻击 ×${attackLeft} · 动作 ×${actionLeft} · 移 ${remaining} 格`;
      button.replaceChildren(el('span', 'chip-face', Array.from(unit.name)[0]), el('span', '', `${unit.name} · ${ap} AP · 移 ${remaining} 格`));
      return button;
    });
    if (buttons.length !== node.children.length || buttons.some((button, i) => button !== node.children[i])) node.replaceChildren(...buttons);
  }

  function renderActor(state, u, owner) {
    const node = $('actor-card');
    if (!u) {
      node.replaceChildren(el('span', 'muted', '等待行动'));
      delete node.dataset.faction;
      delete node.dataset.extraTurn;
      delete node.dataset.extraSolo;
      return;
    }
    const activeExtra = state.vm?.activeExtraTurn ?? null;
    const isExtraPhase = Boolean(activeExtra && owner && activeExtra.unitId === owner.id);
    node.dataset.faction = u.team;
    if (isExtraPhase) {
      node.dataset.extraTurn = 'active';
      if (activeExtra.solo === true) node.dataset.extraSolo = 'true';
      else delete node.dataset.extraSolo;
    } else {
      delete node.dataset.extraTurn;
      delete node.dataset.extraSolo;
    }
    const name = el('div', 'ft-actor-name');
    name.append(el('span', '', u.cluster ? `${u.name} (${u.cluster.count}/${u.cluster.maxCount})` : u.name), el('small', '', `${side(u.team)} · 第 ${state.round} 回合`));
    if (isExtraPhase) {
      const badge = el('span', 'ft-extra-badge is-active', '⚡ 额外回合');
      badge.dataset.extraBadge = 'active';
      name.append(badge);
      if (activeExtra.solo === true) {
        const solo = el('span', 'ft-extra-solo', '独占');
        solo.dataset.extraSolo = 'true';
        name.append(solo);
      }
    }
    const bars = el('div', 'ft-bars');
    bars.append(bar('hp', u.hp, u.maxHp), bar('mp', u.mp, u.maxMp), bar('sp', u.sp, u.maxSp));
    appendMovementCarry(bars, u, state);
    const meta = el('div', 'ft-actor-meta');
    const { ap, apMax, attackLeft, actionLeft, attackQuota, actionQuota } = effectiveBudget(state, u, owner);
    const total = Math.max(apMax, ap);
    const crystals = el('span', 'ft-ap-meter', '');
    crystals.dataset.ap = String(ap);
    crystals.dataset.apMax = String(apMax);
    crystals.setAttribute('aria-label', `剩余 ${ap} / ${apMax} AP`);
    crystals.title = `行动力 ${ap} / ${apMax} AP（2 AP 重型技能需同时消耗 1 攻击槽与 1 动作槽）`;
    if (total === 0) {
      crystals.append(el('span', '', '行动力 '), el('span', 'ap-crystal-count', '0 / 0'));
    } else if (total <= AP_CRYSTAL_DOM_LIMIT) {
      crystals.append(el('span', '', '行动力 '), ...Array.from({ length: total }, (_, i) => el('span', `ap-crystal${i >= ap ? ' is-used' : ''}`, i < ap ? '◆' : '◇')));
    } else {
      crystals.dataset.apCompact = 'true';
      crystals.append(el('span', '', '行动力 '), el('span', 'ap-crystal-count', `◆ ${ap} / ${apMax}`));
    }
    meta.append(crystals);
    const slotChip = el('span', 'ft-chip ft-slot-chip', `攻击 ×${attackLeft} · 动作 ×${actionLeft}`);
    slotChip.dataset.attackRemaining = String(attackLeft);
    slotChip.dataset.actionRemaining = String(actionLeft);
    slotChip.dataset.attackQuota = String(attackQuota);
    slotChip.dataset.actionQuota = String(actionQuota);
    if (attackQuota > 1 || actionQuota > 1) slotChip.dataset.quotaBoosted = 'true';
    slotChip.title = `攻击槽剩余 ${attackLeft}/${attackQuota} · 动作槽剩余 ${actionLeft}/${actionQuota}`;
    meta.append(slotChip);
    if (u.cluster) {
      const cChip = el('span', 'ft-chip ft-cluster-chip', `集群 ${u.cluster.count}/${u.cluster.maxCount} · 齐射 ×${clusterAttackCount(u)}`);
      cChip.title = `单兵生命上限 ${Math.round(u.cluster.unitMaxHp)}`;
      meta.append(cChip);
    }
    const queued = queuedExtraTurnsByUnit(state).get(u.id) ?? [];
    if (queued.length) {
      const info = formatQueuedBadge(queued);
      const queuedChip = el('span', 'ft-chip ft-extra-badge is-queued', info.shortLabel);
      queuedChip.dataset.extraBadge = 'queued';
      queuedChip.dataset.extraCount = String(info.count);
      queuedChip.dataset.extraTiming = info.timingKey;
      queuedChip.title = info.detailTitle;
      meta.append(queuedChip);
    }
    if (u.moraleState && u.moraleState !== 'steady') meta.append(el('span','ft-chip',`战意${moraleLabels[u.moraleState]}`));
    if (u.sprinting === true) {
      const sprintChip = el('span', 'ft-chip', '🏃 疾跑暴露（距离修正×1.5）');
      sprintChip.dataset.statusId = 'sprinting';
      meta.append(sprintChip);
    }
    for (const s of values(u.statuses)) {
      const tplId = s.templateId ?? s.id;
      const isTaunt = hasTauntFlag(state, s);
      const sourceName = s.sourceId ? sourceUnitName(state, s.sourceId) : '';
      const labelText = isTaunt
        ? `⚑ ${s.name ?? tplId}${s.stacks > 1 ? ` ×${s.stacks}` : ''}${sourceName ? ` ← ${sourceName}` : ''}`
        : `${tplId === 'downed' ? `🆘${s.remainingTurns}` : tplId === 'overwatch' ? '⌖' : tplId === 'dipped' ? '✦' : ''}${statusText(s, state)}`;
      const chip = el('span', 'ft-chip', labelText);
      chip.dataset.statusId = tplId;
      if (isTaunt) chip.dataset.taunt = 'true';
      meta.append(chip);
    }
    node.replaceChildren(el('span', 'ft-actor-face', Array.from(u.name)[0]), name, bars, meta);
  }

  function renderUnitCard(state, u, inspected) {
    const node = $('unit-card');
    if (inspected && !u) {
      node.replaceChildren(el('p', '', inspected.material ? coverText(inspected) : interactiveText(inspected)));
      return;
    }
    if (!u) { node.replaceChildren(el('p', 'muted', '点击棋盘上的单位或顶部的先攻头像查看情报。')); return; }
    const head = el('div', 'ft-card-head');
    const face = el('span', 'ft-actor-face', Array.from(u.name)[0]);
    head.dataset.faction = u.team;
    const title = el('div');
    const tile = state.grid[u.y][u.x];
    title.append(el('strong', '', u.cluster ? `${u.name} (${u.cluster.count}/${u.cluster.maxCount})` : u.name), el('div', 'muted', `${side(u.team)} · 战意：${u.protagonist ? '自主' : moraleLabels[u.moraleState ?? 'steady']} · 位于 (${u.x}, ${u.y})${tile.z ? `，高度 ${tile.z}` : ''} · 朝向 ${ARROWS[u.facing?.join(',')] ?? '·'}${u.hp ? '' : ' · 已倒下'}`));
    head.append(face, title);
    const wrap = el('div', 'ft-actor'); wrap.dataset.faction = u.team; wrap.style.width = '100%';
    wrap.append(head);
    const bars = el('div', 'ft-bars');
    bars.append(bar('hp', u.hp, u.maxHp), bar('mp', u.mp, u.maxMp), bar('sp', u.sp, u.maxSp));
    appendMovementCarry(bars, u, state);
    const stats = el('div', 'ft-kv');
    for (const [id, label] of Object.entries(STAT_NAMES)) { const s = el('span', '', label); s.prepend(el('b', '', u.stats[id])); stats.append(s); }
    const template = get(state.equipment, get(state.items, u.weapon)?.templateId);
    const melee = (template?.range ?? 1.5) <= 2 && !Object.values(template?.pools ?? {}).some(pool => pool.reloadable);
    const standing = unitStandingStats(state, u);
    const weaponTemplate = get(state.equipment, get(state.items, u.mainHand ?? u.weapon)?.templateId);
    const weaponType = weaponTemplate?.damage?.type ?? weaponTemplate?.damageType;
    const defenseTypes = typedDefenseText(u, state.customElements);
    const creatureRaw = [u.creatureType].flat().filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean);
    const creatureSeen = new Set();
    const creatureUnique = creatureRaw.filter(v => { const k = v.toLowerCase(); if (creatureSeen.has(k)) return false; creatureSeen.add(k); return true; });
    const [creaturePrimary, ...creatureRest] = creatureUnique;
    const creatureFact = creaturePrimary ? `种族：${creaturePrimary}${creatureRest.length ? `（${creatureRest.join(' / ')}）` : ''}` : '';
    const clusterFact = u.cluster ? `集群：${u.cluster.count}/${u.cluster.maxCount} 人（单兵 HP ${Math.round(u.cluster.unitMaxHp)} · 普攻阶梯 ×${clusterAttackCount(u)}）` : '';
    const formationFacts = (u.skills ?? []).map(sid => get(state.skills, sid)).filter(sk => sk?.formation).map(sk => {
      const cur = u.cluster?.count ?? 0, okForm = Boolean(u.cluster && cur >= sk.formation.minCount);
      const bonus = okForm ? (sk.formation.bonusPower ?? 0) * (cur - sk.formation.minCount) : 0;
      return okForm
        ? `[战阵] ${sk.name}：需≥${sk.formation.minCount}人${bonus > 0 ? `（当前 +${bonus} 威力）` : ''}`
        : `[战阵] ${sk.name}：需≥${sk.formation.minCount}人（当前不足）`;
    });
    const facts = el('p', 'muted', [clusterFact, ...formationFacts, creatureFact, `护甲 ${standing.armor}`, `闪避 ${sign(standing.dodge)}`, `移动 ${u.move} 格`, `体型 ${bodySizeLabel(u)}`, `高度 z=${elevation(state, u)}${u.altitude ? `（离地 ${u.altitude}）` : ''}`, weaponType ? `武器元素：${elementLabel(weaponType, state.customElements)}` : '', ...defenseTypes.map(text => `元素防护：${text}`), `持械：${stanceLabel[u.stance] ?? '未指定'}${u.stance === 'greatsword' ? `·${u.greatswordMode === 'defensive' ? '沉势' : '攻势'}` : ''}${u.stance === 'attunement' ? `（道具剩 ${u.attunementCharges} 次）` : ''}`,
      `奖励骰 ${u.bonusDice ?? 0}/2`, u.hp && melee ? (u.reactionAvailable === false ? '本轮借机攻击已用' : '可以借机攻击') : ''].filter(Boolean).join(' · '));
    if (creaturePrimary) {
      facts.dataset.creatureType = creaturePrimary;
      if (creatureRest.length) facts.title = `种族：${creatureUnique.join(' · ')}`;
    }
    const statusList = el('ul', 'ft-list');
    for (const s of values(u.statuses)) {
      const li = el('li');
      const originText = s.originClass && s.originClass !== 'other' && ORIGIN_CLASS_NAMES[s.originClass] ? ` [${ORIGIN_CLASS_NAMES[s.originClass]}]` : '';
      const durText = duration(s);
      const srcText = s.sourceId ? ` · 来源：${sourceUnitName(state, s.sourceId)}` : '';
      li.append(el('b', '', statusText(s, state)), document_text(`${originText}${durText ? ` ${durText}` : ''}${srcText}`));
      if (s.description) li.append(el('p', '', s.description));
      if (s.amount != null) li.append(el('p', '', `剩余 ${s.amount} 点`));
      statusList.append(li);
    }
    if (!statusList.children.length) statusList.append(el('li', 'muted', '没有状态'));
    const gear = el('ul', 'ft-list');
    for (const id of [...new Set([u.mainHand, u.offHand, u.shield, u.weapon, ...(u.gear ?? [])])].filter(Boolean)) {
      const inst = get(state.items, id), tpl = get(state.equipment, inst?.templateId);
      const li = el('li'); li.dataset.instanceId = id;
      li.append(el('b', '', tpl?.name ?? id));
      const counters = Object.entries(inst?.pools ?? {}).map(([k, id]) => `${resourceLabel(k)} ${state.pools?.[id]?.current ?? 0}`);
      if (counters.length) li.append(document_text(` · ${counters.join(' · ')}`));
      const text = [tpl?.description, ...(tpl?.rules ?? []).map(effectLabel)].filter(Boolean).join('；');
      if (text) li.append(el('p', '', text));
      gear.append(li);
    }
    if (!gear.children.length) gear.append(el('li', 'muted', '徒手'));
    const bag = el('ul', 'ft-list');
    bag.dataset.unitBag = u.id;
    const bagSkillCost = tpl => {
      const mp = tpl.mp ?? tpl.resourceCost?.mp;
      const sp = tpl.sp ?? tpl.resourceCost?.sp;
      const hp = tpl.resourceCost?.hp;
      return [tpl.ap ? `${tpl.ap} AP` : '', hp ? `${hp} HP` : '', mp ? `${mp} MP` : '', sp ? `${sp} SP` : ''].filter(Boolean).join(' / ');
    };
    for (const [id, count] of Object.entries(u.inventory ?? {})) {
      const tpl = get(state.skills, id);
      if (!(count > 0) || !tpl?.backpackItem) continue;
      const li = el('li');
      li.dataset.bagSkillId = id;
      li.append(el('b', '', `${tpl.name ?? id} ×${count}`));
      const hasEffect = Boolean(tpl.damage || tpl.heal || (tpl.rules ?? []).some(r => r.hook === 'active' || r.program?.length));
      const rangeText = tpl.range === 0 || tpl.target === 'self' ? '自身' : tpl.range != null ? `射程 ${tpl.range}` : '';
      const meta = [tpl.quality, bagSkillCost(tpl), rangeText, ...(tpl.rules ?? []).map(effectLabel)].filter(Boolean).join(' · ');
      if (meta || !hasEffect) {
        const p = el('p', '', meta);
        if (!hasEffect) {
          if (meta) p.append(document_text(' · '));
          p.append(el('span', 'ft-bag-pending', '待标准化'));
        }
        li.append(p);
      }
      bag.append(li);
    }
    for (const id of u.bagWeapons ?? []) {
      const inst = get(state.items, id), tpl = get(state.equipment, inst?.templateId);
      const li = el('li');
      li.dataset.bagWeaponId = id;
      li.append(el('b', '', `[备用] ${tpl?.name ?? id}`));
      const counters = Object.entries(inst?.pools ?? {}).map(([k, pid]) => `${resourceLabel(k)} ${state.pools?.[pid]?.current ?? 0}`);
      if (counters.length) li.append(document_text(` · ${counters.join(' · ')}`));
      const text = [tpl?.description, ...(tpl?.rules ?? []).map(effectLabel)].filter(Boolean).join('；');
      if (text) li.append(el('p', '', text));
      bag.append(li);
    }
    const permanentZone = z => z.persistent || z.durationType === 'persistent' || z.durationType === 'until_removed';
    const zones = values(state.zones).filter(z => (permanentZone(z) || !(z.remainingTurns <= 0)) && zoneContains(state, z, u));
    const policy = u.reactionPolicy ?? 'auto';
    const reaction = el('button', 'game-button ft-reaction-policy', `反应：${{ auto: '自动', ask: '询问', hold: '保留' }[policy]}`);
    reaction.type = 'button';
    reaction.dataset.reactionPolicy = policy;
    reaction.dataset.actorId = u.id;
    reaction.disabled = !rulesPreview(state, { type: 'reaction_policy', actorId: u.id, policy }).ok;
    const parts = [wrap, bars, stats, facts, reaction, el('h3', 'ft-section', '状态'), statusList, el('h3', 'ft-section', '装备'), gear];
    if (bag.children.length) parts.push(el('h3', 'ft-section', '背包'), bag);
    if (zones.length) parts.push(el('h3', 'ft-section', '所处区域'), el('p', '',
      zones.map(z => `${z.name}${permanentZone(z) ? '（常驻）' : `（剩余 ${z.remainingTurns} 轮）`}`).join('；')));
    node.replaceChildren(...parts);
  }
  const document_text = t => doc.createTextNode(t);

  function renderFeatures(state) {
    const list = [...values(state.covers).map(c => [`🧱 ${coverText(c)}`, c]), ...values(state.interactives).map(i => [`✴️ ${interactiveText(i)}`, i])];
    const ul = el('ul', 'ft-list');
    for (const [text, f] of list) ul.append(el('li', '', `${text} · 位于 (${f.x}, ${f.y})`));
    $('feature-cards').replaceChildren(ul);
  }

  function renderLog(state) {
    if (state.logs.length === logCount && last?.state?.scenarioId === state.scenarioId) return false;
    const node = $('combat-log');
    const stick = node.parentElement ? node.parentElement.scrollHeight - node.parentElement.scrollTop - node.parentElement.clientHeight < 40 : true;
    const entries = narrateAll(state.logs.slice(-160), state);
    const out = [];
    let round = null;
    for (const e of entries) {
      if (e.round !== round) { round = e.round; out.push(el('div', 'ft-log-round', `第 ${round} 回合`)); }
      if (e.quiet || !e.lines.length) {
        const row = el('div', `ft-log-entry${e.quiet ? ' is-quiet' : ''}`); row.dataset.tone = e.tone;
        const t = el('div', 'ft-log-title'); t.append(el('span', 'ft-log-icon', e.icon), el('span', '', e.title)); row.append(t);
        out.push(row);
        continue;
      }
      const row = el('details', 'ft-log-entry'); row.dataset.tone = e.tone;
      const summary = el('summary'); summary.append(el('span', 'ft-log-icon', e.icon), el('span', '', e.title));
      const ul = el('ul'); for (const line of e.lines) ul.append(el('li', '', line));
      row.append(summary, ul);
      out.push(row);
    }
    node.replaceChildren(...(out.length ? out : [el('p', 'muted', '战斗还没开始。')]));
    if (stick && node.parentElement) node.parentElement.scrollTop = node.parentElement.scrollHeight;
    const grew = logCount >= 0 && state.logs.length > logCount;
    logCount = state.logs.length;
    return grew;
  }

  /** 目标浮卡里的战术预览：全部写成句子。 */
  function renderPreview(state, action, hover, range, p, actor) {
    const node = $('tactical-preview');
    const lines = [];
    const line = (text, cls) => { const d = el('div', `preview-line${cls ? ` ${cls}` : ''}`); if (typeof text === 'string') d.textContent = text; else d.append(...text); lines.push(d); return d; };
    if (!actor || !action) { node.replaceChildren(); return; }
    const label = p?.name ?? range?.name ?? ACTION_LABELS[action.type] ?? '动作';
    const cost = [range?.ap ? `${range.ap} AP` : '', range?.mp ? `${range.mp} MP` : '', range?.sp ? `${range.sp} SP` : ''].filter(Boolean).join(' + ');
    const head = [el('b', '', label)];
    if (cost) head.push(document_text(`，消耗 ${cost}`));
    if (range?.shape && range.shape !== 'single') head.push(document_text(`，${SHAPES[range.shape] ?? range.shape}`));
    line(head);
    if (p?.kind === 'barrel') line(`爆炸波及 ${p.cells.length} 格，可能伤及友方。`);
    if (range?.rules?.length) line(`效果：${range.rules.map(effectLabel).join('；')}`);
    if (action.type === 'brace' && range?.ok) line(`${range.coverId ? `借助${get(state.covers, range.coverId)?.name ?? '掩体'}` : '原地'}防御：受到伤害减少 ${pct(range.reduction)}，持续 ${range.turns} 回合`);
    if (range?.ammo != null) line(`弹药 ${range.ammo}${range.capacity ? ` / ${range.capacity}` : ''}`);
    const extraMp = p?.aoeExtraMpCost ?? p?.aoeExtraMp ?? range?.aoeExtraMpCost ?? 0;
    const extraSp = p?.aoeExtraSpCost ?? p?.aoeExtraSp ?? range?.aoeExtraSpCost ?? 0;
    const deltaP = p?.aoeDeltaP ?? range?.aoeDeltaP;
    if (extraMp > 0 || extraSp > 0) {
      const extra = [extraMp > 0 ? `${extraMp} MP` : '', extraSp > 0 ? `${extraSp} SP` : ''].filter(Boolean).join(' + ');
      const dp = Number.isFinite(deltaP) ? (Number.isInteger(deltaP) ? `${deltaP}` : Number(deltaP).toFixed(1)) : `${deltaP ?? 0}`;
      line(`跨度附加消耗 +${extra}（ΔP=${dp}，不足扣至0仍可施放）`);
    }
    if (p?.ok === false) line(`✖ ${p.error}`, 'is-warning');
    else if (range?.ok === false) line(`✖ ${range.error}`, 'is-warning');
    else {
      const mandatoryIds = p?.mandatoryTaunterIds ?? range?.mandatoryTaunterIds;
      if (Array.isArray(mandatoryIds) && mandatoryIds.length > 0 && HOSTILE_ACTIONS.has(action.type)) {
        const names = mandatoryIds.map(id => sourceUnitName(state, id)).filter(Boolean).join('、');
        if (names) line(`⚑ 受嘲讽约束：须指向或覆盖【${names}】`);
      }
    }
    if (hover && p) {
      const geo = [];
      if (p.bankedProgress != null) geo.push(`蓄步进度将达到 ${p.bankedProgress / 10}%`);
      else if (p.steps) geo.push(`走 ${p.steps} 格${p.remainingCellsAfter != null ? `（走后剩 ${p.remainingCellsAfter} 格）` : ''}`);
      if (Number.isFinite(p.distance)) geo.push(`距离 ${p.distance.toFixed(1)} 格${p.range != null ? `（射程 ${p.range}）` : ''}`);
      if (p.dz) geo.push(p.dz > 0 ? `目标高出 ${p.dz}` : `目标低 ${-p.dz}`);
      if (p.teleport) geo.push(`瞬移到 (${p.teleport.x}, ${p.teleport.y})`);
      if (geo.length) line(geo.join('，'));
      if (p.ok) {
        const reactions = surfaceReactionLines(p.surfaceImpact);
        if (reactions.length) line(`环境连锁：${reactions.join('、')}`, 'is-surface-impact');
      }
      if (p.opportunities?.length) line(`⚠ 借机风险：${p.opportunities.map(o => `${o.name}（你离开 ${o.from.x},${o.from.y} 时出手）`).join('、')}。改用「撤离」可以避免。`, 'is-warning');
      if (p.ok && action.type === 'disengage') line('撤离：这次移动不会引发借机攻击。');
      for (const t of p.targets ?? []) {
        const row = line([el('b', '', t.name)]);
        if (t.damageType) row.dataset.damageType = t.damageType;
        const bits = [];
        let chance = null;
        if (t.saveStat) {
          chance = 1 - t.saveChance;
          bits.push(`对方需要${STAT_NAMES[t.saveStat] ?? t.saveStat}豁免（d20 ${sign(t.saveBonus)}，至少 ${t.saveDC}），生效率 ${pct(chance)}`);
        } else if (t.automatic) bits.push('必定命中');
        else if (Number.isFinite(t.hitChance)) {
          chance = t.hitChance;
          const dice = t.tierAdvantage > 0
            ? '层级优势（2d20取高）'
            : t.tierAdvantage < 0
              ? '层级劣势（2d20取低）'
              : t.advantage > 0
                ? '优势（掷两颗取高）'
                : t.advantage < 0
                  ? '劣势（掷两颗取低）'
                  : 'd20';
          const prefix = `命中率 ${pct(t.hitChance)}：${dice} + `;
          if ((t.ruleset ?? state.ruleset) === 'sandbox' || t.kind === 'cover') bits.push(`${prefix}命中 ${sign(t.accuracy)}，目标阈值 ${t.defense}`);
          else {
            const net = t.dodgeBonus ? `攻方命中 ${sign(t.attackAccuracy ?? t.accuracy + t.dodgeBonus)} − 守方闪避 ${sign(t.dodgeBonus)} = 净修正 ${sign(t.accuracy)}` : `净命中 ${sign(t.accuracy)}`;
            bits.push(`${prefix}${net}（≥4 擦伤 / ≥11 有效 / ≥20 暴击）`);
          }
          if (t.accuracySources) bits.push(`命中中的体型修正 ${sign(t.accuracySources.size)}`);
        }
        const targetUnit = get(state.units, t.recipientId ?? t.id) ?? get(state.units, t.id);
        const mcVal = t.mc ?? targetUnit?.mc ?? 1;
        let clusterAreaNote = '';
        if (targetUnit?.cluster && Number.isFinite(t.nHit) && (t.nHit > 1 || (range?.shape && range.shape !== 'single'))) {
          const pair = t.damage ?? t.damagePreview;
          let casNote = '';
          if (Array.isArray(pair) && pair.length === 2 && targetUnit.cluster.unitMaxHp > 0) {
            const calcCas = dmg => Math.max(0, targetUnit.cluster.count - (targetUnit.hp - dmg <= 0 ? 0 : Math.ceil((targetUnit.hp - dmg) / targetUnit.cluster.unitMaxHp - 1e-9)));
            const cLo = calcCas(pair[0]), cHi = calcCas(pair[1]);
            if (cHi > 0) casNote = `，预计减员 ${cLo === cHi ? cLo : `${cLo}–${cHi}`} 人`;
          }
          clusterAreaNote = mcVal >= 2 && t.colossusAreaScale && t.colossusAreaScale !== 1
            ? `巨兽集群范围承伤 ×${t.areaTotalScale ?? (t.colossusAreaScale * t.nHit)}（MC ${mcVal} × 覆盖 ${t.shapeCoverage ?? 1} × 命中 ${t.nHit}/${targetUnit.cluster.count}${casNote}）`
            : `集群范围命中 ×${t.nHit}（命中 ${t.nHit}/${targetUnit.cluster.count} 人${t.shapeCoverage != null ? ` · 覆盖 ${pct(t.shapeCoverage)}` : ''}${casNote}）`;
        }
        const clusterVolleyNote = Number.isFinite(t.clusterStrikes) && actor?.cluster
          ? `集群齐射 ×${t.clusterStrikes}${t.clusterDisrupted ? '（阵型受扰 −1）' : ''}`
          : '';
        const mods = [
          t.tierAdvantage > 0 && !(t.advantage > 0) ? '层级优势（2d20取高）' : '',
          t.tierAdvantage < 0 && !(t.advantage < 0) ? '层级劣势（2d20取低）' : '',
          t.tierIgnoreDodge ? '层级压制：无视正闪避' : '',
          t.incapacitatedTarget || t.isIncapacitated ? '失能目标：无视正闪避 · 保底勉强(0.8×)' : '',
          t.sprintingTarget ? '守方疾跑：距离修正 ×1.5' : '',
          clusterVolleyNote,
          clusterAreaNote || (t.colossusAreaScale != null && t.colossusAreaScale !== 1 ? `巨兽范围承伤 ×${t.colossusAreaScale}（MC ${mcVal} × 覆盖 ${t.shapeCoverage ?? 1}）` : ''),
          t.intentSuppressedByCluster ? '集群无单一要害，部位/致死意图不生效' : '',
          t.coverId ? `被${get(state.covers, t.coverId)?.name ?? '掩体'}遮挡 −${t.cover}` : '',
          t.highGround ? (t.highGround > 0 ? `居高临下 ${sign(t.highGround)}` : `仰攻 ${t.highGround}`) : '',
          t.flanked ? '夹击' : '',
          t.backstab ? '背刺' : '',
          t.recipientId && t.recipientId !== t.id ? `${get(state.units, t.recipientId)?.name ?? t.recipientId}会替它挡下` : '',
          t.shield ? `对方有 ${t.shield} 点护盾` : '',
        ].filter(Boolean);
        if (mods.length) bits.push(mods.join('，'));
        const dmgInterval = interval(t.damage ?? t.damagePreview) ?? (typeof t.damagePreview === 'number' || typeof t.damagePreview === 'string' ? String(t.damagePreview) : null);
        if (t.heal) bits.push(`治疗 ${interval(t.heal)}`);
        else if (dmgInterval) bits.push(`${t.execution ? '处决：忽略闪避，命中至少平暴击。' : ''}命中后${t.damageType ? `${elementLabel(t.damageType, state.customElements)} ` : ''}伤害约 ${dmgInterval}${t.hits > 1 ? `（${t.hits} 段合计）` : ''}${t.savedDamage ? `（豁免成功则 ${interval(t.savedDamage)}）` : ''}${t.effectiveDamageFormula ? ` [${t.effectiveDamageFormula}]` : ''}`);
        if (t.immunity) bits.push(`${elementLabel(t.damageType, state.customElements)}免疫`);
        else if (t.resistance) bits.push(`${elementLabel(t.damageType, state.customElements)}抗性 ${pct(t.resistance)}`);
        else if (t.vulnerability) bits.push(`${elementLabel(t.damageType, state.customElements)}易伤 +${pct(t.vulnerability)}`);
        row.append(el('div', '', bits.join('。')));
        if (chance != null) {
          const odds = el('div', 'ft-odds'), track = el('span', 'ft-odds-bar'), fill = el('i');
          fill.style.setProperty('--p', chance); track.append(fill); odds.append(track, el('span', '', pct(chance)));
          row.append(odds);
        }
      }
    }
    node.replaceChildren(...lines);
  }

  function render(state, ui = {}) {
    if (!state) return;
    const current = currentUnit(state);
    const selected = ui.selectedId ?? current?.id;
    const action = ui.action ?? null, hover = ui.hover ?? null;
    const actor = get(state.units, ui.actorId) ?? current;
    const canAct = !ui.waitingToStart && !ui.busy && !ui.askLocked && current && !state.outcome
      && !isAiControlled(state, current) && !isAiControlled(state, actor);
    if (!previewScope || previewScope.state !== state || previewScope.revision !== ui.revision) previewScope = { state, revision: ui.revision };
    const run = cmd => canAct ? previewCached(previewScope, { ...cmd, actorId: actor.id }) : null;
    const fresh = last?.state !== state;
    const actorChanged = last?.actorId !== actor?.id;
    const currentChanged = last?.currentId !== current?.id;
    if (fresh || actorChanged || last?.sprint !== ui.sprint || last?.canAct !== canAct) {
      const cells = p => new Set((p?.ok ? p.cells : []).map(c => key(c.x, c.y)));
      const atkPreview = run({ type: 'attack' });
      baseline = {
        move: cells(run({ type: ui.sprint ? 'sprint' : 'move' })),
        attack: cells(atkPreview),
        interact: cells(run({ type: 'interact' })),
        mandatoryTaunters: atkPreview?.mandatoryTaunterIds ?? atkPreview?.taunterIds ?? [],
      };
    }
    const range = action ? run({ type: action.type, ...(action.skillId ? { skillId: action.skillId } : {}) }) : null;
    const aimed = ['move', 'sprint', 'disengage', 'jump', 'help', 'attack', 'skill', 'interact', 'lock_on', 'grapple', 'disarm', 'trip', 'push', 'shield_bash', 'suppress'].includes(action?.type);
    let result = ui.previewResult ?? null;
    if (aimed && hover && !result) {
      const sameCell = action.x === hover.x && action.y === hover.y;
      let nextTargetId = sameCell ? action.targetId : hover.targetId;
      if (!sameCell && !nextTargetId && actor) {
        const hoverUnits = values(state.units).filter(u => u.hp > 0 && !u.fled && u.x === hover.x && u.y === hover.y);
        nextTargetId = (hoverUnits.find(u => u.team !== actor.team) ?? hoverUnits[0])?.id;
      }
      const cmd = { ...action, x: hover.x, y: hover.y };
      if (nextTargetId) cmd.targetId = nextTargetId;
      else delete cmd.targetId;
      result = run(cmd);
    }
    const previewTaunters = [
      ...(result?.taunterIds ?? []),
      ...(result?.mandatoryTaunterIds ?? []),
      ...(range?.mandatoryTaunterIds ?? []),
      ...(range?.taunterIds ?? []),
      ...(baseline.mandatoryTaunters ?? []),
    ];
    const focusUnit = get(state.units, selected) ?? actor;
    const fallbackTaunters = [
      ...liveTaunterIdsOf(state, actor),
      ...(focusUnit && focusUnit.id !== actor?.id ? liveTaunterIdsOf(state, focusUnit) : []),
    ];
    const taunterSet = new Set(previewTaunters.length ? [...previewTaunters, ...fallbackTaunters] : fallbackTaunters);
    const actionTaunterList = [
      ...(result?.taunterIds ?? []),
      ...(result?.mandatoryTaunterIds ?? []),
      ...(range?.mandatoryTaunterIds ?? []),
      ...(range?.taunterIds ?? []),
      ...(HOSTILE_ACTIONS.has(action?.type) ? [...taunterSet] : []),
    ];
    const actionTaunterSet = new Set(action ? actionTaunterList : []);
    if (fresh) {
      const battleKind = Object.keys(moraleTypes).find(k => moraleTypes[k] === state.battleType);
      $('battle-title').textContent = battleKind ? `${state.title} · ${battleKind}${state.battleType === 'guard' ? '（蓝方坚守五轮）' : ''}` : state.title;
      const scale = state.scale ?? {};
      const formatM = value => value >= 1000 ? `${value / 1000}km` : `${value}m`;
      const width = scale.width ?? state.grid[0].length, height = scale.height ?? state.grid.length, cellM = scale.cellM ?? 2;
      $('round-badge').textContent = `第 ${state.round} 回合 · ${width}×${height} · 1格=${formatM(cellM)} (${formatM(width * cellM)}×${formatM(height * cellM)})`;
      renderFeatures(state);
    }
    if (fresh || currentChanged || last?.selected !== selected) renderTurnOrder(state, current, selected);
    if (fresh || actorChanged || currentChanged) renderActor(state, actor, current);
    if (fresh || actorChanged || currentChanged || last?.canAct !== canAct || last?.autoCollaborate !== ui.autoCollaborate || last?.busy !== ui.busy || last?.askLocked !== ui.askLocked) renderSquad(state, current, actor, ui);
    $('sprint-indicator').textContent = ui.sprint ? '疾跑范围已显示 · 充能疾跑耗 1 AP（动作槽）' : '';
    renderBoard(state, { selected, action, hover, preview: result, current, askLocked: ui.askLocked, askCells: ui.askCells, entityChoices: ui.entityChoices, taunterSet, actionTaunterSet });
    if (ui.target || (action && hover)) renderPreview(state, action, hover, range, result, actor);
    if (fresh || last?.selected !== selected || last?.inspectedId !== ui.inspectedId) {
      const feature = get(state.covers, ui.inspectedId) ?? get(state.interactives, ui.inspectedId);
      renderUnitCard(state, feature ? null : get(state.units, selected), feature);
    }
    const extraSuffix = state.vm?.activeExtraTurn ? '额外回合' : '行动';
    $('battle-status').textContent = state.outcome
      ? (state.outcome === 'draw' ? '战斗结束：平局' : `战斗结束：${state.outcome === 'blue' ? '我方胜利' : '敌方胜利'}`)
      : ui.askLocked || ui.waitingToStart ? ''
        : state.pendingPreempt ? '先制宣告窗口 (+40)：可预支本回合槽位提前架起警戒/姿态，或直接跳过先制'
          : canAct ? '点击格子选择目标，再选要做的事' : current ? `${current.name} 正在${extraSuffix}……` : '';
    last = { state, canAct, selected, actorId: actor?.id, currentId: current?.id, autoCollaborate: ui.autoCollaborate, inspectedId: ui.inspectedId, sprint: ui.sprint, busy: ui.busy, askLocked: ui.askLocked };
  }

  /** 按钮可用性不等动画，总是立刻跟随真实战局。 */
  function renderControls(state, waitingToStart = false) {
    if (!state) return;
    const current = currentUnit(state);
    const askLocked = !waitingToStart && !!state.vm?.pendingAsk;
    $('turn-controls').hidden = askLocked;
    $('turn-order').inert = askLocked;
    for (const button of root.querySelectorAll('[data-open-drawer]')) button.disabled = askLocked;
    const aiControlled = isAiControlled(state, current);
    $('end-turn').textContent = state.pendingPreempt ? '跳过先制 (+40)' : '结束回合';
    $('end-turn').disabled = waitingToStart || askLocked || !current || !!state.outcome || aiControlled;
    $('ai-step').disabled = waitingToStart || askLocked || !!state.outcome || !aiControlled;
    $('undo-button').disabled = waitingToStart;
  }

  return { render, renderControls, renderLog };
}
