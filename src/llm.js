// LLM-driven mutation/recombination (real Claude Haiku calls, via either the
// Anthropic API or the Claude Code CLI on the user's subscription login)
// plus a free, deterministic mock mutator for --dry runs.

import Anthropic from "@anthropic-ai/sdk";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const MODEL = "claude-haiku-4-5-20251001";
export const CLI_TIMEOUT_MS = 120000;

// --- text-completion backends ---------------------------------------------
//
// Both backends take a plain prompt string and return the raw response text.
// The CLI backend shells out to `claude -p <prompt> --model <model>` via
// execFile (never a shell string), so the prompt is passed as a single
// argv entry and can never be interpreted as shell syntax. The text that
// comes back from either backend is *data* - it is only ever passed through
// extractCodeBlock()/regex parsing below and then run through the exact same
// node:vm sandbox (src/sandbox.js) as any other bot source. It is never fed
// back into another `claude -p` call, executed directly, or treated as
// instructions.

async function completeViaApi({ prompt, maxTokens, client }) {
  const anthropic = client || new Anthropic();
  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }],
  });
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return { text, usage: response.usage };
}

async function completeViaCli({ prompt }) {
  // `input:` is a sync-only option; with async execFile the child's stdin pipe
  // would stay open and the claude CLI waits on it until our timeout kills it.
  // Close stdin explicitly so the CLI uses the argv prompt immediately.
  const pending = execFileAsync(
    "claude",
    ["-p", prompt, "--model", MODEL, "--output-format", "text"],
    { timeout: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }
  );
  pending.child.stdin.end();
  try {
    const { stdout } = await pending;
    return { text: stdout, usage: null };
  } catch (err) {
    // Surface the CLI's actual output instead of the giant echoed command line
    // (the CLI prints diagnostics like "Not logged in" to stdout).
    const detail = ((err.stderr || "").trim() || (err.stdout || "").trim() || "").slice(-300);
    throw new Error(`claude CLI call failed${err.killed ? " (timeout)" : ""}: ${detail || "exit code " + err.code}`);
  }
}

/**
 * Dispatch to the selected engine's text-completion function. `engine` is
 * "api" (default, Anthropic SDK / ANTHROPIC_API_KEY) or "cli" (shells out to
 * the Claude Code CLI, using the user's subscription login - no API key
 * needed). The mock engine never calls this - see mockMutate() below.
 */
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

async function completeViaGroq({ prompt, maxTokens }) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error("GROQ_API_KEY not set (add it to ~/.config/secrets/claude.env and source it)");
  const model = process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL;
  // Free-tier rate limits are real: on 429 (and transient 5xx) honor
  // retry-after and back off instead of failing the generation.
  const MAX_RETRIES = 4;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        // gpt-oss models reason before answering; give headroom so the thinking
        // doesn't eat the whole budget and leave an empty completion, and keep
        // the effort low - we want thousands of fast mutations, not depth.
        max_completion_tokens: Math.max(maxTokens * 4, 4096),
        reasoning_effort: "low",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= MAX_RETRIES) {
        throw new Error(`groq ${model} HTTP ${res.status} after ${MAX_RETRIES} retries (rate limit or outage)`);
      }
      const retryAfter = parseFloat(res.headers.get("retry-after")) || Math.min(2 ** attempt * 2, 30);
      console.log(`  [groq] HTTP ${res.status}, backing off ${retryAfter}s (attempt ${attempt + 1}/${MAX_RETRIES})`);
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      continue;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      throw new Error(`groq ${model} HTTP ${res.status}: ${body}`);
    }
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content ?? "";
    if (!text) throw new Error(`groq ${model} returned an empty completion`);
    const remaining = res.headers.get("x-ratelimit-remaining-requests");
    if (remaining !== null && Number(remaining) < 20) {
      console.log(`  [groq] rate-limit heads-up: ${remaining} requests remaining in window`);
    }
    return { text, usage: data.usage || null };
  }
}

// Run 8: spend disclosure. Every completion in the lab funnels through
// complete(), so this is the one chokepoint where token usage can be counted
// without a call site being able to slip past it. Tokens are the ground truth
// and are always recorded; cost is only computed when the caller supplies real
// per-million rates (see GROQ_PRICE_IN / GROQ_PRICE_OUT), because a made-up
// price is worse than no price.
export const SPEND = { calls: 0, promptTokens: 0, completionTokens: 0, byKind: {} };

