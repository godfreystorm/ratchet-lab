import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createCanvas } from "canvas";
import {
  COLORS,
  drawBackground,
  drawWatermark,
  drawGenBadge,
  drawSubLabel,
  drawHpRow,
  drawArena,
  whiteFlashFrame,
} from "./render-lib.mjs";

const ROOT = "/Users/godfrey/Documents/ratchet-lab";
const SCRATCH =
  "/private/tmp/claude-504/-Users-godfrey-Documents/eb276f74-52e3-44ae-9117-c4e1f7c54c91/scratchpad/frames";
const OUT_DIR = path.join(ROOT, "out/clips");

const FPS = 24;

// Real replays, chosen by scanning data-run7-science300/replays_index.json.
const SEGMENTS = [
  {
    key: "early",
    phase: "EARLY GENERATION",
    dir: "data-run7-science300",
    file: "gen4-1ctivxb-vs-baseline-rusher-seed1525643133.json",
    genLabel: "GEN 4",
    stride: 2,
    holdFrames: 15,
  },
  {
    key: "mid",
    phase: "MID GENERATION",
    dir: "data-run7-science300",
    file: "gen61-ty4wlq-vs-gen44-ojtlyy-seed2617703009.json",
    genLabel: "GEN 61",
    stride: 1,
    holdFrames: 10,
  },
  {
    key: "late",
    phase: "LATE GENERATION",
    dir: "data-run7-science300",
    file: "gen218-1tu1w4y-vs-gen158-1703zck-seed2979999573.json",
    genLabel: "GEN 218",
    stride: 2,
    holdFrames: 15,
  },
];

function outcomeLabel(replay) {
  const r = replay.result;
  const tm1 = r.tilesMoved.b1;
  const tm2 = r.tilesMoved.b2;
  const ticks = r.ticksElapsed;
  if (r.winner === 1) return `WON · ${tm1}/${ticks} TICKS MOVED (CAMPED)`;
  if (r.winner === 2) return `LOST · ${tm1}/${ticks} TICKS MOVING`;
  if (r.reason === "mutual_kill") return `MUTUAL KILL · ${tm1} vs ${tm2} TILES MOVED`;
  return "DRAW";
}

function layoutFor(W, H) {
  if (W > H) {
    // 16:9
    const size = 740;
    const gy = 150;
    return {
      x: (W - size) / 2,
      y: gy,
      size,
      arenaW: 20,
      arenaH: 20,
      genX: 70,
      genY: 55,
      phaseX: 70,
      phaseY: 122,
      hpX: W / 2 - size / 2,
      hpY: gy + size + 26,
      outcomeX: W / 2,
      outcomeY: gy + size + 66,
    };
  }
  // 9:16
  const size = 1000;
  const gy = 380;
  return {
    x: (W - size) / 2,
    y: gy,
    size,
    arenaW: 20,
    arenaH: 20,
    genX: 60,
    genY: 100,
    phaseX: 60,
    phaseY: 190,
    hpX: W / 2 - size / 2,
    hpY: gy + size + 40,
    outcomeX: W / 2,
    outcomeY: gy + size + 100,
  };
}

