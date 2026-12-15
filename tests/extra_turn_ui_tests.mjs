// @tier L2 | module: extra_turn_ui
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScenario } from '../src/presets/scenarios.js';
import { createGameAPI } from '../src/api/game_api.js';
import { currentUnit, preview as rulesPreview } from '../src/core/combat.js';
import { createRenderer } from '../src/ui/render.js';
import { narrate } from '../src/ui/narrate.js';
import { createPlayback } from '../src/ui/animation.js';

function makeNode(tag, attrs = {}, value = '') {
  const attributes = new Map();
  const node = {
    tag,
    className: attrs.class ?? '',
    dataset: {},
    children: value === '' ? [] : [String(value)],
    style: { setProperty() {} },
    classList: { add() {}, remove() {} },
    hidden: false,
    disabled: false,
    inert: false,
    title: '',
    setAttribute(k, v) { attributes.set(k, String(v)); },
    getAttribute(k) { return attributes.get(k) ?? null; },
    removeAttribute(k) { attributes.delete(k); },
    addEventListener() {},
    scrollIntoView() {},
    append(...items) { this.children.push(...items); },
    prepend(...items) { this.children.unshift(...items); },
    replaceChildren(...items) { this.children = items; },
    set textContent(text) { this.replaceChildren(String(text)); },
    get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); },
    querySelector(selector) {
      return findNodes(this, selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      return findNodes(this, selector);
    },
  };
  return node;
}

function matchesSelector(node, selector) {
  if (!node || typeof node === 'string') return false;
  if (selector.startsWith('[') && selector.endsWith(']')) {
    const inner = selector.slice(1, -1);
    const eq = inner.indexOf('=');
    const key = eq === -1 ? inner : inner.slice(0, eq);
    const expected = eq === -1 ? null : inner.slice(eq + 1).replace(/^["']|["']$/g, '');
    let actual = null;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      actual = camel in node.dataset ? String(node.dataset[camel]) : null;
    } else {
      actual = node.getAttribute(key);
    }
    return expected === null ? actual !== null : actual === expected;
  }
  if (selector.startsWith('.')) {
    const classes = selector.slice(1).split('.');
    const nodeClasses = (node.className ?? '').split(/\s+/).filter(Boolean);
    return classes.every(c => nodeClasses.includes(c));
  }
  return node.tag === selector;
}

function findNodes(root, selector) {
  const found = [];
  const walk = current => {
    for (const child of current.children ?? []) {
      if (typeof child === 'string') continue;
      if (matchesSelector(child, selector)) found.push(child);
      walk(child);
    }
  };
  walk(root);
  return found;
}

function createHarness() {
  const nodes = new Map();
  const root = {
    ownerDocument: {
      createElement: tag => makeNode(tag),
      createTextNode: text => String(text),
    },
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, makeNode('div'));
      return nodes.get(selector);
    },
    querySelectorAll() { return []; },
  };
  const renderer = createRenderer(root, undefined, rulesPreview);
  const byId = id => root.querySelector(`[id="${id}"]`);
  return { renderer, byId };
}

const skill = (slot, ...program) => ({
  name: '测试技能', ap: 1, slot, target: 'self', range: 0, shape: 'single',
  rules: [{ id: 'use', hook: 'active', program }],
});

