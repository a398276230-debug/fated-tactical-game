// 战斗日志 → 玩家可读的叙述。纯函数，不触碰 DOM，便于测试。
// 每条叙述：{ type, tone, icon, title, lines[], roll?, quiet, actorId, targetId }
// roll 用于“骰子卡”演出：
//   { kind:'d20', label, dice, kept, mode, modifier, total, verdict, tone, note? }
//   { kind:'versus', label, left:{name,dice,bonus,total}, right:{...}, verdict, tone }
//   { kind:'chance', label, chance, rolled, verdict, tone }
import { getStatusTemplate } from '../core/combat.js';
import { ratingFor } from '../core/combat_protocol.js';
import { BUILTIN_DAMAGE_TYPES, elementLabel } from '../core/elements.js';

export const DAMAGE_TYPES = Object.freeze(Object.fromEntries(BUILTIN_DAMAGE_TYPES.map(type => [type, elementLabel(type)])));
export const STAT_NAMES = Object.freeze({ str: '力量', agi: '敏捷', con: '体质', int: '智力', spi: '精神' });
export const ORIGIN_CLASS_NAMES = Object.freeze({ physical: '物理', magic: '魔法', mental: '精神', environment: '环境', mechanism: '机制', other: '其他' });
export const ASCENSION_TIER_NAMES = Object.freeze({
  faint_element: '微弱要素', full_element: '完整要素',
  faint_authority: '微弱权能', full_authority: '完整权能',
  faint_law: '微弱法则', full_law: '完整法则',
  divine_seat: '神位', divine_kingdom: '神国',
});
const MANEUVERS = { grapple: '擒抱', disarm: '缴械', trip: '绊摔', push: '推撞' };
const INTENT_NAMES = { normal: '常规', function: '机能限制', core: '核心要害', kill: '抹杀', concept: '概念破碎' };
import { resourceLabel } from '../core/resource_names.js';
import { proseNumber, attributionLine, choiceProse, movementProgressText } from '../core/log-attribution.js';

const sign = n => (n > 0 ? `+${n}` : `${n}`);
const pct = n => `${Math.round(n * 100)}%`;
const num = n => (Number.isInteger(n) ? `${n}` : Number(n).toFixed(1));
const table = (t, id) => (t && id != null && Object.hasOwn(t, id) ? t[id] : undefined);

export function nameOf(state, id) {
  if (id == null) return '某人';
  const unit = table(state?.units, id);
  if (unit) {
    const name = unit.name ?? String(id);
    const duplicate = Object.values(state.units ?? {}).some(other => other.id !== id && other.name === name);
    return duplicate ? `${name}〔${id}〕` : name;
  }
  return table(state?.covers, id)?.name ?? table(state?.interactives, id)?.name ?? String(id);
}

export function teamOf(state, id) { return table(state?.units, id)?.team ?? null; }

export function statusInfo(state, id, templateId) {
  return getStatusTemplate(state, templateId ?? id) ?? getStatusTemplate(state, id) ?? { name: templateId ?? id };
}

/** 判断一组 d20 的取法。 */
export function diceMode(dice, kept, { advantages = 0, disadvantages = 0, bonusDice = 0 } = {}) {
  if (!Array.isArray(dice) || dice.length <= 1) return 'normal';
  if (dice.length === 3) return 'middle';
  const hi = Math.max(...dice), lo = Math.min(...dice);
  if (hi !== lo) return kept === hi ? 'advantage' : 'disadvantage';
  return advantages + bonusDice > disadvantages ? 'advantage' : 'disadvantage';
}

export function describeDice(dice, kept, mode) {
  if (!Array.isArray(dice) || !dice.length) return `骰值 ${kept}`;
  if (mode === 'normal') return `掷 d20，得 ${kept}`;
  const label = { advantage: `优势：掷 ${dice.length} 颗 d20 取高`, disadvantage: `劣势：掷 ${dice.length} 颗 d20 取低`, middle: '掷 3 颗 d20 取中间值' }[mode];
  return `${label}（${dice.join('、')}），得 ${kept}`;
}

function ratingLine(total, rating) {
  if (!rating) return null;
  const base = ratingFor(total);
  const result = base.name === rating.name ? `评级「${rating.name}」` : `基础评级「${base.name}」，最终评级「${rating.name}」`;
  return `合计 ${total}，${result}，伤害 ×${rating.multiplier}`;
}

