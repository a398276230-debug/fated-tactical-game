import { applyAction, canUnitUseItems, equippedActiveSkills, isAiControlled, isPassiveSkill, movementBudget, preview, resolveTauntState, skillAvailability, switchableWeapons } from './combat.js';
import { elevation, atBattleEdge } from './spatial.js';
import { activeTurnOwnerId, canRouteActor, currentTurnSerial, linkedTurnMembers } from './turn-routing.js';
import { chooseAction } from './ai.js';
import { aggregateModifiers } from './vm-carriers.js';
const RULES = `你是命定战术沙盘的敌方陪玩 AI。你的身份是 user 一方的对手，只控制当前连续行动的敌方角色，不替玩家做决定。
回合：turnUnitId 是当前宿主，turnSerial 标识独立回合。只控制 actorIds 列出的单位，allUnits 仅供观察。extraTurn 为 true 时只规划当前额外回合，solo 为 true 时仅宿主可动。额外回合有独立的移动、AP 和槽位预算，按本次输入重新决策。
连携：turnAnchorId 指向宿主。linked_each 各自用槽，linked_group 中同宿主同 summonGroup 的成员共享攻击和动作槽，移动力各自独立。end 结束宿主和连携成员的整个回合。
行动：ap 是剩余 AP，turnQuota 是本回合各槽总配额，used 是已用次数。攻击槽和动作槽默认各 1 次，同槽还有余额且 AP 足够时可再次行动并重新选目标。常规移动（move）消耗移动力预算、0 AP、不占槽位，在移动力耗尽前可分多次在行动前后自由走位；疾跑（sprint，追加一倍基础移动力并移动）、撤离（disengage，本次移动免借机且无视阻挡）、纵跃（jump，跨越低障与地面媒介，离敌仍吃借机）、蘸取（dip，邻接元素媒介或爆桶给武器附魔2回合）、守望（overwatch，敌方踏入射程且有视线时消耗反应射击）、急救（help，拉起相邻 downed 队友）、装填、互动、背包换装、架势和逃跑消耗 1 AP 并使用动作槽；普通攻击、技能攻击、战技（push 推撞 / trip 绊摔 / grapple 擒抱 / disarm 缴械，计体型差，推落断崖致坠伤倒地、撞向单位或掩体造成双向冲击）、压制和解除压制使用攻击槽；重型技能各使用 1 次攻击槽和动作槽（2 AP）。动作、技能和背包物品的实际 ap、slot、资源、次数与冷却以输入数据为准。
移动与蓄步：每个单位包含 moveRemaining（本回合剩余可走格数）、moveMax（本回合移动格上限）与 moveCarryPercent（跨区蓄步百分比）；movementCarry 按单位列出亚格状态下的当前百分比及原地 move（本回合限1次，0 AP）或 sprint（1 AP，动作槽）后可达到的百分比。
距离与高度：攻击和技能按三维欧氏距离 sqrt(dx²+dy²+dz²) 检查射程。z 是格子高度加单位离地高度。高处攻击低处时，远程攻击通常获得最多+1格射程，低处攻击高处时通常减少1格射程，实际值以技能/装备数据和预览规则为准。移动每跨一格有高度限制，平地通常只能跨1级高度，坡地可跨2级，墙不能通行。移动到高处或低处会消耗路径允许的动作预算，不能把二维相邻当作一定可达。
视线与隔断：墙体和非可站立格会阻断视线。攻击、远程技能、爆桶引爆和范围效果都要有通畅视线。范围技能以实际形状、半径、宽度、角度和三维距离取格，不能穿墙或隔断。环形以落点为中心并排除中心格，范围伤害可能波及友军。射程为 0 的扇形、锥形和直线沿施术者当前朝向展开。
掩体：掩体位于攻击者与目标的射线或目标迎击侧时生效，按掩体 cover 数值降低命中或保护目标。攻击者或目标比掩体高至少2级时可以越过该掩体，掩体不再提供遮挡。掩体有自己的 HP，可以被攻击或爆炸破坏，破坏后不再遮挡。不要把掩体当成墙，掩体通常不阻断视线，只改变命中与伤害条件。
区域：zones 是持续生效的区域规则；避免在敌方伤害、控制或减益区域内停留或结束移动。若当前身处敌方危险区域且未受定身限制，优先移动脱离后再出手；也可利用位移技能把敌人推入己方有利区域，或利用水洼导电、油污与毒雾引爆、蒸汽与浓烟遮挡远程视线来创造优势。
互动：祭坛需要相邻且有视线，消耗动作槽，按其声明的效果回复生命、MP、SP、护盾或状态。爆桶需要使用者的当前武器射程和视线，消耗攻击槽与弹药，按互动点声明的半径和伤害对范围内单位与掩体造成能量伤害，也可能波及友方。互动点使用一次后不可重复使用，必须依据输入里的 effect、radius、damage、x、y、z 判断，不能仅凭名称猜测。
全览：allUnits 列出场上每个单位的 id、名称、阵营、存活/撤离、三维位置、离地高度、HP/MP/SP及上限、行动槽、反应、战意、全部状态、当前装备、装备计数器、背包、技能、技能范围和可移动格。不要只看 units 中的当前敌方行动者。
战斗类型：切磋双方非致死并在低于30%生命时退场，竞技双方非致死至1生命出局，压制战只有压制方的压制动作留活口，守卫战蓝方坚持5轮。开战受惊（surprised）首轮跳过且无反应；开启濒死救援时蓝方首次归零进入重伤倒地（downed），可被相邻 help 或治疗唤醒；玩家可能保留反应（reactionPolicy）拦截关键行动。战意会影响命中，所有战斗只有站在地图边界才能逃跑。技能、装备主动效果和背包消耗品都可能有次数、冷却和资源费用，必须优先依据输入中的实际数据。
你必须依据输入中的实际单位、技能、装备、行动范围、互动点和地图做决策。只输出 JSON，不要 Markdown、解释、思考过程。格式为 {"actions":[{"unitId":"敌方单位ID","action":{"type":"attack|skill|move|sprint|disengage|jump|dip|overwatch|help|push|trip|grapple|disarm|brace|reload|interact|suppress|free_ally|flee|switch_weapon|end","x":整数,"y":整数,"skillId":"技能ID"}}]}。非技能动作不要输出 skillId，未使用的坐标不要输出。动作按执行顺序排列，最多覆盖当前到下一个玩家单位之前的敌方回合。每个动作都必须有 unitId。`;

