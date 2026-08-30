import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createCanvas } from "canvas";
import {
  COLORS,
  drawBackground,
  drawWatermark,
  drawSubLabel,
  drawHpRow,
  drawArena,
  wrapText,
} from "./render-lib.mjs";

const ROOT = "/Users/godfrey/Documents/ratchet-lab";
const SCRATCH =
  "/private/tmp/claude-504/-Users-godfrey-Documents/eb276f74-52e3-44ae-9117-c4e1f7c54c91/scratchpad/frames";
const OUT_DIR = path.join(ROOT, "out/clips");

const FPS = 12;
const HOLD_REPEAT = 4; // stretch each of the 22 real ticks into 4 frames
const END_HOLD_FRAMES = 15; // pause on the death frame before cutting to the card
const CARD_SECONDS = 2.5;

const REPLAY_PATH = path.join(
  ROOT,
  "data-run7-feedback300/replays/gen49-n37chu-vs-baseline-camper-seed1176632715.json"
);

const LAW_TEXT =
  "Always guard property accesses with checks or defaults (e.g., const s = state||{}; s.some) so you never read a property from an undefined value.";
const LAW_TAG = "LAW — ADOPTED GEN 33";
const STAMP_TEXT = "RETIRED — GEN 64";
const FOOTER_TEXT = "failed its family 5x — votes: 0 humans";

function layoutFor(W, H) {
  if (W > H) {
    const topThird = 320;
    const size = 620;
    return {
      topThird,
      lawFont: 30,
      tagFont: 18,
      x: (W - size) / 2,
      y: topThird + 60,
      size,
      arenaW: 20,
      arenaH: 20,
      hpY: topThird + 60 + size + 26,
      hpX: W / 2 - size / 2,
    };
  }
  const topThird = 640;
  const size = 760;
  return {
    topThird,
    lawFont: 34,
    tagFont: 20,
    x: (W - size) / 2,
    y: topThird + 80,
    size,
    arenaW: 20,
    arenaH: 20,
    hpY: topThird + 80 + size + 30,
    hpX: W / 2 - size / 2,
  };
}

function drawLawInscription(ctx, W, layout) {
  ctx.save();
  ctx.font = `bold ${layout.lawFont}px monospace`;
  ctx.fillStyle = COLORS.amber;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const maxWidth = W - 120;
  const lines = wrapText(ctx, LAW_TEXT, maxWidth);
  const lineHeight = layout.lawFont * 1.3;
  const blockHeight = lines.length * lineHeight;
  const startY = (layout.topThird - blockHeight - 40) / 2 + 20;

  // inscription border box
  ctx.strokeStyle = "rgba(245,163,92,0.35)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(50, 24, W - 100, layout.topThird - 48);

  lines.forEach((line, i) => {
    ctx.fillText(line, W / 2, startY + i * lineHeight);
  });

  ctx.font = `${layout.tagFont}px monospace`;
  ctx.fillStyle = "rgba(230,233,239,0.75)";
  ctx.fillText(LAW_TAG, W / 2, startY + blockHeight + 14);
  ctx.restore();
}

function renderMainFrames(W, H, frameDir, counter) {
  const replay = JSON.parse(fs.readFileSync(REPLAY_PATH, "utf8"));
  const layout = layoutFor(W, H);
  const walls = replay.walls;
  const ticks = replay.ticks;

  ticks.forEach((tick, idx) => {
    const isLast = idx === ticks.length - 1;
    const repeat = isLast ? END_HOLD_FRAMES : HOLD_REPEAT;
    for (let rep = 0; rep < repeat; rep++) {
      const canvas = createCanvas(W, H);
      const ctx = canvas.getContext("2d");
      drawBackground(ctx, W, H);
      drawLawInscription(ctx, W, layout);

      const flashB1 = tick.b2.hit === true;
      const flashB2 = tick.b1.hit === true;
      drawArena(ctx, layout, walls, tick.b1, tick.b2, { flashB1, flashB2 });

      drawSubLabel(ctx, layout.hpX, layout.hpY, "FEATURED (STANDING STILL)", { size: 16 });
      drawHpRow(ctx, layout.hpX + 300, layout.hpY - 4, tick.b1.hp, 3, COLORS.amber, { r: 9, gap: 24 });

      drawWatermark(ctx, W, H, typeof layout !== "undefined" ? layout : undefined);

      const fname = path.join(frameDir, `f${String(counter.n).padStart(6, "0")}.png`);
      fs.writeFileSync(fname, canvas.toBuffer("image/png"));
      counter.n++;
    }
  });
}