function rollEntry(state, log) {
  const d = log.detail ?? {};
  const attacker = nameOf(state, log.actor), target = nameOf(state, d.targetId);
  const kept = d.selected ?? d.dice?.[0];
  const mode = diceMode(d.dice, kept, d);
  const guaranteedMiss = Boolean(d.guaranteedMiss);
  const incap = Boolean(d.incapacitatedTarget || d.isIncapacitated);
  const verdict = guaranteedMiss ? '绝对闪避' : d.critical ? '暴击' : d.hit ? '命中' : '未命中';
  const tone = d.critical ? 'crit' : d.hit ? 'hit' : 'miss';
  const lines = [describeDice(d.dice, kept, mode)];
  if (guaranteedMiss) lines.push('触发绝对闪避：强制失手');
  const atk = d.attackAccuracy ?? (d.accuracy + (d.dodgeBonus ?? 0));
  const ignored = (d.ignoreDodge || d.tierIgnoreDodge || incap) && d.rawDodgeBonus;
  if (Number.isFinite(d.accuracy)) {
    const summary = d.dodgeBonus ? `攻方命中 ${sign(atk)} − 守方闪避 ${sign(d.dodgeBonus)} = 净修正 ${sign(d.accuracy)}`
      : `命中修正 ${sign(d.accuracy)}${ignored ? `（无视守方闪避 ${sign(d.rawDodgeBonus)}）` : ''}`;
    lines.push(`${summary}，合计 ${d.total}`);
  }
  const factors = [];
  if (d.tierAdvantage > 0) factors.push('层级优势（2d20取高）');
  else if (d.tierAdvantage < 0) factors.push('层级劣势（2d20取低）');
  if (d.distanceTier?.name && Number.isFinite(d.distance)) factors.push(`距离 ${num(d.distance)} 格（${d.distanceTier.name}）`);
  if (d.sprintingTarget) factors.push('守方疾跑：距离修正 ×1.5');
  if (d.highGround) factors.push(d.highGround > 0 ? `居高临下 ${sign(d.highGround)}` : `仰攻 ${sign(d.highGround)}`);
  if (d.cover) factors.push(`被${d.coverId ? nameOf(state, d.coverId) : '掩体'}遮挡 −${d.cover}`);
  if (d.flanked) factors.push('夹击 +2');
  if (d.arc === 'back') factors.push('从背后出手');
  const src = d.accuracySources ?? {};
  for (const [label, value] of [['面板命中', src.explicit], ['体型', src.size], ['受击暴露', src.incomingAccuracy], ['检定加值', src.checkBonus], ['战意', src.morale], ['检定前修正', d.bonusDelta]]) {
    if (value) factors.push(`${label} ${sign(value)}`);
  }
  if (d.dodgeBonus) factors.push(`守方闪避 ${d.dodgeBonus > 0 ? `−${d.dodgeBonus}` : sign(-d.dodgeBonus)}`);
  if (d.tierIgnoreDodge) factors.push('层级压制：无视正闪避');
  if (incap) factors.push('失能目标：无视正闪避 · 保底勉强(0.8×)');
  if (ignored) factors.push(`无视闪避（原 ${sign(d.rawDodgeBonus)}）`);
  if (d.execution) factors.push('处决免闪避');
  if (d.guaranteedMissArmed && !guaranteedMiss) factors.push('绝对闪避已就绪');
  if (d.ascensionTier && ASCENSION_TIER_NAMES[d.ascensionTier]) factors.push(`位格：${ASCENSION_TIER_NAMES[d.ascensionTier]}`);
  if (factors.length) lines.push(`修正来源：${factors.join('，')}`);
  if (kept === 1) lines.push(d.hit ? (incap ? '天然 1：失能目标保底「勉强」（0.8×）命中' : '天然 1：本次仍命中') : '天然 1：失手');
  else if (kept === 20) lines.push('天然 20：必定暴击');
  const rl = ratingLine(d.total, d.rating);
  if (rl && (kept !== 1 || (d.hit && incap))) lines.push(rl);
  if (d.intent && d.intent.required === false && d.intent.name && d.intent.name !== '常规') lines.push(`意图：${d.intent.name}`);
  return {
    tone, icon: d.critical ? '💥' : d.hit ? '⚔️' : '💨',
    title: `${attacker} 攻击 ${target}：${verdict}${d.hit && d.rating?.name && !d.critical ? `（${d.rating.name}）` : ''}`,
    lines, targetId: d.targetId,
    roll: { kind: 'd20', label: `${attacker} → ${target} · 命中评级`, dice: d.dice ?? [kept], kept, mode, modifier: d.accuracy ?? 0,
      modifierLabel: d.dodgeBonus ? `净修正（攻${sign(atk)} / 闪${sign(d.dodgeBonus)}）` : '命中修正', total: d.total,
      verdict: guaranteedMiss ? '绝对闪避 · 失手' : d.critical ? `暴击！${d.rating?.name ? `「${d.rating.name}」` : ''}` : d.hit ? `命中「${d.rating?.name ?? '有效'}」` : kept === 1 ? '天然 1 · 失手' : '未命中', tone,
      note: d.rating?.multiplier && d.hit ? `伤害 ×${d.rating.multiplier}` : null },
  };
}

