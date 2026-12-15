import { currentTurnSerial } from './turn-routing.js';

export function ruleAvailability(state, rule, key) {
  const vm = state.vm;
  const stamp = vm?.ruleTurns?.[key];
  const sameRound = Boolean(stamp && stamp.round === state.round);
  const turnSerial = currentTurnSerial(state);
  // A v11 stamp without a serial belongs to a regular phase. It cannot match
  // the independent phase inserted at the same initiative index.
  const sameTurn = sameRound && (stamp.turnSerial != null && turnSerial != null
    ? stamp.turnSerial === turnSerial : !vm.activeExtraTurn && stamp.turn === state.turn);
  const turnUsed = sameTurn ? stamp.count : sameRound ? stamp.sharedCounts?.[turnSerial] ?? 0 : 0;
  const roundUsed = sameRound ? (stamp.roundCount ?? stamp.count ?? 0) : 0;
  const usesLeft = Math.min(
    rule.usesPerBattle === undefined ? Infinity : Math.max(0, rule.usesPerBattle - (vm?.uses?.[key] ?? 0)),
    rule.usesPerTurn === undefined ? Infinity : Math.max(0, rule.usesPerTurn - turnUsed),
    rule.usesPerRound === undefined ? Infinity : Math.max(0, rule.usesPerRound - roundUsed),
  );
  const cooldownRemaining = rule.cooldownTurns === undefined || !stamp ? 0 : Math.max(0, stamp.round + rule.cooldownTurns - state.round);
  return { usesLeft, cooldownRemaining, sameTurn, turnUsed, roundUsed, stamp };
}
