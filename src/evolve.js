// Main evolutionary loop.
//
// Each generation: pick a parent uniformly from filled archive cells (NOT
// best-first - that's the point of MAP-Elites), plus a distant "inspiration"
// bot; mutate/recombine via Claude Haiku (or the free mock mutator in --dry
// mode); evaluate the child against 3 hand-written baselines + 3 sampled
// archive elites at N seeds each; insert into the archive if it beats its
// cell's incumbent; occasionally (25% of successful inserts) extract a
// reusable helper into the shared library. Everything persists to SQLite so
// a run is resumable.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";

import { Archive } from "./archive.js";
import { Library } from "./library.js";
import { playMatch } from "./matches.js";
import { mulberry32, seedFromString } from "./rng.js";
import { DEFAULT_RATING, updateElo, scoreFromWinner } from "./elo.js";
import { BASELINES, TRIVIAL, DUMMY_RANDOM } from "./baselines.js";
import { llmMutate, llmExtractTool, llmColdBot, llmDistillLesson, mockMutate, SPEND } from "./llm.js";

// --- lessons library (Run 5): inherited warnings, learned mid-run ----------
// Stored as <dataDir>/lessons.json so it resumes with the run. A lesson is
// distilled (one LLM call) the second time the same normalized error kills a
// child; from then on it rides in EVERY mutation prompt. Capped at 8.
const MAX_LESSONS = 8;

function loadLessons(dataDir) {
  const p = path.join(dataDir, "lessons.json");
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  return { list: [], errorCounts: {}, rejected: {}, trials: [] };
}

function saveLessons(state, dataDir) {
  fs.writeFileSync(path.join(dataDir, "lessons.json"), JSON.stringify(state, null, 2));
}

function normalizeError(msg) {
  return String(msg).replace(/tick \d+:\s*/g, "").slice(0, 120);
}

// Run 6 ("living playbooks", Godfrey's Karpathy-vault method): a lesson is no
// longer scripture. Pipeline: raw observations accumulate -> a candidate only
// forms at a real pattern threshold -> the candidate is A/B TRIALED against
// reality before canonization -> canonized lessons carry evidence counters and
// are RETIRED if their crash family keeps growing under their watch.
const LESSON_THRESHOLD = parseInt(process.env.LESSON_THRESHOLD || "5", 10);
// Run 8: the trial itself went on trial. At TRIAL_ARM_SIZE=4 the accept rule
// (withCrashes < withoutCrashes) canonizes a ZERO-effect lesson ~36% of the
// time, rejects ~64% of candidates regardless of merit (ties reject), and the
// strongest result n=4 can physically produce is only p=0.029 - so every
// canonization and rejection in Runs 5-7 sits at Fisher p = 1.0. A belief that
// cannot be distinguished from a coin flip is not evidence, so the arms were
// widened and a real significance gate was added.
const TRIAL_ARM_SIZE = parseInt(process.env.TRIAL_ARM_SIZE || "20", 10);
const TRIAL_ALPHA = parseFloat(process.env.TRIAL_ALPHA || "0.05");
const RETIREMENT_STRIKES = 5; // family crashes under an active lesson -> trial by fire (retire)

// One-sided Fisher exact test on the 2x2 trial table, testing the only
// direction we would ever act on: does the lesson REDUCE crashes?
//
//              crashed      survived
//   with          a           n - a
//   without       b           n - b
//
// Under the null the crash count in the "with" arm is hypergeometric, so
// p = P(A <= a) summed over the tail. Pure integer math, no dependency, and
// deterministic - the same trial always yields the same p.
function fisherOneSidedP(a, b, n) {
  const N = 2 * n;
  const k = a + b; // total crashes across both arms
  const logFact = (m) => {
    let t = 0;
    for (let i = 2; i <= m; i++) t += Math.log(i);
    return t;
  };
  const logC = (m, r) => (r < 0 || r > m ? -Infinity : logFact(m) - logFact(r) - logFact(m - r));
  const denom = logC(N, n);
  let p = 0;
  for (let i = 0; i <= a; i++) {
    const term = logC(k, i) + logC(N - k, n - i) - denom;
    if (Number.isFinite(term)) p += Math.exp(term);
  }
  return Math.min(1, p);
}

function activeLessonTexts(lessonsState) {
  return lessonsState.list.filter((l) => l.status === "active").map((l) => l.text);
}