function damageEntry(state, log) {
  const d = log.detail ?? {};
  const pick = k => d[k] ?? d.details?.[k];
  const target = nameOf(state, d.targetId);
  const damageType = d.damageType ?? d.type;
  const typeLabel = damageType ? elementLabel(damageType, state?.customElements) : null;
  const hitIndex = pick('hitIndex'), totalHits = pick('totalHits') ?? pick('hits');
  const hitTag = Number.isFinite(totalHits) && totalHits > 1 && Number.isFinite(hitIndex) ? `[第 ${hitIndex}/${totalHits} 段]` : null;
  const colossusScale = pick('colossusAreaScale'), shapeCov = pick('shapeCoverage');
  const clusterStrikes = pick('clusterStrikes'), nHit = pick('nHit');
  const casualties = pick('casualties') ?? 0;
  const cBefore = pick('clusterCountBefore'), cAfter = pick('clusterCountAfter'), cMax = pick('clusterMaxCount');
  const isReactive = Boolean(pick('reactive') || pick('reactiveChain'));
  const ascensionTier = pick('ascensionTier');
  const lines = [];
  const dice = d.dice;
  if (dice && typeof dice === 'object') {
    if (dice.count) lines.push(`基础伤害 ${dice.count}d${dice.sides}（${dice.rolls.join(' + ')}）${dice.bonus ? ` + ${dice.bonus}` : ''} = ${dice.value}`);
    else if (Number.isFinite(dice.value)) lines.push(`基础伤害 ${dice.value}`);
  }
  const mults = [];
  if (d.ratingMultiplier && d.ratingMultiplier !== 1) mults.push(`评级「${d.rating}」×${d.ratingMultiplier}`);
  if (d.intent?.multiplier && d.intent.multiplier !== 1) mults.push(`意图 ×${d.intent.multiplier}`);
  if (d.attackMultiplier && d.attackMultiplier !== 1) mults.push(`攻击加成 ×${num(d.attackMultiplier)}`);
  if (d.multiplier && d.multiplier !== 1) mults.push(`增伤 ×${num(d.multiplier)}`);
  if (d.stanceScale && d.stanceScale !== 1) mults.push(`架势 ×${d.stanceScale}`);
  if (Number.isFinite(clusterStrikes) && clusterStrikes > 1) mults.push(`集群齐射 ×${clusterStrikes}`);
  if (Number.isFinite(colossusScale) && colossusScale !== 1) mults.push(`巨兽范围承伤 ×${num(colossusScale)}${shapeCov != null ? `（覆盖 ${shapeCov}）` : ''}`);
  if (Number.isFinite(nHit) && nHit > 1) mults.push(`集群波及 ×${nHit}${Number.isFinite(cBefore) ? `（命中 ${nHit}/${cBefore} 人）` : ''}`);
  if (d.shatter) mults.push(`碎冰 +${pct(d.shatter)}`);
  if (d.vulnerability) mults.push(`易伤 +${pct(d.vulnerability)}`);
  if (d.reduction) mults.push(`减伤 −${pct(d.reduction)}`);
  if (d.attributeReduction) mults.push(`体魄减伤 −${pct(d.attributeReduction)}`);
  if (d.armorMultiplier && d.armorMultiplier < .995) mults.push(`护甲 −${pct(1 - d.armorMultiplier)}`);
  if (mults.length) lines.push(`倍率：${mults.join('，')}`);
  if (typeLabel) lines.unshift(`伤害类型：${typeLabel}`);
  if (hitTag) lines.unshift(`多段连击：${hitTag}`);
  else if (Number.isFinite(totalHits) && totalHits > 1) lines.unshift(`多段连击：共 ${totalHits} 段`);
  if (d.resistance || d.vulnerability || d.immunity) {
    const defenses = [d.immunity ? '免疫' : '', d.resistance ? `抗性 −${pct(d.resistance)}` : '', d.vulnerability ? `易伤 +${pct(d.vulnerability)}` : ''].filter(Boolean);
    if (defenses.length) lines.push(`目标防护：${defenses.join('，')}`);
  }
  if (d.absorbed) lines.push(`护盾吸收 ${d.absorbed} 点`);
  if (isReactive) lines.push('反应链伤害（禁止二次链式触发）');
  if (ascensionTier && ASCENSION_TIER_NAMES[ascensionTier]) lines.push(`位格：${ASCENSION_TIER_NAMES[ascensionTier]}`);
  if (casualties > 0) lines.push(`兵力减员 −${casualties} 人${Number.isFinite(cAfter) && Number.isFinite(cMax) ? `（剩余 ${cAfter}/${cMax}）` : ''}`);
  if (Number.isFinite(d.hpBefore)) lines.push(`生命 ${proseNumber(d.hpBefore)} → ${proseNumber(d.hpAfter)}`);
  const rawTitle = log.text ?? '';
  const title = hitTag && !rawTitle.includes(hitTag) ? `${hitTag} ${rawTitle}`.trim() : rawTitle;
  return { tone: 'damage', icon: '🩸', title, lines, targetId: d.targetId, amount: d.amount ?? 0, damageType, damageTypeLabel: typeLabel,
    hitIndex, totalHits, reactive: isReactive, colossusAreaScale: colossusScale };
}

