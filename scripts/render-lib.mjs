// Shared drawing primitives for ratchet-lab clip rendering.
// Dark-lab visual style: bg #0c0e12, ONE amber accent #f5a35c, white text #e6e9ef,
// monospace everywhere, small "godfrey.builds" watermark bottom-right.

export const COLORS = {
  bg: "#0c0e12",
  panel: "#12151b",
  grid: "rgba(230,233,239,0.06)",
  gridBorder: "rgba(230,233,239,0.18)",
  wall: "#2a2f38",
  wallEdge: "#3a4150",
  amber: "#f5a35c",
  amberDim: "rgba(245,163,92,0.35)",
  white: "#e6e9ef",
  dim: "#7d8797", // dim gray-blue opponent
  dimEdge: "#aab3c2",
  hpEmpty: "rgba(230,233,239,0.15)",
  flash: "#ffffff",
};

export function drawBackground(ctx, W, H) {
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, W, H);
}

export function drawWatermark(ctx, W, H, layout) {
  // Watermark sits INSIDE the arena grid (bottom-right corner of the board)
  // when a layout is provided; falls back to frame corner otherwise.
  ctx.save();
  ctx.font = "16px monospace";
  ctx.fillStyle = "rgba(230,233,239,0.45)";
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  if (layout && layout.size) {
    ctx.fillText("godfrey.builds", layout.x + layout.size - 10, layout.y + layout.size - 8);
  } else {
    ctx.fillText("godfrey.builds", W - 18, H - 14);
  }
  ctx.restore();
}

