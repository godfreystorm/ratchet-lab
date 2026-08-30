// Generates out/metrics.csv and out/report.html (self-contained: inline
// SVG line charts, an inline archive heatmap, and a canvas replay viewer
// with the 10 most "interesting" replays embedded directly as JSON).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Archive, GRID_SIZE } from "./archive.js";
import { Library } from "./library.js";
import { resolveDirs } from "./evolve.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "out");

// Default output dir for a given run dir: the legacy "data" run keeps
// writing to the top-level out/ directory unchanged; any other run dir
// defaults to "<run-dir>-out/" (in ROOT) unless --out overrides it.
export function defaultOutDir(runDir) {
  if (!runDir || runDir === "data") return OUT_DIR;
  const base = path.isAbsolute(runDir) ? runDir : path.join(ROOT, runDir);
  return `${base}-out`;
}

function readMetrics(dataDir) {
  const p = path.join(dataDir, "metrics.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function readReplayIndex(dataDir) {
  const p = path.join(dataDir, "replays_index.json");
  if (!fs.existsSync(p)) return [];
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function writeCsv(metrics, outDir) {
  const header = "generation,coverage,mean_elo,best_elo,library_size,cumulative_api_calls\n";
  const rows = metrics
    .map((m) =>
      [m.gen, m.coverage.toFixed(4), (m.meanElo ?? "").toString(), (m.bestElo ?? "").toString(), m.libSize, m.apiCallsCumulative].join(",")
    )
    .join("\n");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "metrics.csv"), header + rows + "\n");
}

function svgLineChart({ id, title, series, width = 760, height = 220, color = "#4f7cff" }) {
  const pad = { l: 48, r: 16, t: 28, b: 28 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;
  const xs = series.map((p) => p.x);
  const ys = series.map((p) => p.y);
  const minX = Math.min(...xs, 0);
  const maxX = Math.max(...xs, 1);
  const minY = Math.min(...ys, 0);
  const maxY = Math.max(...ys, 1) * 1.05 || 1;
  const sx = (x) => pad.l + ((x - minX) / (maxX - minX || 1)) * w;
  const sy = (y) => pad.t + h - ((y - minY) / (maxY - minY || 1)) * h;
  const points = series.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");
  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = pad.t + h - f * h;
      const val = (minY + f * (maxY - minY)).toFixed(1);
      return `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${pad.l + w}" y2="${y.toFixed(1)}" stroke="#2a2f3a" stroke-width="1"/>
        <text x="${pad.l - 6}" y="${(y + 4).toFixed(1)}" font-size="10" fill="#9aa4b2" text-anchor="end">${val}</text>`;
    })
    .join("\n");
  return `
  <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" id="${id}" role="img" aria-label="${title}">
    <rect x="0" y="0" width="${width}" height="${height}" fill="#12151c" rx="8"/>
    <text x="${pad.l}" y="18" font-size="13" fill="#e6e9ef" font-family="ui-sans-serif,system-ui">${title}</text>
    ${gridLines}
    <polyline points="${points}" fill="none" stroke="${color}" stroke-width="2"/>
    <text x="${pad.l}" y="${height - 6}" font-size="10" fill="#9aa4b2">gen ${minX}</text>
    <text x="${pad.l + w}" y="${height - 6}" font-size="10" fill="#9aa4b2" text-anchor="end">gen ${maxX}</text>
  </svg>`;
}

