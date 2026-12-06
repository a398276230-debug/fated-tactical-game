// @tier L2 | module: summon_turn_economy
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGameAPI } from '../src/api/game_api.js';
import { buildScenario } from '../src/presets/scenarios.js';

for (const turnMode of ['independent', 'linked_group', 'linked_each', 'none']) {
  test(`summon initiative and action routing for ${turnMode}`, () => {
    const state = buildScenario('ruins');
    const owner = state.units[state.order[state.turn]];
    owner.skills.push('call');
    state.skills.call = { name: '召唤', ap: 1, slot: 'action', range: 0, shape: 'single', target: 'self',
      rules: [{ id: 'call', hook: 'active', program: [{ op: 'spawn', entityKind: 'unit', spec: { turnMode, count: 2 } }] }] };
    const api = createGameAPI();
    api.createBattle({ kind: 'custom_state', state });
    assert.equal(api.playAction({ type: 'skill', skillId: 'call', x: owner.x, y: owner.y }).ok, true);
    const spawned = api.getBattleState();
    const units = Object.values(spawned.units).filter(unit => unit.summoned);
    assert.equal(units.length, 2);
    for (const unit of units) {
      assert.equal(spawned.order.includes(unit.id), turnMode === 'independent');
      assert.equal(api.previewAction({ type: 'move', actorId: unit.id }).ok, turnMode.startsWith('linked_'));
    }
    if (turnMode.startsWith('linked_')) {
      const [first, second] = units;
      const before = api.previewAction({ type: 'move', actorId: second.id }).cells;
      for (let i = 0; i < 2; i++) {
        const cell = api.previewAction({ type: 'move', actorId: first.id }).cells.find(cell => cell.steps === 1 && !cell.opportunities.length);
        assert.ok(cell);
        const result = api.playAction({ type: 'move', actorId: first.id, x: cell.x, y: cell.y });
        assert.equal(result.ok, true, result.error);
      }
      const after = api.getBattleState();
      assert.equal(after.units[first.id].moveSpentPermille, 2000);
      assert.equal(after.units[first.id].ap, first.ap);
      assert.equal(after.units[second.id].moveSpentPermille, undefined);
      assert.ok(before.length > 0);
      if (turnMode === 'linked_group') {
        // The group owns one attack/action budget, while movement remains per
        // member.  A snapshot must retain the shared usage and turn cleanup
        // must clear it for the next round.
        assert.equal(after.vm.linkedGroupUsed?.[first.linkedGroup]?.move, undefined);
        const jumpCell = api.previewAction({ type: 'jump', actorId: first.id }).cells.find(cell => cell.x !== first.x || cell.y !== first.y);
        assert.ok(jumpCell);
        const actionResult = api.playAction({ type: 'jump', actorId: first.id, x: jumpCell.x, y: jumpCell.y });
        assert.equal(actionResult.ok, true, actionResult.error);
        const usedState = api.getBattleState();
        const shared = usedState.vm.linkedGroupUsed?.[`${first.turnAnchorId}:${first.summonGroup}`];
        assert.ok(shared);
        assert.equal(shared.attack ?? 0, 0);
        assert.equal(shared.action, 1);
        const saved = JSON.parse(JSON.stringify(api.exportBattleSnapshot()));
        const restoredGroup = createGameAPI();
        restoredGroup.createBattle(saved);
        assert.deepEqual(restoredGroup.exportBattleSnapshot(), saved);
      }
    }
    const snapshot = JSON.parse(JSON.stringify(api.exportBattleSnapshot()));
    const restored = createGameAPI();
    restored.createBattle(snapshot);
    assert.deepEqual(restored.exportBattleSnapshot(), snapshot);
    assert.equal(api.playAction({ type: 'end' }).ok, true);
    assert.notEqual(api.getBattleState().order[api.getBattleState().turn], owner.id);
  });
}
