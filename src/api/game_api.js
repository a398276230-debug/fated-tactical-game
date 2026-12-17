import { elevation } from '../core/spatial.js';
import { buildScenario } from '../presets/scenarios.js';
import { STANCES } from '../core/combat_protocol.js';
import { calculatePrebattleResources, protocolDistance } from '../core/prebattle_resources.js';
export { calculatePrebattleResources, protocolDistance };
import { PHYSICAL_STATUSES, TACTICAL_STATUSES } from '../presets/status-defaults.js';
import { applyAction, currentUnit, loadoutStance, equippedActiveSkills, preview, refreshOutcome, settleTurn, skillAvailability, STATUSES, stealthCheck, syncEquipmentEffects, isAiControlled } from '../core/combat.js';
import { chooseUnitStep } from '../core/battle-ai.js';
import { isUntouchedOpening } from '../core/combat-actions.js';
import { linkedGroupKey, linkedTurnMembers } from '../core/turn-routing.js';
import { applyCommand } from './commands.js';
import { validateState } from './validation.js';
import { formatBattleReportText, summarizeClusters, summarizeConsumables, summarizeSummons } from './battle_report.js';
import { normalizeProse } from '../core/log-attribution.js';

const copy = value => structuredClone(value);
const fail = message => { throw new Error(message); };
const version = 1;
const battleVersion = 11;
const maxHistory = 2000;
const maxBatch = 32;
const waitingForStart = () => ({ ok: false, error: '请先点击「开始战斗」' });
const own = (obj, key) => Object.hasOwn(obj, key);
const shape = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === keys.length && keys.every(key => own(value, key));

// Path segments are arrays, not executable paths or JSON Patch input.
function diff(before, after, path = [], changes = []) {
  if (before === after) return changes;
  if (before && after && typeof before === 'object' && typeof after === 'object'
    && Array.isArray(before) === Array.isArray(after)
    && (!Array.isArray(before) || before.length === after.length)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      diff(own(before, key) ? before[key] : undefined, own(after, key) ? after[key] : undefined,
        [...path, Array.isArray(before) ? Number(key) : key], changes);
    }
  } else {
    changes.push({ path, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) });
  }
  return changes;
}

function isMissingSummonProvenance({ path, before, after }) {
  if (after !== undefined) {
    return false;
  }
  if (path[0] === 'initiativeScores' && (path.length === 1 || path.length === 2)) return true;
  if (path.length === 3 && path[0] === 'units' && ['movedCellsThisTurn', 'usedInspectThisTurn', 'usedLocateThisTurn'].includes(path[2])) return true;
  if (typeof before !== 'string' || path.at(-1) !== 'sourceSkillId') return false;
  return (path.length === 3 && path[0] === 'units')
    || (path.length === 4 && path[0] === 'vm' && ['stack', 'events'].includes(path[1]));
}

// v11 predates independent turns. Only replay may supply missing metadata,
// never replace a stored serial, a non-default quota or a queued ticket.
function missingTurnMetadata({ path, before, after }) {
  if (after !== undefined) return false;
  const [root, key, field, , nested] = path;
  if (root === 'units') {
    if (path.length === 3 && field === 'turnQuota') return before?.attack === 1 && before.action === 1;
    return path.length === 5 && field === 'statuses' && nested === 'appliedTurnSerial';
  }
  if (root === 'tape') return path.length === 3 && field === 'turnSerial';
  if (root !== 'vm') return false;
  if (path.length === 2) return key === 'turnSerial' || (key === 'extraTurnCounts' && !Object.keys(before).length);
  if (path.length === 3) return key === 'sharedTurn' && field === 'serials';
  if (path.length !== 4) return false;
  return (key === 'ruleTurns' && path[3] === 'turnSerial')
    || (key === 'events' && ['extraTurn', 'soloTurn'].includes(path[3]) && before === false);
}

function restoreChoiceDetails(replayed, saved) {
  if (!Array.isArray(saved.logs) || saved.logs.length !== replayed.logs.length) return saved;
  const logs = saved.logs.map((log, index) => {
    const current = replayed.logs[index];
    const choice = current.detail?.choice;
    if (log?.type !== 'choice' || current.type !== 'choice' || !choice || own(log.detail ?? {}, 'choice')) return log;
    const prefix = current.text.split(choice.automatic ? '自动选择「' : '选择「')[0];
    if (log.text !== normalizeProse(`${prefix}选择了${choice.label}`)) return log;
    return { ...log, text: current.text, detail: { ...log.detail, choice } };
  });
  return { ...saved, logs };
}