function saveCheck(state, who, c) {
  const stat = STAT_NAMES[c.saveStat] ?? c.saveStat;
  return `${who} ${stat}豁免：d20 得 ${c.saveRoll} ${sign(c.saveBonus)} = ${c.saveTotal}，需要 ${c.saveDC} → ${c.saved ? '通过' : '失败'}`;
}

function saveEntry(state, log) {
  const d = log.detail ?? {};
  const who = nameOf(state, d.targetId);
  const tone = d.saved ? 'save-pass' : 'save-fail';
  const base = { tone, icon: d.saved ? '🛡️' : '⚠️', title: `${who}${d.saved ? '通过' : '未通过'}豁免`, targetId: d.targetId };
  if (d.contest) {
    const { attack: a, defense: b, dc } = d.contest;
    return { ...base, lines: [saveCheck(state, nameOf(state, log.actor), a), saveCheck(state, who, b), `两者差值需小于 ${dc} 才算抵抗成功`],
      roll: { kind: 'versus', label: `${who} · 对抗豁免`, verdict: d.saved ? '抵抗成功' : '抵抗失败', tone,
        left: { name: nameOf(state, log.actor), dice: [a.saveRoll], bonus: a.saveBonus, total: a.saveTotal },
        right: { name: who, dice: [b.saveRoll], bonus: b.saveBonus, total: b.saveTotal } } };
  }
  if (Array.isArray(d.checks)) {
    return { ...base, lines: [...d.checks.map(c => saveCheck(state, who, c)), d.mode === 'all' ? '需要全部通过' : '任一通过即可'],
      roll: { kind: 'd20', label: `${who} · 多重豁免`, dice: d.checks.map(c => c.saveRoll), kept: d.checks[0]?.saveRoll, mode: 'normal',
        modifier: d.checks[0]?.saveBonus ?? 0, total: d.checks[0]?.saveTotal, verdict: d.saved ? '豁免通过' : '豁免失败', tone } };
  }
  const stat = STAT_NAMES[d.saveStat] ?? d.saveStat ?? '';
  return { ...base, lines: [saveCheck(state, who, d)],
    roll: { kind: 'd20', label: `${who} · ${stat}豁免`, dice: [d.saveRoll], kept: d.saveRoll, mode: 'normal', modifier: d.saveBonus ?? 0,
      modifierLabel: `${stat}加值`, total: d.saveTotal, target: d.saveDC, targetLabel: '难度', verdict: d.saved ? '豁免通过' : '豁免失败', tone } };
}

