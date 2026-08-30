// MAP-Elites archive in SQLite.
//
// Behavioral axes (2D, 6x6 = 36 cells):
//   aggression = shots fired in a match, binned into 6 buckets (0, 1-2, 3-4, 5-6, 7-9, 10+)
//   mobility   = tiles moved in a match, binned into 6 buckets over 0..300 ticks
// Each cell keeps only its best-Elo occupant. Every bot that ever wins a
// cell is persisted permanently (with full source + parent lineage) so the
// evolutionary history stays reconstructable even after later eviction.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export const AGGRESSION_EDGES = [1, 3, 5, 7, 10]; // -> 6 bins
export const MOBILITY_EDGES = [20, 60, 120, 200, 280]; // -> 6 bins
export const GRID_SIZE = 6;

function binValue(value, edges) {
  for (let i = 0; i < edges.length; i++) {
    if (value < edges[i]) return i;
  }
  return edges.length;
}

export function binAggression(shotsFired) {
  return binValue(shotsFired, AGGRESSION_EDGES);
}

export function binMobility(tilesMoved) {
  return binValue(tilesMoved, MOBILITY_EDGES);
}

export class Archive {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this._init();
  }

  _init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        generation INTEGER NOT NULL,
        parent_ids TEXT,
        elo REAL NOT NULL,
        agg_bin INTEGER NOT NULL,
        mob_bin INTEGER NOT NULL,
        shots_fired REAL NOT NULL,
        tiles_moved REAL NOT NULL,
        is_baseline INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS cells (
        agg_bin INTEGER NOT NULL,
        mob_bin INTEGER NOT NULL,
        bot_id TEXT NOT NULL,
        elo REAL NOT NULL,
        PRIMARY KEY (agg_bin, mob_bin)
      );
    `);
  }

  getBotById(id) {
    return this.db.prepare(`SELECT * FROM bots WHERE id = ?`).get(id);
  }

  getCell(aggBin, mobBin) {
    const row = this.db
      .prepare(`SELECT * FROM cells WHERE agg_bin = ? AND mob_bin = ?`)
      .get(aggBin, mobBin);
    if (!row) return null;
    return { ...row, bot: this.getBotById(row.bot_id) };
  }

  filledCells() {
    return this.db
      .prepare(`SELECT * FROM cells`)
      .all()
      .map((row) => ({ ...row, bot: this.getBotById(row.bot_id) }));
  }

  coverage() {
    const filled = this.db.prepare(`SELECT COUNT(*) AS n FROM cells`).get().n;
    return filled / (GRID_SIZE * GRID_SIZE);
  }

  bestElo() {
    const row = this.db.prepare(`SELECT MAX(elo) AS m FROM cells`).get();
    return row.m ?? null;
  }

  meanElo() {
    const row = this.db.prepare(`SELECT AVG(elo) AS m FROM cells`).get();
    return row.m ?? null;
  }

  // Insert a bot if it beats the current occupant of its behavioral cell
  // (or the cell is empty). Returns { inserted, cell: {aggBin, mobBin}, replaced }.
  tryInsert({ id, source, generation, parentIds = [], elo, shotsFired, tilesMoved, isBaseline = false }) {
    const aggBin = binAggression(shotsFired);
    const mobBin = binMobility(tilesMoved);
    const incumbent = this.getCell(aggBin, mobBin);

    if (incumbent && incumbent.elo >= elo) {
      return { inserted: false, cell: { aggBin, mobBin }, replaced: null };
    }

    const insertBot = this.db.prepare(`
      INSERT OR REPLACE INTO bots
        (id, source, generation, parent_ids, elo, agg_bin, mob_bin, shots_fired, tiles_moved, is_baseline)
      VALUES (@id, @source, @generation, @parentIds, @elo, @aggBin, @mobBin, @shotsFired, @tilesMoved, @isBaseline)
    `);
    const upsertCell = this.db.prepare(`
      INSERT INTO cells (agg_bin, mob_bin, bot_id, elo) VALUES (@aggBin, @mobBin, @id, @elo)
      ON CONFLICT(agg_bin, mob_bin) DO UPDATE SET bot_id = excluded.bot_id, elo = excluded.elo
    `);

    const tx = this.db.transaction(() => {
      insertBot.run({
        id,
        source,
        generation,
        parentIds: JSON.stringify(parentIds),
        elo,
        aggBin,
        mobBin,
        shotsFired,
        tilesMoved,
        isBaseline: isBaseline ? 1 : 0,
      });
      upsertCell.run({ aggBin, mobBin, id, elo });
    });
    tx();

    return { inserted: true, cell: { aggBin, mobBin }, replaced: incumbent ? incumbent.bot_id : null };
  }

  // Uniform-random pick over filled cells (NOT weighted by fitness) - this
  // is the point of MAP-Elites: exploration over the whole archive, not
  // exploitation of the current best.
  sampleUniformFilledCell(rng) {
    const cells = this.filledCells();
    if (cells.length === 0) return null;
    const idx = Math.floor(rng() * cells.length);
    return cells[idx];
  }

  // Pick a filled cell far (Chebyshev distance) from (aggBin, mobBin), for
  // "inspiration" cross-pollination. Falls back to any other filled cell if
  // the archive is small.
  sampleDistantCell(aggBin, mobBin, rng) {
    const cells = this.filledCells().filter((c) => !(c.agg_bin === aggBin && c.mob_bin === mobBin));
    if (cells.length === 0) return null;
    const withDist = cells.map((c) => ({
      c,
      dist: Math.max(Math.abs(c.agg_bin - aggBin), Math.abs(c.mob_bin - mobBin)),
    }));
    withDist.sort((a, b) => b.dist - a.dist);
    const topN = withDist.slice(0, Math.max(1, Math.ceil(withDist.length / 3)));
    const idx = Math.floor(rng() * topN.length);
    return topN[idx].c;
  }

  // n random distinct filled cells (for sampling archive-elite opponents).
  sampleRandomElites(n, rng, excludeBotId = null) {
    const cells = this.filledCells().filter((c) => c.bot_id !== excludeBotId);
    const shuffled = [...cells];
    // Fisher-Yates using the provided seeded rng for determinism.
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, n).map((c) => c.bot);
  }

  close() {
    this.db.close();
  }
}
