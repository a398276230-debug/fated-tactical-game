// @tier L1 | module: extra_turn_vm
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScenario } from '../src/presets/scenarios.js';
import { commitVMEffect, dispatchVMHook, resolveVMAction, vmHost, vmStateIssue } from '../src/core/vm-runtime.js';
import { validVmOpcode, validVmRule, vmRuleError } from '../src/core/vm-schema.js';
import { ruleAvailability } from '../src/core/vm-rule-limits.js';
import { evaluateExpr } from '../src/core/formula.js';

const grant = (target = 'self', fields = {}) => ({ op: 'grant_turn', target, ...fields });
const slot = (pool, mode, amount, fields = {}) => ({ op: 'resource', target: 'self', pool, mode, amount, ...fields });
const remember = (name, value) => ({ op: 'let', scope: 'owner', name, value });
const rule = (program, hook = 'turn_start') => ({ id: 'extra', hook, program });
const queued = state => state.logs.filter(log => log.type === 'extra_turn_queued');
const warnings = state => state.logs.filter(log => log.type === 'warning');

function fixture() {
  const state = buildScenario('ruins');
  state.vm.turnSerial = 7;
  state.logs = [];
  const actor = state.units[state.order[state.turn]];
  const ally = Object.values(state.units).find(unit => unit.team === actor.team && unit !== actor);
  const enemy = Object.values(state.units).find(unit => unit.team !== actor.team);
  return { state, actor, ally, enemy };
}

function fire(state, actor, program, target = actor, hook = 'turn_start') {
  actor.rules = [rule(program, hook)];
  dispatchVMHook(state, hook, { actorId: actor.id, targetId: target.id });
}

test('grant_turn requires a target, closed options and read-only turn flags', () => {
  for (const target of ['self', 'target', 'vars.friend', { from: 'units', where: 'candidate.team == self.team' }]) {
    assert.ok(validVmOpcode(grant(target)));
    for (const timing of ['after_current', 'round_end']) {
      assert.ok(validVmOpcode(grant(target, { timing, solo: true, allowChain: false })));
    }
  }
  for (const [field, op] of [['target', { op: 'grant_turn' }], ['target', grant('ally')], ['timing', grant('self', { timing: 'now' })],
    ['solo', grant('self', { solo: 1 })], ['allowChain', grant('self', { allowChain: 'true' })], ['count', grant('self', { count: 2 })]]) {
    assert.equal(validVmOpcode(op), false);
    assert.equal(vmRuleError(rule([op])), `program/0/${field}`);
  }
  assert.ok(validVmRule({ ...rule([grant()]), filter: 'event.extraTurn && event.soloTurn && self.inExtraTurn' }));
  for (const key of ['extraTurn', 'soloTurn']) {
    assert.equal(validVmOpcode({ op: 'mutate_event', patch: { [key]: true } }, { hook: 'before_action' }), false);
  }
});

test('grant_turn uses two FIFO priorities, deterministic string IDs and matching log details without charging starts', () => {
  const { state, actor, ally } = fixture();
  const before = JSON.stringify(state);
  const program = [grant('target', { timing: 'round_end', solo: true }), grant(),
    grant('self', { timing: 'round_end' }), grant({ from: 'units', where: `candidate.id == '${ally.id}'` })];
  const expected = [[ally.id, 'round_end', true], [actor.id, 'after_current', false],
    [actor.id, 'round_end', false], [ally.id, 'after_current', false]];
  const replay = JSON.parse(before);
  fire(state, actor, program, ally);
  fire(replay, replay.units[actor.id], program, replay.units[ally.id]);
  assert.equal(JSON.stringify(state), JSON.stringify(replay));
  assert.deepEqual(state.order, JSON.parse(before).order);
  assert.equal(state.vm.turnSerial, 7);
  assert.deepEqual(state.vm.extraTurnCounts ?? {}, {});
  const tickets = queued(state).map(({ detail }, i) => {
    const [unitId, timing, solo] = expected[i];
    const { ticketId: id } = detail;
    assert.ok(typeof id === 'string' && id.length);
    assert.deepEqual([detail.unitId, detail.sourceId, detail.timing, detail.solo], [unitId, actor.id, timing, solo]);
    return { id, unitId, sourceId: actor.id, timing, solo, grantedRound: state.round, grantedSerial: 7 };
  });
  assert.equal(new Set(tickets.map(ticket => ticket.id)).size, 4);
  assert.deepEqual(state.vm.extraTurnQueue, [tickets[1], tickets[3], tickets[0], tickets[2]]);
});