export function resetSpend() {
  SPEND.calls = 0;
  SPEND.promptTokens = 0;
  SPEND.completionTokens = 0;
  SPEND.byKind = {};
}

function recordSpend(kind, usage) {
  const inTok = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
  const outTok = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
  SPEND.calls += 1;
  SPEND.promptTokens += inTok;
  SPEND.completionTokens += outTok;
  const k = (SPEND.byKind[kind] ||= { calls: 0, promptTokens: 0, completionTokens: 0 });
  k.calls += 1;
  k.promptTokens += inTok;
  k.completionTokens += outTok;
}

async function complete({ engine = "api", prompt, maxTokens, client, kind = "other" }) {
  let res;
  if (engine === "cli") res = await completeViaCli({ prompt });
  else if (engine === "groq") res = await completeViaGroq({ prompt, maxTokens });
  else res = await completeViaApi({ prompt, maxTokens, client });
  // The CLI engine returns usage:null - calls are still counted, tokens are
  // simply unknown there, and the report says so rather than guessing.
  recordSpend(kind, res.usage);
  return res;
}

const ARENA_RULES = `Arena rules:
- 20x20 grid, a handful of wall blocks placed deterministically per match seed.
- Two bots, 3 HP each, 300 tick maximum.
- Each tick your function \`act(state, lib)\` is called and must return
  { move: 'N'|'S'|'E'|'W'|'stay', fire: null|'N'|'S'|'E'|'W' }.
- state = { you: {x,y,hp,cooldown,facing}, enemy: {x,y,hp}|null (null unless you have
  straight-line line-of-sight, blocked by walls), walls: [{x,y},...], tick, arena: {w,h} }.
- Firing is instant along a straight line in the given direction, blocked by walls,
  does 1 damage on hit, and has a 5-tick cooldown (state.you.cooldown counts down to 0).
- Movement and firing for both bots resolve simultaneously; moving into the same tile
  as the opponent (or swapping places) cancels both moves.
- You get a hard 10ms CPU budget per act() call. Exceeding it, or throwing, counts as
  a strike; 3 strikes in a match = automatic forfeit. Keep the function fast and safe
  (no loops that could run long, no external calls).`;

const BOT_CONVENTION = `Bot source convention: a single JavaScript source string (NOT an ES module -
no import/export) that defines a top-level function named exactly \`act\`:

function act(state, lib) {
  // ... your logic ...
  return { move: 'N', fire: null };
}

You may declare helper functions/constants alongside \`act\` in the same source string.
\`lib\` is an object of named helper functions contributed by past winning bots - call
them as lib.someName(...) if useful. Do not use Math.random() (matches must stay
reproducible) - if you want pseudo-randomness, derive it deterministically from
state.tick and state.you.x/y, e.g. via a small integer hash.`;