function versus(state, log, label, success, verdictYes, verdictNo) {
  const d = log.detail ?? {};
  const left = nameOf(state, log.actor), right = nameOf(state, d.targetId);
  const lt = d.attackerTotal ?? d.attackerRoll, rt = d.defenderTotal ?? d.defenderRoll;
  const tone = success ? 'hit' : 'miss';
  return {
    tone, icon: success ? '✊' : '✋', title: log.text, targetId: d.targetId,
    lines: [`${left}：d20 得 ${d.attackerRoll}${d.attackerTotal != null && d.attackerTotal !== d.attackerRoll ? `，合计 ${d.attackerTotal}` : ''}`,
      `${right}：d20 得 ${d.defenderRoll}${d.defenderTotal != null && d.defenderTotal !== d.defenderRoll ? `，合计 ${d.defenderTotal}` : ''}`,
      `${lt} 对 ${rt} → ${success ? verdictYes : verdictNo}`],
    roll: { kind: 'versus', label, verdict: success ? verdictYes : verdictNo, tone,
      left: { name: left, dice: [d.attackerRoll], bonus: (d.attackerTotal ?? d.attackerRoll) - d.attackerRoll, total: lt },
      right: { name: right, dice: [d.defenderRoll], bonus: (d.defenderTotal ?? d.defenderRoll) - d.defenderRoll, total: rt } },
  };
}

const MOVE_VERBS = { move: '移动', sprint: '疾跑', disengage: '撤离' };

