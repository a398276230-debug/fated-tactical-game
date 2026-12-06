// @tier L2 | module: ai_taunt_selection
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aimedOptions, chooseAction } from '../src/core/ai.js';
import { battleAiPayload } from '../src/core/battle-ai.js';
import { preview, resolveTauntState, switchableWeapons } from '../src/core/combat.js';
import { buildScenario } from '../src/presets/scenarios.js';

test('local planner and AI payload expose the same taunt source identifiers', () => {
  const state = buildScenario('ruins');
  const actor = state.units[state.order[state.turn]];
  if (!actor) return;
  const taunt = resolveTauntState(state, actor);
  const payload = battleAiPayload(state);
  const view = payload.battle.allUnits.find(unit => unit.id === actor.id);
  assert.deepEqual(view?.tauntConstraint?.mandatoryTargetIds ?? [], [...taunt.mandatoryTaunterIds].sort());
  const action = chooseAction(state, actor);
  assert.ok(action && typeof action.type === 'string');
  for (const choice of aimedOptions(state, actor)) assert.equal(preview(state, choice.action, { actingUnit: actor }).ok, true);
  assert.deepEqual([...taunt.mandatoryTaunterIds].sort(), view?.tauntConstraint?.mandatoryTargetIds ?? []);
  assert.ok(Array.isArray(switchableWeapons(state, actor)));
});
