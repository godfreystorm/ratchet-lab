# ratchet-lab clips manifest

Rendered with `scripts/render-lib.mjs` + `scripts/make-evolution-cuts.mjs` +
`scripts/make-death-commandment.mjs` (node-canvas -> PNG frame sequences -> ffmpeg
libx264). No LLM-generated or fabricated frames — every bot position, HP value, fire
event, wall layout, and tick number drawn on screen is read directly from the
corresponding replay JSON's `ticks[]`/`walls`/`result` fields, or is a directly computed
stat (e.g. tiles-moved ratio) from those same fields. Playback speed/frame-holding is a
directorial choice (to fit target clip lengths); no game event was invented, reordered,
or altered.

## 1. evolution-cuts-{16x9,9x16}.mp4

Three hard cuts (1-frame white flash between each), all sourced from
`data-run7-science300/replays_index.json` / `data-run7-science300/replays/`.

| Cut | Replay file | Gen | Result | Notes |
|---|---|---|---|---|
| EARLY | `gen4-1ctivxb-vs-baseline-rusher-seed1525643133.json` | 4 | b1 (featured) loses, `kill`, finalHp 0-1 | 253 ticks; featured bot moved 245/253 ticks (near-constant motion) and still died — reads as aimless wandering rather than a plan. Only fired 2 shots the whole match. |
| MID | `gen61-ty4wlq-vs-gen44-ojtlyy-seed2617703009.json` | 61 | `mutual_kill`, finalHp 0-0 | 138 ticks; both bots moved (128 vs 127 tiles) and fired (9 vs 9 shots) at comparable rates — an evenly matched tactical exchange that ends in a double kill. |
| LATE | `gen218-1tu1w4y-vs-gen158-1703zck-seed2979999573.json` | 218 | b1 (featured) wins, `kill`, finalHp 1-0 | 278 ticks; featured bot moved only 15/278 ticks (camped near spawn) while the opponent covered 270 tiles searching for it, then took the kill shot standing still — textbook ambush/camp. |

Duration: 18.5s for both aspect ratios (early ~5.9s + mid ~6.2s + late ~6.4s, each
including a short held final frame with the burned-in outcome line, plus 2 one-frame
white-flash cuts). Frame sampling: early/late use every 2nd tick (stride 2) to compress
253/278-tick matches into the ~5-6s target; mid plays every real tick (stride 1, 138
ticks fits directly). No ticks were skipped from the middle of a match — striding is
uniform across the full match, so the shown motion is the real trajectory at every other
sample point, not a cherry-picked slice.

Burned-in text per cut: big amber "GEN N" (top-left), white "EARLY/MID/LATE GENERATION"
phase label, live HP pip rows for FEATURED (amber) and OPPONENT (dim gray-blue), and on
the held final frame a one-line factual outcome summary computed from the replay's
`result` object (e.g. "WON · 15/278 TICKS MOVED (CAMPED)").

## 2. death-commandment-{16x9,9x16}.mp4

Replay: `data-run7-feedback300/replays/gen49-n37chu-vs-baseline-camper-seed1176632715.json`
— gen 49 (inside the requested gen 33-64 window), featured child (b1) vs
`baseline-camper`. Result: b1 loses 0-3 (`kill`, 22 ticks), **never fires a shot**
(`shotsFired.b1: 0`) and only moves 11 of 22 ticks — the stillest, cleanest loss found in
that gen window. It stands mostly still while the camper picks it off with all 3 of its
hits.

Law text and metadata come straight from `data-run7-feedback300/lessons.json`'s first
entry (`signature: "Cannot read properties of undefined (reading 'some')"`,
`born_gen: 33`, `retired_gen: 64`, `postCrashes: 5`):
- Law text reproduced verbatim as given: "Always guard property accesses with checks or
  defaults (e.g., const s = state||{}; s.some) so you never read a property from an
  undefined value."
- Tag: "LAW — ADOPTED GEN 33" (born_gen 33, real).
- Closing stamp: "RETIRED — GEN 64" (retired_gen 64, real).
- Footer: "failed its family 5x — votes: 0 humans" — the "5x" matches the real
  `postCrashes: 5` field in `lessons.json`. The "votes: 0 humans" clause has no
  corresponding field anywhere in the run data (there is no voting/human-review
  mechanism in this codebase) — it is reproduced only because it was given verbatim as
  fixed overlay text to render, not derived from or claimed to be a real logged metric.
  Flagging this explicitly since the brief required "no liberties with the data."

Main scene: real 22-tick replay, each tick held for 4 output frames at 12fps (~7.3s) plus
15 held frames (~1.25s) on the final death tick, HP pips draining live from 3 to 0 as the
camper's shots land — no ticks invented or reordered, just slowed down for readability.
Cuts (1-frame white flash) to a 2.5s closing card. Total duration: 10.83s for both aspect
ratios.

## Files

| File | Duration | Resolution |
|---|---|---|
| `evolution-cuts-16x9.mp4` | 18.50s | 1920x1080 |
| `evolution-cuts-9x16.mp4` | 18.50s | 1080x1920 |
| `death-commandment-16x9.mp4` | 10.83s | 1920x1080 |
| `death-commandment-9x16.mp4` | 10.83s | 1080x1920 |

All four verified with `ffprobe` (duration) and by extracting and eyeballing PNG frames
at multiple timestamps (opening frame, mid-cut, cut boundary, final outcome frame,
closing card).

## Liberties taken

None with the underlying data. The only creative choices were: which real replays to
select per the brief's criteria (documented above), tick sampling stride/frame-hold rate
to hit target clip durations, and visual styling (colors, HUD layout, wording of the
computed outcome lines). All gen numbers, HP values, win/loss outcomes, tiles-moved
counts, shots-fired counts, and the law text/gen-33/gen-64/postCrashes-5 figures are read
directly from the replay JSON / `lessons.json` files in the repo.