function compactSkill(state, unit, id, s) {
  if (!s || isPassiveSkill(s)) return null;
  return { id, name: s.name, slot: s.slot, ap: s.ap, range: s.range, shape: s.shape, target: s.target,
    radius: s.radius, innerRadius: s.innerRadius, width: s.width, angle: s.angle,
    power: s.power, damageType: s.damageType, damage: s.damage, rules: s.rules, mods: s.mods,
    usage: skillAvailability(state, unit, s, id) };
}
function unitView(state, unit) {
  const inventory = canUnitUseItems(state, unit) ? unit.inventory ?? {} : {};
  const ids = [...(unit.skills ?? []), ...Object.keys(inventory)];
  const templates = new Map([...ids.map(id => [id, state.skills[id]]), ...equippedActiveSkills(state, unit)]);
  const skills = [...templates].filter(([id, template]) => !template?.backpackItem || Object.hasOwn(inventory, id))
    .map(([id, template]) => compactSkill(state, unit, id, template)).filter(Boolean);
  const equipment = {};
  for (const instanceId of [...new Set([unit.mainHand, unit.weapon, unit.offHand, unit.shield, ...(unit.gear ?? [])].filter(Boolean))]) {
    const instance = state.items[instanceId];
    const template = instance && state.equipment[instance.templateId];
    if (template) equipment[instanceId] = { instanceId, templateId: instance.templateId, ...template, counters: instance.counters ?? {} };
  }
  const actions = [];
  for (const type of ['attack','move','sprint','disengage','brace','reload','flee','suppress','free_ally','end']) {
    const plan = preview(state, { type }, { actingUnit: unit });
    if (plan.ok) actions.push(type);
  }
  const mb = movementBudget(state, unit);
  const taunt = resolveTauntState(state, unit);
  const visibleTaunterIds = taunt.liveVisibleTaunters.map(source => source.id);
  const mandatoryTargetIds = [...taunt.mandatoryTaunterIds].sort();
  const tauntConstraint = {
    mandatoryTargetIds,
    visibleTaunterIds,
    hint: mandatoryTargetIds.length
      ? `受嘲讽：敌对行动必须指定可达嘲讽来源（${mandatoryTargetIds.join('、')}）`
      : visibleTaunterIds.length
        ? `可见嘲讽来源：${visibleTaunterIds.join('、')}；若可达，敌对行动必须覆盖其中至少一名`
        : '无当前可见且可达的嘲讽来源',
  };
  return { id: unit.id, name: unit.name, team: unit.team, faction: unit.team === 'red' ? '敌方' : '玩家方',
    moveRemaining: mb.remainingCells, moveMax: mb.maxCells, moveCarryPercent: mb.currentCarryPermille / 10,
    alive: unit.hp > 0, fled: !!unit.fled, hp: unit.hp, maxHp: unit.maxHp, mp: unit.mp, maxMp: unit.maxMp, sp: unit.sp, maxSp: unit.maxSp,
    x: unit.x, y: unit.y, z: elevation(state, unit), altitude: unit.altitude ?? 0, ap: unit.ap, apMax: unit.apMax,
    turnQuota: { attack: unit.turnQuota?.attack ?? 1, action: unit.turnQuota?.action ?? 1 }, used: unit.used,
    turnMode: unit.turnMode, turnAnchorId: unit.turnAnchorId, summonGroup: unit.summonGroup,
    reactionAvailable: unit.reactionAvailable, statuses: unit.statuses,
    moraleState: unit.moraleState ?? 'steady', routed: unit.moraleState === 'routed',
    retreatTarget: unit.moraleState === 'routed' ? (state.grid.flatMap((row,y) => row.map((cell,x) => ({x,y}))).filter(at => atBattleEdge(state, at)).sort((a,b) => Math.hypot(a.x-unit.x,a.y-unit.y)-Math.hypot(b.x-unit.x,b.y-unit.y))[0] ?? null) : null,
    mainHand: unit.mainHand ?? unit.weapon, offHand: unit.offHand, skills, actions, atEdge: atBattleEdge(state, unit),
    equipment, inventory, switchableWeapons: switchableWeapons(state, unit).map(id => ({ id, name: state.equipment[state.items[id]?.templateId]?.name ?? id })),
    tauntConstraint,
    rangeHint: { attack: state.equipment[state.items[unit.mainHand ?? unit.weapon] ? state.items[unit.mainHand ?? unit.weapon].templateId : '']?.range ?? 1.5 },
  };
}
export function chooseUnitStep(state, actorId = activeTurnOwnerId(state)) {
  if (state.outcome || state.vm?.pendingAsk || !canRouteActor(state, actorId)) return null;
  const action = chooseAction(state, state.units[actorId]);
  return action && action.type !== 'end' ? { ...action, actorId } : null;
}