test('renderTurnOrder 区分进行中额外回合、独占与待执行排队徽标，且表外宿主不篡改 state.order', () => {
  const state = buildScenario('ruins');
  const owner = currentUnit(state);
  const ally = state.units.oracle;
  owner.skills.push('summon', 'queue_mix');
  state.skills.summon = skill('action', { op: 'spawn', entityKind: 'unit', spec: { turnMode: 'linked_group', remainingTurns: 4, durationUnit: 'anchor_turns' } });
  state.skills.queue_mix = skill('attack',
    { op: 'grant_turn', target: 'self', timing: 'after_current', solo: true },
    { op: 'grant_turn', target: 'self', timing: 'round_end', solo: false },
    { op: 'grant_turn', target: { from: 'units', where: `candidate.id == '${ally.id}'` }, timing: 'after_current', solo: false },
  );
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  assert.equal(api.playAction({ type: 'skill', skillId: 'summon', x: owner.x, y: owner.y }).ok, true);
  assert.equal(api.playAction({ type: 'skill', skillId: 'queue_mix', x: owner.x, y: owner.y }).ok, true);

  const queuedState = api.getBattleState();
  const orderBefore = [...queuedState.order];
  const { renderer, byId } = createHarness();
  renderer.render(queuedState, { selectedId: owner.id });

  const ownerChip = byId('turn-order').children.find(c => c.dataset.unitId === owner.id);
  const allyChip = byId('turn-order').children.find(c => c.dataset.unitId === ally.id);
  assert.equal(ownerChip.dataset.extraTurn, undefined, '排队中不应标记为进行中额外回合');
  const ownerQueued = ownerChip.querySelector('[data-extra-badge="queued"]');
  assert.ok(ownerQueued);
  assert.equal(ownerQueued.dataset.extraCount, '2');
  assert.equal(ownerQueued.dataset.extraTiming, 'mixed');
  assert.match(ownerQueued.textContent, /待×2·插队\/轮末/);
  const allyQueued = allyChip.querySelector('[data-extra-badge="queued"]');
  assert.equal(allyQueued.dataset.extraCount, '1');
  assert.equal(allyQueued.dataset.extraTiming, 'after_current');
  assert.match(allyQueued.textContent, /待×1·插队/);
  assert.deepEqual(queuedState.order, orderBefore);

  // 结束常规阶段，进入第一张独占额外回合
  assert.equal(api.playAction({ type: 'end' }).ok, true);
  const activeState = api.getBattleState();
  renderer.render(activeState, { selectedId: owner.id });
  const activeOwnerChip = byId('turn-order').children.find(c => c.dataset.unitId === owner.id);
  assert.equal(activeOwnerChip.dataset.extraTurn, 'active');
  assert.equal(activeOwnerChip.dataset.extraSolo, 'true');
  assert.ok(activeOwnerChip.querySelector('[data-extra-badge="active"]'));
  assert.match(activeOwnerChip.querySelector('[data-extra-badge="active"]').textContent, /⚡ 额外回合/);
  assert.ok(activeOwnerChip.querySelector('[data-extra-solo="true"]'));
  const remainingQueued = activeOwnerChip.querySelector('[data-extra-badge="queued"]');
  assert.equal(remainingQueued.dataset.extraCount, '1');
  assert.equal(remainingQueued.dataset.extraTiming, 'round_end');
  assert.match(remainingQueued.textContent, /待×1·轮末/);
  assert.deepEqual(activeState.order, orderBefore, '额外回合期间绝不往 state.order 插入重复 ID');

  // 独占额外回合下隐藏协同控件
  assert.equal(byId('linked-squad').hidden, true);
  assert.equal(byId('linked-collaborate').hidden, true);
  assert.equal(byId('actor-card').dataset.extraTurn, 'active');
  assert.equal(byId('actor-card').dataset.extraSolo, 'true');

  // 先攻表外宿主（如连携召唤物）获得额外回合时单独呈现且不篡改 state.order
  const pet = Object.values(activeState.units).find(u => u.summoned);
  assert.ok(pet && !activeState.order.includes(pet.id));
  const offOrderState = structuredClone(activeState);
  offOrderState.vm.activeExtraTurn = { id: 'extra_pet', unitId: pet.id, solo: false };
  renderer.render(offOrderState, { selectedId: pet.id });
  const turnChips = byId('turn-order').children;
  assert.equal(turnChips[0].dataset.unitId, pet.id);
  assert.equal(turnChips[0].dataset.offOrder, 'active');
  assert.equal(turnChips[0].getAttribute('aria-current'), 'true');
  assert.equal(turnChips.filter(c => c.dataset.unitId === pet.id).length, 1);
  assert.deepEqual(offOrderState.order, orderBefore);
});

test('renderControls 与 render 按 currentUnit 识别敌方额外回合宿主，禁用结束回合、开放 AI 单步', () => {
  const state = buildScenario('ruins');
  const enemy = Object.values(state.units).find(u => u.team === 'red');
  assert.equal(state.units[state.order[state.turn]].team, 'blue');
  state.vm ??= {};
  state.vm.activeExtraTurn = { id: 'extra_enemy', unitId: enemy.id, solo: true };
  const { renderer, byId } = createHarness();
  renderer.renderControls(state, false);
  renderer.render(state, {});
  assert.equal(byId('end-turn').disabled, true, '敌方额外回合时应禁用我方结束回合按钮');
  assert.equal(byId('ai-step').disabled, false, '敌方额外回合时应允许敌方单步');
  assert.match(byId('battle-status').textContent, /正在额外回合/);
});