export function narrate(log, state) {
  const d = log?.detail ?? {};
  const actor = nameOf(state, log?.actor);
  const base = { type: log?.type, tone: 'info', icon: '◆', title: log?.text ?? '', lines: [], quiet: false, actorId: log?.actor ?? null, targetId: d.targetId ?? null };
  const cause = attributionLine(d);
  const out = extra => ({ ...base, ...extra, ...(cause ? { lines: [...(extra.lines ?? []), cause] } : {}) });
  switch (log?.type) {
    case 'initiative': {
      const rows = [...(d.initiative ?? [])].sort((a, b) => b.total - a.total);
      return out({ icon: '🎲', tone: 'turn', title: '投掷先攻，决定行动顺序',
        lines: rows.map((r, i) => `${i + 1}. ${nameOf(state, r.unitId)}：d20 得 ${r.roll} + 敏捷 ${r.agility}${r.flatInit ? ` ${sign(r.flatInit)}` : ''} = ${num(r.total)}`) });
    }
    case 'initiative_order': return out({ icon: '🔀', lines: (d.order ?? []).length ? [`新顺序：${d.order.map(id => nameOf(state, id)).join(' → ')}`] : [] });
    case 'extra_turn_queued': {
      const recipient = nameOf(state, d.unitId ?? log.actor);
      const giver = d.sourceId && d.sourceId !== d.unitId ? nameOf(state, d.sourceId) : null;
      const timingTag = d.timing === 'round_end' ? '轮末' : '';
      const soloTag = d.solo ? '独占' : '';
      const kind = `${timingTag}${soloTag}额外回合`;
      const title = giver ? `${giver}授予${recipient}一个${kind}` : `${recipient}获得一个${kind}`;
      const timingLine = d.timing === 'round_end' ? '时机：本轮结束前执行' : '时机：当前回合结束后插队执行';
      const lines = [timingLine, ...(d.solo ? ['独占回合：仅自身可行动和攻击'] : [])];
      return out({ tone: 'turn', icon: '⚡', title, lines, targetId: d.unitId ?? d.targetId ?? null });
    }
    case 'turn':
      return d.extraTurn
        ? out({ tone: 'turn', icon: '⚡', title: `${actor}开始额外回合${d.solo ? '（独占）' : ''}`, lines: d.solo ? ['独占额外回合：仅自身可行动和攻击'] : [] })
        : out({ tone: 'turn', icon: '⏳', title: `轮到 ${actor} 行动`, quiet: true });
    case 'end': return out({ icon: '⏹', title: `${actor} 结束回合`, quiet: true });
    case 'warning': return out({ tone: 'status', icon: '⚠️', title: log.text || '规则提示', targetId: d.unitId ?? d.targetId ?? null });
    case 'skip': return out({ tone: 'status', icon: '💫', title: `${actor} 受控制，跳过本回合` });
    case 'action': return out({ icon: '▶', title: log.text, quiet: true });
    case 'choice': return out(d.choice ? choiceProse(d.choice, actor, id => nameOf(state, id)) : {});
    case 'move': case 'sprint': case 'disengage': {
      if (Number.isFinite(d.progressPermille)) {
        const verb = log.type === 'sprint' ? '疾跑推进' : '蓄步推进';
        return out({ tone: 'move', icon: '👣', title: `${actor}${verb}，跨区进度${movementProgressText(d.progressPermille)}` });
      }
      const steps = d.steps ?? d.path?.length ?? 0;
      return out({ tone: 'move', icon: d.interrupted ? '⛔' : '👣',
        title: `${actor}${MOVE_VERBS[log.type]} ${steps} 格${d.interrupted ? '，途中被拦下' : ''}`,
        lines: [`(${d.from?.x}, ${d.from?.y}) → (${d.to?.x}, ${d.to?.y})`, ...(log.type === 'disengage' ? ['撤离不会触发借机攻击'] : [])] });
    }
    case 'teleport': return out({ tone: 'move', icon: '✨', lines: [`(${d.from?.x}, ${d.from?.y}) → (${d.to?.x}, ${d.to?.y})`] });
    case 'knockback': return out({ tone: 'damage', icon: '💨', lines: d.to ? [`被推到 (${d.to.x}, ${d.to.y})`] : [] });
    case 'roll': return out(rollEntry(state, log));
    case 'damage': return out(damageEntry(state, log));
    case 'defeat': return out({ tone: 'defeat', icon: '☠️', title: `${nameOf(state, d.targetId)} 倒下了` });
    case 'heal': {
      const lines = d.dice?.count ? [`治疗量 ${d.dice.count}d${d.dice.sides}（${d.dice.rolls.join(' + ')}）${d.dice.bonus ? ` + ${d.dice.bonus}` : ''}`] : [];
      return out({ tone: 'heal', icon: '💚', amount: d.amount ?? 0, lines });
    }
    case 'status': {
      const s = statusInfo(state, d.statusId, d.templateId);
      const originLabel = d.originClass && d.originClass !== 'other' && ORIGIN_CLASS_NAMES[d.originClass] ? `[${ORIGIN_CLASS_NAMES[d.originClass]}]` : null;
      const sourceLabel = d.sourceId ? `来源：${nameOf(state, d.sourceId)}` : null;
      const ascensionLabel = d.ascensionTier && ASCENSION_TIER_NAMES[d.ascensionTier] ? `位格：${ASCENSION_TIER_NAMES[d.ascensionTier]}` : null;
      const stackNotice = d.stacksRemoved != null ? `减少 ${d.stacksRemoved} 层${d.stacks != null ? `，剩余 ${d.stacks} 层` : ''}` : null;
      return out({ tone: 'status', icon: s.icon ?? '◆',
        lines: [originLabel, sourceLabel, ascensionLabel, stackNotice, s.description,
          d.durationType === 'persistent' ? '跨战斗持续' : d.durationType === 'until_removed' ? '持续至解除'
            : Number.isInteger(d.remainingTurns) ? `持续 ${d.remainingTurns} 回合` : null,
          Number.isFinite(d.amount) ? `护盾 ${d.amount} 点` : null].filter(Boolean), statusName: s.name });
    }
    case 'expire': return out({ icon: '⌛', quiet: true });
    case 'status_patch': {
      const s = statusInfo(state, d.statusId, d.templateId);
      const originLabel = d.originClass && d.originClass !== 'other' && ORIGIN_CLASS_NAMES[d.originClass] ? `[${ORIGIN_CLASS_NAMES[d.originClass]}]` : null;
      const sourceLabel = d.sourceId ? `来源：${nameOf(state, d.sourceId)}` : null;
      const rem = d.stacks ?? d.remainingStacks ?? d.afterStacks;
      const stackLine = d.stacksRemoved != null ? `减少 ${d.stacksRemoved} 层${rem != null ? `，剩余 ${rem} 层` : ''}` : null;
      const lines = [originLabel, sourceLabel, stackLine].filter(Boolean);
      return out({
        tone: d.stacksRemoved != null ? 'status' : 'info',
        icon: '✎',
        quiet: d.stacksRemoved == null,
        title: log.text || (stackLine ? `${nameOf(state, d.targetId)} 的「${s.name}」${stackLine}` : ''),
        lines,
        statusName: s.name,
        stacksRemoved: d.stacksRemoved,
      });
    }
    case 'shield': return out({ tone: 'heal', icon: '🛡️', lines: d.remaining ? [`护盾剩余 ${d.remaining}`] : [] });
    case 'shield_break': return out({ tone: 'damage', icon: '💔' });
    case 'shatter': return out({ tone: 'crit', icon: '🧊', lines: d.multiplier ? [`这一击伤害 ×${d.multiplier}`] : [] });
    case 'intent': {
      const ok = d.success;
      return out({ tone: ok ? 'hit' : 'miss', icon: ok ? '🎯' : '🛡️',
        title: `意图「${d.name ?? INTENT_NAMES[d.intent] ?? d.intent}」${ok ? '成立' : '受阻'}`,
        lines: [`攻方：阶位 ${d.attackerBase} + 骰 ${d.attackerD20}${d.ratingBonus ? ` + 评级 ${d.ratingBonus}` : ''}${d.intentBonus ? ` ${d.intentBonus > 0 ? '+' : '−'} 意图加值 ${Math.abs(d.intentBonus)}` : ''} = ${d.attackerTotal}`,
          `守方：阶位 ${d.defenderBase} + d20 ${d.defenderD20} + 难度 ${d.intentDifficulty} = ${d.defenderTotal}`,
          ok ? `伤害 ×${d.multiplier}` : '意图落空，按普通命中结算'],
        roll: { kind: 'versus', label: `意图对抗 · ${d.name ?? ''}`, verdict: ok ? '意图成立' : '意图受阻', tone: ok ? 'hit' : 'miss',
          left: { name: actor, dice: [d.attackerD20], bonus: d.attackerTotal - d.attackerD20, total: d.attackerTotal },
          right: { name: nameOf(state, d.targetId), dice: [d.defenderD20], bonus: d.defenderTotal - d.defenderD20, total: d.defenderTotal } } });
    }
    case 'save': return out(saveEntry(state, log));
    case 'contest': return out(versus(state, log, `${MANEUVERS[d.maneuver] ?? '对抗'}检定`, d.success, `${MANEUVERS[d.maneuver] ?? ''}成功`, `${MANEUVERS[d.maneuver] ?? ''}失败`));
    case 'flee': return out(versus(state, log, '逃跑检定', d.success, '逃跑成功', '逃跑失败'));
    case 'morale': return out({ tone: (d.outcome ?? (d.shaken ? 'shaken' : 'routed')) === 'routed' ? 'defeat' : 'status', icon: '🏳️',
      lines: d.locked ? [log.text] : [log.text, `${d.recovered ? '生命恢复至阈值' : '生命低于阈值'} ${pct(d.threshold ?? 0)}`],
      roll: Number.isFinite(d.roll) ? { kind: 'd20', label: `${nameOf(state, d.targetId)} · 士气检定`, dice: [d.roll], kept: d.roll, mode: 'normal', modifier: 0, total: d.roll,
        verdict: d.outcome ? (d.roll >= 12 ? '坚守' : '溃逃') : (d.shaken ? '动摇' : '溃逃'), tone: d.roll >= 12 ? 'hit' : 'miss' } : undefined });
    case 'vm_check': {
      const tone = d.success ? 'hit' : 'miss';
      const [first] = d.outcomes;
      const verdict = d.success ? '成功' : '失败';
      const roll = d.outcomes.length !== 1 ? undefined : d.kind === 'chance'
        ? { kind: 'chance', label: `${actor} · 概率判定`, chance: first.difficulty / 100, rolled: first.roll / 100, verdict, tone }
        : { kind: 'd20', label: `${actor} · ${d.kind === 'contest' ? '对抗检定' : '检定'}`, dice: [first.roll], kept: first.roll,
          mode: 'normal', modifier: first.total - first.roll, total: first.total, target: first.difficulty,
          targetLabel: d.kind === 'contest' ? '对手合计' : '难度', verdict, tone };
      return out({ tone, icon: '🎲', roll });
    }
    case 'opportunity': return out({ tone: 'crit', icon: '⚡', title: `借机攻击！${log.text}` });
    case 'telegraph_declared': {
      const conds = [
        d.interruptOn?.shieldBreak ? '破盾' : '',
        d.interruptOn?.hardControl !== false ? '强控' : '',
        d.interruptOn?.damageThreshold > 0 ? `受击≥${d.interruptOn.damageThreshold}` : '',
      ].filter(Boolean).join(' / ');
      const lines = [
        d.lockedAim && d.mode === 'telegraph_delayed' ? `锁定坐标：(${d.lockedAim.x}, ${d.lockedAim.y})` : null,
        Number.isFinite(d.resolveInitiative) ? `结算刻度：先攻 ${num(d.resolveInitiative)}` : null,
        conds ? `打断条件：${conds}` : null,
      ].filter(Boolean);
      return out({ tone: 'status', icon: '◈', lines });
    }
    case 'telegraph_interrupted':
      return out({ tone: 'hit', icon: '✕', lines: d.cumDamageTaken > 0 ? [`预警期间累计受击 ${num(d.cumDamageTaken)}`] : [] });
    case 'telegraph_resolved':
      return out({ tone: d.dissipated ? 'info' : 'crit', icon: '✦' });
    case 'overwatch': return d.targetId
      ? out({ tone: 'crit', icon: '⚡', title: `守望射击！${log.text}` })
      : out({ tone: 'status', icon: '⌖', lines: Number.isFinite(d.watchRange) ? [`守望射程 ${d.watchRange} 格`] : [] });
    case 'counter': {
      const item = log.text.split(' · ')[0];
      return out({ icon: '◈', quiet: true, title: `${item} 的${resourceLabel(d.counterKey)} ${d.before} → ${d.after}` });
    }
    case 'cover_damage': return out({ tone: 'damage', icon: '🪵', lines: Number.isFinite(d.hpAfter) ? [`耐久 ${d.hpBefore} → ${d.hpAfter}`] : [] });
    case 'cover_break': return out({ tone: 'damage', icon: '🧱' });
    case 'cover_approach': return out({ icon: '🧱', quiet: true });
    case 'interact': return out({ tone: 'status', icon: '✴️' });
    case 'brace': case 'block': case 'guard': return out({ tone: 'status', icon: '🛡️' });
    case 'followup': return out({ tone: 'hit', icon: '⚔️' });
    case 'reveal': return out({ icon: '👁' });
    case 'cleanse': return out({ tone: 'heal', icon: '✨' });
    case 'nonlethal': return out({ tone: 'status', icon: '🤚' });
    case 'zone': return out({ tone: 'status', icon: '🌀', lines: d.damage ? [`受到 ${d.damage} 点伤害`] : [] });
    case 'zone_expire': return out({ icon: '🌀', quiet: true });
    case 'spawn': return out({ tone: 'status', icon: '🌱' });
    case 'deathrattle': return out({ tone: 'crit', icon: '💀' });
    case 'skill_cost': {
      const extraMp = d.aoeExtraMp ?? d.aoeExtraMpCost ?? 0;
      const extraSp = d.aoeExtraSp ?? d.aoeExtraSpCost ?? 0;
      const extraParts = [extraMp > 0 ? `+${extraMp} MP` : '', extraSp > 0 ? `+${extraSp} SP` : ''].filter(Boolean);
      const lines = extraParts.length ? [`跨度附加消耗 ${extraParts.join(' / ')}${d.aoeDeltaP != null ? `（ΔP=${num(d.aoeDeltaP)}）` : ''}`] : [];
      return out({ icon: '🩸', quiet: !extraParts.length, lines });
    }
    case 'item': return out({ tone: 'status', icon: '🧪', lines: Number.isFinite(d.remaining) ? [`剩余 ${d.remaining} 次`] : [] });
    case 'outcome': return out({ tone: 'outcome', icon: '🏁' });
    default: return out({});
  }
}

/** 把整份日志按轮次与行动单位分组，供日志抽屉使用。 */
export function narrateAll(logs, state) {
  return (logs ?? []).map((log, index) => ({ index, round: log.round, ...narrate(log, state) }));
}
