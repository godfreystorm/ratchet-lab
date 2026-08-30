// Deterministic, seeded, turn-based grid-duel arena.
//
// Two bots fight on a 20x20 grid with a seeded layout of wall blocks. Each
// tick, both bots' `act(state, lib)` functions are invoked (via the sandbox)
// and must return `{ move: 'N'|'S'|'E'|'W'|'stay', fire: null|'N'|'S'|'E'|'W' }`.
// Movement and firing resolve simultaneously. The whole match is fully
// determined by (seed, bot1 source, bot2 source, library) - re-running it
// produces an identical replay.

import { mulberry32, seedFromString } from "./rng.js";

export const ARENA_W = 20;
export const ARENA_H = 20;
export const MAX_TICKS = 300;
export const START_HP = 3;
export const FIRE_COOLDOWN = 5;

export const DIRS = {
  N: { dx: 0, dy: -1 },
  S: { dx: 0, dy: 1 },
  E: { dx: 1, dy: 0 },
  W: { dx: -1, dy: 0 },
};

function toSeedInt(seed) {
  return typeof seed === "number" ? seed >>> 0 : seedFromString(String(seed));
}

// Deterministic wall layout from the seed. Symmetric-ish scatter of block
// clusters, avoiding the two spawn corners and their immediate approach.
export function generateWalls(seed, w = ARENA_W, h = ARENA_H) {
  const rng = mulberry32(toSeedInt(seed) ^ 0x57a11e5);
  const spawnA = { x: 1, y: 1 };
  const spawnB = { x: w - 2, y: h - 2 };
  const forbidden = new Set();
  for (let d = -2; d <= 2; d++) {
    forbidden.add(`${spawnA.x + d},${spawnA.y}`);
    forbidden.add(`${spawnA.x},${spawnA.y + d}`);
    forbidden.add(`${spawnB.x + d},${spawnB.y}`);
    forbidden.add(`${spawnB.x},${spawnB.y + d}`);
  }
  const walls = [];
  const seen = new Set();
  const numBlocks = 6 + Math.floor(rng() * 4); // 6..9 clusters
  for (let b = 0; b < numBlocks; b++) {
    const cx = 3 + Math.floor(rng() * (w - 6));
    const cy = 3 + Math.floor(rng() * (h - 6));
    const horizontal = rng() < 0.5;
    const len = 2 + Math.floor(rng() * 3); // 2..4 tiles
    for (let i = 0; i < len; i++) {
      const x = horizontal ? cx + i : cx;
      const y = horizontal ? cy : cy + i;
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
      const key = `${x},${y}`;
      if (forbidden.has(key) || seen.has(key)) continue;
      seen.add(key);
      walls.push({ x, y });
    }
  }
  return { walls, spawnA, spawnB };
}

function wallSet(walls) {
  const s = new Set();
  for (const w of walls) s.add(`${w.x},${w.y}`);
  return s;
}

function inBounds(x, y, w, h) {
  return x >= 0 && x < w && y >= 0 && y < h;
}

// Straight-line-of-sight (same row or column), blocked by walls.
function hasLOS(walls, x1, y1, x2, y2) {
  if (x1 !== x2 && y1 !== y2) return false;
  const dx = Math.sign(x2 - x1);
  const dy = Math.sign(y2 - y1);
  let x = x1 + dx;
  let y = y1 + dy;
  while (x !== x2 || y !== y2) {
    if (walls.has(`${x},${y}`)) return false;
    x += dx;
    y += dy;
  }
  return true;
}

// Trace a shot from (x,y) in direction dir until it hits a wall, the arena
// edge, or the other bot. Returns the coordinate of impact and whether it
// struck the target.
function traceShot(walls, w, h, x, y, dir, targetX, targetY) {
  const { dx, dy } = DIRS[dir];
  let cx = x;
  let cy = y;
  while (true) {
    cx += dx;
    cy += dy;
    if (!inBounds(cx, cy, w, h)) return { hit: false };
    if (cx === targetX && cy === targetY) return { hit: true, x: cx, y: cy };
    if (walls.has(`${cx},${cy}`)) return { hit: false, x: cx, y: cy };
  }
}

