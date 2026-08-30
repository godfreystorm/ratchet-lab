// Shared tool library: reusable pure-JS helper functions that winning bots
// contribute, stored in SQLite and versioned by the generation they were
// born in. A bot born at generation N is handed every tool with
// generation_born <= N - so the library only ever grows, and older bots'
// behavior (when replayed) is reproducible against the library snapshot
// they actually saw.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export class Library {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this._init();
  }

  _init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tools (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        description TEXT NOT NULL,
        author_bot_id TEXT,
        generation_born INTEGER NOT NULL,
        times_used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  // Insert a new tool. Throws if the name already exists (caller should
  // pick a unique name, e.g. suffix with the bot id).
  addTool({ name, source, description, authorBotId = null, generationBorn }) {
    const stmt = this.db.prepare(`
      INSERT INTO tools (name, source, description, author_bot_id, generation_born)
      VALUES (@name, @source, @description, @authorBotId, @generationBorn)
    `);
    const info = stmt.run({ name, source, description, authorBotId, generationBorn });
    return info.lastInsertRowid;
  }

  // All tools visible to a bot born at generation `gen` (inclusive).
  getToolsAtGeneration(gen) {
    return this.db
      .prepare(`SELECT * FROM tools WHERE generation_born <= ? ORDER BY id ASC`)
      .all(gen);
  }

  sizeAtGeneration(gen) {
    return this.db
      .prepare(`SELECT COUNT(*) AS n FROM tools WHERE generation_born <= ?`)
      .get(gen).n;
  }

  totalSize() {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM tools`).get().n;
  }

  listAll() {
    return this.db.prepare(`SELECT * FROM tools ORDER BY id ASC`).all();
  }

  // Compile a tool row's source ("function name(args) {...}" or an arrow
  // function expression assigned to a name) into a callable. Tools are pure
  // functions - no closures over library state - so a plain Function
  // constructor is sufficient; they still execute inside the calling bot's
  // vm timeout budget since the call happens synchronously on the same stack.
  static compile(toolRow) {
    try {
      // eslint-disable-next-line no-new-func
      const factory = new Function(`return (${toolRow.source});`);
      const fn = factory();
      if (typeof fn !== "function") throw new Error("tool source is not a function");
      return fn;
    } catch (err) {
      throw new Error(`failed to compile tool "${toolRow.name}": ${err.message}`);
    }
  }

  // Build the { name: fn } object to inject into a bot's sandbox, for a
  // bot born at generation `gen`. Skips (and logs) tools that fail to compile
  // rather than crashing the whole match.
  getLibraryFunctions(gen) {
    const rows = this.getToolsAtGeneration(gen);
    const lib = {};
    for (const row of rows) {
      try {
        lib[row.name] = Library.compile(row);
      } catch (err) {
        // A broken tool shouldn't take down evolution; just omit it.
        console.warn(`[library] skipping broken tool "${row.name}": ${err.message}`);
      }
    }
    return lib;
  }

  getToolNamesAndDescriptions(gen) {
    return this.getToolsAtGeneration(gen).map((r) => ({ name: r.name, description: r.description }));
  }

  // Add per-match call counts (from sandbox controller.libUsage) into the
  // persistent times_used totals.
  recordUsage(usageMap) {
    const stmt = this.db.prepare(`UPDATE tools SET times_used = times_used + ? WHERE name = ?`);
    const tx = this.db.transaction((usage) => {
      for (const [name, count] of Object.entries(usage)) {
        if (count > 0) stmt.run(count, name);
      }
    });
    tx(usageMap);
  }

  // Rough duplicate check by description word-overlap (Jaccard similarity)
  // against every existing tool. Used to avoid the library filling up with
  // near-identical helpers when Haiku extracts a "new" tool.
  isDuplicateDescription(description, threshold = 0.6) {
    const norm = (s) =>
      new Set(
        String(s)
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2)
      );
    const target = norm(description);
    if (target.size === 0) return false;
    for (const row of this.listAll()) {
      const other = norm(row.description);
      if (other.size === 0) continue;
      let intersect = 0;
      for (const w of target) if (other.has(w)) intersect++;
      const union = target.size + other.size - intersect;
      const jaccard = union === 0 ? 0 : intersect / union;
      if (jaccard >= threshold) return true;
    }
    return false;
  }

  close() {
    this.db.close();
  }
}
