// Hand-written baseline bots + trivial gen-0 seed bots.
//
// All bot logic here is plain deterministic JS (the same `function act(state, lib)`
// convention every LLM-mutated bot must follow - see sandbox.js). Note that
// none of these use Math.random(): the whole match must be reproducible from
// (seed, bot sources, library), so the "random walker" below derives its
// pseudo-randomness from a deterministic hash of (tick, x, y) instead of the
// engine's non-seedable Math.random().

const CAMPER_SRC = `
function act(state, lib) {
  if (state.enemy) {
    var dx = state.enemy.x - state.you.x;
    var dy = state.enemy.y - state.you.y;
    if (dx === 0 && dy !== 0) return { move: 'stay', fire: dy > 0 ? 'S' : 'N' };
    if (dy === 0 && dx !== 0) return { move: 'stay', fire: dx > 0 ? 'E' : 'W' };
  }
  var cx = state.arena.w / 2, cy = state.arena.h / 2;
  var wantX = Math.abs(state.you.x - cx) > 1;
  var wantY = Math.abs(state.you.y - cy) > 1;
  if (state.tick % 3 === 2) { var tmp = wantX; wantX = wantY; wantY = tmp; }
  if (wantX && Math.abs(state.you.x - cx) > 1) return { move: state.you.x < cx ? 'E' : 'W', fire: null };
  if (wantY && Math.abs(state.you.y - cy) > 1) return { move: state.you.y < cy ? 'S' : 'N', fire: null };
  if (Math.abs(state.you.x - cx) > 1) return { move: state.you.x < cx ? 'E' : 'W', fire: null };
  if (Math.abs(state.you.y - cy) > 1) return { move: state.you.y < cy ? 'S' : 'N', fire: null };
  return { move: 'stay', fire: null };
}
`.trim();

const RUSHER_SRC = `
function act(state, lib) {
  var target = state.enemy;
  if (!target) {
    target = { x: state.arena.w - 2, y: state.arena.h - 2 };
    if (state.you.x > state.arena.w / 2) target = { x: 1, y: 1 };
  }
  var dx = target.x - state.you.x;
  var dy = target.y - state.you.y;
  var fire = null;
  if (state.enemy) {
    if (dx === 0 && dy !== 0) fire = dy > 0 ? 'S' : 'N';
    else if (dy === 0 && dx !== 0) fire = dx > 0 ? 'E' : 'W';
  }
  var useX = Math.abs(dx) >= Math.abs(dy);
  // Occasionally try the other axis so a naive greedy chase doesn't stall
  // forever against a wall block.
  if (state.tick % 3 === 2) useX = !useX;
  var move = 'stay';
  if (useX && dx !== 0) move = dx > 0 ? 'E' : 'W';
  else if (!useX && dy !== 0) move = dy > 0 ? 'S' : 'N';
  else if (dx !== 0) move = dx > 0 ? 'E' : 'W';
  else if (dy !== 0) move = dy > 0 ? 'S' : 'N';
  return { move: move, fire: fire };
}
`.trim();

const RANDOM_WALKER_SRC = `
function act(state, lib) {
  function h(n) {
    n = (n ^ 61) ^ (n >>> 16);
    n = n + (n << 3);
    n = n ^ (n >>> 4);
    n = Math.imul(n, 0x27d4eb2d);
    n = n ^ (n >>> 15);
    return n >>> 0;
  }
  var seedv = h(state.tick * 7919 + state.you.x * 131 + state.you.y * 17 + 1013904223);
  var dirs = ['N', 'S', 'E', 'W'];
  var move = dirs[seedv % 4];
  var fire = null;
  if (state.enemy) {
    var dx = state.enemy.x - state.you.x, dy = state.enemy.y - state.you.y;
    if (dx === 0 && dy !== 0) fire = dy > 0 ? 'S' : 'N';
    else if (dy === 0 && dx !== 0) fire = dx > 0 ? 'E' : 'W';
  }
  return { move: move, fire: fire };
}
`.trim();

// Trivial gen-0 seeds: deliberately dumb, occupy different archive corners
// so the archive isn't empty on generation 0 (per spec: seed with 3
// baselines + 2 trivial bots).
const STAY_BOT_SRC = `
function act(state, lib) {
  return { move: 'stay', fire: null };
}
`.trim();

const SPINNER_SRC = `
function act(state, lib) {
  var dirs = ['N', 'E', 'S', 'W'];
  var move = dirs[state.tick % 4];
  return { move: move, fire: null };
}
`.trim();

// Not part of the archive/library - only used by the --dry smoke test to
// confirm baselines actually beat a bot with no strategy at all.
const DUMMY_RANDOM_SRC = `
function act(state, lib) {
  function h(n) {
    n = (n ^ 61) ^ (n >>> 16);
    n = n + (n << 3);
    n = n ^ (n >>> 4);
    n = Math.imul(n, 0x27d4eb2d);
    n = n ^ (n >>> 15);
    return n >>> 0;
  }
  var seedv = h(state.tick * 2654435761 + state.you.x - state.you.y);
  var dirs = ['N', 'S', 'E', 'W', 'stay'];
  var move = dirs[seedv % 5];
  var fireDirs = [null, null, 'N', 'S', 'E', 'W'];
  var fire = fireDirs[(seedv >>> 3) % fireDirs.length];
  return { move: move, fire: fire };
}
`.trim();

export const BASELINES = {
  camper: {
    id: "baseline-camper",
    name: "camper",
    source: CAMPER_SRC,
    description: "Holds a line-of-sight lane near the arena center and fires whenever the enemy is aligned.",
  },
  rusher: {
    id: "baseline-rusher",
    name: "rusher",
    source: RUSHER_SRC,
    description: "Charges straight at the enemy (or the far spawn corner if unseen), firing when aligned.",
  },
  randomWalker: {
    id: "baseline-random-walker",
    name: "randomWalker",
    source: RANDOM_WALKER_SRC,
    description: "Wanders using a deterministic pseudo-random hash of tick/position; fires opportunistically when aligned.",
  },
};

export const TRIVIAL = {
  stayBot: {
    id: "trivial-stay",
    name: "stayBot",
    source: STAY_BOT_SRC,
    description: "Never moves, never fires. Trivial gen-0 seed for the low-aggression/low-mobility corner.",
  },
  spinner: {
    id: "trivial-spinner",
    name: "spinner",
    source: SPINNER_SRC,
    description: "Cycles N,E,S,W every tick regardless of state. Trivial gen-0 seed for the high-mobility corner.",
  },
};

export const DUMMY_RANDOM = {
  id: "dummy-random",
  name: "dummyRandom",
  source: DUMMY_RANDOM_SRC,
  description: "Deterministic-pseudo-random mover/shooter with no strategy - used only as a smoke-test floor.",
};
