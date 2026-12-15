// @tier L2 | module: extra_turn_api
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAPI } from '../src/api/game_api.js';
import { validateState } from '../src/api/validation.js';
import { buildScenario } from '../src/presets/scenarios.js';

const json = value => JSON.parse(JSON.stringify(value));
const ticket = (id, unitId = 'ranger', timing = 'after_current') => ({
  id, unitId, sourceId: 'swordsman', timing, solo: true, grantedRound: 1, grantedSerial: 1,
});
const question = { id: 'question', hook: 'turn_start', usesPerTurn: 1, program: [
  { op: 'ask', chooser: 'self', kind: 'number', out: 'n', min: 0, max: 1, prompt: '回合开始', aiPolicy: 'min' },
] };
function boot(state) {
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  return api;
}
function replay(api) {
  const snapshot = api.exportBattleSnapshot();
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(json(snapshot));
  assert.equal(JSON.stringify(restored.exportBattleSnapshot()), JSON.stringify(snapshot));
  assert.equal(restored.exportBattleReportText(), api.exportBattleReportText());
  return restored;
}
function invalid(state, mutations) {
  for (const mutate of mutations) {
    const copy = structuredClone(state);
    mutate(copy);
    assert.throws(() => validateState(copy), Error, String(mutate));
  }
}

test('quota, used slots, status and tape serials round-trip without relaxing ordinary initiative', () => {
  const api = boot(buildScenario());
  api.playAction({ type: 'brace' });
  const state = api.getBattleState();
  state.vm.turnSerial = 3;
  state.tape[0].turnSerial = 2;
  const unit = state.units.swordsman;
  unit.statuses.guarded.appliedTurnSerial = 2;
  unit.turnQuota = { attack: 4, action: 3 };
  unit.used = { attack: 4, action: 3 };
  unit.ap = 0;
  validateState(state);
  replay(boot(state));
  invalid(state, [
    s => s.order.push('oracle'), s => s.units.swordsman.turnQuota.attack = 5,
    s => s.units.swordsman.turnQuota.action = 0, s => delete s.units.swordsman.turnQuota.action,
    s => s.units.swordsman.used.action = 4, s => s.units.swordsman.used.attack = 5,
    s => s.units.swordsman.statuses.guarded.appliedTurnSerial = -1, s => s.tape[0].turnSerial = 1.5,
  ]);
});

test('tickets use unique string IDs, known targets, ordered timings and started + queued limits', () => {
  const state = buildScenario();
  Object.assign(state.vm, { turnSerial: 2, activeExtraTurn: ticket('turn:1'), activePhaseId: 'ranger',
    extraTurnQueue: [ticket('turn:2'), ticket('turn:3', 'oracle', 'round_end')],
    extraTurnCounts: { ranger: 1, swordsman: 2, scout: 1 } });
  validateState(state); // Already at six. The active ticket is included in counts.
  invalid(state, [
    s => s.vm.turnSerial = -1, s => s.vm.turnSerial = Number.MAX_SAFE_INTEGER + 1,
    s => s.vm.extraTurnQueue = {}, s => s.vm.activeExtraTurn.id = 1,
    s => s.vm.extraTurnQueue[0].id = 'turn:1', s => s.vm.extraTurnQueue[0].sourceId = null,
    s => s.vm.extraTurnQueue[0].unitId = 'missing', s => s.vm.extraTurnQueue[0].solo = 'true',
    s => s.vm.extraTurnQueue[0].timing = 'now', s => s.vm.extraTurnQueue[0].grantedRound = 2,
    s => s.vm.extraTurnQueue[0].grantedSerial = 3, s => s.vm.extraTurnQueue.reverse(),
    s => s.vm.extraTurnCounts = [], s => s.vm.extraTurnCounts.scout = -1,
    s => s.vm.extraTurnCounts.scout = 1.5, s => delete s.vm.extraTurnCounts.ranger,
    s => s.vm.extraTurnCounts.scout = 2, s => s.vm.extraTurnCounts = { ranger: 2 },
  ]);
});

test('suspended window preserves original members, turn serials and saved budgets', () => {
  const state = buildScenario();
  Object.assign(state.vm, { turnSerial: 2, activeExtraTurn: ticket('turn:1'), activePhaseId: 'ranger',
    extraTurnCounts: { ranger: 1 }, suspendedSharedTurn: {
      start: 0, end: 1, started: ['swordsman', 'oracle'], ended: ['swordsman'], serials: { swordsman: 1, oracle: 2 },
      savedBudgets: [{ id: 'oracle', ap: 2, apMax: 3, used: { attack: 1, action: 0 }, turnQuota: { attack: 2, action: 1 },
        moved: 1, reactionAvailable: true, moveSpentPermille: 1000, moveBonusPermille: 0, moveCarryInPermille: 250,
        moveBanked: false, followupUsed: true }],
    } });
  validateState(state);
  const api = boot(state);
  assert.deepEqual(replay(api).getBattleState().vm.suspendedSharedTurn, state.vm.suspendedSharedTurn);
  invalid(state, [
    s => s.vm.suspendedSharedTurn.start = -1, s => s.vm.suspendedSharedTurn.end = s.order.length,
    s => s.vm.suspendedSharedTurn.started = ['swordsman', 'swordsman'],
    s => s.vm.suspendedSharedTurn.ended = ['scout'], s => s.vm.suspendedSharedTurn.started = ['oracle'],
    s => s.vm.sharedTurn = s.vm.suspendedSharedTurn, s => delete s.vm.activeExtraTurn,
    s => s.vm.suspendedSharedTurn.serials.oracle = -1, s => s.vm.suspendedSharedTurn.savedBudgets = {},
    s => s.vm.suspendedSharedTurn.savedBudgets[0].ap = 4, s => s.vm.suspendedSharedTurn.savedBudgets[0].turnQuota.attack = 0,
    s => s.vm.suspendedSharedTurn.savedBudgets[0].reactionAvailable = 1,
    s => s.vm.suspendedSharedTurn.savedBudgets[0].moveCarryInPermille = 1000,
  ]);
});

