// @tier L1 | module: doc_and_arch_contract
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flatOnlyStats, statNames, validVmRule, vmHooks, vmOpcodes } from '../src/core/vm-schema.js';
import { STATUSES } from '../src/presets/status-defaults.js';
import { DEMO_STATUSES } from '../src/presets/demo-statuses.js';
import { buildScenario } from '../src/presets/scenarios.js';
import { COMMAND_TYPES } from '../src/api/commands.js';
import { battleTheme, tacticalUI } from '../src/ui/styles.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const jsonBlocks = file => [...read(file).matchAll(/```json\s*([\s\S]*?)```/g)].map(match => ({ file, value: JSON.parse(match[1]) }));
const files = ['README.md', ...fs.readdirSync(path.join(root, 'docs')).filter(file => file.endsWith('.md')).map(file => `docs/${file}`)];

function graphFor(directory) {
  const files = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(root, directory));
  const graph = new Map(files.map(file => [file, new Set()]));
  for (const file of files) for (const match of read(path.relative(root, file)).matchAll(/from ['"](\.\/[^'"]+\.js)['"]/g)) {
    const target = path.normalize(path.join(path.dirname(file), match[1]));
    if (graph.has(target)) graph.get(file).add(target);
  }
  return graph;
}

function cycleCount(graph) {
  const active = new Set(), pathStack = [], cycles = [];
  const visit = node => {
    if (active.has(node)) { cycles.push([...pathStack.slice(pathStack.indexOf(node)), node]); return; }
    active.add(node); pathStack.push(node);
    for (const next of graph.get(node) ?? []) visit(next);
    pathStack.pop(); active.delete(node);
  };
  for (const node of graph.keys()) visit(node);
  return cycles;
}

test('documentation JSON fences are parseable', () => {
  for (const block of files.flatMap(jsonBlocks)) assert.doesNotThrow(() => block.value, block.file);
});

test('documented opening summon is a valid VM rule', () => {
  const opening = jsonBlocks('docs/dsl.md').find(({ value }) => value.id === 'opening_ship');
  assert.ok(opening);
  assert.equal(validVmRule(opening.value), true);
});

test('registries and documentation expose coherent contracts', () => {
  const statusTemplates = buildScenario('ruins').statusTemplates;
  assert.ok(vmHooks.length > 0 && vmHooks.every(value => typeof value === 'string'));
  assert.ok(vmOpcodes.length > 0 && vmOpcodes.every(value => typeof value === 'string'));
  assert.ok(COMMAND_TYPES.length > 0 && COMMAND_TYPES.every(value => typeof value === 'string'));
  assert.ok(Object.keys(STATUSES).length > 0);
  assert.ok(Object.keys(DEMO_STATUSES).length > 0);
  assert.deepEqual(Object.keys(statusTemplates).sort(), Object.keys(DEMO_STATUSES).sort());
  assert.ok(files.some(file => read(file).includes('Hooks')));
  assert.ok(files.some(file => read(file).includes('Opcodes')));
});

test('package and Tavern bundle use the same release version', () => {
  const { version } = JSON.parse(read('package.json'));
  const stamp = read('src/tavern/overlay-sources.js').match(/TAVERN_VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert.equal(stamp?.[1], version);
});

test('DSL modifier lists in the handbook match the schema', () => {
  const lines = read('docs/dsl.md').split('\n');
  const names = line => [...line.matchAll(/`(\w+)`/g)].map(match => match[1]);
  assert.deepEqual(names(lines.find(line => line.startsWith('`statMod.stat`'))), statNames.filter(stat => !['str', 'agi', 'con', 'int', 'spi'].includes(stat)));
  assert.deepEqual(names(lines.find(line => line.startsWith('- flat-only stats：'))), flatOnlyStats);
});

test('embedded UI styles match their CSS sources', () => {
  assert.equal(battleTheme, read('styles/battle-theme.css').replaceAll('\r\n', '\n'));
  assert.equal(tacticalUI, read('styles/tactical-ui.css').replaceAll('\r\n', '\n'));
});

test('Tavern module graph has no cycles', () => {
  assert.equal(cycleCount(graphFor('src/tavern')).length, 0);
});

test('layer boundaries keep core independent from Tavern and UI rendering', () => {
  const coreRoot = path.join(root, 'src/core');
  const forbidden = /(?:\.\.\/tavern|\.\.\/ui|\/tavern\/|\/ui\/)/;
  const visit = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? visit(full) : entry.name.endsWith('.js') ? [full] : [];
  });
  for (const file of visit(coreRoot)) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), forbidden, path.relative(root, file));
  for (const file of ['src/core/combat.js', 'src/tavern/converter.js', 'src/tavern/overlay.js']) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} facade exists`);
  }
});