test('renderActor 动态渲染 AP 棱晶、槽位配额、高上限退化数字显示，且未开始队友不沿用上回合溢出槽位', () => {
  const state = buildScenario('ruins');
  const owner = currentUnit(state);
  const ally = state.units.oracle;
  owner.skills.push('add_atk');
  state.skills.add_atk = skill('action', { op: 'resource', target: 'self', pool: 'attack', mode: 'add', amount: 1 });
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  assert.equal(api.playAction({ type: 'skill', skillId: 'add_atk', x: owner.x, y: owner.y }).ok, true);

  const boosted = api.getBattleState();
  const { renderer, byId } = createHarness();
  renderer.render(boosted, { selectedId: owner.id });

  const meter = byId('actor-card').querySelector('.ft-ap-meter');
  assert.equal(meter.getAttribute('aria-label'), '剩余 2 / 3 AP');
  const crystals = meter.querySelectorAll('.ap-crystal');
  assert.equal(crystals.length, 3);
  assert.equal(crystals.filter(c => c.className.includes('is-used')).length, 1);
  const slotChip = byId('actor-card').querySelector('.ft-slot-chip');
  assert.equal(slotChip.textContent, '攻击 ×2 · 动作 ×0');
  assert.equal(slotChip.dataset.quotaBoosted, 'true');

  // 极大 apMax 时退化为数字计数，不生成海量 DOM
  const huge = structuredClone(boosted);
  huge.units[owner.id].apMax = 500;
  huge.units[owner.id].ap = 120;
  renderer.render(huge, { selectedId: owner.id });
  const hugeMeter = byId('actor-card').querySelector('.ft-ap-meter');
  assert.equal(hugeMeter.dataset.apCompact, 'true');
  assert.equal(hugeMeter.getAttribute('aria-label'), '剩余 120 / 500 AP');
  assert.equal(hugeMeter.querySelectorAll('.ap-crystal').length, 0);
  assert.match(hugeMeter.textContent, /◆ 120 \/ 500/);

  // 共享窗口里未开始的队友即使残留上回合溢出配额，也不沿用
  const stale = structuredClone(boosted);
  stale.units[ally.id].turnQuota = { attack: 3, action: 2 };
  stale.units[ally.id].apMax = 5;
  stale.units[ally.id].ap = 5;
  stale.units[ally.id].used = { attack: 1, action: 1 };
  renderer.render(stale, { selectedId: ally.id, actorId: ally.id });
  const allyMeter = byId('actor-card').querySelector('.ft-ap-meter');
  assert.equal(allyMeter.getAttribute('aria-label'), '剩余 2 / 2 AP');
  assert.equal(byId('actor-card').querySelector('.ft-slot-chip').textContent, '攻击 ×1 · 动作 ×1');
  const allyBtn = byId('linked-squad').children.find(b => b.dataset.actorId === ally.id);
  assert.match(allyBtn.textContent, /2 AP/);
});

test('renderSquad 在非独占额外回合关闭手动共享窗口，只保留当前宿主与同宿主连携召唤物', () => {
  const state = buildScenario('ruins');
  const owner = currentUnit(state);
  const ally = state.units.oracle;
  owner.skills.push('summon', 'extra_shared');
  state.skills.summon = skill('action', { op: 'spawn', entityKind: 'unit', spec: { turnMode: 'linked_group', remainingTurns: 4, durationUnit: 'anchor_turns' } });
  state.skills.extra_shared = skill('attack', { op: 'grant_turn', target: 'self', timing: 'after_current', solo: false });
  const api = createGameAPI();
  api.createBattle({ kind: 'custom_state', state });
  assert.equal(api.playAction({ type: 'skill', skillId: 'summon', x: owner.x, y: owner.y }).ok, true);
  assert.equal(api.playAction({ type: 'skill', skillId: 'extra_shared', x: owner.x, y: owner.y }).ok, true);
  assert.equal(api.playAction({ type: 'end' }).ok, true);

  const extraState = api.getBattleState();
  const pet = Object.values(extraState.units).find(u => u.summoned);
  const { renderer, byId } = createHarness();
  renderer.render(extraState, { selectedId: owner.id });

  const squadIds = byId('linked-squad').children.map(b => b.dataset.actorId);
  assert.equal(byId('linked-squad').hidden, false);
  assert.deepEqual(squadIds, [owner.id, pet.id], '非独占额外回合应排除队友，仅保留宿主及连携召唤物');
  assert.ok(!squadIds.includes(ally.id));
  assert.equal(byId('linked-collaborate').hidden, false);
});