function buildState(bot, enemy, walls, wallList, tick, w, h) {
  const visible = hasLOS(walls, bot.x, bot.y, enemy.x, enemy.y) && enemy.hp > 0;
  return {
    you: {
      x: bot.x,
      y: bot.y,
      hp: bot.hp,
      cooldown: bot.cooldown,
      facing: bot.facing,
    },
    enemy: visible ? { x: enemy.x, y: enemy.y, hp: enemy.hp } : null,
    walls: wallList.map((p) => ({ x: p.x, y: p.y })),
    tick,
    arena: { w, h },
  };
}

function sanitizeAction(action) {
  const validMoves = new Set(["N", "S", "E", "W", "stay"]);
  const validFire = new Set(["N", "S", "E", "W"]);
  let move = "stay";
  let fire = null;
  if (action && typeof action === "object") {
    if (validMoves.has(action.move)) move = action.move;
    if (action.fire !== null && action.fire !== undefined && validFire.has(action.fire)) {
      fire = action.fire;
    }
  }
  return { move, fire };
}

/**
 * Run one deterministic duel.
 *
 * @param {object} opts
 * @param {(state, lib) => {move, fire}} opts.act1 - controller for bot 1 (already sandboxed)
 * @param {(state, lib) => {move, fire}} opts.act2 - controller for bot 2 (already sandboxed)
 * @param {object} opts.lib1 - library object injected for bot 1 (usage-tracked)
 * @param {object} opts.lib2 - library object injected for bot 2 (usage-tracked)
 * @param {number|string} opts.seed
 * @param {number} [opts.w]
 * @param {number} [opts.h]
 * @param {number} [opts.maxTicks]
 * @returns {{ winner: 1|2|null, reason: string, ticks: number, replay: object }}
 */
