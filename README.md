# ratchet-lab

An evolution lab for LLM-written arena bots: mutation, inherited tool libraries,
and a **lessons ledger** where the colony A/B-tests its own beliefs before adopting
them - and repeals the ones that fail. Built in a week on ~$1 of free models.
One pre-trials colony canonized a false law about its own world and died obeying it.
Later colonies retired two of their own laws with zero human votes.

**Write-ups with graphs and honest nulls: https://godfreystorm.github.io/lab/**

Every run's raw receipts are in this repo: `data-*/` holds the SQLite archives,
`lessons.json` ledgers, `metrics.jsonl`, and full match replays. Nothing is cleaned up.

An open-endedness / evolutionary-loop experiment testing the **ratchet-of-affordances
thesis**: intelligence in an open-ended system doesn't just come from better individual
agents, it comes from agents contributing *reusable affordances* (tools, helper
functions, techniques) that every subsequent generation inherits for free. Here, LLM-
mutated JavaScript bots duel head-to-head in a small deterministic grid arena; a
MAP-Elites archive keeps the best bot found for each distinct fighting *style* (not just
the single best fighter) so evolution explores breadth instead of collapsing onto one
strategy; and periodically a winning bot's logic gets distilled into a small pure
function that's added to a shared library every future bot is handed at birth. If the
thesis holds, later generations should win with visibly less LLM-authored cleverness
per bot, because more of the "smarts" now lives in the inherited library instead of
having to be reinvented inside every mutation.

## Architecture

- `src/arena.js` - deterministic, seeded, turn-based 20x20 grid duel (mulberry32 PRNG,
  no `Math.random()`). 3 HP, 300-tick cap, instant line-of-sight fire with a 5-tick
  cooldown, simultaneous move/fire resolution, full JSON replays.
- `src/sandbox.js` - runs untrusted bot source with `node:vm`, 10ms hard timeout per
  `act()` call, 3-strikes-and-forfeit crash handling. Bot convention: a plain (non-ESM)
  source string defining `function act(state, lib) { ... }` - see the file header for
  the full contract and a minimal example.
- `src/library.js` - shared tool library in SQLite, versioned by `generation_born` so a
  bot only ever sees tools that existed when it was born (reproducible replays). Tracks
  per-tool `times_used` across matches.
- `src/archive.js` - MAP-Elites archive in SQLite. Behavioral axes: **aggression**
  (shots fired/match, 6 bins: 0, 1-2, 3-4, 5-6, 7-9, 10+) x **mobility** (tiles
  moved/match, 6 bins over 0-300 ticks) = 36 cells, best-Elo bot kept per cell, with
  lineage (parent ids) and full source for every bot that ever wins a cell.
- `src/evolve.js` - the main loop: uniform-random parent pick from filled cells (never
  best-first) + a distant "inspiration" bot -> Claude Haiku mutation/recombination (20%
  of the time asked to do something deliberately weird) -> evaluate vs 3 hand-written
  baselines (`src/baselines.js`: camper, rusher, random-walker) + 3 sampled archive
  elites, 4 seeds each, matches spread across `--maps N` (default 3) deterministic wall
  layouts so bots can't overfit to a single map -> insert into the archive if it beats
  its cell's incumbent -> 25% chance of one extra Haiku call extracting a reusable
  helper into the library. Async-pool concurrency (default 4), fully resumable (SQLite +
  `data/run_state.json`).
- `src/llm.js` - mutation/extraction prompt-building + response parsing, with two
  interchangeable text-completion backends: the Anthropic API (`ANTHROPIC_API_KEY`) or
  the Claude Code CLI (`claude -p "<prompt>" --model claude-haiku-4-5-20251001`, run via
  `child_process.execFile` - never a shell string - so it runs off a subscription login
  with no API key needed). Both backends share the exact same prompt construction and
  the exact same fenced-code-block / `NAME:`/`DESCRIPTION:`/`CODE:` response parsing;
  only how the completion text is fetched differs. Whatever text comes back (from either
  backend) is treated strictly as sandboxed bot-source data - it's only ever passed
  through the parser and then `src/sandbox.js`'s `node:vm` sandbox, never executed
  directly and never fed back into another CLI/API call as instructions.
- `src/report.js` - `out/metrics.csv` + a single self-contained `out/report.html` (inline
  SVG line charts, an HTML/CSS archive heatmap with a color legend and per-cell
  tooltips, and a canvas replay viewer with the 10 most "interesting" saved replays
  embedded as JSON - no CDN, no external files).
- `run.js` - CLI: `evolve`, `report`, `compare <dirA> <dirB>`, `watch <replay-id>` (ASCII
  replay in the terminal).

## Setup

```bash
npm install
export ANTHROPIC_API_KEY=sk-ant-...   # only needed for the "api" engine (or --dry to skip entirely)
```

Requires Node 20+ (tested on Node 22). Dependencies: `better-sqlite3` (archive/library
storage) and `@anthropic-ai/sdk` (Haiku calls via the API engine). Nothing else. The CLI
engine additionally requires the `claude` binary on `PATH`, logged in
(`claude /login`) - no extra npm dependency.