test('narrate 正确播报 extra_turn_queued、额外回合 turn、end 与 warning 且不泄漏内部 ticketId', () => {
  const state = buildScenario('ruins');
  const a = state.units.swordsman;
  const b = state.units.oracle;

  const queuedGift = narrate({
    type: 'extra_turn_queued', actor: a.id, text: 'raw',
    detail: { unitId: b.id, sourceId: a.id, timing: 'round_end', solo: true, ticketId: 'extra_7', attribution: { carrierName: '星树长矛', ruleLabel: '连斩' } },
  }, state);
  assert.equal(queuedGift.icon, '⚡');
  assert.equal(queuedGift.title, `${a.name}授予${b.name}一个轮末独占额外回合`);
  assert.ok(queuedGift.lines.some(l => l.includes('本轮结束前执行')));
  assert.ok(queuedGift.lines.some(l => l.includes('独占')));
  assert.ok(queuedGift.lines.some(l => l.includes('星树长矛')));
  assert.ok(!JSON.stringify(queuedGift).includes('extra_7'), '不应向玩家泄漏内部 ticketId');

  const queuedSelf = narrate({
    type: 'extra_turn_queued', actor: a.id, text: 'raw',
    detail: { unitId: a.id, sourceId: a.id, timing: 'after_current', solo: false, ticketId: 'extra_8' },
  }, state);
  assert.equal(queuedSelf.title, `${a.name}获得一个额外回合`);
  assert.ok(queuedSelf.lines.some(l => l.includes('当前回合结束后插队执行')));

  const extraStart = narrate({
    type: 'turn', actor: b.id, text: `${b.name}开始额外回合`,
    detail: { turn: 0, extraTurn: true, solo: true, ticketId: 'extra_7', turnSerial: 5 },
  }, state);
  assert.equal(extraStart.icon, '⚡');
  assert.equal(extraStart.quiet, false);
  assert.equal(extraStart.title, `${b.name}开始额外回合（独占）`);

  const normalStart = narrate({
    type: 'turn', actor: b.id, text: `${b.name}开始回合`, detail: { turn: 1 },
  }, state);
  assert.equal(normalStart.icon, '⏳');
  assert.equal(normalStart.quiet, true);
  assert.equal(normalStart.title, `轮到 ${b.name} 行动`);

  const warn = narrate({
    type: 'warning', actor: a.id, text: '额外回合已达本轮上限，跳过入队', detail: { unitId: a.id },
  }, state);
  assert.equal(warn.icon, '⚠️');
  assert.equal(warn.title, '额外回合已达本轮上限，跳过入队');
});

test('animation 播放额外回合 turn 日志时同步临时宿主状态并区分横幅文案', async () => {
  const bannerNode = makeNode('div');
  const root = {
    ownerDocument: {
      hidden: false,
      createElement: tag => makeNode(tag),
      createTextNode: text => String(text),
      defaultView: { setTimeout: fn => setTimeout(fn, 0), clearTimeout },
    },
    querySelector: selector => (selector === '[id="turn-banner"]' ? bannerNode : null),
    querySelectorAll: () => [],
    dataset: {},
  };
  const before = {
    round: 1, turn: 0, order: ['p1', 'e1'],
    units: { p1: { id: 'p1', name: '剑客', team: 'blue', hp: 30 }, e1: { id: 'e1', name: '敌兵', team: 'red', hp: 30 } },
    vm: { turnSerial: 1 }, logs: [],
  };
  const after = structuredClone(before);
  after.vm.activeExtraTurn = { id: 'extra_1', unitId: 'p1', solo: true };
  after.logs.push({
    round: 1, type: 'turn', actor: 'p1', text: '剑客开始额外回合',
    detail: { turn: 0, extraTurn: true, solo: true, ticketId: 'extra_1', turnSerial: 2 },
  });
  const extraIds = [];
  await new Promise(resolve => {
    const playback = createPlayback(root, {
      show: s => extraIds.push(s.vm?.activeExtraTurn?.id ?? null),
      onIdle: resolve,
    });
    assert.equal(playback.enqueue(before, after), true);
  });
  assert.deepEqual(extraIds, [null, 'extra_1', 'extra_1']);
  assert.match(bannerNode.textContent, /我方额外回合 · 独占/);
});