// Multi-series overlay line chart (for the ablation comparison report):
// same visual language as svgLineChart, but N series in distinct colors
// sharing one set of axes, plus an inline legend naming each series.
function svgLineChartMulti({ id, title, seriesList, width = 860, height = 300 }) {
  const pad = { l: 52, r: 16, t: 46, b: 28 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;
  const allPoints = seriesList.flatMap((s) => s.points);
  const xs = allPoints.map((p) => p.x);
  const ys = allPoints.map((p) => p.y);
  const minX = Math.min(...xs, 0);
  const maxX = Math.max(...xs, 1);
  const minY = Math.min(...ys, 0);
  const maxY = Math.max(...ys, 1) * 1.05 || 1;
  const sx = (x) => pad.l + ((x - minX) / (maxX - minX || 1)) * w;
  const sy = (y) => pad.t + h - ((y - minY) / (maxY - minY || 1)) * h;
  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = pad.t + h - f * h;
      const val = (minY + f * (maxY - minY)).toFixed(1);
      return `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${pad.l + w}" y2="${y.toFixed(1)}" stroke="#2a2f3a" stroke-width="1"/>
        <text x="${pad.l - 6}" y="${(y + 4).toFixed(1)}" font-size="10" fill="#9aa4b2" text-anchor="end">${val}</text>`;
    })
    .join("\n");
  const lines = seriesList
    .map((s) => {
      const points = s.points.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");
      return `<polyline points="${points}" fill="none" stroke="${s.color}" stroke-width="2.5"/>`;
    })
    .join("\n");
  const legendItems = seriesList
    .map(
      (s, i) =>
        `<g transform="translate(${pad.l + i * 220}, 26)">
          <rect width="12" height="12" rx="2" fill="${s.color}"/>
          <text x="18" y="10" font-size="11" fill="#e6e9ef">${escapeHtml(s.label)}</text>
        </g>`
    )
    .join("\n");
  return `
  <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" id="${id}" role="img" aria-label="${escapeHtml(title)}">
    <rect x="0" y="0" width="${width}" height="${height}" fill="#12151c" rx="8"/>
    <text x="${pad.l}" y="18" font-size="13" fill="#c7cdd9" font-family="ui-sans-serif,system-ui">${escapeHtml(title)}</text>
    ${legendItems}
    ${gridLines}
    ${lines}
    <text x="${pad.l}" y="${height - 6}" font-size="10" fill="#9aa4b2">gen ${minX}</text>
    <text x="${pad.l + w}" y="${height - 6}" font-size="10" fill="#9aa4b2" text-anchor="end">gen ${maxX}</text>
  </svg>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Archetype nickname derived from an archive cell's (aggression, mobility)
// bin, splitting the 6 bins each axis into low/mid/high thirds.
function archetypeFor(aggBin, mobBin) {
  const level = (bin) => (bin <= 1 ? "low" : bin <= 3 ? "mid" : "high");
  const agg = level(aggBin);
  const mob = level(mobBin);
  if (agg === "low" && mob === "low") return "Camper";
  if (agg === "high" && mob === "low") return "Turret";
  if (agg === "low" && mob === "high") return "Runner";
  if (agg === "high" && mob === "high") return "Berserker";
  return "Skirmisher";
}

function eloColor(elo, minElo, maxElo) {
  const t = Math.max(0, Math.min(1, (elo - minElo) / ((maxElo - minElo) || 1)));
  const r = Math.round(30 + 20 * (1 - t));
  const g = Math.round(60 + 140 * t);
  const b = Math.round(120 + 100 * t);
  return `rgb(${r},${g},${b})`;
}

// Archive heatmap as an HTML/CSS grid (not SVG) so every filled cell can
// carry a real HTML title tooltip attribute.
function heatmapHtml(cells) {
  const grid = new Map();
  let minElo = Infinity;
  let maxElo = -Infinity;
  for (const c of cells) {
    grid.set(`${c.agg_bin},${c.mob_bin}`, c);
    if (c.elo < minElo) minElo = c.elo;
    if (c.elo > maxElo) maxElo = c.elo;
  }
  if (!isFinite(minElo)) {
    minElo = 1000;
    maxElo = 1000;
  }

  let cellsHtml = "";
  for (let mob = GRID_SIZE - 1; mob >= 0; mob--) {
    for (let agg = 0; agg < GRID_SIZE; agg++) {
      const c = grid.get(`${agg},${mob}`);
      if (c) {
        const archetype = archetypeFor(agg, mob);
        const title = `${archetype} — ${c.bot_id} — Elo ${Math.round(c.elo)} — gen ${c.bot ? c.bot.generation : "?"}`;
        const color = eloColor(c.elo, minElo, maxElo);
        cellsHtml += `<div class="hcell filled" style="background:${color}" title="${escapeHtml(title)}">${Math.round(c.elo)}</div>`;
      } else {
        cellsHtml += `<div class="hcell empty" title="empty cell — agg bin ${agg}, mob bin ${mob}"></div>`;
      }
    }
  }

  const legend = `
    <div class="heat-legend">
      <span class="meta">${Math.round(minElo)}</span>
      <div class="legend-bar" style="background:linear-gradient(to right, ${eloColor(minElo, minElo, maxElo)}, ${eloColor(maxElo, minElo, maxElo)})"></div>
      <span class="meta">${Math.round(maxElo)}</span>
    </div>`;

  return `
    <div class="heatmap-wrap">
      <div class="heatmap-axis-y">tiles moved &#8594;<br/><span class="meta">(statue &#8594; roamer)</span></div>
      <div class="heatmap-col">
        <div class="heatmap-grid">${cellsHtml}</div>
        <div class="heatmap-axis-x">shots per match &#8594;  (passive &#8594; trigger-happy)</div>
      </div>
    </div>
    ${legend}
    <p class="meta heat-howto">How to read this: brighter cells are higher Elo, i.e. a stronger bot for that fighting
    style. Each cell is a different style (how trigger-happy vs. how mobile a bot is) - the goal is filling many
    cells with strong bots, not having one champion dominate a single cell.</p>`;
}

export function buildReport({ runDir, outDir } = {}) {
  const { dataDir, replayDir } = resolveDirs(runDir);
  const resolvedOutDir = outDir || defaultOutDir(runDir);

  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const metrics = readMetrics(dataDir);
  writeCsv(metrics, resolvedOutDir);

  const archivePath = path.join(dataDir, "archive.db");
  const libraryPath = path.join(dataDir, "library.db");
  const cells = fs.existsSync(archivePath) ? new Archive(archivePath).filledCells() : [];
  const libTools = fs.existsSync(libraryPath) ? new Library(libraryPath).listAll() : [];

  // Pick 10 replays spread across the run's eras, not just the top scores:
  // many matches saturate the interest score (max mutual damage, zero margin),
  // and a plain sort is stable on ties so it silently picks the 10 oldest.
  // Instead: split the run into 10 generation buckets and take the best-scoring
  // (newest on ties) replay from each, so early chaos and late elites both show.
  const allReplays = readReplayIndex(dataDir);
  let replayIndex = [];
  if (allReplays.length > 0) {
    const minGen = Math.min(...allReplays.map((r) => r.gen));
    const maxGen = Math.max(...allReplays.map((r) => r.gen));
    const span = Math.max(1, maxGen - minGen + 1);
    const buckets = new Map();
    for (const r of allReplays) {
      const b = Math.min(9, Math.floor(((r.gen - minGen) / span) * 10));
      const cur = buckets.get(b);
      if (!cur || r.interestScore > cur.interestScore || (r.interestScore === cur.interestScore && r.gen > cur.gen)) {
        buckets.set(b, r);
      }
    }
    replayIndex = [...buckets.values()].sort((a, b) => a.gen - b.gen);
    // Backfill from global best if some buckets were empty.
    if (replayIndex.length < Math.min(10, allReplays.length)) {
      const chosen = new Set(replayIndex.map((r) => r.file));
      const rest = allReplays
        .filter((r) => !chosen.has(r.file))
        .sort((a, b) => b.interestScore - a.interestScore || b.gen - a.gen);
      replayIndex = [...replayIndex, ...rest.slice(0, 10 - replayIndex.length)].sort((a, b) => a.gen - b.gen);
    }
  }

  const replays = replayIndex.map((entry) => {
    const file = path.join(replayDir, entry.file);
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      data = null;
    }
    return { meta: entry, data };
  });

  const coverageChart = svgLineChart({
    id: "coverageChart",
    title: "Archive coverage (%)",
    series: metrics.map((m) => ({ x: m.gen, y: m.coverage * 100 })),
    color: "#5ad1a4",
  });
  const eloChart = svgLineChart({
    id: "eloChart",
    title: "Elo (best = solid, mean = dashed shown as same color lighter)",
    series: metrics.map((m) => ({ x: m.gen, y: m.bestElo ?? 1000 })),
    color: "#f5a35c",
  });
  const meanEloChart = svgLineChart({
    id: "meanEloChart",
    title: "Mean archive Elo",
    series: metrics.map((m) => ({ x: m.gen, y: m.meanElo ?? 1000 })),
    color: "#e589f0",
  });
  const libChart = svgLineChart({
    id: "libChart",
    title: "Library size (tools)",
    series: metrics.map((m) => ({ x: m.gen, y: m.libSize })),
    color: "#6fb3ff",
  });
  const apiChart = svgLineChart({
    id: "apiChart",
    title: "Cumulative API calls",
    series: metrics.map((m) => ({ x: m.gen, y: m.apiCallsCumulative })),
    color: "#ff8787",
  });
  const heatmap = heatmapHtml(cells);

  const libRows = libTools
    .map(
      (t) =>
        `<tr><td>${t.name}</td><td>${t.description}</td><td>${t.generation_born}</td><td>${t.times_used}</td></tr>`
    )
    .join("\n");

  const dataScript = `window.__RATCHET_DATA__ = ${JSON.stringify({ replays, metrics }, null, 0)};`;

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8"/>
<title>ratchet-lab report</title>
<style>
  :root { color-scheme: dark; }
  body { background:#0c0e12; color:#e6e9ef; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; margin:0; padding:24px; }
  h1 { font-size:20px; margin:0 0 4px; }
  h2 { font-size:15px; margin:28px 0 10px; color:#c7cdd9; }
  .sub { color:#9aa4b2; font-size:13px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns: 1fr 1fr; gap:16px; }
  .card { background:#12151c; border:1px solid #1f2430; border-radius:10px; padding:14px; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid #1f2430; }
  th { color:#9aa4b2; font-weight:600; }
  select, button { background:#1b1f28; color:#e6e9ef; border:1px solid #2a2f3a; border-radius:6px; padding:6px 10px; font-size:13px; }
  button { cursor:pointer; }
  #replayCanvas { background:#0f1218; border-radius:8px; border:1px solid #2a2f3a; }
  .controls { display:flex; gap:8px; align-items:center; margin:10px 0; flex-wrap:wrap; }
  .hpbar { display:inline-block; width:60px; height:8px; background:#2a2f3a; border-radius:4px; overflow:hidden; vertical-align:middle; }
  .hpfill { height:100%; background:#5ad1a4; }
  .meta { font-size:12px; color:#9aa4b2; }
  .heatmap-wrap { display:flex; gap:8px; margin-top:8px; }
  .heatmap-axis-y { writing-mode: vertical-rl; transform: rotate(180deg); font-size:11px; color:#9aa4b2; text-align:center; padding:4px 2px; }
  .heatmap-col { display:flex; flex-direction:column; gap:6px; }
  .heatmap-grid { display:grid; grid-template-columns:repeat(6, 42px); grid-auto-rows:42px; gap:3px; }
  .hcell { border-radius:5px; display:flex; align-items:center; justify-content:center; font-size:10px; color:#0c0e12; font-family: ui-sans-serif, system-ui; cursor:default; }
  .hcell.empty { background:#1b1f28; border:1px solid #232838; color:transparent; }
  .heatmap-axis-x { font-size:11px; color:#9aa4b2; text-align:center; }
  .heat-legend { display:flex; align-items:center; gap:8px; margin-top:12px; }
  .legend-bar { width:180px; height:10px; border-radius:5px; border:1px solid #2a2f3a; }
  .heat-howto { max-width:520px; margin-top:10px; line-height:1.5; }
  .identity-row { display:flex; gap:18px; margin:8px 0; font-size:13px; align-items:center; flex-wrap:wrap; }
  .identity { display:flex; align-items:center; gap:6px; }
  .identity .swatch { width:10px; height:10px; border-radius:3px; display:inline-block; }
  .pip { display:inline-block; width:6px; height:6px; border-radius:1px; margin-right:2px; }
  .legend-note { font-size:11px; color:#9aa4b2; margin-top:6px; }
  #replayCanvasWrap { position:relative; display:inline-block; }
  #winnerBanner { position:absolute; inset:0; display:none; align-items:center; justify-content:center; font-size:22px; font-weight:700; font-family: ui-sans-serif, system-ui; text-shadow: 0 0 8px #0c0e12, 0 0 8px #0c0e12; pointer-events:none; }
</style>
</head>
<body>
  <h1>ratchet-lab</h1>
  <div class="sub">Open-endedness evolutionary run report - generated ${new Date().toISOString()}</div>

  <div class="grid">
    <div class="card">${coverageChart}</div>
    <div class="card">${eloChart}</div>
    <div class="card">${meanEloChart}</div>
    <div class="card">${libChart}</div>
    <div class="card">${apiChart}</div>
    <div class="card heatmap-card"><b style="font-size:13px">Archive heatmap (best Elo per cell)</b>${heatmap}</div>
  </div>

  <h2>Shared tool library (${libTools.length} tools)</h2>
  <div class="card">
    <table>
      <thead><tr><th>name</th><th>description</th><th>gen born</th><th>times used</th></tr></thead>
      <tbody>${libRows || '<tr><td colspan="4">No tools extracted yet.</td></tr>'}</tbody>
    </table>
  </div>

  <h2>Replay viewer (10 most interesting matches)</h2>
  <div class="card">
    <div class="controls">
      <select id="replaySelect"></select>
      <button id="playBtn">Play</button>
      <button id="pauseBtn">Pause</button>
      <button id="stepBtn">Step</button>
      <label class="meta">speed
        <select id="speedSelect">
          <option value="200">0.5x</option>
          <option value="80" selected>1x</option>
          <option value="30">3x</option>
          <option value="10">10x</option>
        </select>
      </label>
      <span class="meta" id="tickLabel">tick 0</span>
    </div>
    <div class="identity-row" id="identityRow"></div>
    <div id="replayCanvasWrap">
      <canvas id="replayCanvas" width="480" height="480"></canvas>
      <div id="winnerBanner"></div>
    </div>
    <div class="meta" id="replayMeta"></div>
    <div class="legend-note" id="legendNote">Slot colors are per-match seats, not fixed bot identities - green is always
    whichever bot is in slot 1 for the selected match, orange is always slot 2. Check the identity row above the
    canvas to see which bot id each color is for THIS match.</div>
  </div>

<script>${dataScript}</script>
<script>
(function () {
  var SLOT1_COLOR = '#5ad1a4';
  var SLOT2_COLOR = '#f5a35c';
  var FLASH_FRAMES = 6;
  var TRACER_MAX_AGE = 3;
  var SHAKE_PX = 2;

  var data = window.__RATCHET_DATA__.replays;
  var select = document.getElementById('replaySelect');
  var canvas = document.getElementById('replayCanvas');
  var ctx = canvas.getContext('2d');
  var tickLabel = document.getElementById('tickLabel');
  var replayMeta = document.getElementById('replayMeta');
  var identityRow = document.getElementById('identityRow');
  var winnerBanner = document.getElementById('winnerBanner');
  var speedSelect = document.getElementById('speedSelect');

  data.forEach(function (r, i) {
    var opt = document.createElement('option');
    var m = r.meta;
    var mapSuffix = (r.data && r.data.mapId !== undefined && r.data.mapId !== null) ? ' (map ' + r.data.mapId + ')' : '';
    opt.value = i;
    opt.textContent = 'gen ' + m.gen + ': ' + m.childId + ' vs ' + m.opponentId +
      ' (score ' + m.interestScore.toFixed(1) + ', ' + m.ticks + ' ticks)' + mapSuffix;
    select.appendChild(opt);
  });

  var current = null;
  var tick = 0;
  var lastRenderedTick = -1;
  var timer = null;
  // Per-bot visual-effect state: hit-flash countdown + a stable shake seed.
  var vfx = {
    b1: { flash: 0 },
    b2: { flash: 0 },
  };
  // Active fire tracers being animated/faded out.
  var tracers = [];

  function cellSize(replay) {
    return Math.min(canvas.width / replay.w, canvas.height / replay.h);
  }

  function dirDelta(dir) {
    return {
      dx: dir === 'E' ? 1 : dir === 'W' ? -1 : 0,
      dy: dir === 'S' ? 1 : dir === 'N' ? -1 : 0,
    };
  }

  // Fallback impact point for old replays that don't record b.impact: just
  // project a few tiles out in the fire direction (previous viewer behavior).
  function fallbackImpact(b, dir, replay) {
    var d = dirDelta(dir);
    var x = Math.max(0, Math.min(replay.w - 1, b.x + d.dx * 3));
    var y = Math.max(0, Math.min(replay.h - 1, b.y + d.dy * 3));
    return { x: x, y: y };
  }

  // Detect fresh hit/fire events crossed when moving into the tick we are
  // now displaying, and spawn/refresh vfx state for them. Only called
  // once per tick transition, not on every redraw of a paused frame.
  function triggerEventsFor(replay, t) {
    if (t.b1.hit) vfx.b2.flash = FLASH_FRAMES; // bot1's shot hit bot2
    if (t.b2.hit) vfx.b1.flash = FLASH_FRAMES; // bot2's shot hit bot1
    if (t.b1.fire) {
      var impact1 = t.b1.impact || fallbackImpact(t.b1, t.b1.fire, replay);
      tracers.push({ x0: t.b1.x, y0: t.b1.y, x1: impact1.x, y1: impact1.y, color: SLOT1_COLOR, age: 0 });
    }
    if (t.b2.fire) {
      var impact2 = t.b2.impact || fallbackImpact(t.b2, t.b2.fire, replay);
      tracers.push({ x0: t.b2.x, y0: t.b2.y, x1: impact2.x, y1: impact2.y, color: SLOT2_COLOR, age: 0 });
    }
  }

  function countShots(replay, uptoTick, key) {
    var n = 0;
    for (var i = 0; i <= uptoTick && i < replay.ticks.length; i++) {
      if (replay.ticks[i][key].fire) n++;
    }
    return n;
  }

  function drawHpPips(cx, topY, hp, color) {
    var pipW = 7, pipH = 7, gap = 3;
    var totalW = pipW * 3 + gap * 2;
    var startX = cx - totalW / 2;
    for (var i = 0; i < 3; i++) {
      var x = startX + i * (pipW + gap);
      ctx.fillStyle = i < hp ? color : '#2a2f3a';
      ctx.strokeStyle = '#0c0e12';
      ctx.lineWidth = 1;
      ctx.fillRect(x, topY, pipW, pipH);
      ctx.strokeRect(x, topY, pipW, pipH);
    }
  }

  function draw() {
    if (!current) return;
    var replay = current.data;
    if (!replay) return;
    var cs = cellSize(replay);
    var clampedTick = Math.min(tick, replay.ticks.length - 1);
    var t = replay.ticks[clampedTick];
    if (!t) return;

    // Advance vfx state exactly once per new tick shown (handles play/step
    // forward; scrubbing backward via the select just re-renders statically
    // without re-triggering flashes/tracers for ticks already passed).
    if (clampedTick !== lastRenderedTick) {
      if (clampedTick > lastRenderedTick) triggerEventsFor(replay, t);
      else {
        vfx.b1.flash = 0;
        vfx.b2.flash = 0;
        tracers = [];
      }
      lastRenderedTick = clampedTick;
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#0f1218';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#2a2f3a';
    replay.walls.forEach(function (w) {
      ctx.fillRect(w.x * cs, w.y * cs, cs - 1, cs - 1);
    });

    // Fire tracers: fading dashed lines from shooter to impact point.
    tracers.forEach(function (tr) {
      var alpha = Math.max(0, 1 - tr.age / TRACER_MAX_AGE);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = tr.color;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(tr.x0 * cs + cs / 2, tr.y0 * cs + cs / 2);
      ctx.lineTo(tr.x1 * cs + cs / 2, tr.y1 * cs + cs / 2);
      ctx.stroke();
      ctx.restore();
    });

    function drawBot(b, color, key) {
      var shakeX = 0, shakeY = 0;
      if (vfx[key].flash > 0) {
        shakeX = (Math.random() - 0.5) * SHAKE_PX * 2;
        shakeY = (Math.random() - 0.5) * SHAKE_PX * 2;
      }
      var cx = b.x * cs + cs / 2 + shakeX;
      var cy = b.y * cs + cs / 2 + shakeY;
      var fillColor = color;
      if (vfx[key].flash > 0 && vfx[key].flash % 2 === 0) fillColor = '#ffffff';
      else if (vfx[key].flash > 0) fillColor = '#ff4d4d';
      ctx.fillStyle = b.hp > 0 ? fillColor : '#3a2020';
      ctx.beginPath();
      ctx.arc(cx, cy, cs / 2.6, 0, Math.PI * 2);
      ctx.fill();
      drawHpPips(b.x * cs + cs / 2, Math.max(0, b.y * cs - 12), b.hp, color);
    }
    drawBot(t.b1, SLOT1_COLOR, 'b1');
    drawBot(t.b2, SLOT2_COLOR, 'b2');

    // Age out tracers/flashes for next frame.
    tracers = tracers.filter(function (tr) { return tr.age < TRACER_MAX_AGE; });
    tracers.forEach(function (tr) { tr.age++; });
    if (vfx.b1.flash > 0) vfx.b1.flash--;
    if (vfx.b2.flash > 0) vfx.b2.flash--;

    var shots1 = countShots(replay, clampedTick, 'b1');
    var shots2 = countShots(replay, clampedTick, 'b2');
    tickLabel.textContent = 'tick ' + t.tick + ' / ' + (replay.ticks.length - 1) +
      '  |  hp ' + t.b1.hp + ' - ' + t.b2.hp +
      '  |  shots fired ' + shots1 + ' - ' + shots2;

    // Winner banner overlay, shown once the replay has reached its final tick.
    var atEnd = clampedTick >= replay.ticks.length - 1;
    if (atEnd && replay.result) {
      var winner = replay.result.winner;
      var childId = replay.childId || current.meta.childId;
      var oppId = replay.opponentId || current.meta.opponentId;
      if (winner === null) {
        winnerBanner.textContent = 'DRAW';
        winnerBanner.style.color = '#e6e9ef';
      } else {
        var winId = winner === 1 ? childId : oppId;
        var winColor = winner === 1 ? SLOT1_COLOR : SLOT2_COLOR;
        winnerBanner.textContent = winId + ' WINS';
        winnerBanner.style.color = winColor;
      }
      winnerBanner.style.display = 'flex';
    } else {
      winnerBanner.style.display = 'none';
    }
  }

  function renderIdentityRow(entry) {
    identityRow.innerHTML = '';
    if (!entry.data) return;
    var childId = entry.data.childId || entry.meta.childId;
    var oppId = entry.data.opponentId || entry.meta.opponentId;
    [
      { id: childId, color: SLOT1_COLOR, label: 'slot 1' },
      { id: oppId, color: SLOT2_COLOR, label: 'slot 2' },
    ].forEach(function (info) {
      var div = document.createElement('div');
      div.className = 'identity';
      var sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = info.color;
      var label = document.createElement('span');
      label.style.color = info.color;
      label.textContent = info.label + ': ' + info.id;
      div.appendChild(sw);
      div.appendChild(label);
      identityRow.appendChild(div);
    });
  }

  function load(i) {
    current = data[i];
    tick = 0;
    lastRenderedTick = -1;
    vfx.b1.flash = 0;
    vfx.b2.flash = 0;
    tracers = [];
    winnerBanner.style.display = 'none';
    var m = current.meta;
    renderIdentityRow(current);
    var mapSuffix = (current.data && current.data.mapId !== undefined && current.data.mapId !== null)
      ? (' | map: ' + current.data.mapId) : '';
    replayMeta.textContent = current.data
      ? ('winner: ' + (current.data.result.winner === null ? 'draw' : 'slot ' + current.data.result.winner) +
         ' | reason: ' + current.data.result.reason + ' | seed: ' + m.file + mapSuffix)
      : 'replay data missing';
    draw();
  }

  function play() {
    stop();
    var speed = parseInt(speedSelect.value, 10);
    timer = setInterval(function () {
      if (!current || !current.data) return stop();
      if (tick >= current.data.ticks.length - 1) return stop();
      tick++;
      draw();
    }, speed);
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  function step() {
    stop();
    if (!current || !current.data) return;
    tick = Math.min(tick + 1, current.data.ticks.length - 1);
    draw();
  }

  document.getElementById('playBtn').addEventListener('click', play);
  document.getElementById('pauseBtn').addEventListener('click', stop);
  document.getElementById('stepBtn').addEventListener('click', step);
  select.addEventListener('change', function () { load(parseInt(select.value, 10)); });

  if (data.length > 0) load(0);
  else replayMeta.textContent = 'No replays saved yet - run more generations.';
})();
</script>
</body>
</html>`;

  fs.writeFileSync(path.join(resolvedOutDir, "report.html"), html);
  return {
    outDir: resolvedOutDir,
    metricsRows: metrics.length,
    replaysEmbedded: replays.length,
    libTools: libTools.length,
    cellsFilled: cells.length,
  };
}