function renderSegmentFrames(seg, replay, W, H, frameDir, frameCounter) {
  const layout = layoutFor(W, H);
  const walls = replay.walls;
  const ticks = replay.ticks;
  const n = ticks.length;
  const sampled = [];
  for (let i = 0; i < n; i += seg.stride) sampled.push({ tick: ticks[i], ti: i });
  if (sampled[sampled.length - 1].tick !== ticks[n - 1]) sampled.push({ tick: ticks[n - 1], ti: n - 1 });

  const outcome = outcomeLabel(replay);

  sampled.forEach(({ tick, ti }, idx) => {
    const isLast = idx === sampled.length - 1;
    const repeat = isLast ? seg.holdFrames : 1;
    for (let rep = 0; rep < repeat; rep++) {
      const canvas = createCanvas(W, H);
      const ctx = canvas.getContext("2d");
      drawBackground(ctx, W, H);
      drawGenBadge(ctx, layout.genX, layout.genY, seg.genLabel, { size: W > H ? 60 : 66 });
      drawSubLabel(ctx, layout.phaseX, layout.phaseY, seg.phase, { size: W > H ? 24 : 26 });

      const flashB1 = tick.b2.hit === true; // b2's shot landed -> b1 took the hit
      const flashB2 = tick.b1.hit === true; // b1's shot landed -> b2 took the hit

      drawArena(ctx, layout, walls, tick.b1, tick.b2, { flashB1, flashB2 });
      // Movement trails (last 60 ticks): makes camping visible - the roamer's
      // trail snakes across the grid while the camper's trail is a single dot.
      {
        const cell = layout.size / 20;
        const TRAIL = ti; // full history - the roamer paints the map, the camper paints nothing
        for (let t = 0; t < ti; t++) {
          const a = 0.10 + 0.30 * (t / Math.max(1, TRAIL));
          for (const [bk, col] of [["b1", "245,163,92"], ["b2", "154,164,178"]]) {
            const p = ticks[t][bk];
            if (!p || p.hp <= 0) continue;
            ctx.fillStyle = `rgba(${col},${a.toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(layout.x + p.x * cell + cell / 2, layout.y + p.y * cell + cell / 2, cell * 0.18, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      drawSubLabel(ctx, layout.hpX, layout.hpY, "FEATURED", { size: 16 });
      drawHpRow(ctx, layout.hpX + 108, layout.hpY + 9, tick.b1.hp, 3, COLORS.amber, { r: 8, gap: 22 });
      drawSubLabel(ctx, layout.hpX + 220, layout.hpY, "OPPONENT", { size: 16 });
      drawHpRow(ctx, layout.hpX + 220 + 118, layout.hpY + 9, tick.b2.hp, 3, COLORS.dim, { r: 8, gap: 22 });

      if (isLast) {
        ctx.save();
        ctx.font = `bold ${W > H ? 26 : 28}px monospace`;
        ctx.fillStyle = COLORS.amber;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(outcome, layout.outcomeX, layout.outcomeY);
        ctx.restore();
      }

      drawWatermark(ctx, W, H, typeof layout !== "undefined" ? layout : undefined);

      const fname = path.join(frameDir, `f${String(frameCounter.n).padStart(6, "0")}.png`);
      fs.writeFileSync(fname, canvas.toBuffer("image/png"));
      frameCounter.n++;
    }
  });
}

function buildForAspect(W, H, tag) {
  const frameDir = path.join(SCRATCH, `evolution-cuts-${tag}`);
  fs.rmSync(frameDir, { recursive: true, force: true });
  fs.mkdirSync(frameDir, { recursive: true });

  const counter = { n: 0 };

  SEGMENTS.forEach((seg, i) => {
    const replay = JSON.parse(
      fs.readFileSync(path.join(ROOT, seg.dir, "replays", seg.file), "utf8")
    );
    renderSegmentFrames(seg, replay, W, H, frameDir, counter);
    if (i < SEGMENTS.length - 1) {
      // 1-frame white flash hard cut
      const flash = whiteFlashFrame(createCanvas, W, H);
      const fname = path.join(frameDir, `f${String(counter.n).padStart(6, "0")}.png`);
      fs.writeFileSync(fname, flash.toBuffer("image/png"));
      counter.n++;
    }
  });

  const outFile = path.join(OUT_DIR, `evolution-cuts-${tag}.mp4`);
  execFileSync("ffmpeg", [
    "-y",
    "-framerate",
    String(FPS),
    "-i",
    path.join(frameDir, "f%06d.png"),
    "-vf",
    "format=yuv420p",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outFile,
  ]);
  console.log("wrote", outFile, "frames:", counter.n, "duration~", (counter.n / FPS).toFixed(2), "s");

  fs.rmSync(frameDir, { recursive: true, force: true });
}

fs.mkdirSync(OUT_DIR, { recursive: true });
buildForAspect(1920, 1080, "16x9");
buildForAspect(1080, 1920, "9x16");
