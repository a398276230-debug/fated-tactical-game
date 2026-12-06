// @tier L2 | module: start_battle
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGameAPI } from '../src/api/game_api.js';

const boot = () => {
  const game = createGameAPI();
  game.createBattle('ruins', { requireStart: true });
  return game;
};

test('开战前动作、敌方单步和协战均不能改变战局', () => {
  const game = boot();
  const opening = game.exportBattleSnapshot();
  assert.equal(opening.started, false);
  for (const command of [{ type: 'move', x: 2, y: 2 }, { type: 'attack', x: 3, y: 2 }, { type: 'skill', skillId: 'brand' }, { type: 'end' }]) {
    assert.match(game.playAction(command).error, /开始战斗/);
  }
  assert.match(game.stepEnemy().error, /开始战斗/);
  assert.match(game.stepLinked().error, /开始战斗/);
  assert.deepEqual(game.exportBattleSnapshot(), opening);
  assert.equal(game.startBattle(), true);
  assert.equal(game.startBattle(), false);
  assert.equal(game.playAction({ type: 'end' }).ok, true);
});

test('读档保留开战选择，旧档区分未开战和已行动，重开重新等待', () => {
  const game = boot();
  const options = { requireStart: true };
  const opening = game.exportBattleSnapshot();
  game.restoreBattleSnapshot(opening, options);
  assert.equal(game.isWaitingToStart(), true);
  delete opening.started;
  game.restoreBattleSnapshot(opening, options);
  assert.equal(game.isWaitingToStart(), true);

  game.startBattle();
  const started = game.exportBattleSnapshot();
  assert.equal(started.started, true);
  assert.deepEqual(started.journal, []);
  game.restoreBattleSnapshot(started, options);
  assert.equal(game.isWaitingToStart(), false);
  game.createBattle({ kind: 'custom_state', state: started.state }, { ...options, preserveStart: true });
  assert.equal(game.isWaitingToStart(), false);
  game.playAction({ type: 'end' });
  const legacy = game.exportBattleSnapshot();
  delete legacy.started;
  game.restoreBattleSnapshot(legacy, options);
  assert.equal(game.isWaitingToStart(), false);
  game.createBattle('ruins', options);
  assert.equal(game.isWaitingToStart(), true);
});
