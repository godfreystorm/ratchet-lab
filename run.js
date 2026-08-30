#!/usr/bin/env node
// CLI entry point.
//   node run.js evolve [--gens N] [--dry] [--concurrency N] [--seed S] [--run-dir DIR] [--no-library]
//   node run.js report [--run-dir DIR] [--out DIR]
//   node run.js compare <dirA> <dirB> [--label-a NAME] [--label-b NAME] [--out FILE]
//   node run.js watch <replay-file-or-id>

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { evolve, DATA_DIR, REPLAY_DIR } from "./src/evolve.js";
import { buildReport, buildCompareReport } from "./src/report.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

const DIR_SYMBOLS = { N: "^", S: "v", E: ">", W: "<" };

function watchReplay(idOrFile) {
  let file = idOrFile;
  if (!file.endsWith(".json")) {
    const index = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "replays_index.json"), "utf8"));
    const entry = index.find((e) => e.childId === idOrFile || e.file.startsWith(idOrFile));
    if (!entry) {
      console.error(`No replay found matching "${idOrFile}"`);
      process.exit(1);
    }
    file = entry.file;
  }
  const replayPath = path.isAbsolute(file) ? file : path.join(REPLAY_DIR, file);
  const replay = JSON.parse(fs.readFileSync(replayPath, "utf8"));

  console.log(`Replay: ${replayPath}`);
  console.log(`Result: winner=${replay.result.winner ?? "draw"} reason=${replay.result.reason} ticks=${replay.result.ticksElapsed}`);
  console.log(`Arena: ${replay.w}x${replay.h}, ${replay.walls.length} wall tiles\n`);

  const wallSet = new Set(replay.walls.map((w) => `${w.x},${w.y}`));
  const step = Math.max(1, Math.floor(replay.ticks.length / 40)); // print at most ~40 frames
  for (let i = 0; i < replay.ticks.length; i += step) {
    const t = replay.ticks[i];
    console.log(`-- tick ${t.tick} -- hp: bot1=${t.b1.hp} bot2=${t.b2.hp}`);
    const grid = [];
    for (let y = 0; y < replay.h; y++) {
      const row = [];
      for (let x = 0; x < replay.w; x++) {
        if (wallSet.has(`${x},${y}`)) row.push("#");
        else row.push(".");
      }
      grid.push(row);
    }
    if (t.b1.hp > 0) grid[t.b1.y][t.b1.x] = "1";
    if (t.b2.hp > 0) grid[t.b2.y][t.b2.x] = "2";
    console.log(grid.map((r) => r.join("")).join("\n"));
    const fireBits = [];
    if (t.b1.fire) fireBits.push(`bot1 fires ${t.b1.fire}${DIR_SYMBOLS[t.b1.fire]}${t.b1.hit ? " HIT" : ""}`);
    if (t.b2.fire) fireBits.push(`bot2 fires ${t.b2.fire}${DIR_SYMBOLS[t.b2.fire]}${t.b2.hit ? " HIT" : ""}`);
    if (fireBits.length) console.log(fireBits.join(" | "));
    console.log("");
  }
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const args = parseArgs(rest);

  if (cmd === "evolve") {
    // --engine mock is equivalent to --dry (forces the free mock mutator);
    // --dry always wins regardless of what --engine says.
    const dry = !!args.dry || args.engine === "mock";
    const engine = args.engine && args.engine !== "mock" ? args.engine : undefined;
    const summary = await evolve({
      generations: args.gens ? parseInt(args.gens, 10) : 50,
      dry,
      engine,
      maps: args.maps ? parseInt(args.maps, 10) : undefined,
      concurrency: args.concurrency ? parseInt(args.concurrency, 10) : undefined,
      seed: args.seed || "ratchet-lab",
      runDir: args["run-dir"],
      noLibrary: !!args["no-library"],
      noEvolution: !!args["no-evolution"],
      noLessons: !!args["no-lessons"],
    });
    console.log("\n=== evolve summary ===");
    console.log(JSON.stringify(summary, null, 2));
  } else if (cmd === "report") {
    const runDir = args["run-dir"];
    const result = buildReport({ runDir, outDir: args.out });
    console.log("Report written:");
    console.log(`  ${path.join(result.outDir, "metrics.csv")}`);
    console.log(`  ${path.join(result.outDir, "report.html")}`);
    console.log(JSON.stringify(result, null, 2));
  } else if (cmd === "compare") {
    const dirs = args._;
    if (dirs.length < 2) {
      console.error("Usage: node run.js compare <dirA> <dirB> [dirC...] [--labels a,b,c] [--out path.html]");
      process.exit(1);
    }
    // Labels: --labels comma-list, else the legacy --label-a/--label-b pair
    // for two runs, else the dir names themselves.
    const labelList = args.labels ? String(args.labels).split(",").map((s) => s.trim()) : [];
    const runs = dirs.map((dir, i) => ({
      dir,
      label:
        labelList[i] ||
        (dirs.length === 2 && i === 0 && args["label-a"]) ||
        (dirs.length === 2 && i === 1 && args["label-b"]) ||
        dir,
    }));
    const result = buildCompareReport({ runs, outPath: args.out });
    console.log("Comparison report written:");
    console.log(`  ${result.outPath}`);
    console.log(JSON.stringify(result, null, 2));
  } else if (cmd === "watch") {
    if (!args._[0]) {
      console.error("Usage: node run.js watch <replay-id-or-file>");
      process.exit(1);
    }
    watchReplay(args._[0]);
  } else {
    console.log(`ratchet-lab CLI

Usage:
  node run.js evolve [--gens N] [--dry] [--engine api|cli|groq|mock] [--maps N] [--concurrency N] [--seed S]
                      [--run-dir DIR] [--no-library]
  node run.js report [--run-dir DIR] [--out DIR]
  node run.js compare <dirA> <dirB> [--label-a NAME] [--label-b NAME] [--out FILE]
  node run.js watch <replay-id-or-file>

  --run-dir DIR    Run all SQLite DBs / run state / metrics / replays for this run under
                    DIR instead of the default "data" (default keeps the legacy data/ +
                    top-level replays/ layout untouched; any other DIR gets its own fully
                    self-contained DIR/ + DIR/replays/ layout).
  --no-library     Ablation mode: disable the ratchet mechanic entirely - no library
                    extraction calls, mutation prompts are told the library is empty, and
                    every bot executes with an empty lib object.
`);
    process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