// Temporary targeting rules are enforced deterministically by the local planner.
const usesExternalAI = (state, unit) => isAiControlled(state, unit)
  && !aggregateModifiers(state, unit.id).controlPolicy.mindControl;
const canPlanTurn = state => !state.outcome && !state.vm?.pendingAsk
  && usesExternalAI(state, state.units[activeTurnOwnerId(state)]);

// Only regular turns may be batched. An extra turn keeps the initiative cursor parked.
function externalActorIds(state) {
  if (!canPlanTurn(state)) return [];
  const ids = [];
  const order = state.vm?.activeExtraTurn ? [activeTurnOwnerId(state)] : [...state.order.slice(state.turn), ...state.order.slice(0, state.turn)];
  for (const id of order) {
    const unit = state.units[id];
    if (!unit || unit.hp <= 0 || unit.fled) continue;
    if (!usesExternalAI(state, unit)) break;
    ids.push(id);
    for (const member of linkedTurnMembers(state, id)) {
      if (member.team === unit.team && usesExternalAI(state, member)) ids.push(member.id);
    }
  }
  return ids;
}

export function battleAiPayload(state) {
  const ticket = state.vm?.activeExtraTurn;
  const actorIds = externalActorIds(state);
  const views = new Map(Object.values(state.units).map(unit => [unit.id, unitView(state, unit)]));
  const grid = state.grid.map(row => row.map(cell => cell.kind === 'wall' ? '#' : cell.kind === 'slope' ? `^${cell.z ?? 0}` : cell.kind === 'floor' ? String(cell.z ?? 0) : `${cell.kind}:${cell.z ?? 0}`).join(' '));
  const movement = {}, movementCarry = {};
  for (const unit of Object.values(state.units)) {
    if (unit.hp <= 0 || unit.fled) continue;
    const plan = preview(state, { type: 'move' }, { actingUnit: unit });
    movement[unit.id] = (plan.cells ?? []).map(({x,y,z}) => [x,y,z ?? elevation(state,{x,y})]);
    const carry = unit.moveCarryPermille ?? 0;
    const move = plan.cells?.find(cell => cell.bankedProgress > carry);
    const sprint = move && preview(state, { type: 'sprint' }, { actingUnit: unit }).cells?.find(cell => cell.bankedProgress > carry);
    if (carry || move || sprint) movementCarry[unit.id] = { currentPercent: carry / 10,
      ...(move && { movePercent: move.bankedProgress / 10 }), ...(sprint && { sprintPercent: sprint.bankedProgress / 10 }) };
  }
  const zones = Object.keys(state.zones ?? {}).length ? Object.values(state.zones).map(zone => ({
    id: zone.id, name: zone.name ?? zone.templateId ?? zone.id, ownerId: zone.sourceId ?? null,
    ownerTeam: zone.team ?? state.units?.[zone.sourceId]?.team ?? null, remainingTurns: zone.remainingTurns ?? null,
    area: zone.area, effectsSummary: { mods: (zone.mods ?? []).map(mod => ({ stat: mod.stat, locks: mod.locks, flags: mod.flags })),
      rules: (zone.rules ?? []).map(rule => ({ hook: rule.hook, ops: (rule.program ?? []).map(op => op.op) })) },
  })) : undefined;
  return { rules: RULES, battle: { title: state.title, type: state.battleType, suppressingTeam: state.suppressingTeam ?? null, round: state.round,
    turnUnitId: activeTurnOwnerId(state), turnSerial: currentTurnSerial(state), extraTurn: Boolean(ticket), solo: ticket?.solo === true,
    units: actorIds.map(id => views.get(id)), allUnits: [...views.values()], ...(zones ? { zones } : {}),
    covers: Object.values(state.covers).map(c => ({ id:c.id, name:c.name, x:c.x, y:c.y, z:elevation(state,c), hp:c.hp, maxHp:c.maxHp, cover:c.cover, material:c.material })),
    interactives: Object.values(state.interactives).map(i => ({ id:i.id, name:i.name, kind:i.kind, effect:i.effect, radius:i.radius ?? 0, damage:i.damage ?? 0, x:i.x, y:i.y, z:elevation(state,i), spent:!!i.spent })), movement, movementCarry, grid }, actorIds };
}
function parse(text) {
  const match = String(text).match(/\{[\s\S]*\}/);
  const data = JSON.parse(match?.[0] ?? text);
  if (!Array.isArray(data.actions) || data.actions.length > 64) throw new Error('战斗 AI 必须返回 actions 数组');
  return data.actions;
}