async function maybeLearnLesson({ lessonsState, crash, sourceHead, engine, anthropicClient, dataDir, log, gen, parentSource, inspirationSource, libEntries, trialLib = {} }) {
  const sig = normalizeError(crash);
  let calls = 0;
  lessonsState.errorCounts[sig] = (lessonsState.errorCounts[sig] || 0) + 1;
  const count = lessonsState.errorCounts[sig];

  // Revision: a crash landing in an ACTIVE lesson's family is evidence against
  // that lesson - it was supposed to prevent exactly this. Enough strikes and
  // the commandment is demoted, not defended.
  const guardian = lessonsState.list.find((l) => l.status === "active" && l.signature === sig);
  if (guardian) {
    guardian.postCrashes = (guardian.postCrashes || 0) + 1;
    if (guardian.postCrashes >= RETIREMENT_STRIKES) {
      guardian.status = "retired";
      guardian.retired_gen = gen;
      log(`  [gen ${gen}] LESSON RETIRED (failed its family ${guardian.postCrashes}x): "${guardian.text}"`);
    }
    saveLessons({ list: lessonsState.list, errorCounts: lessonsState.errorCounts, rejected: lessonsState.rejected || {}, trials: lessonsState.trials || [] }, dataDir);
    return calls;
  }

  const rejected = lessonsState.rejected || (lessonsState.rejected = {});
  const pending = lessonsState.pending || (lessonsState.pending = new Set());
  const alreadyTracked = lessonsState.list.some((l) => l.signature === sig && l.status !== "retired");
  const rejectedRecently = rejected[sig] !== undefined && count < rejected[sig] + LESSON_THRESHOLD;
  const activeCount = lessonsState.list.filter((l) => l.status === "active").length;

  if (count < LESSON_THRESHOLD || alreadyTracked || rejectedRecently || pending.has(sig) || activeCount >= MAX_LESSONS) {
    saveLessons({ list: lessonsState.list, errorCounts: lessonsState.errorCounts, rejected, trials: lessonsState.trials || [] }, dataDir);
    return calls;
  }

  pending.add(sig);
  try {
    // 1. Distill the candidate.
    const { lesson } = await llmDistillLesson({ errorMessage: sig, sourceHead, client: anthropicClient, engine });
    calls += 1;
    log(`  [gen ${gen}] LESSON CANDIDATE (pattern seen ${count}x): "${lesson}" - running A/B trial`);

    // 2. Trial: TRIAL_ARM_SIZE children with the candidate vs without, same
    //    parents, judged only on smoke-test survival. The belief must beat
    //    reality's control group before it may be inherited.
    const baseLessons = activeLessonTexts(lessonsState);
    let withCrashes = 0;
    let withoutCrashes = 0;
    for (let i = 0; i < TRIAL_ARM_SIZE * 2; i++) {
      const withCandidate = i % 2 === 0;
      const child = await llmMutate({
        parentSource,
        inspirationSource,
        libEntries,
        weird: false,
        client: anthropicClient,
        engine,
        lessons: withCandidate ? [...baseLessons, lesson] : baseLessons,
      });
      calls += 1;
      // Trial children get the SAME library a real child of this generation
      // would - an empty lib here made every tool-using trial child crash and
      // rigged late-run trials toward rejection (bug found in Run 7 arm B).
      const smoke = playMatch({ sourceA: child.source, sourceB: DUMMY_RANDOM.source, libA: trialLib, libB: {}, seed: seedFromString(`trial-${sig}-${i}`) });
      if (smoke.forfeitA) withCandidate ? withCrashes++ : withoutCrashes++;
    }

    // 3. Canonize only if the lesson beat its control BY MORE THAN CHANCE.
    //    Direction alone is not evidence - it has to clear TRIAL_ALPHA too.
    const pValue = fisherOneSidedP(withCrashes, withoutCrashes, TRIAL_ARM_SIZE);
    const trialRecord = `${withCrashes}/${TRIAL_ARM_SIZE} with vs ${withoutCrashes}/${TRIAL_ARM_SIZE} without, p=${pValue.toFixed(4)}`;
    // Every trial is persisted, accepted or not. A single trial at this arm size
    // cannot resolve an effect this small, so the pooled record across many runs
    // IS the experiment - and pooling is impossible if rejections only survive as
    // a line of stdout. Rejected numbers are data, not exhaust.
    (lessonsState.trials ||= []).push({
      gen,
      signature: sig,
      text: lesson,
      armSize: TRIAL_ARM_SIZE,
      withCrashes,
      withoutCrashes,
      p: Number(pValue.toFixed(6)),
      canonized: withCrashes < withoutCrashes && pValue <= TRIAL_ALPHA,
    });
    if (withCrashes < withoutCrashes && pValue <= TRIAL_ALPHA) {
      lessonsState.list.push({ signature: sig, text: lesson, born_gen: gen, status: "active", postCrashes: 0, trial: trialRecord, p: pValue });
      log(`  [gen ${gen}] LESSON CANONIZED (trial: ${trialRecord}): "${lesson}"`);
    } else {
      rejected[sig] = count;
      const why = withCrashes < withoutCrashes ? `helped but not significantly (p=${pValue.toFixed(4)} > ${TRIAL_ALPHA})` : "did not beat its control";
      log(`  [gen ${gen}] LESSON REJECTED by trial (${trialRecord}) - ${why}: "${lesson}"`);
    }
    saveLessons({ list: lessonsState.list, errorCounts: lessonsState.errorCounts, rejected, trials: lessonsState.trials || [] }, dataDir);
    return calls;
  } finally {
    pending.delete(sig);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(ROOT, "data");
export const REPLAY_DIR = path.join(ROOT, "replays");

// Resolve the {dataDir, replayDir} pair for a given --run-dir value.
//
// The default run dir ("data", or omitted) keeps the exact legacy layout -
// data/*.db + data/run_state.json + data/metrics.jsonl live in data/, but
// replays live in the top-level replays/ directory (NOT data/replays) - so
// that an unmodified `evolve`/`report` call touches exactly the same files
// it always has and the current archive stays resumable.
//
// Any other --run-dir value gets a fully self-contained layout: everything,
// including replays, nested under <root>/<runDir>/ - so an ablation run
// (e.g. --run-dir data-ablation) never touches the default archive.
export function resolveDirs(runDir) {
  if (!runDir || runDir === "data") {
    return { dataDir: DATA_DIR, replayDir: REPLAY_DIR };
  }
  const base = path.isAbsolute(runDir) ? runDir : path.join(ROOT, runDir);
  return { dataDir: base, replayDir: path.join(base, "replays") };
}

export const CONFIG = {
  seedsPerOpponent: 4, // "4 seeds each"
  numArchiveElites: 3, // "3 sampled archive elites"
  concurrency: 4, // parallel evals default
  extractProbability: 0.25,
  weirdProbability: 0.2,
  numMaps: 3, // spread each generation's evaluation matches across N wall layouts
};

const execFileAsync = promisify(execFile);

// --- mutation-engine selection ---------------------------------------------
//
// "api"  - Anthropic SDK, requires ANTHROPIC_API_KEY.
// "cli"  - shells out to the Claude Code CLI (`claude -p ... --model ...`),
//          running off the user's subscription login, no API key needed.
// "mock" - free deterministic mock mutator (forced by --dry regardless of
//          engine detection/selection).
async function cliBinaryAvailable() {
  try {
    await execFileAsync("claude", ["--version"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function resolveEngine(requested) {
  if (requested === "api" || requested === "cli" || requested === "groq" || requested === "mock") return requested;
  if (requested) {
    throw new Error(`Unknown --engine "${requested}" (expected api|cli|groq|mock)`);
  }
  // Auto-detect. Groq before cli: it's free and doesn't burn Claude-plan credits.
  if (process.env.ANTHROPIC_API_KEY) return "api";
  if (process.env.GROQ_API_KEY) return "groq";
  if (await cliBinaryAvailable()) return "cli";
  throw new Error(
    "No mutation engine available: set ANTHROPIC_API_KEY (engine api), set " +
      "GROQ_API_KEY (engine groq, free models), or install + log in the Claude " +
      "Code CLI (engine cli). Or pass --dry to run the free mock mutator loop."
  );
}

function ensureDirs(dataDir, replayDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(replayDir, { recursive: true });
}

function loadRunState(seed, dataDir) {
  const p = path.join(dataDir, "run_state.json");
  if (fs.existsSync(p)) {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  }
  return { seed, nextGeneration: 1, apiCallsMade: 0, matchesRun: 0 };
}

function saveRunState(state, dataDir) {
  fs.writeFileSync(path.join(dataDir, "run_state.json"), JSON.stringify(state, null, 2));
}

function appendMetrics(record, dataDir) {
  fs.appendFileSync(path.join(dataDir, "metrics.jsonl"), JSON.stringify(record) + "\n");
}



// Run 8: spend disclosure. Written next to metrics.jsonl on every generation
// so an interrupted run still leaves an honest bill behind. Token counts come
// straight from the provider's usage field; cost is only filled in when real
// per-million rates are supplied via GROQ_PRICE_IN / GROQ_PRICE_OUT, so the
// file never reports a number that was invented here.
function saveSpend(dataDir, engine, model) {
  const priceIn = parseFloat(process.env.GROQ_PRICE_IN || "");
  const priceOut = parseFloat(process.env.GROQ_PRICE_OUT || "");
  const haveRates = Number.isFinite(priceIn) && Number.isFinite(priceOut);
  // Groq discounts CACHED input tokens by 50% and does not report the cached
  // fraction in the API response (no prompt_tokens_details) - it exists only in
  // the console dashboard. So a single cost number here would be a guess wearing
  // a decimal point. What is actually knowable is a bound: the upper figure
  // prices every input token as uncached, the lower prices every input token as
  // a cache hit. The truth is inside, and the run cannot say where.
  const outCost = (SPEND.completionTokens / 1e6) * priceOut;
  const inCostUncached = (SPEND.promptTokens / 1e6) * priceIn;
  const out = {
    engine,
    model,
    calls: SPEND.calls,
    promptTokens: SPEND.promptTokens,
    completionTokens: SPEND.completionTokens,
    totalTokens: SPEND.promptTokens + SPEND.completionTokens,
    byKind: SPEND.byKind,
    rates: haveRates ? { inPerMTok: priceIn, outPerMTok: priceOut, cachedInputDiscount: 0.5 } : null,
    costUpperBoundUSD: haveRates ? Number((inCostUncached + outCost).toFixed(4)) : null,
    costLowerBoundUSD: haveRates ? Number((inCostUncached * 0.5 + outCost).toFixed(4)) : null,
    note: haveRates
      ? "Range, not a point. Groq bills cached input tokens at a 50% discount and does not report the cached fraction per call, so the upper bound assumes zero cache hits and the lower bound assumes every input token was a hit. Tokens themselves are measured exactly."
      : "Tokens are measured; cost is null because no rates were supplied. Set GROQ_PRICE_IN and GROQ_PRICE_OUT (USD per million tokens, from your provider's current pricing page) to fill this in.",
  };
  fs.writeFileSync(path.join(dataDir, "spend.json"), JSON.stringify(out, null, 2));
  return out;
}

function appendReplayIndex(entry, dataDir) {
  const p = path.join(dataDir, "replays_index.json");
  let index = [];
  if (fs.existsSync(p)) index = JSON.parse(fs.readFileSync(p, "utf8"));
  index.push(entry);
  fs.writeFileSync(p, JSON.stringify(index, null, 2));
}

function mean(arr) {
  if (arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

// --- generation-0 seeding -----------------------------------------------

function seedGeneration0(archive, rng) {
  if (archive.filledCells().length > 0) return; // already seeded (resumed run)
  const seeds = [...Object.values(BASELINES), ...Object.values(TRIVIAL)];
  for (const bot of seeds) {
    const shots = [];
    const moves = [];
    for (let s = 0; s < 3; s++) {
      const seed = seedFromString(`gen0-${bot.id}-vs-dummy-${s}`);
      const res = playMatch({
        sourceA: bot.source,
        sourceB: DUMMY_RANDOM.source,
        libA: {},
        libB: {},
        seed,
      });
      shots.push(res.stats.b1.shotsFired);
      moves.push(res.stats.b1.tilesMoved);
    }
    archive.tryInsert({
      id: bot.id,
      source: bot.source,
      generation: 0,
      parentIds: [],
      elo: DEFAULT_RATING,
      shotsFired: mean(shots),
      tilesMoved: mean(moves),
      isBaseline: true,
    });
  }
}

// --- one generation's mutate + evaluate + (maybe) insert -----------------

// Counts back-to-back LLM mutation failures across generations (module-level
// so concurrent generations share it); reset on any success.
let consecutiveLlmFailures = 0;
// Consecutive children that failed the viability smoke-check even after an
// error-feedback retry (Run 3's "complexity death spiral" detector).
let consecutiveCorpses = 0;

async function runGeneration({ gen, archive, library, dry, engine, rng, anthropicClient, mapSeeds, log, noLibrary, noEvolution, dataDir, replayDir, lessonsState }) {
  let smokeCrashes = 0;
  const lessonTexts = () => (lessonsState ? activeLessonTexts(lessonsState) : []);
  // --no-evolution control arm: no parent, no inspiration, no library - each
  // generation is a cold Haiku sample. Keep the rng draws for parent selection
  // anyway so the stream stays aligned with the evolutionary arms.
  const parentCell = archive.sampleUniformFilledCell(rng);
  const parent = parentCell.bot;
  const inspirationCell = archive.sampleDistantCell(parentCell.agg_bin, parentCell.mob_bin, rng) || parentCell;
  const inspiration = inspirationCell.bot;

  const weird = rng() < CONFIG.weirdProbability;
  // --no-library ablation: mutation prompts are told the library is empty,
  // regardless of what (if anything - it should stay empty all run) the
  // library DB actually holds.
  const libEntries = noLibrary ? [] : library.getToolNamesAndDescriptions(gen);

  let childSource;
  let apiCalls = 0;
  if (dry) {
    childSource = mockMutate({
      parentSource: parent.source,
      inspirationSource: inspiration.source,
      rng,
      weird,
    });
  } else {
    try {
      const result = noEvolution
        ? await llmColdBot({ gen, client: anthropicClient, engine })
        : await llmMutate({
            parentSource: parent.source,
            inspirationSource: inspiration.source,
            libEntries,
            weird,
            client: anthropicClient,
            engine,
            lessons: lessonTexts(),
          });
      childSource = result.source;
      apiCalls = 1;
      consecutiveLlmFailures = 0;

      // Viability smoke-check (Run 4's fix for the complexity death spiral):
      // one quick match vs the dummy. A child that forfeits (its act() throws /
      // times out until 3 strikes) is a corpse - retry ONCE with the actual
      // crash message fed back into the prompt. Godfrey's information-pressure
      // idea, applied where Run 3 proved it was needed.
      if (!noEvolution) {
        const smokeLib = noLibrary ? {} : library.getLibraryFunctions(gen);
        const smoke = playMatch({ sourceA: childSource, sourceB: DUMMY_RANDOM.source, libA: smokeLib, libB: {}, seed: seedFromString(`smoke-${gen}`) });
        if (smoke.forfeitA) {
          smokeCrashes += 1;
          const crash = (smoke.crashLogA && smoke.crashLogA[0]) || "unknown runtime error";
          log(`  [gen ${gen}] child crashed in smoke test ("${String(crash).slice(0, 100)}") - retrying with error feedback`);
          if (lessonsState) {
            apiCalls += await maybeLearnLesson({ lessonsState, crash, sourceHead: childSource.slice(0, 400), engine, anthropicClient, dataDir, log, gen, parentSource: parent.source, inspirationSource: inspiration.source, libEntries, trialLib: smokeLib });
          }
          const retry = await llmMutate({
            parentSource: parent.source,
            inspirationSource: inspiration.source,
            libEntries,
            weird,
            client: anthropicClient,
            engine,
            feedback: `Your previous child for this exact task CRASHED at runtime with: "${String(crash).slice(0, 200)}".`,
            lessons: lessonTexts(),
          });
          apiCalls += 1;
          const retrySmoke = playMatch({ sourceA: retry.source, sourceB: DUMMY_RANDOM.source, libA: smokeLib, libB: {}, seed: seedFromString(`smoke-${gen}-r`) });
          if (!retrySmoke.forfeitA) {
            childSource = retry.source;
            consecutiveCorpses = 0;
          } else {
            smokeCrashes += 1;
            consecutiveCorpses += 1;
            const retryCrash = (retrySmoke.crashLogA && retrySmoke.crashLogA[0]) || "unknown runtime error";
            if (lessonsState) {
              apiCalls += await maybeLearnLesson({ lessonsState, crash: retryCrash, sourceHead: retry.source.slice(0, 400), engine, anthropicClient, dataDir, log, gen, parentSource: parent.source, inspirationSource: inspiration.source, libEntries, trialLib: smokeLib });
            }
            log(`  [gen ${gen}] retry also crashed - proceeding with corpse (${consecutiveCorpses} consecutive; source head: ${JSON.stringify(retry.source.slice(0, 80))})`);
            if (consecutiveCorpses >= 5) {
              log(`  [gen ${gen}] WARNING: ${consecutiveCorpses} consecutive invalid children - the mutator is in a death spiral; consider stopping and inspecting.`);
            }
            childSource = retry.source;
          }
        } else {
          consecutiveCorpses = 0;
        }
      }
    } catch (err) {
      // A real-engine run must never silently degrade into a mock run: three
      // consecutive LLM failures aborts loudly so the user knows the engine is
      // broken, instead of burning generations on free mock mutations.
      consecutiveLlmFailures += 1;
      log(`  [gen ${gen}] mutate call failed (${err.message}); falling back to mock for this generation (${consecutiveLlmFailures}/3 consecutive failures)`);
      if (consecutiveLlmFailures >= 3) {
        throw new Error(
          `Aborting: ${consecutiveLlmFailures} consecutive LLM mutation failures on engine "${engine}". ` +
            `Last error: ${err.message} - fix the engine (login/key), then re-run; the loop resumes where it left off.`
        );
      }
      childSource = mockMutate({
        parentSource: parent.source,
        inspirationSource: inspiration.source,
        rng,
        weird,
      });
    }
  }

  const childId = `gen${gen}-${seedFromString(childSource).toString(36)}`;
  // --no-library: the ratchet mechanic is fully disabled, so every bot
  // executes with an empty lib object regardless of what's in the DB.
  const childLib = noLibrary ? {} : library.getLibraryFunctions(gen);

  // --- evaluation: 3 baselines + 3 sampled archive elites, N seeds each ---
  const baselineOpponents = Object.values(BASELINES).map((b) => ({
    id: b.id,
    source: b.source,
    generationBorn: 0,
    elo: DEFAULT_RATING,
  }));
  const archiveElites = archive
    .sampleRandomElites(CONFIG.numArchiveElites, rng, childId)
    .map((b) => ({ id: b.id, source: b.source, generationBorn: b.generation, elo: b.elo }));
  const opponents = [...baselineOpponents, ...archiveElites];

  let childRating = DEFAULT_RATING;
  const shotsFiredSamples = [];
  const tilesMovedSamples = [];
  let wins = 0;
  let losses = 0;
  let draws = 0;
  let matchesRun = 0;
  let bestReplay = null;
  let bestReplayScore = -1;

  for (const opp of opponents) {
    const oppLib = noLibrary ? {} : library.getLibraryFunctions(opp.generationBorn);
    for (let s = 0; s < CONFIG.seedsPerOpponent; s++) {
      const seed = seedFromString(`${childId}-vs-${opp.id}-s${s}`);
      const mapId = s % mapSeeds.length;
      const mapSeed = mapSeeds[mapId];
      const res = playMatch({
        sourceA: childSource,
        sourceB: opp.source,
        libA: childLib,
        libB: oppLib,
        seed,
        mapSeed,
        mapId,
      });
      matchesRun++;
      shotsFiredSamples.push(res.stats.b1.shotsFired);
      tilesMovedSamples.push(res.stats.b1.tilesMoved);
      library.recordUsage(res.libUsageA);
      library.recordUsage(res.libUsageB);

      const scoreA = scoreFromWinner(res.winner, true);
      if (scoreA === 1) wins++;
      else if (scoreA === 0) losses++;
      else draws++;
      childRating = updateElo(childRating, opp.elo, scoreA);

      // "interesting" = close margin or high total damage
      const finalHpA = res.replay.result.finalHp.b1;
      const finalHpB = res.replay.result.finalHp.b2;
      const margin = Math.abs(finalHpA - finalHpB);
      const totalDamage = 3 - finalHpA + (3 - finalHpB);
      const interestScore = totalDamage * 2 - margin; // close + high-damage ranks highest
      if (interestScore > bestReplayScore) {
        bestReplayScore = interestScore;
        bestReplay = { ...res.replay, opponentId: opp.id, seed, childId };
      }
    }
  }

  const avgShots = mean(shotsFiredSamples);
  const avgMoves = mean(tilesMovedSamples);

  const insertResult = archive.tryInsert({
    id: childId,
    source: childSource,
    generation: gen,
    parentIds: noEvolution ? [] : [parent.id, inspiration.id],
    elo: childRating,
    shotsFired: avgShots,
    tilesMoved: avgMoves,
  });

  // Save the most "interesting" replay from this generation's evaluation.
  let replayFile = null;
  if (bestReplay) {
    replayFile = `${childId}-vs-${bestReplay.opponentId}-seed${bestReplay.seed}.json`;
    fs.writeFileSync(path.join(replayDir, replayFile), JSON.stringify(bestReplay, null, 2));
    appendReplayIndex(
      {
        file: replayFile,
        gen,
        childId,
        opponentId: bestReplay.opponentId,
        interestScore: bestReplayScore,
        winner: bestReplay.result.winner,
        finalHp: bestReplay.result.finalHp,
        ticks: bestReplay.result.ticksElapsed,
      },
      dataDir
    );
  }

  // --no-library: the ratchet mechanic (extracting a winning bot's logic
  // into the shared library) is fully disabled - no llmExtractTool calls,
  // ever, and the library DB stays empty for the whole run. The rng() draw
  // still happens either way so the rng stream (and everything drawn after
  // it) stays aligned generation-for-generation with a --no-library=false
  // run seeded identically, for a cleaner ablation comparison.
  let extracted = null;
  const wouldExtract = insertResult.inserted && rng() < CONFIG.extractProbability;
  if (wouldExtract && !noLibrary) {
    let tool;
    if (dry) {
      const pool = [
        {
          name: "manhattanDist",
          description: "Manhattan distance between two {x,y} points.",
          source: "function manhattanDist(a, b) { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); }",
        },
        {
          name: "dirTowards",
          description: "Returns the cardinal direction ('N'|'S'|'E'|'W') to step from `from` toward `to`.",
          source:
            "function dirTowards(from, to) { var dx = to.x - from.x, dy = to.y - from.y; if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'E' : 'W'; return dy >= 0 ? 'S' : 'N'; }",
        },
        {
          name: "isAligned",
          description: "Returns the fire direction if `a` and `b` share a row or column, else null.",
          source:
            "function isAligned(a, b) { if (a.x === b.x && a.y !== b.y) return a.y < b.y ? 'S' : 'N'; if (a.y === b.y && a.x !== b.x) return a.x < b.x ? 'E' : 'W'; return null; }",
        },
      ];
      tool = pool[Math.floor(rng() * pool.length)];
    } else {
      try {
        const res = await llmExtractTool({ winningSource: childSource, libEntries, client: anthropicClient, engine });
        apiCalls++;
        if (res.name) tool = res;
      } catch (err) {
        log(`  [gen ${gen}] Haiku extract call failed (${err.message}); skipping this generation's extraction`);
      }
    }
    if (tool && tool.name && tool.source && !library.isDuplicateDescription(tool.description)) {
      let name = tool.name;
      const existingNames = new Set(library.listAll().map((t) => t.name));
      let suffix = 2;
      while (existingNames.has(name)) {
        name = `${tool.name}${suffix++}`;
      }
      library.addTool({
        name,
        source: tool.source.replace(new RegExp(`\\b${tool.name}\\b`, "g"), name),
        description: tool.description,
        authorBotId: childId,
        generationBorn: gen + 1,
      });
      extracted = name;
    }
  }

  return {
    gen,
    childId,
    parentId: parent.id,
    inspirationId: inspiration.id,
    weird,
    inserted: insertResult.inserted,
    cell: insertResult.cell,
    replaced: insertResult.replaced,
    childRating,
    wins,
    losses,
    draws,
    matchesRun,
    apiCalls,
    extracted,
    replayFile,
    smokeCrashes,
  };
}

// --- resumable async-pool driver -----------------------------------------

export async function evolve({
  generations = 50,
  dry = false,
  concurrency = CONFIG.concurrency,
  seed = "ratchet-lab",
  verbose = true,
  engine: requestedEngine,
  maps = CONFIG.numMaps,
  runDir,
  noLibrary = false,
  noEvolution = false,
  noLessons = false,
} = {}) {
  // The pure-sampling control arm has no inheritance by definition.
  if (noEvolution) noLibrary = true;
  const { dataDir, replayDir } = resolveDirs(runDir);
  ensureDirs(dataDir, replayDir);
  const log = verbose ? (...a) => console.log(...a) : () => {};

  // --dry always forces the free mock mutator, regardless of --engine/
  // auto-detection.
  const engine = dry ? "mock" : await resolveEngine(requestedEngine);

  const archive = new Archive(path.join(dataDir, "archive.db"));
  const library = new Library(path.join(dataDir, "library.db"));
  const state = loadRunState(seed, dataDir);
  const rng = mulberry32(seedFromString(`${state.seed}-gen${state.nextGeneration}`));

  seedGeneration0(archive, rng);

  const anthropicClient = engine === "api" ? new Anthropic() : null;

  // N deterministic wall-layout seeds, shared by every generation's
  // evaluation matches so bots can't overfit to a single map.
  const numMaps = Math.max(1, maps);
  const mapSeeds = Array.from({ length: numMaps }, (_, i) => seedFromString(`${state.seed}-map${i}`));

  const startGen = state.nextGeneration;
  const endGen = startGen + generations - 1;
  log(
    `ratchet-lab evolve: generations ${startGen}-${endGen} (engine=${engine}), concurrency=${concurrency}, maps=${numMaps}` +
      `, runDir=${dataDir}${noEvolution ? ", --no-evolution (cold sampling control - no parents, no library)" : noLibrary ? ", --no-library (ratchet mechanic disabled)" : ""}`
  );

  const lessonsState = noLessons ? null : loadLessons(dataDir);
  let smokeCrashesTotal = 0;
  let apiCallsMade = state.apiCallsMade;
  let matchesRun = state.matchesRun;

  let cursor = startGen;
  async function worker() {
    while (cursor <= endGen) {
      const gen = cursor++;
      const genRng = mulberry32(seedFromString(`${state.seed}-gen${gen}`));
      const result = await runGeneration({
        gen,
        archive,
        library,
        dry,
        engine,
        rng: genRng,
        anthropicClient,
        mapSeeds,
        log,
        noLibrary,
        noEvolution,
        dataDir,
        replayDir,
        lessonsState,
      });
      apiCallsMade += result.apiCalls;
      matchesRun += result.matchesRun;
      smokeCrashesTotal += result.smokeCrashes || 0;

      const record = {
        gen: result.gen,
        coverage: archive.coverage(),
        bestElo: archive.bestElo(),
        meanElo: archive.meanElo(),
        libSize: library.totalSize(),
        apiCallsCumulative: apiCallsMade,
        matchesRunCumulative: matchesRun,
        inserted: result.inserted,
        weird: result.weird,
        extracted: result.extracted,
        childId: result.childId,
        childRating: result.childRating,
        record: `${result.wins}-${result.losses}-${result.draws}`,
        lessons: lessonsState ? lessonsState.list.filter((l) => l.status === "active").length : 0,
        smokeCrashes: result.smokeCrashes || 0,
      };
      appendMetrics(record, dataDir);
      saveSpend(dataDir, engine, engine === "groq" ? process.env.GROQ_MODEL || "openai/gpt-oss-120b" : engine);

      log(
        `gen ${result.gen}: archive ${(record.coverage * 100).toFixed(1)}% | bestElo ${record.bestElo?.toFixed(0)} | ` +
          `meanElo ${record.meanElo?.toFixed(0)} | lib ${record.libSize} | child ${result.wins}W-${result.losses}L-${result.draws}D ` +
          `${result.inserted ? `-> INSERTED cell[${result.cell.aggBin},${result.cell.mobBin}]${result.weird ? " (weird)" : ""}` : "-> not inserted"}` +
          `${result.extracted ? ` | extracted tool "${result.extracted}"` : ""}` +
          `${lessonsState && activeLessonTexts(lessonsState).length ? ` | lessons ${activeLessonTexts(lessonsState).length}` : ""} | apiCalls(cum) ${apiCallsMade}`
      );

      saveRunState({ seed: state.seed, nextGeneration: gen + 1, apiCallsMade, matchesRun }, dataDir);
    }
  }

  const workers = Array.from({ length: Math.max(1, concurrency) }, () => worker());
  await Promise.all(workers);

  const summary = {
    generationsRun: endGen - startGen + 1,
    coverage: archive.coverage(),
    bestElo: archive.bestElo(),
    meanElo: archive.meanElo(),
    libSize: library.totalSize(),
    lessonsLedger: lessonsState ? lessonsState.list.map((l) => ({ text: l.text, status: l.status, trial: l.trial, postCrashes: l.postCrashes })) : "disabled (--no-lessons)",
    smokeCrashesThisSession: smokeCrashesTotal,
    apiCallsMade,
    matchesRun,
    spend: saveSpend(dataDir, engine, engine === "groq" ? process.env.GROQ_MODEL || "openai/gpt-oss-120b" : engine),
  };

  archive.close();
  library.close();
  return summary;
}
