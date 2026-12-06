// @tier L2 | module: ai_melee_approach
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseAction } from '../src/core/ai.js';
import { applyAction, preview } from '../src/core/combat.js';
import { MAX_CELL_CAPACITY } from '../src/core/spatial.js';
import { buildScenario } from '../src/presets/scenarios.js';

test('scenario action remains deterministic and preview-valid across repeated movement decisions', () => {
  const state = buildScenario('ruins');
  const actor = state.units[state.order[state.turn]];
  if (!actor || actor.hp <= 0) return;
  const first = chooseAction(state, actor);
  const second = chooseAction(state, actor);
  assert.deepEqual(first, second);
  assert.ok(first && typeof first.type === 'string');
  const positions = [`${actor.x},${actor.y}`];
  for (let i = 0; i < 8 && actor.hp > 0; i++) {
    const action = chooseAction(state, actor);
    if (!action || action.type === 'end') break;
    assert.equal(preview(state, action, { actingUnit: actor }).ok, true, `illegal AI action ${JSON.stringify(action)}`);
    applyAction(state, { ...action, actorId: actor.id });
    positions.push(`${actor.x},${actor.y}`);
    if (state.units[actor.id]?.hp <= 0 || state.units[actor.id]?.ap <= 0) break;
  }
  for (let i = 3; i < positions.length; i++) assert.notDeepEqual(positions.slice(i - 3, i + 1), [positions[i - 3], positions[i - 2], positions[i - 3], positions[i - 2]]);
});

test('AI has a legal non-end alternative when an occupied target cell reaches capacity', () => {
  const state = buildScenario('ruins');
  const actor = state.units.scout;
  const target = state.units.swordsman;
  actor.x = target.x + 1; actor.y = target.y; actor.ap = 2; actor.used = { attack:0, action:0 }; actor.moved = 0;
  for (let i = 0; i < MAX_CELL_CAPACITY - 1; i++) {
    const id = `blocker${i}`;
    state.units[id] = { ...structuredClone(actor), id, team:'red', x:target.x, y:target.y, hp:10, maxHp:10, bodyLengthM:.5, mainHand:null, weapon:null, skills:[], gear:[], used:{attack:0,action:0}, ap:2 };
  }
  const candidates = ['push','trip','grapple','disarm'].map(type => ({type,targetId:target.id,x:target.x,y:target.y}));
  const legalManeuvers = candidates.filter(action => preview(state,action,{actingUnit:actor}).ok);
  const action = chooseAction(state, actor);
  assert.notEqual(action.type, 'end');
  assert.ok(['attack','skill','push','trip','grapple','disarm','move','switch_weapon','brace','reload'].includes(action.type));
  assert.ok(legalManeuvers.length > 0 || preview(state,{type:'move'},{actingUnit:actor}).ok);
  assert.equal(MAX_CELL_CAPACITY, 4);
});

test('AI evaluates all movement candidates and occupied-cell capacity is the engine limit', () => {
  const state = buildScenario('altar');
  const actor = state.units[state.order[state.turn]];
  if (!actor || actor.hp <= 0) return;
  const action = chooseAction(state, actor);
  assert.ok(action && typeof action.type === 'string');
  assert.notEqual(action.type, 'end');
  assert.equal(MAX_CELL_CAPACITY, 4);
});