test('an imported ticket cannot collide with a new ID when the VM serial is older', () => {
  const { state, actor, ally } = fixture();
  // Dispatch reserves one event and one rule frame before issuing the new ticket.
  const id = `extra_${state.vm.serial + 3}`;
  state.vm.extraTurnQueue = [{ id, unitId: ally.id, sourceId: actor.id, timing: 'round_end', solo: false,
    grantedRound: state.round, grantedSerial: 1 }];
  fire(state, actor, [grant()]);
  assert.equal(state.vm.extraTurnQueue.length, 2);
  assert.notEqual(state.vm.extraTurnQueue[0].id, id);
});

test('a real on_kill rule grants the killer a solo ticket and ignores the defeated target', () => {
  const { state, actor, enemy } = fixture();
  actor.rules = [{ ...rule([grant('self', { solo: true }), grant('target')], 'on_kill'), filter: 'attacker.id == self.id' }];
  commitVMEffect(state, { op: 'damage', sourceId: actor.id, targetId: enemy.id, amount: enemy.hp * 2, damageType: 'true' });
  assert.equal(enemy.hp, 0);
  assert.deepEqual(state.vm.extraTurnQueue.map(t => [t.unitId, t.solo]), [[actor.id, true]]);
});

test('missing, non-unit, fled targets and completed battles never enqueue', () => {
  const { state, actor, ally } = fixture();
  ally.fled = true;
  fire(state, actor, [grant('target'), grant('vars.missing'), grant({ from: 'cells', pick: { first: 1 } })], ally);
  state.outcome = 'blue';
  fire(state, actor, [grant()]);
  assert.deepEqual(state.vm.extraTurnQueue ?? [], []);
  assert.deepEqual(queued(state), []);
});

test('dryRun skips even random grant selectors, while slot effects stay on the preview copy', () => {
  const { state, actor } = fixture();
  const skillId = 'extra_preview';
  actor.skills.push(skillId);
  state.skills[skillId] = { name: skillId, ap: 0, slot: 'action', range: 0, shape: 'single', target: 'self',
    rules: [rule([grant({ from: 'units', pick: { random: 1 } }), slot('attack', 'add', 1)], 'active')] };
  const action = { type: 'skill', skillId, x: actor.x, y: actor.y, targetId: actor.id };
  const before = structuredClone(state);
  const { state: view } = resolveVMAction(state, action, { dryRun: true });
  assert.deepEqual(state, before);
  assert.deepEqual(view.rng, before.rng);
  assert.deepEqual(view.vm.extraTurnQueue ?? [], []);
  assert.deepEqual(queued(view), []);
  assert.equal(view.units[actor.id].ap, 3);
  resolveVMAction(state, action);
  assert.equal(queued(state).length, 1);
});

test('only the active extra-turn owner needs allowChain, and it cannot bypass the per-unit round limit', () => {
  const { state, actor, ally } = fixture();
  fire(state, actor, [grant()]);
  state.vm.activeExtraTurn = state.vm.extraTurnQueue.shift();
  state.vm.extraTurnCounts = { [actor.id]: 1 };
  fire(state, actor, [grant(), grant('target')], ally);
  assert.deepEqual(state.vm.extraTurnQueue.map(t => t.unitId), [ally.id]);
  assert.equal(warnings(state).length, 1);
  fire(state, actor, [grant('self', { allowChain: true }), grant('self', { allowChain: true, timing: 'round_end' })]);
  assert.deepEqual(state.vm.extraTurnQueue.map(t => t.unitId), [ally.id, actor.id]);
  assert.equal(warnings(state).length, 2);
  assert.deepEqual(state.vm.extraTurnCounts, { [actor.id]: 1 });
});