// --- ablation comparison report: overlay two runs' coverage/Elo curves ----

const COMPARE_COLOR_A = "#5ad1a4"; // "with library"
const COMPARE_COLOR_B = "#f5a35c"; // "no library"
const COMPARE_PALETTE = [COMPARE_COLOR_A, COMPARE_COLOR_B, "#6fb3ff", "#e589f0", "#ffd166", "#ff8787", "#a3e635"];

/**
 * Build a single self-contained HTML page overlaying two runs' archive
 * coverage and best-Elo curves (in different colors, with a legend), so the
 * gap the --no-library ablation is meant to measure is one visible graph.
 *
 * @param {object} opts
 * @param {string} opts.dirA - run dir for the first run (e.g. "data-with-lib")
 * @param {string} opts.dirB - run dir for the second run (e.g. "data-no-lib")
 * @param {string} [opts.labelA] - legend label for dirA (default "with library")
 * @param {string} [opts.labelB] - legend label for dirB (default "no library")
 * @param {string} [opts.outPath] - output HTML path (default ROOT/out/compare.html)
 */
export function buildCompareReport({ dirA, dirB, labelA = "with library", labelB = "no library", runs, outPath } = {}) {
  // `runs`: [{dir, label}] for N-way comparisons; dirA/dirB kept for the
  // original two-run call shape.
  const runList = runs && runs.length > 0
    ? runs
    : [
        { dir: dirA, label: labelA },
        { dir: dirB, label: labelB },
      ];
  if (runList.some((r) => !r.dir)) throw new Error("buildCompareReport requires a run dir for every entry");

  const withMetrics = runList.map((r, i) => ({
    ...r,
    color: COMPARE_PALETTE[i % COMPARE_PALETTE.length],
    metrics: readMetrics(resolveDirs(r.dir).dataDir),
  }));

  const resolvedOutPath = outPath || path.join(OUT_DIR, "compare.html");
  fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });

  const coverageChart = svgLineChartMulti({
    id: "compareCoverageChart",
    title: "Archive coverage (%) over generation",
    seriesList: withMetrics.map((r) => ({
      label: `${r.label} (${r.dir})`,
      color: r.color,
      points: r.metrics.map((m) => ({ x: m.gen, y: m.coverage * 100 })),
    })),
  });
  const eloChart = svgLineChartMulti({
    id: "compareEloChart",
    title: "Best archive Elo over generation",
    seriesList: withMetrics.map((r) => ({
      label: `${r.label} (${r.dir})`,
      color: r.color,
      points: r.metrics.map((m) => ({ x: m.gen, y: m.bestElo ?? 1000 })),
    })),
  });

  const summaryRows = withMetrics
    .map((r) => ({ label: r.label, dir: r.dir, m: r.metrics[r.metrics.length - 1] }))
    .map(
      ({ label, dir, m }) =>
        `<tr><td>${escapeHtml(label)}</td><td>${escapeHtml(dir)}</td><td>${m ? m.gen : "-"}</td>` +
        `<td>${m ? (m.coverage * 100).toFixed(1) + "%" : "-"}</td>` +
        `<td>${m && m.bestElo != null ? m.bestElo.toFixed(0) : "-"}</td>` +
        `<td>${m ? m.libSize : "-"}</td></tr>`
    )
    .join("\n");

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8"/>
<title>ratchet-lab ablation comparison</title>
<style>
  :root { color-scheme: dark; }
  body { background:#0c0e12; color:#e6e9ef; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; margin:0; padding:24px; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:#9aa4b2; font-size:13px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns: 1fr; gap:16px; max-width:900px; }
  .card { background:#12151c; border:1px solid #1f2430; border-radius:10px; padding:14px; }
  table { width:100%; border-collapse:collapse; font-size:12px; margin-top:20px; max-width:900px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid #1f2430; }
  th { color:#9aa4b2; font-weight:600; }
</style>
</head>
<body>
  <h1>ratchet-lab: ratchet-of-affordances ablation</h1>
  <div class="sub">Overlay of ${withMetrics.map((r) => `"${escapeHtml(r.label)}" (${escapeHtml(r.dir)})`).join(" vs ")} - generated ${new Date().toISOString()}</div>

  <div class="grid">
    <div class="card">${coverageChart}</div>
    <div class="card">${eloChart}</div>
  </div>

  <h2 style="font-size:15px; margin:24px 0 10px; color:#c7cdd9;">Final-generation snapshot</h2>
  <table>
    <thead><tr><th>run</th><th>run dir</th><th>last gen</th><th>coverage</th><th>best elo</th><th>library size</th></tr></thead>
    <tbody>${summaryRows}</tbody>
  </table>
</body>
</html>`;

  fs.writeFileSync(resolvedOutPath, html);
  return {
    outPath: resolvedOutPath,
    metricsRows: Object.fromEntries(withMetrics.map((r) => [r.dir, r.metrics.length])),
  };
}