export async function requestBattleAi(state, request, { signal } = {}) {
  if (!canPlanTurn(state)) return [];
  const payload = battleAiPayload(state);
  if (!payload.actorIds.length) return [];
  let messages = [{ role:'system', content: RULES }, { role:'user', content: JSON.stringify(payload) }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await request(messages, signal);
    try {
      const actions = parse(reply);
      const valid = [];
      const shadow = structuredClone(state);
      for (const entry of actions) {
        if (!entry || typeof entry.unitId !== 'string' || !entry.action || typeof entry.action.type !== 'string') throw new Error('动作缺少 unitId 或 action.type');
        const ownerId = activeTurnOwnerId(shadow);
        const actor = shadow.units[entry.unitId];
        if (!payload.actorIds.includes(entry.unitId) || !usesExternalAI(shadow, actor)) throw new Error(`不能控制单位 ${entry.unitId}`);
        if (!canRouteActor(shadow, entry.unitId)) throw new Error(`行动顺序错误，应轮到 ${ownerId}`);
        if (actor.moraleState === 'routed' && !['move','flee','end'].includes(entry.action.type)) throw new Error('溃逃单位只能撤向边界或逃跑');
        const action = Object.fromEntries(Object.entries(entry.action).filter(([, value]) => value !== null));
        if (entry.unitId !== ownerId) action.actorId = entry.unitId;
        else delete action.actorId;
        if (action.type === 'skill' && typeof action.skillId !== 'string') throw new Error('技能动作必须提供 skillId');
        if (action.type !== 'skill') delete action.skillId;
        const plan = preview(shadow, action);
        if (!plan.ok) throw new Error(`${entry.unitId} 的 ${entry.action.type} 不合法：${plan.error}`);
        applyAction(shadow, action);
        valid.push({ ...entry, action });
        // A different ticket needs fresh input, even if the same unit goes again.
        if (shadow.vm?.activeExtraTurn?.id !== state.vm?.activeExtraTurn?.id || !canPlanTurn(shadow)) break;
      }
      if (!valid.length) throw new Error('actions 为空');
      return valid;
    } catch (error) {
      if (attempt) throw error;
      messages = [...messages, { role:'assistant', content: reply }, { role:'user', content:`上一份 JSON 或动作无效：${error.message}。只输出修正后的完整 JSON。` }];
    }
  }
  throw new Error('战斗 AI 未返回有效动作');
}
export { RULES };