## Commands

```bash
# Free, no API calls - deterministic mock mutator (string-tweaks on parent source).
node run.js evolve --dry --gens 30

# Real run against Claude Haiku 4.5, engine auto-detected (see below).
node run.js evolve --gens 50 --concurrency 4

# Force a specific mutation engine.
node run.js evolve --gens 50 --engine api    # Anthropic API, needs ANTHROPIC_API_KEY
node run.js evolve --gens 50 --engine cli    # Claude Code CLI, subscription login, no API key
node run.js evolve --gens 50 --engine mock   # same as --dry

# Spread each generation's evaluation matches across more/fewer wall layouts (default 3).
node run.js evolve --gens 50 --maps 5

# Resume an interrupted run - just re-run evolve, it picks up from data/run_state.json.
node run.js evolve --gens 20

# Build out/metrics.csv + out/report.html from whatever's in data/ + replays/.
node run.js report

# ASCII-replay a saved match in the terminal (matches by childId prefix or filename).
node run.js watch gen12
```

### Run isolation (`--run-dir`) and the ratchet-of-affordances ablation (`--no-library`)

`evolve` and `report` both accept `--run-dir <path>` (default `data`). The default run dir
keeps the exact original layout untouched - `data/*.db`, `data/run_state.json`,
`data/metrics.jsonl` in `data/`, replays in the top-level `replays/` - so an unmodified
`evolve`/`report` call always touches exactly what it always has, and the existing archive
stays resumable. Any other `--run-dir` value gets its own fully self-contained layout
(`<run-dir>/*.db`, `<run-dir>/replays/`, etc.), so a differently-named run never touches the
default archive. `report --run-dir X` defaults its output to `X-out/` (override with `--out`).

`evolve` also accepts `--no-library`, which disables the ratchet-of-affordances mechanic
entirely for that run: no `llmExtractTool` calls ever happen, every mutation prompt is told
the library is empty, and every bot (child and every opponent) executes with an empty `lib`
object - the library DB stays empty the whole run (`libSize` stuck at 0 in the report). This
is the actual experiment the README's thesis is testable against: run the loop with and
without the shared library, holding everything else fixed, and compare.

**To measure whether the shared library actually helps**, run two fresh, otherwise-identical
runs from gen 0 (same maps/seeds so bots face the same wall layouts) - one with the ratchet
mechanic on, one with it off:

```bash
# Baseline: ratchet mechanic ON, fresh run dir, 100 generations.
node run.js evolve --run-dir data-with-lib --engine cli --gens 100

# Ablation: ratchet mechanic OFF, fresh run dir, same engine/gens/seed.
node run.js evolve --run-dir data-no-lib --no-library --engine cli --gens 100
```

Both use the default `--seed ratchet-lab` (and default `--maps 3`), so both runs generate the
same deterministic wall layouts and the same gen-0 baseline seeding - the only difference
between them is whether the library ever gets populated/consulted. (Swap `--engine cli` for
`--engine api` if you're using `ANTHROPIC_API_KEY` instead of the CLI subscription login, or
add `--dry` for a free smoke test with the mock mutator before spending real Haiku calls.)

Then render the overlay comparison:

```bash
node run.js compare data-with-lib data-no-lib
```

This writes a single self-contained `out/compare.html` (override with `--out`) overlaying
both runs' archive-coverage-over-generation and best-Elo-over-generation curves in different
colors with a legend ("with library" vs "no library" by default - override with `--label-a`/
`--label-b`). A visible gap between the two coverage/Elo curves - "with library" climbing
faster or higher than "no library" - is the ablation confirming the ratchet thesis; curves
that stay on top of each other mean the shared library isn't actually buying anything and all
the progress is coming from raw per-generation LLM mutation.

### Mutation engine selection (`--engine api|cli|mock`)

`--dry` always forces the free mock mutator, regardless of `--engine` or auto-detection.
Otherwise, when `--engine` is omitted, `evolve` auto-detects in this order:

1. If `ANTHROPIC_API_KEY` is set in the environment -> `"api"` (Anthropic SDK).
2. Else if a `claude` binary is found on `PATH` -> `"cli"` (shells out to the Claude Code
   CLI, `claude -p "<prompt>" --model claude-haiku-4-5-20251001`, running off whatever
   account the CLI is logged into - no API key needed).
3. Else - throws a clear error explaining both options (set `ANTHROPIC_API_KEY`, or
   install + log in the Claude Code CLI) rather than silently falling back to mock.

Both real engines share the exact same prompt-building and response-parsing code in
`src/llm.js`; only the text-completion call itself differs.

### Map variety (`--maps N`)

Each generation's evaluation matches (vs. baselines and sampled archive elites) are
spread across `N` deterministic wall-layout seeds (default 3, derived from the run seed
as `<seed>-map0`, `<seed>-map1`, ...) instead of a single fixed layout, so bots can't
overfit to one map's geometry. Each saved replay records which map it used
(`replay.mapId` / `replay.mapSeed`), shown in the report viewer's replay-selector
dropdown as e.g. `(map 2)`.