function extractCodeBlock(text) {
  const fence = text.match(/```(?:js|javascript)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  // No fence - assume the whole response is code.
  return text.trim();
}

function libListText(libEntries) {
  if (libEntries.length === 0) return "(library is currently empty - no shared tools exist yet.)";
  return libEntries.map((t) => `- ${t.name}(...): ${t.description}`).join("\n");
}

/**
 * Ask Haiku to mutate/recombine parentSource (+ inspirationSource) into a
 * new bot. Returns { source, raw } - throws if the API call fails outright
 * (caller decides fallback behavior).
 */
export async function llmMutate({ parentSource, inspirationSource, libEntries, weird, client, engine = "api", feedback, lessons = [] }) {
  const weirdAsk = weird
    ? `\nThis generation, deliberately try something ALIEN - a behavior pattern unlike
anything in the parent or inspiration. Strategies nobody would design on purpose are
welcome; the arena will judge. Still must be a valid, safe act() function that
respects the timing budget.`
    : `\nYou are one generation in a long lineage, and the point of this system is
CUMULATIVE INVENTION: the win/loss filter judges everything, so be bold - a failed
experiment costs nothing, but a timid copy discovers nothing. Make a change big
enough to alter how this bot BEHAVES: a different plan, a different use of walls and
space, a different rhythm of when it moves vs. shoots. Do not just tune constants or
rename things. If shared library tools exist, consider building on them or combining
them in ways the parent never did - they are inherited capabilities, use them like a
craftsman uses good tools. You may also recombine deeply with the inspiration bot:
hybrids of distant strategies are often where breakthroughs live.`;

  const prompt = `You are evolving bots for a deterministic grid-arena dueling game.

${ARENA_RULES}

${BOT_CONVENTION}

Shared tool library available to this bot (call via lib.name(...)):
${libListText(libEntries)}

PARENT bot source:
\`\`\`js
${parentSource}
\`\`\`

INSPIRATION bot source (from a different, distant region of behavior space - borrow
ideas from it if useful, or ignore it):
\`\`\`js
${inspirationSource}
\`\`\`
${lessons.length ? `
LESSONS INHERITED FROM PAST GENERATIONS' FAILURES - these are hard-won rules
distilled from bots that died; follow every one of them:
${lessons.map((l) => `- ${l}`).join("\n")}
` : ""}${weirdAsk}
${feedback ? `
IMPORTANT - LEARN FROM THIS: ${feedback}
Bold strategy is still wanted, but the child MUST survive execution: guard every
property access (state.enemy can be null), do only tiny per-tick work, call lib
tools exactly as documented, and return a valid {move, fire} object on every path.
` : ""}
Respond with ONLY a single fenced javascript code block containing the complete new
bot source (just the act() function and any helpers it needs - nothing else, no prose).`;

  const { text, usage } = await complete({ engine, prompt, maxTokens: 1024, client, kind: "mutate" });

  return { source: extractCodeBlock(text), raw: text, usage };
}

/**
 * Ask Haiku to extract a generally-reusable pure helper function from a
 * winning bot's source, for the shared library. Returns
 * { name, description, source } or null if parsing failed.
 */
export async function llmExtractTool({ winningSource, libEntries, client, engine = "api" }) {
  const prompt = `A bot just won a match in a grid-arena dueling game evolution run. Here is its
full source:

\`\`\`js
${winningSource}
\`\`\`

Existing shared tool library (do NOT propose a duplicate of any of these by description):
${libListText(libEntries)}

Extract ONE small, generally-reusable, PURE helper function from this bot's logic that
would be useful to future bots (e.g. a distance/line-of-sight/direction-picking
helper). It must not reference anything outside its own arguments (no closures over
outer state) - it will be called as lib.<name>(...args) by other bots.

Respond in exactly this format, nothing else:

NAME: camelCaseName
DESCRIPTION: one sentence describing what it does and how to call it
CODE:
\`\`\`js
function camelCaseName(args) {
  ...
}
\`\`\``;

  const { text, usage } = await complete({ engine, prompt, maxTokens: 512, client, kind: "extract" });

  const nameMatch = text.match(/NAME:\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
  const descMatch = text.match(/DESCRIPTION:\s*(.+)/);
  const codeMatch = text.match(/```(?:js|javascript)?\s*([\s\S]*?)```/);

  if (!nameMatch || !descMatch || !codeMatch) {
    return { name: null, description: null, source: null, raw: text, usage };
  }

  return {
    name: nameMatch[1].trim(),
    description: descMatch[1].trim(),
    source: codeMatch[1].trim(),
    raw: text,
    usage,
  };
}

/**
 * Distill a recurring crash pattern into ONE short inheritable lesson.
 * Called when the same normalized runtime error has killed 2+ children -
 * the "don't eat that plant" half of cultural transmission.
 */
export async function llmDistillLesson({ errorMessage, sourceHead, client, engine = "api" }) {
  const prompt = `In an arena-bot evolution system, generated JavaScript bots keep dying from the
same runtime error. The bot convention: a source string defining \`function act(state, lib)\`;
helpers may be declared alongside act in the same source, but act's parameters (state, lib)
only exist inside act's own body.

Recurring fatal error: "${errorMessage}"
Head of one dead bot's source:
\`\`\`js
${sourceHead}
\`\`\`

Write ONE imperative lesson (max 30 words, one line, no preamble) that future bot-writers
must follow to never hit this error again. Be concrete about the coding pattern to use or avoid.`;
  const { text, usage } = await complete({ engine, prompt, maxTokens: 200, client, kind: "lesson" });
  const lesson = text.trim().split("\n")[0].replace(/^[-*]\s*/, "").slice(0, 220);
  return { lesson, usage };
}

// Style nudges for cold generation - without a parent to vary from, Haiku
// would converge on the same chase-and-shoot bot every call; a deterministic
// per-generation style hint keeps the samples diverse.
const COLD_STYLES = [
  "an aggressive rusher that closes distance fast",
  "a patient camper that holds a lane with line-of-sight",
  "a wall-hugging ambusher that uses cover",
  "an evasive dodger that fires only when safe",
  "a center-controlling bot that dominates the middle",
  "a corner-baiting bot that lures then punishes",
  "a hit-and-run skirmisher that never stays still",
  "a cooldown-aware duelist that times shots precisely",
  "a flanker that approaches on the axis the enemy isn't watching",
  "a mirroring bot that reacts to the enemy's position symmetrically",
  "a zone-denial bot that patrols a small territory",
  "an unpredictable bot using deterministic pseudo-randomness from tick/position",
];

/**
 * Control arm: ask Haiku for a brand-new bot with NO parent, NO inspiration,
 * and NO shared library - pure model sampling, zero evolution. Isolates
 * "is the evolutionary loop doing anything, or is the model just smart?"
 */
export async function llmColdBot({ gen, client, engine = "api" }) {
  const style = COLD_STYLES[gen % COLD_STYLES.length];
  const prompt = `You are writing a bot for a deterministic grid-arena dueling game.

${ARENA_RULES}

${BOT_CONVENTION}

There is no shared tool library - implement any helpers you need yourself.

Design a strong bot from scratch. For variety, this attempt should play as:
${style}.

Respond with ONLY a single fenced javascript code block containing the complete new
bot source (just the act() function and any helpers it needs - nothing else, no prose).`;

  const { text, usage } = await complete({ engine, prompt, maxTokens: 1024, client, kind: "cold" });
  return { source: extractCodeBlock(text), raw: text, usage };
}

// ---------------------------------------------------------------------------
// Mock mutator (--dry mode): free, deterministic, no network calls. Mutates
// only the quoted single-character direction literals ('N'/'S'/'E'/'W') in
// the parent source, which is always syntax-safe regardless of the
// surrounding bot logic, plus occasionally swaps in a canned "weird" bot.
// ---------------------------------------------------------------------------

const WEIRD_TEMPLATES = [
  `function act(state, lib) {
  // weird: mirror the enemy's last move by orbiting the arena center
  var cx = state.arena.w / 2, cy = state.arena.h / 2;
  var angleTick = state.tick % 8;
  var pattern = ['N','E','S','W','N','E','S','W'];
  var move = pattern[angleTick];
  var fire = null;
  if (state.enemy) {
    var dx = state.enemy.x - state.you.x, dy = state.enemy.y - state.you.y;
    if (dx === 0 && dy !== 0) fire = dy > 0 ? 'S' : 'N';
    else if (dy === 0 && dx !== 0) fire = dx > 0 ? 'E' : 'W';
  }
  return { move: move, fire: fire };
}`,
  `function act(state, lib) {
  // weird: always fire in a rotating direction regardless of visibility
  var dirs = ['N','E','S','W'];
  var fire = dirs[state.tick % 4];
  var move = state.you.hp <= 1 ? 'stay' : dirs[(state.tick + 2) % 4];
  return { move: move, fire: fire };
}`,
  `function act(state, lib) {
  // weird: freeze near walls, dash otherwise
  var nearWall = state.walls.some(function (w) {
    return Math.abs(w.x - state.you.x) + Math.abs(w.y - state.you.y) <= 1;
  });
  if (nearWall) return { move: 'stay', fire: state.enemy ? 'N' : null };
  var dx = state.enemy ? state.enemy.x - state.you.x : 1;
  var move = dx >= 0 ? 'E' : 'W';
  return { move: move, fire: state.enemy ? (dx >= 0 ? 'E' : 'W') : null };
}`,
];

function mirrorDirections(source, rng) {
  let out = source;
  if (rng() < 0.5) {
    // swap N/S literals
    out = out.replace(/'N'/g, " N ").replace(/'S'/g, "'N'").replace(/ N /g, "'S'");
  }
  if (rng() < 0.5) {
    // swap E/W literals
    out = out.replace(/'E'/g, " E ").replace(/'W'/g, "'E'").replace(/ E /g, "'W'");
  }
  return out;
}

export function mockMutate({ parentSource, inspirationSource, rng, weird }) {
  if (weird) {
    const idx = Math.floor(rng() * WEIRD_TEMPLATES.length);
    return WEIRD_TEMPLATES[idx];
  }
  // Small chance to splice a comment marker showing recombination happened
  // (purely cosmetic/traceable - keeps behavior valid).
  let child = mirrorDirections(parentSource, rng);
  if (inspirationSource && rng() < 0.3) {
    child = `// recombined with inspiration bot\n${child}`;
  }
  return child;
}