export function runMatch(opts) {
  const { act1, act2, lib1 = {}, lib2 = {}, seed, mapSeed, mapId } = opts;
  const w = opts.w || ARENA_W;
  const h = opts.h || ARENA_H;
  const maxTicks = opts.maxTicks || MAX_TICKS;

  // Wall layout is keyed off `mapSeed` when provided (multi-map evaluation),
  // falling back to the match `seed` for backward compatibility (single-map
  // callers, old replays).
  const wallSeed = mapSeed !== undefined && mapSeed !== null ? mapSeed : seed;
  const { walls: wallList, spawnA, spawnB } = generateWalls(wallSeed, w, h);
  const walls = wallSet(wallList);

  const bots = [
    { x: spawnA.x, y: spawnA.y, hp: START_HP, cooldown: 0, facing: "E", shotsFired: 0, tilesMoved: 0 },
    { x: spawnB.x, y: spawnB.y, hp: START_HP, cooldown: 0, facing: "W", shotsFired: 0, tilesMoved: 0 },
  ];

  const replay = {
    seed,
    mapSeed: wallSeed,
    mapId: mapId !== undefined ? mapId : null,
    w,
    h,
    walls: wallList,
    spawnA,
    spawnB,
    ticks: [],
  };

  let winner = null;
  let reason = "tick_cap";
  let tick = 0;

  for (tick = 0; tick < maxTicks; tick++) {
    const [b1, b2] = bots;
    if (b1.hp <= 0 || b2.hp <= 0) break;

    const state1 = buildState(b1, b2, walls, wallList, tick, w, h);
    const state2 = buildState(b2, b1, walls, wallList, tick, w, h);

    const raw1 = act1(state1, lib1);
    const raw2 = act2(state2, lib2);
    const a1 = sanitizeAction(raw1);
    const a2 = sanitizeAction(raw2);

    // --- movement resolution ---
    const props = [b1, b2].map((bot, i) => {
      const action = i === 0 ? a1 : a2;
      if (action.move === "stay") return { x: bot.x, y: bot.y, moved: false };
      const { dx, dy } = DIRS[action.move];
      const nx = bot.x + dx;
      const ny = bot.y + dy;
      if (!inBounds(nx, ny, w, h) || walls.has(`${nx},${ny}`)) {
        return { x: bot.x, y: bot.y, moved: false };
      }
      return { x: nx, y: ny, moved: true };
    });

    const [p1, p2] = props;
    // same-tile collision
    let collide = p1.x === p2.x && p1.y === p2.y && (p1.moved || p2.moved);
    // swap (pass-through) collision
    const swap =
      p1.x === b2.x && p1.y === b2.y && p2.x === b1.x && p2.y === b1.y && p1.moved && p2.moved;
    if (collide || swap) {
      p1.x = b1.x;
      p1.y = b1.y;
      p1.moved = false;
      p2.x = b2.x;
      p2.y = b2.y;
      p2.moved = false;
    }

    if (p1.moved) {
      b1.x = p1.x;
      b1.y = p1.y;
      b1.facing = a1.move;
      b1.tilesMoved++;
    }
    if (p2.moved) {
      b2.x = p2.x;
      b2.y = p2.y;
      b2.facing = a2.move;
      b2.tilesMoved++;
    }

    // --- cooldown tick-down ---
    if (b1.cooldown > 0) b1.cooldown--;
    if (b2.cooldown > 0) b2.cooldown--;

    // --- fire resolution (simultaneous) ---
    let fired1 = false;
    let fired2 = false;
    let hit1 = false;
    let hit2 = false;
    let impact1 = null;
    let impact2 = null;

    if (a1.fire && b1.cooldown <= 0) {
      fired1 = true;
      b1.facing = a1.fire;
      b1.cooldown = FIRE_COOLDOWN;
      b1.shotsFired++;
      const trace = traceShot(walls, w, h, b1.x, b1.y, a1.fire, b2.x, b2.y);
      if (trace.hit) hit1 = true;
      if (trace.x !== undefined) impact1 = { x: trace.x, y: trace.y };
    }
    if (a2.fire && b2.cooldown <= 0) {
      fired2 = true;
      b2.facing = a2.fire;
      b2.cooldown = FIRE_COOLDOWN;
      b2.shotsFired++;
      const trace = traceShot(walls, w, h, b2.x, b2.y, a2.fire, b1.x, b1.y);
      if (trace.hit) hit2 = true;
      if (trace.x !== undefined) impact2 = { x: trace.x, y: trace.y };
    }

    if (hit1) b2.hp = Math.max(0, b2.hp - 1);
    if (hit2) b1.hp = Math.max(0, b1.hp - 1);

    replay.ticks.push({
      tick,
      b1: {
        x: b1.x,
        y: b1.y,
        hp: b1.hp,
        move: a1.move,
        fire: fired1 ? a1.fire : null,
        hit: hit1,
        impact: impact1,
      },
      b2: {
        x: b2.x,
        y: b2.y,
        hp: b2.hp,
        move: a2.move,
        fire: fired2 ? a2.fire : null,
        hit: hit2,
        impact: impact2,
      },
    });

    if (b1.hp <= 0 && b2.hp <= 0) {
      winner = null;
      reason = "mutual_kill";
      tick++;
      break;
    }
    if (b1.hp <= 0) {
      winner = 2;
      reason = "kill";
      tick++;
      break;
    }
    if (b2.hp <= 0) {
      winner = 1;
      reason = "kill";
      tick++;
      break;
    }
  }

  if (winner === null && reason === "tick_cap") {
    const [b1, b2] = bots;
    if (b1.hp > b2.hp) winner = 1;
    else if (b2.hp > b1.hp) winner = 2;
    else winner = null; // draw
  }

  replay.result = {
    winner,
    reason,
    ticksElapsed: tick,
    finalHp: { b1: bots[0].hp, b2: bots[1].hp },
    shotsFired: { b1: bots[0].shotsFired, b2: bots[1].shotsFired },
    tilesMoved: { b1: bots[0].tilesMoved, b2: bots[1].tilesMoved },
  };

  return {
    winner,
    reason,
    ticks: tick,
    stats: {
      b1: { shotsFired: bots[0].shotsFired, tilesMoved: bots[0].tilesMoved, hp: bots[0].hp },
      b2: { shotsFired: bots[1].shotsFired, tilesMoved: bots[1].tilesMoved, hp: bots[1].hp },
    },
    replay,
  };
}