test('global limit counts started and queued tickets across both priorities, including inside one selector', () => {
  const { state, actor, ally } = fixture();
  const [a, b, c] = state.order.filter(id => ![actor.id, ally.id].includes(id));
  state.vm.extraTurnCounts = { [a]: 2, [b]: 2 };
  fire(state, actor, [grant('self', { timing: 'round_end' }),
    grant({ from: 'units', where: `candidate.id == '${ally.id}' || candidate.id == '${c}'` })]);
  assert.equal(state.vm.extraTurnQueue.length, 2);
  assert.equal(queued(state).length, 2);
  assert.equal(warnings(state).length, 1);
  assert.deepEqual(state.vm.extraTurnCounts, { [a]: 2, [b]: 2 });
});

test('turn flags distinguish the active owner from other units and survive a pending choice', () => {
  const { state, actor, ally } = fixture();
  const flags = [remember('extra', 'event.extraTurn'), remember('solo', 'event.soloTurn'),
    remember('owner', 'self.inExtraTurn'), remember('other', 'target.inExtraTurn')];
  fire(state, actor, flags, ally);
  assert.deepEqual(actor.vars, { extra: false, solo: false, owner: false, other: false });
  state.vm.activeExtraTurn = { unitId: actor.id, solo: true };
  fire(state, actor, [...flags, { op: 'ask', chooser: 'self', kind: 'number', min: 0, max: 1,
    prompt: '继续', out: 'answer', aiPolicy: 'min' }], ally, 'turn_end');
  assert.deepEqual(actor.vars, { extra: true, solo: true, owner: true, other: false });
  const event = state.vm.events[state.vm.stack.at(-1).eventRef];
  assert.deepEqual([event.extraTurn, event.soloTurn], [true, true]);
  assert.equal(evaluateExpr('count_units(candidate.inExtraTurn)', { state, units: state.units }), 1);
});

for (const key of ['attack', 'action']) test(`${key} grants overflow only after refunds, caps at four and keeps AP and VM reads in sync`, () => {
  const { state, actor } = fixture();
  delete actor.turnQuota;
  fire(state, actor, [slot(key, 'add', 1), remember('balance', `resource(self, '${key}')`), remember('mirror', `self.resource.${key}`)]);
  assert.deepEqual(actor.turnQuota, { attack: 1, action: 1, [key]: 2 });
  assert.deepEqual([actor.ap, actor.apMax, actor.used[key], actor.vars.balance, actor.vars.mirror], [3, 3, 0, 2, 2]);
  const budget = () => [actor.turnQuota[key], actor.used[key], vmHost.resource(state, actor, key), actor.ap, actor.apMax];
  fire(state, actor, [slot(key, 'sub', 2), slot(key, 'add', 1)]);
  assert.deepEqual(budget(), [2, 1, 1, 2, 3]);
  fire(state, actor, [slot(key, 'add', 2)]);
  assert.deepEqual(budget(), [3, 0, 3, 4, 4]);
  fire(state, actor, [slot(key, 'set', 10)]);
  assert.deepEqual(budget(), [3, 0, 3, 4, 4]);
  fire(state, actor, [slot(key, 'add', 100), slot(key, 'add', 1)]);
  assert.deepEqual(budget(), [4, 0, 4, 5, 5]);
  fire(state, actor, [slot(key, 'sub', 5, { requireFull: true }), remember('failed', true)]);
  assert.equal(actor.vars.failed, undefined);
  assert.deepEqual(budget(), [4, 0, 4, 5, 5]);
  fire(state, actor, [slot(key, 'set', 0)]);
  assert.deepEqual(budget(), [4, 4, 0, 1, 5]);
});