All state lives in `data/*.db` (SQLite), `data/run_state.json`, `data/metrics.jsonl`,
and `replays/*.json`. Delete `data/` and `replays/` to start a fresh run.

## Expected cost per 100 generations

Every generation makes exactly one Haiku mutation call, plus an extraction call on
roughly 1 in 16 generations (25% chance an evaluation wins its cell x 25% chance that
triggers an extraction call, based on the `--dry` test run's ~25% insertion rate).

- **Mutation call**: prompt is the arena rules + bot convention (~1.3K chars, fixed) +
  the current library's tool names/descriptions (grows over a run, ~0-2K chars) + the
  parent and inspiration bot sources (~300-600 chars each) - roughly 800-1200 input
  tokens, with ~250-400 output tokens for a short `act()` function. At Haiku 4.5
  pricing ($1/MTok in, $5/MTok out): **~$0.0025-0.004/call**.
- **Extraction call**: winning bot source + library listing + instructions, ~600-900
  input tokens, ~150-200 output tokens: **~$0.0015-0.002/call**, at ~6 calls per 100
  generations.

**Total: roughly $0.30-$0.45 per 100 generations** (100 mutation calls + ~6 extraction
calls), i.e. well under $0.01/generation. Cost grows slowly over a run as the library
listing embedded in every mutation prompt gets longer.

## What graph to look for

Open `out/report.html` after a run and look at the **archive coverage** and **library
size** charts together. The signature of the ratchet-of-affordances thesis working is:
coverage climbing in the usual noisy MAP-Elites staircase pattern *and* library size
climbing in discrete steps, with `times_used` on the tool table (further down the page)
racking up after each library step - i.e. later bots are visibly leaning on inherited
helpers rather than each mutation reinventing the same logic from scratch. If library
size stays flat while coverage keeps climbing, the ratchet isn't engaging - all the
progress is coming from raw LLM mutation, not accumulated affordances. The archive
heatmap tells you the complementary story: whether evolution is actually exploring
distinct fighting styles (spread of filled, high-Elo cells) or collapsing onto one
corner (a cluster of filled cells with everything else empty).

## Replay viewer features

`out/report.html`'s canvas replay viewer (built by `src/report.js`) shows, per saved
replay:

- **HP pips** - 3 pips per bot above its sprite, updating live each tick; a bot flashes
  white/red and shakes slightly for a few frames the tick it takes a hit.
- **Fire tracers** - an animated dashed line from shooter to impact point (wall or
  enemy) in the shooter's slot color, fading out over ~3 frames, plus a running "shots
  fired" counter per bot in the tick readout.
- **Identity labels + legend** - slot colors (green `#5ad1a4` / orange `#f5a35c`) are
  per-match seats, not fixed bot identities; the identity row above the canvas and the
  legend note below it spell out which actual bot id is in which slot for the currently
  selected match.
- **Winner banner** - a `"<bot id> WINS"` overlay in the winner's slot color once a
  replay reaches its final tick, or `"DRAW"`.
- **Map label** - the replay-selector dropdown appends `(map N)` when the replay records
  which wall-layout seed it used.

This tick-level fire/HP/impact/map data comes from `src/arena.js`'s replay recording.
Replays saved before this feature (no `impact`/`mapId` fields) still play back fine -
the viewer just skips tracers' precise impact point (falls back to a short line in the
fire direction) and the map label, defensively, rather than crashing.

## Status / test results

Verified with an 87+10-generation `--dry` run (no API calls, free mock mutator): archive
holds 50% coverage (18/36 cells filled), the shared library has 3 extracted tools with
usage tracking working, 97 replays saved (85 pre-existing + 10 fresh ones carrying the
new per-tick fire/HP/impact/mapId data, generated to exercise the new viewer features
without discarding run history), and `out/report.html` renders correctly: `node --check`
passes on both extracted inline `<script>` blocks, file size is sane (~249KB, not
truncated), and a real headless-browser check confirmed no console errors, working HP
pips/shot counters/tracers/winner-banner/heatmap tooltips during actual playback. All
three hand-written baselines (camper, rusher, random-walker) beat a no-strategy
pseudo-random bot with zero losses across 10 seeds each.

The live-API mutation/extraction prompt and response-parsing logic (fenced-code-block
extraction, `NAME:`/`DESCRIPTION:`/`CODE:` parsing) is shared verbatim between the `api`
and `cli` engines (see `src/llm.js`). The `cli` engine's `child_process.execFile`
plumbing was smoke-tested for real: it correctly invoked the `claude` binary with the
full mutation prompt as a single argv entry (never shell-interpreted) and the `--model
claude-haiku-4-5-20251001` flag, and received a real response back over stdout. In the
sandboxed build environment the CLI reported "Not logged in" (that environment's shell
tool doesn't have access to the host machine's Keychain-based CLI login session) - so
the parser's success path could not be exercised end-to-end there. Run `node run.js
evolve --gens 1 --engine cli` (or `--engine api` with `ANTHROPIC_API_KEY` set) in your
own logged-in terminal to confirm the live path end-to-end.