export function wrapText(ctx, text, maxWidth) {
  const words = text.split(" ");
  const lines = [];
  let cur = "";
  for (const w of words) {
    const test = cur ? cur + " " + w : w;
    if (ctx.measureText(test).width > maxWidth && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Big generation counter, top-left.
export function drawGenBadge(ctx, x, y, label, opts = {}) {
  const size = opts.size || 56;
  ctx.save();
  ctx.font = `bold ${size}px monospace`;
  ctx.fillStyle = COLORS.amber;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(label, x, y);
  ctx.restore();
}

export function drawSubLabel(ctx, x, y, label, opts = {}) {
  const size = opts.size || 22;
  ctx.save();
  ctx.font = `${size}px monospace`;
  ctx.fillStyle = COLORS.white;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(label, x, y);
  ctx.restore();
}

// HP pip row: filled amber/dim circles for remaining HP, hollow outline for lost.
export function drawHpRow(ctx, x, y, hp, maxHp, color, opts = {}) {
  const r = opts.r || 9;
  const gap = opts.gap || 24;
  for (let i = 0; i < maxHp; i++) {
    const cx = x + i * gap;
    ctx.beginPath();
    ctx.arc(cx, y, r, 0, Math.PI * 2);
    if (i < hp) {
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      ctx.strokeStyle = COLORS.hpEmpty;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
}

// Draws the arena grid, walls, both bots, facing markers, and fire tracers.
// layout = { x, y, size, arenaW, arenaH }
// tickB1/tickB2 = the tick's {x,y,hp,move,fire,hit,impact} for each bot (post-resolution).
// tracerAlpha: 0..1 fade multiplier for tracer lines this frame.
export function drawArena(ctx, layout, walls, tickB1, tickB2, opts = {}) {
  const { x, y, size, arenaW, arenaH } = layout;
  const cell = size / arenaW;
  const tracerAlpha = opts.tracerAlpha ?? 1;

  // panel behind grid
  ctx.fillStyle = COLORS.panel;
  ctx.fillRect(x - 6, y - 6, size + 12, size + 12);

  // grid lines
  ctx.strokeStyle = COLORS.grid;
  ctx.lineWidth = 1;
  for (let i = 0; i <= arenaW; i++) {
    ctx.beginPath();
    ctx.moveTo(x + i * cell, y);
    ctx.lineTo(x + i * cell, y + size);
    ctx.stroke();
  }
  for (let j = 0; j <= arenaH; j++) {
    ctx.beginPath();
    ctx.moveTo(x, y + j * cell);
    ctx.lineTo(x + size, y + j * cell);
    ctx.stroke();
  }
  ctx.strokeStyle = COLORS.gridBorder;
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, size, size);

  // walls
  for (const w of walls) {
    const wx = x + w.x * cell;
    const wy = y + w.y * cell;
    ctx.fillStyle = COLORS.wall;
    ctx.fillRect(wx + 1, wy + 1, cell - 2, cell - 2);
    ctx.strokeStyle = COLORS.wallEdge;
    ctx.lineWidth = 1;
    ctx.strokeRect(wx + 1, wy + 1, cell - 2, cell - 2);
  }

  const cellCenter = (gx, gy) => ({
    cx: x + gx * cell + cell / 2,
    cy: y + gy * cell + cell / 2,
  });

  // fire tracers first (under bots)
  drawTracer(ctx, layout, tickB1, COLORS.amber, tracerAlpha);
  drawTracer(ctx, layout, tickB2, COLORS.dim, tracerAlpha);

  // bots
  drawBot(ctx, cellCenter(tickB1.x, tickB1.y), cell, COLORS.amber, COLORS.amberDim, tickB1, opts.flashB1);
  drawBot(ctx, cellCenter(tickB2.x, tickB2.y), cell, COLORS.dim, "rgba(125,135,151,0.35)", tickB2, opts.flashB2);
}

function drawTracer(ctx, layout, tick, color, alpha) {
  if (!tick.fire) return;
  const { x, y, size, arenaW, arenaH } = layout;
  const cell = size / arenaW;
  const DIRS = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
  const [dx, dy] = DIRS[tick.fire];
  const startX = x + tick.x * cell + cell / 2;
  const startY = y + tick.y * cell + cell / 2;
  let endGX = tick.impact ? tick.impact.x : tick.x + dx * (tick.fire === "N" || tick.fire === "S" ? arenaH : arenaW);
  let endGY = tick.impact ? tick.impact.y : tick.y + dy * (tick.fire === "N" || tick.fire === "S" ? arenaH : arenaW);
  const endX = x + endGX * cell + cell / 2;
  const endY = y + endGY * cell + cell / 2;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.setLineDash([8, 6]);
  ctx.beginPath();
  ctx.moveTo(startX, startY);
  ctx.lineTo(endX, endY);
  ctx.stroke();
  ctx.setLineDash([]);

  // impact burst
  ctx.beginPath();
  ctx.arc(endX, endY, 5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function drawBot(ctx, center, cell, color, glow, tick, flash) {
  const r = cell * 0.34;
  ctx.save();
  if (flash) {
    ctx.shadowColor = COLORS.flash;
    ctx.shadowBlur = 22;
    ctx.fillStyle = COLORS.flash;
  } else {
    ctx.shadowColor = glow;
    ctx.shadowBlur = 14;
    ctx.fillStyle = color;
  }
  ctx.beginPath();
  ctx.arc(center.cx, center.cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // facing indicator (small triangle nub)
  const DIRS = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
  const facing = tick.move !== "stay" ? tick.move : tick.facing;
  const dir = DIRS[facing] || DIRS[tick.fire] || null;
  if (dir) {
    const nx = center.cx + dir[0] * r * 1.6;
    const ny = center.cy + dir[1] * r * 1.6;
    ctx.save();
    ctx.fillStyle = flash ? COLORS.flash : color;
    ctx.beginPath();
    ctx.arc(nx, ny, r * 0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  if (tick.hp <= 0) {
    // dead marker - dim X
    ctx.save();
    ctx.strokeStyle = "rgba(230,233,239,0.5)";
    ctx.lineWidth = 3;
    const d = r * 0.9;
    ctx.beginPath();
    ctx.moveTo(center.cx - d, center.cy - d);
    ctx.lineTo(center.cx + d, center.cy + d);
    ctx.moveTo(center.cx + d, center.cy - d);
    ctx.lineTo(center.cx - d, center.cy + d);
    ctx.stroke();
    ctx.restore();
  }
}

export function whiteFlashFrame(createCanvas, W, H) {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  return canvas;
}