test('report distinguishes queued timing, solo and actual start using structured log fields', () => {
  const state = buildScenario();
  for (const solo of [true, false]) {
    const timing = solo ? 'after_current' : 'round_end';
    state.logs.push({ round: 1, type: 'extra_turn_queued', actor: 'swordsman', text: '排队',
      detail: { ticketId: `ticket:${timing}`, unitId: 'ranger', sourceId: 'swordsman', solo, timing } },
    { round: 1, type: 'turn', actor: 'ranger', text: '开始回合', detail: { turn: 0, extraTurn: true, solo } });
  }
  const api = boot(state);
  const report = api.exportBattleReportText();
  assert.match(report, /当前回合结束后/);
  assert.match(report, /本轮结束前/);
  const starts = report.split('\n').filter(line => line.includes('开始额外回合'));
  assert.equal(starts.length, 2);
  assert.ok(starts.every(line => line.includes(state.units.ranger.name)));
  assert.match(starts[0], /独占/);
  assert.doesNotMatch(starts[1], /独占/);
  assert.doesNotMatch(report, /ticket:/);
  assert.deepEqual(api.exportBattleReport().rounds[0].events.slice(-4), state.logs.slice(-4));
});

test('grant_turn → other owner → pendingAsk → answer replays the same tape, report and cursor', () => {
  const state = buildScenario();
  state.units.swordsman.rules = [{ id: 'grant', hook: 'turn_end', program: [
    { op: 'grant_turn', target: { from: 'units', where: "candidate.id == 'ranger'" }, solo: true },
  ] }];
  Object.assign(state.units.ranger, { protagonist: true, rules: [question] });
  const api = boot(state);
  api.playAction({ type: 'end' });
  const pending = api.getBattleState();
  validateState(pending);
  assert.equal(pending.order[pending.turn], 'swordsman');
  assert.equal(api.getStateSummary().currentUnitId, 'ranger');
  assert.equal(pending.vm.startingTurn, 'ranger');
  assert.equal(pending.vm.extraTurnCounts.ranger, 1);
  assert.equal(pending.logs.find(log => log.type === 'extra_turn_queued').detail.ticketId, pending.vm.activeExtraTurn.id);
  const restored = replay(api);
  for (const game of [api, restored]) {
    game.playAction({ type: 'answer', askId: pending.vm.pendingAsk.askId, value: 1 });
    assert.equal(game.stepLinked().ok, false);
    game.playAction({ type: 'brace' });
    game.playAction({ type: 'end' });
    assert.equal(game.getStateSummary().currentUnitId, 'oracle');
    assert.equal(game.getBattleState().tape.at(-1).actorId, 'ranger');
    assert.match(game.exportBattleReportText(), /开始额外回合（独占）/);
  }
  assert.deepEqual(restored.exportBattleSnapshot(), api.exportBattleSnapshot());
  assert.equal(restored.exportBattleReportText(), api.exportBattleReportText());
  replay(restored);
});

test('legacy v11 journal without serials, quotas or extra-turn metadata resumes and still rejects divergent state', () => {
  const state = buildScenario();
  Object.assign(state.units.oracle, { protagonist: true, rules: [question] });
  const api = boot(state);
  api.playAction({ type: 'brace' });
  api.playAction({ type: 'end' });
  const legacy = json(api.exportBattleSnapshot());
  for (const s of [legacy.origin, legacy.state]) {
    for (const key of ['turnSerial', 'extraTurnQueue', 'activeExtraTurn', 'extraTurnCounts']) delete s.vm[key];
    for (const unit of Object.values(s.units)) {
      delete unit.turnQuota;
      for (const status of Object.values(unit.statuses)) delete status.appliedTurnSerial;
    }
    for (const record of s.tape ?? []) delete record.turnSerial;
    for (const stamp of Object.values(s.vm.ruleTurns ?? {})) delete stamp.turnSerial;
    for (const event of Object.values(s.vm.events)) { delete event.extraTurn; delete event.soloTurn; }
  }
  const restored = createGameAPI();
  restored.restoreBattleSnapshot(legacy);
  const resumed = replay(restored);
  for (const game of [restored, resumed]) {
    game.playAction({ type: 'answer', askId: legacy.state.vm.pendingAsk.askId, value: 1 });
    game.playAction({ type: 'end' });
  }
  assert.deepEqual(restored.exportBattleSnapshot(), resumed.exportBattleSnapshot());
  assert.equal(restored.exportBattleReportText(), resumed.exportBattleReportText());
  replay(restored);
  for (const mutate of [s => s.rng++, s => s.vm.turnSerial = 999, s => s.tape[0].turnSerial = 999,
    s => s.units.swordsman.statuses.guarded.appliedTurnSerial = 999, s => s.vm.extraTurnQueue = [ticket('fake')]]) {
    const corrupt = json(legacy);
    mutate(corrupt.state);
    assert.throws(() => restored.restoreBattleSnapshot(corrupt), /重放不一致/);
  }
});