function drawClosingCard(ctx, W, H) {
  drawBackground(ctx, W, H);
  const layout = layoutFor(W, H);

  // Law text, centered vertically in upper 2/3, same styling as the inscription.
  ctx.save();
  ctx.font = `bold ${layout.lawFont}px monospace`;
  ctx.fillStyle = "rgba(245,163,92,0.55)";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const maxWidth = W - 140;
  const lines = wrapText(ctx, LAW_TEXT, maxWidth);
  const lineHeight = layout.lawFont * 1.3;
  const blockTop = H * 0.16;
  lines.forEach((line, i) => ctx.fillText(line, W / 2, blockTop + i * lineHeight));

  ctx.font = `${layout.tagFont}px monospace`;
  ctx.fillStyle = "rgba(230,233,239,0.55)";
  ctx.fillText(LAW_TAG, W / 2, blockTop + lines.length * lineHeight + 16);
  ctx.restore();

  // Big amber diagonal stamp.
  ctx.save();
  ctx.translate(W / 2, H / 2 + (W > H ? 20 : 60));
  ctx.rotate(-0.22);
  const stampFont = W > H ? 90 : 76;
  ctx.font = `bold ${stampFont}px monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const stampWidth = ctx.measureText(STAMP_TEXT).width;
  ctx.strokeStyle = COLORS.amber;
  ctx.lineWidth = 6;
  ctx.strokeRect(-stampWidth / 2 - 28, -stampFont * 0.6, stampWidth + 56, stampFont * 1.2);
  ctx.fillStyle = COLORS.amber;
  ctx.fillText(STAMP_TEXT, 0, 0);
  ctx.restore();

  // Footer, white.
  ctx.save();
  ctx.font = `${W > H ? 26 : 28}px monospace`;
  ctx.fillStyle = COLORS.white;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText(FOOTER_TEXT, W / 2, H * 0.72);
  ctx.restore();

  drawWatermark(ctx, W, H, typeof layout !== "undefined" ? layout : undefined);
}

function buildForAspect(W, H, tag) {
  const frameDir = path.join(SCRATCH, `death-commandment-${tag}`);
  fs.rmSync(frameDir, { recursive: true, force: true });
  fs.mkdirSync(frameDir, { recursive: true });

  const counter = { n: 0 };
  renderMainFrames(W, H, frameDir, counter);

  // 1-frame white flash punctuating the cut to the closing card.
  {
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);
    fs.writeFileSync(
      path.join(frameDir, `f${String(counter.n).padStart(6, "0")}.png`),
      canvas.toBuffer("image/png")
    );
    counter.n++;
  }

  const cardFrames = Math.round(CARD_SECONDS * FPS);
  const cardCanvas = createCanvas(W, H);
  const cardCtx = cardCanvas.getContext("2d");
  drawClosingCard(cardCtx, W, H);
  const cardBuf = cardCanvas.toBuffer("image/png");
  for (let i = 0; i < cardFrames; i++) {
    fs.writeFileSync(path.join(frameDir, `f${String(counter.n).padStart(6, "0")}.png`), cardBuf);
    counter.n++;
  }

  const outFile = path.join(OUT_DIR, `death-commandment-${tag}.mp4`);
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