function upgradeLegacyTape(replayed, saved, origin, legacyTurns) {
  if (saved.vm?.stack?.length || replayed.vm?.stack?.length || !Array.isArray(replayed.tape)) return saved;
  const originCount = origin.tape?.length ?? 0;
  const newRecords = replayed.tape.slice(originCount);
  const legacyRecords = newRecords.filter(record => !record.interactiveId && ['attack', 'skill'].includes(record.actionType));
  if (legacyRecords.length === newRecords.length && !legacyRecords.some(record => record.parameters)) return saved;
  const legacyTape = [...replayed.tape.slice(0, originCount), ...legacyRecords.map((record, i) => {
    const { parameters, seq, ...legacy } = record;
    if (legacyTurns && !own(saved.tape?.[originCount + i] ?? {}, 'turnSerial')) delete legacy.turnSerial;
    return { seq: originCount + i + 1, ...legacy };
  })];
  if (diff(legacyTape.length ? legacyTape : origin.tape, saved.tape).length) return saved;
  if (!Number.isSafeInteger(saved.vm?.serial) || saved.vm.serial < 0 || !Number.isInteger(saved.vm.stepsRemaining)) return saved;
  return { ...saved, tape: replayed.tape, vm: { ...saved.vm, serial: replayed.vm.serial, stepsRemaining: replayed.vm.stepsRemaining } };
}

function simulate(base, transaction) {
  const isCommand = transaction?.kind === 'commands';
  if (!shape(transaction, isCommand ? ['kind', 'entries', 'reason'] : ['kind', 'entries']) || !Array.isArray(transaction.entries)
    || transaction.entries.length < 1 || transaction.entries.length > maxBatch) fail('事务格式错误');
  if (isCommand && (typeof transaction.reason !== 'string' || !transaction.reason.trim() || transaction.reason.length > 300)) fail('无效的事务理由');
  const next = copy(base);
  if (transaction.kind === 'actions') {
    for (const action of transaction.entries) {
      if (!action || Object.getPrototypeOf(action) !== Object.prototype
        || Object.entries(action).some(([key, value]) => typeof value !== 'string' && typeof value !== 'boolean'
          && !(action.type === 'answer' && key === 'value'
            ? Number.isFinite(value) || Array.isArray(value) && value.length <= 200 && [...value].every(id => typeof id === 'string')
            : Number.isInteger(value)))) fail('动作必须由 JSON 字段组成');
      applyAction(next, action);
    }
  } else if (transaction.kind === 'commands') {
    if (base.vm?.pendingAsk) fail('请先回答当前战斗选择');
    for (const command of transaction.entries) applyCommand(next, command);
    validateState(next);
    syncEquipmentEffects(next);
    const outcome = refreshOutcome(next);
    validateState(next);
    if (!outcome && (base.outcome || currentUnit(base)?.id !== currentUnit(next)?.id || currentUnit(next)?.hp === 0)) {
      settleTurn(next);
      validateState(next);
    }
  } else fail('未知事务类型');
  return next;
}

