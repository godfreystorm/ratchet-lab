// Glue: compile two bot sources into sandboxed controllers, wire in the
// library snapshot each was born with, and run a deterministic arena match.

import { runMatch } from "./arena.js";
import { createController, MAX_STRIKES } from "./sandbox.js";

/**
 * @param {object} opts
 * @param {string} opts.sourceA
 * @param {string} opts.sourceB
 * @param {object} opts.libA - { name: fn } for bot A
 * @param {object} opts.libB - { name: fn } for bot B
 * @param {number|string} opts.seed
 * @returns {{ winner, reason, ticks, stats, replay, controllerA, controllerB }}
 */
export function playMatch({ sourceA, sourceB, libA = {}, libB = {}, seed, mapSeed, mapId }) {
  const controllerA = createController(sourceA, libA);
  const controllerB = createController(sourceB, libB);

  const result = runMatch({
    seed,
    mapSeed,
    mapId,
    act1: (state) => controllerA.act(state),
    act2: (state) => controllerB.act(state),
  });

  // A bot that forfeits (3 strikes / bad compile) auto-loses regardless of
  // in-arena HP, since it spent the match doing nothing.
  let winner = result.winner;
  if (controllerA.forfeited && controllerB.forfeited) winner = null;
  else if (controllerA.forfeited) winner = 2;
  else if (controllerB.forfeited) winner = 1;

  return {
    ...result,
    winner,
    forfeitA: controllerA.forfeited,
    forfeitB: controllerB.forfeited,
    strikesA: controllerA.strikes,
    strikesB: controllerB.strikes,
    crashLogA: controllerA.crashLog,
    crashLogB: controllerB.crashLog,
    libUsageA: controllerA.libUsage,
    libUsageB: controllerB.libUsage,
  };
}

export { MAX_STRIKES };
