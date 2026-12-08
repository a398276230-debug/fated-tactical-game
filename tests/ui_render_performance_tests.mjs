// @tier L2 | module: ui_render_performance
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScenario } from '../src/presets/scenarios.js';
import { createRenderer } from '../src/ui/render.js';

function node(tag, attrs = {}, value = '') {
  const result = {
    tag, className: attrs.class ?? '', dataset: {}, children: value === '' ? [] : [String(value)],
    style: { setProperty() {} }, classList: { add() {} }, writes: 0,
    setAttribute() { this.writes++; }, removeAttribute() { this.writes++; },
    addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    append(...nodes) { this.children.push(...nodes); }, prepend(...nodes) { this.children.unshift(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    set textContent(text) { this.writes++; this.replaceChildren(String(text)); },
    get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); },
  };
  let className = result.className;
  Object.defineProperty(result, 'className', {
    get: () => className,
    set: value => { if (value !== className) { className = value; result.writes++; } },
  });
  result.dataset = new Proxy(result.dataset, { set(target, key, value) { if (target[key] !== value) result.writes++; target[key] = value; return true; },
    deleteProperty(target, key) { if (key in target) result.writes++; return delete target[key]; } });
  return result;
}

function scene() {
  const nodes = new Map();
  const root = { ownerDocument: { createElement: node, createTextNode: String }, querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, node('div'));
    return nodes.get(selector);
  } };
  const state = buildScenario('ruins');
  const renderer = createRenderer(root);
  return { state, renderer, board: () => nodes.get('[id="board"]'), cellWrites: () => nodes.get('[id="board"]').children.reduce((sum, cell) => sum + cell.writes, 0) };
}

test('相同战局与界面状态重复渲染不重写任何棋盘格', () => {
  const { state, renderer, cellWrites } = scene();
  const ui = { selectedId: state.order[state.turn], action: null, hover: null };
  renderer.render(state, ui);
  const before = cellWrites();
  renderer.render(state, ui);
  assert.equal(cellWrites(), before, '未变化的棋盘格不应再次写入 DOM');
});

test('仅切换 hover 格时只重写受影响的两个棋盘格', () => {
  const { state, renderer, board } = scene();
  renderer.render(state, { selectedId: state.order[state.turn], action: null, hover: { x: 0, y: 0 } });
  const before = board().children.map(cell => cell.writes);
  renderer.render(state, { selectedId: state.order[state.turn], action: null, hover: { x: 1, y: 0 } });
  const changed = board().children.filter((cell, index) => cell.writes !== before[index]);
  assert.equal(changed.length, 2, '旧 hover 与新 hover 之外的行格不应被写入');
});