export function createGameAPI() {
  let state, origin, started, revision = 0, serial = 0;
  let frames = [];
  const pending = new Map(), listeners = new Set();
  function current() { return state ?? fail('请先创建战局'); }
  function publish() {
    revision++;
    pending.clear();
    for (const listener of listeners) {
      try { listener(revision); } catch (error) { globalThis.reportError?.(error); }
    }
  }
  function commit(next, transaction) {
    if (frames.length >= maxHistory) fail('战局事务已达上限，请导出战报后重开');
    frames.push({ before: current(), transaction });
    state = next;
    publish();
    return { ok: true, revision };
  }
  function undo() {
    if (api.isWaitingToStart()) return waitingForStart();
    if (!frames.length) return { ok: false, error: '没有可撤销的事务' };
    state = frames.pop().before;
    publish();
    return { ok: true, revision };
  }
  function restore(snapshot, { requireStart = false } = {}) {
    const keys = ['kind', 'version', 'origin', 'state', 'journal'];
    if (snapshot && own(snapshot, 'started')) keys.push('started');
    if (!shape(snapshot, keys) || (keys.includes('started') && typeof snapshot.started !== 'boolean')
      || snapshot.kind !== 'battle' || snapshot.version !== battleVersion || !Array.isArray(snapshot.journal)
      || snapshot.journal.length > maxHistory) fail('仅支持版本 11 的战局快照');
    validateState(snapshot.origin);
    if (snapshot.origin.vm?.pendingAsk && !snapshot.origin.vm.startingTurn && !snapshot.origin.vm.settlingTurn && !snapshot.origin.vm.endingTurn)
      fail('快照起点仅允许挂起的回合结算');
    const start = copy(snapshot.origin), history = [];
    let next = start;
    for (const transaction of snapshot.journal) {
      const entry = copy(transaction);
      const result = simulate(next, entry);
      history.push({ before: next, transaction: entry });
      next = result;
    }
    // Earlier snapshots may omit metadata that replay can reconstruct.
    const legacyTurns = start.vm?.turnSerial === undefined && snapshot.state.vm?.turnSerial === undefined;
    const saved = upgradeLegacyTape(next, restoreChoiceDetails(next, snapshot.state), start, legacyTurns);
    if (diff(next, saved).some(change => !isMissingSummonProvenance(change) && !(legacyTurns && missingTurnMetadata(change)))) {
      fail('快照状态与命令日志重放不一致');
    }
    origin = start;
    state = next;
    frames = history;
    started = snapshot.started;
    if (started === undefined && requireStart) {
      const hasActions = history.some(frame => frame.transaction.kind === 'actions');
      started = hasActions || !isUntouchedOpening(next);
    }
    publish();
    return api.getStateSummary();
  }
  function commitStatusCommand(command, reason) {
    const proposal = api.proposeCommands([command], { baseRevision: revision, reason });
    return proposal.ok ? api.commitProposal(proposal.proposalId) : proposal;
  }
  const api = {
    calculatePrebattleResources,
    protocolDistance,
    createBattle(scenarioOrImportSnapshot = 'ruins', { requireStart = false, preserveStart = false } = {}) {
      if (scenarioOrImportSnapshot?.kind === 'battle') return restore(scenarioOrImportSnapshot, { requireStart });
      const next = buildScenario(scenarioOrImportSnapshot);
      validateState(next);
      if (scenarioOrImportSnapshot?.kind === 'custom_state') {
        syncEquipmentEffects(next);
        validateState(next);
      }
      origin = state = next;
      frames = [];
      if (!preserveStart) started = requireStart ? false : undefined;
      publish();
      return api.getStateSummary();
    },
    restoreBattleSnapshot: restore,
    isWaitingToStart: () => started === false,
    startBattle() {
      if (!api.isWaitingToStart()) return false;
      started = true;
      publish();
      return true;
    },
    exportBattleSnapshot() {
      return copy({ kind: 'battle', version: battleVersion, origin, state: current(), journal: frames.map(frame => frame.transaction),
        ...(started !== undefined && { started }) });
    },
    exportPersistentCarryOver() {
      const s = current();
      return copy({ kind: 'persistent', version,
        units: Object.fromEntries(Object.values(s.units).map(u => [u.id, {
          statuses: Object.fromEntries(Object.entries(u.statuses).filter(([, v]) => v.durationType === 'persistent')),
          weapon: u.weapon, gear: u.gear,
        }])), items: s.items, pools: s.pools,
        ...(s.statusTemplates && Object.keys(s.statusTemplates).length ? { statusTemplates: s.statusTemplates } : {}),
        ...(s.customElements && Object.keys(s.customElements).length ? { customElements: s.customElements } : {}) });
    },
    exportBattleReport() {
      const s = current(), rounds = new Map();
      for (const log of s.logs) {
        if (!rounds.has(log.round)) rounds.set(log.round, []);
        rounds.get(log.round).push(log);
      }
      const outcome = { blue: '蓝方胜利', red: '红方胜利', draw: '平局' }[s.outcome] ?? '战斗尚未结束';
      const summons = summarizeSummons(s.units);
      const consumables = summarizeConsumables(origin?.units, s.units, s.skills, s.logs.slice(origin?.logs?.length ?? 0));
      const clusters = summarizeClusters(origin?.units, s.units);
      return copy({ version, scenarioId: s.scenarioId, title: s.title, outcome: s.outcome,
        rounds: [...rounds].map(([round, events]) => ({ round, events })), units: api.listUnits(),
        ...(summons.length && { summons }), ...(consumables.length && { consumables }), ...(clusters.length && { clusters }),
        journal: frames.map(frame => frame.transaction),
        summary: `${s.title} · 第 ${s.round} 轮 · ${outcome} · ${s.logs.length} 条事件` });
    },
    exportBattleReportText() {
      const names = new Map(Object.values(origin?.units ?? {}).map(u => [u.id, u.name]));
      for (const frame of frames) {
        if (frame.transaction.kind !== 'commands') continue;
        for (const command of frame.transaction.entries) if (command.type === 'spawn_unit') names.set(command.unit.id, command.unit.name);
      }
      return formatBattleReportText(api.exportBattleReport(), Object.fromEntries(names));
    },
    getStateSummary() {
      const s = current();
      return { revision, scenarioId: s.scenarioId, title: s.title, mode: s.mode, ruleset: s.ruleset, round: s.round,
        currentUnitId: currentUnit(s)?.id ?? null, order: [...s.order], outcome: s.outcome,
        units: api.listUnits() };
    },
    listStatusTemplates() {
      const s = current();
      return copy({ ...TACTICAL_STATUSES, ...PHYSICAL_STATUSES, ...STATUSES, ...s.statusTemplates });
    },
    checkStealth(unitId, d20, dc) {
      const s = current();
      if (!own(s.units, unitId) || !Number.isInteger(d20) || d20 < 1 || d20 > 20 || !Number.isFinite(dc)) fail('无效的潜行检定参数');
      return stealthCheck(s, s.units[unitId], d20, dc);
    },
    defineStatus(id, template) {
      if (!template || Object.getPrototypeOf(template) !== Object.prototype || (own(template, 'id') && template.id !== id)) {
        return { ok: false, error: '无效状态模板或 ID 不一致' };
      }
      return commitStatusCommand({ type: 'define_status_template', template: { ...template, id } }, '注册状态模板');
    },
    patchStatus(unitId, statusId, patch) {
      return commitStatusCommand({ type: 'patch_status', unitId, statusId, patch }, '更新状态参数');
    },
    listUnits() {
      return Object.values(current().units).map(({ id, name, team, x, y, hp, maxHp, ap, statuses, mainHand, offHand, shield, stance, moraleState, mc, deathrattle, cluster }) => ({
        id, name, team, x, y, z: elevation(current(), current().units[id]), hp, maxHp, ap, mainHand, offHand, shield, stance, moraleState: moraleState ?? 'steady',
        mc: mc ?? 1, deathrattle: Boolean(deathrattle), statuses: Object.keys(statuses),
        ...(cluster ? { cluster: copy(cluster) } : {}),
      }));
    },
    inspectWeaponSlots(unitId) {
      const s = current();
      if (!own(s.units, unitId)) return null;
      const u = s.units[unitId];
      const item = id => id ? ({ id, ...s.items[id], template: s.equipment[s.items[id]?.templateId] }) : null;
      return copy({ unitId, stance: u.stance, mainHand: item(u.mainHand ?? u.weapon), offHand: item(u.offHand), shield: item(u.shield),
        greatswordMode: u.greatswordMode ?? 'offensive' });
    },
    setWeaponStance(unitId, stance, options = {}) {
      if (api.isWaitingToStart()) return waitingForStart();
      const s = current();
      if (!own(s.units, unitId)) return { ok: false, error: '未知单位' };
      if (!STANCES.includes(stance)) return { ok: false, error: '未知持械姿态' };
      if (stance !== loadoutStance(s, s.units[unitId])) return { ok: false, error: '姿态与当前持械槽位不符' };
      const patch = { stance };
      if (options.greatswordMode !== undefined) patch.greatswordMode = options.greatswordMode;
      const transaction = { kind: 'commands', entries: [{ type: 'set_unit_stat', unitId, patch }], reason: '切换持械姿态' };
      return commit(simulate(s, transaction), transaction);
    },
    inspectUnit(unitId) {
      const s = current();
      if (!own(s.units, unitId)) return null;
      const unit = s.units[unitId];
      const skills = [...unit.skills, ...Object.keys(unit.inventory ?? {}).filter(id => s.skills[id]?.backpackItem)];
      const equippedSkills = equippedActiveSkills(s, unit).map(([id, template]) => ({ id, ...template }));
      const templates = [...skills.map(id => [id, s.skills[id]]), ...equippedSkills.map(template => [template.id, template])];
      const skillUsage = Object.fromEntries(templates.filter(([, template]) => template).map(([id, template]) => [id, skillAvailability(s, unit, template, id)]));
      return copy({ ...unit, equippedSkills, skillUsage, equipment: [unit.weapon, unit.mainHand, unit.offHand, unit.shield, ...unit.gear].filter(Boolean).filter((id, i, all) => all.indexOf(id) === i).map(id => ({
        ...s.items[id], template: s.equipment[s.items[id].templateId],
      })) });
    },
    listActionLogs(limit = 10) {
      if (!Number.isInteger(limit) || limit < 0 || limit > 200) fail('日志条数须为 0–200 的整数');
      return limit ? copy(current().logs.slice(-limit)) : [];
    },
    getBattleState() { return copy(current()); },
    subscribe(listener) {
      if (typeof listener !== 'function') fail('监听器必须是函数');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    previewAction(action) { return copy(preview(current(), copy(action))); },
    playAction(action) {
      if (api.isWaitingToStart()) return waitingForStart();
      if (!action || Object.getPrototypeOf(action) !== Object.prototype) fail('动作须为普通对象');
      const transaction = { kind: 'actions', entries: [copy(action)] };
      return commit(simulate(current(), transaction), transaction);
    },
    stepEnemy() {
      if (api.isWaitingToStart()) return waitingForStart();
      const s = current();
      const owner = currentUnit(s);
      if (s.outcome || s.vm?.pendingAsk || !isAiControlled(s, owner)) return { ok: false };
      const actors = [owner, ...linkedTurnMembers(s, owner.id).filter(unit => unit.team === owner.team && isAiControlled(s, unit))];
      const candidates = actors.map(unit => ({ unit, action: chooseUnitStep(s, unit.id) })).filter(entry => entry.action);
      // A linked_group owns one shared attack/action budget. Select the member
      // with the useful action first, rather than consuming the slot by roster order.
      const grouped = candidates.filter(entry => linkedGroupKey(entry.unit));
      const rankCompare = (a, b) => {
        const actionRank = action => ['attack', 'shield_bash', 'skill', 'push', 'trip', 'grapple', 'disarm'].includes(action.type) ? 3
          : ['help', 'reload', 'switch_weapon'].includes(action.type) ? 2 : action.type === 'move' ? 1 : 0;
        const ar = actionRank(a.action), br = actionRank(b.action);
        if (ar !== br) return br - ar;
        const distance = entry => Math.min(...Object.values(s.units).filter(target => target.team !== entry.unit.team && target.hp > 0 && !target.fled)
          .map(target => Math.hypot(entry.unit.x - target.x, entry.unit.y - target.y)), Infinity);
        return distance(a) - distance(b) || a.unit.id.localeCompare(b.unit.id);
      };
      const chosen = grouped.length ? grouped.slice().sort(rankCompare)[0] : candidates[0];
      return api.playAction(chosen?.action ?? { type: 'end' });
    },
    stepLinked() {
      if (api.isWaitingToStart()) return waitingForStart();
      const s = current();
      const owner = currentUnit(s);
      if (s.outcome || s.vm?.pendingAsk || !owner || isAiControlled(s, owner)) return { ok: false };
      for (const unit of linkedTurnMembers(s, owner.id)) {
        if (unit.team !== owner.team || isAiControlled(s, unit)) continue;
        const action = chooseUnitStep(s, unit.id);
        if (action) return api.playAction(action);
      }
      return { ok: false };
    },
    proposeCommands(commands, options = {}) {
      try {
        if (!shape(options, ['baseRevision', 'reason']) || options.baseRevision !== revision) fail('版本已变化，请重新试算');
        if (typeof options.reason !== 'string' || !options.reason.trim() || options.reason.length > 300) fail('请填写试算理由（1–300 字）');
        if (!Array.isArray(commands) || commands.length < 1 || commands.length > maxBatch) fail('命令必须是 1–32 条的数组');
        const s = current();
        const isUndo = commands.length === 1 && shape(commands[0], ['type', 'operation'])
          && commands[0].type === 'replay_or_undo' && commands[0].operation === 'undo';
        const transaction = { kind: 'commands', entries: copy(commands), reason: options.reason };
        const next = isUndo ? frames.at(-1)?.before ?? fail('没有可撤销的事务') : simulate(s, transaction);
        const changes = diff(s, next);
        if (!changes.length) fail('命令没有改变战局');
        const proposalId = `p${++serial}`;
        if (pending.size >= 16) pending.delete(pending.keys().next().value);
        pending.set(proposalId, { transaction, next, isUndo, revision });
        return copy({ ok: true, dryRun: true, proposalId, baseRevision: revision, reason: options.reason, diff: changes });
      } catch (error) { return { ok: false, dryRun: true, error: error.message }; }
    },
    commitProposal(proposalId) {
      if (api.isWaitingToStart()) return waitingForStart();
      const p = pending.get(proposalId);
      if (!p || p.revision !== revision) return { ok: false, error: '提案不存在或已过期，请重新试算' };
      try { return p.isUndo ? undo() : commit(p.next, p.transaction); }
      catch (error) { return { ok: false, error: error.message }; }
    },
    undoLastCommit: undo,
  };
  return Object.freeze(api);
}

export const GameAPI = createGameAPI();
if (typeof window !== 'undefined') window.FatedTacticalGame = GameAPI;