test('serial changes refresh turn uses at the same cursor, round uses persist and legacy stamps fall back to cursor', () => {
  const { state } = fixture();
  const limited = { ...rule([]), usesPerTurn: 1, usesPerRound: 2 };
  const enter = () => vmHost.enterRule(state, { rule: limited }, 'limit');
  const left = () => ruleAvailability(state, limited, 'limit').usesLeft;
  assert.equal(enter(), true);
  assert.equal(state.vm.ruleTurns.limit.turnSerial, 7);
  assert.equal(enter(), false);
  state.vm.turnSerial++;
  assert.equal(enter(), true);
  state.vm.turnSerial++;
  assert.equal(left(), 0);
  state.round++;
  assert.equal(left(), 1);
  state.vm.ruleTurns.limit = { round: state.round, turn: state.turn, count: 1 };
  assert.equal(left(), 0);
  state.turn++;
  assert.equal(left(), 1);
  delete state.vm.turnSerial;
  assert.equal(enter(), true);
  assert.equal(Object.hasOwn(state.vm.ruleTurns.limit, 'turnSerial'), false);
});

test('shared owners retain their rule clocks after switching and resuming the window', () => {
  const { state, actor, ally } = fixture();
  const { vm } = state;
  state.order = [actor.id, ally.id];
  vm.sharedTurn = { start: 0, end: 1, started: [actor.id, ally.id], ended: [], serials: { [actor.id]: 6, [ally.id]: 7 } };
  const limited = { ...rule([]), usesPerTurn: 1 };
  const enter = () => vmHost.enterRule(state, { rule: limited }, actor.id);
  assert.equal(enter(), true);
  assert.equal(vm.ruleTurns[actor.id].turnSerial, 6);
  state.turn = 1;
  assert.equal(ruleAvailability(state, limited, actor.id).usesLeft, 1);
  state.turn = 0;
  vm.turnSerial++;
  assert.equal(enter(), false);
  assert.equal(vm.turnSerial, 8);
  fire(state, actor, [grant()]);
  assert.equal(vm.extraTurnQueue[0].grantedSerial, 6);
});

test('pseudo-pool spending and refunds propagate to linked group members', () => {
  const { state, actor, ally } = fixture();
  const anchor = state.order.find(id => id !== actor.id && id !== ally.id);
  for (const unit of [actor, ally]) Object.assign(unit, { summoned: true, turnMode: 'linked_group',
    turnAnchorId: anchor, summonGroup: 'shared', ap: 2, apMax: 2 });
  fire(state, actor, [slot('attack', 'sub', 1)]);
  assert.deepEqual([ally.used.attack, ally.ap], [1, 1]);
  fire(state, actor, [slot('attack', 'add', 1)]);
  assert.deepEqual([ally.used.attack, ally.ap], [0, 2]);
  fire(state, actor, [slot('attack', 'add', 1)]);
  assert.deepEqual([ally.turnQuota.attack, ally.used.attack, ally.ap, ally.apMax], [2, 0, 3, 3]);
});

test('pending turn checks accept the active ticket or a closing shared member, never an unrelated unit', () => {
  const { state, actor, ally, enemy } = fixture();
  const vm = state.vm;
  vm.pendingAsk = { askId: 'ask' };
  vm.stack.push({});
  vm.activeExtraTurn = { unitId: enemy.id, solo: true };
  vm.startingTurn = enemy.id;
  assert.equal(vmStateIssue(state), null);
  vm.startingTurn = actor.id;
  assert.equal(vmStateIssue(state).path, '/vm/startingTurn');
  delete vm.startingTurn;
  vm.endingTurn = enemy.id;
  assert.equal(vmStateIssue(state), null);
  delete vm.activeExtraTurn;
  state.order = [actor.id, ally.id, enemy.id];
  state.turn = 0;
  vm.sharedTurn = { start: 0, end: 1, started: [actor.id, ally.id], ended: [] };
  vm.endingTurn = ally.id;
  assert.equal(vmStateIssue(state), null);
  vm.sharedTurn.ended.push(ally.id);
  assert.equal(vmStateIssue(state).path, '/vm/endingTurn');
  vm.endingTurn = enemy.id;
  assert.equal(vmStateIssue(state).path, '/vm/endingTurn');
});
