#!/usr/bin/env node
// Pooled fixed-effect test across every persisted lesson trial.
// Usage: node scripts/pool-trials.mjs <run-dir> [run-dir...]
// A single trial at n=20 cannot resolve a ~5pt effect; the pooled record can.
import fs from "node:fs";
import path from "node:path";

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error("usage: node scripts/pool-trials.mjs <run-dir> [run-dir...]"); process.exit(1); }

const logFact = (m) => { let t = 0; for (let i = 2; i <= m; i++) t += Math.log(i); return t; };
const logC = (m, r) => (r < 0 || r > m ? -Infinity : logFact(m) - logFact(r) - logFact(m - r));
function fisherOneSidedP(a, b, n) {
  const N = 2 * n, k = a + b, denom = logC(N, n);
  let p = 0;
  for (let i = 0; i <= a; i++) { const t = logC(k, i) + logC(N - k, n - i) - denom; if (Number.isFinite(t)) p += Math.exp(t); }
  return Math.min(1, p);
}

let trials = [];
for (const d of dirs) {
  const f = path.join(d, "lessons.json");
  if (!fs.existsSync(f)) { console.error(`  (skip ${d}: no lessons.json)`); continue; }
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  const t = (j.trials || []).map((x) => ({ ...x, run: d }));
  if (!t.length) console.error(`  (skip ${d}: no persisted trials - run predates trial persistence)`);
  trials = trials.concat(t);
}
if (!trials.length) { console.error("no trials found"); process.exit(1); }

console.log(`${"run".padEnd(26)}${"gen".padStart(5)}${"with".padStart(8)}${"without".padStart(10)}${"p".padStart(9)}  direction`);
for (const t of trials) {
  const d = t.withCrashes < t.withoutCrashes ? "helped" : t.withCrashes === t.withoutCrashes ? "tie" : "hurt";
  console.log(`${t.run.padEnd(26)}${String(t.gen).padStart(5)}${(t.withCrashes + "/" + t.armSize).padStart(8)}${(t.withoutCrashes + "/" + t.armSize).padStart(10)}${t.p.toFixed(4).padStart(9)}  ${d}`);
}
const W = trials.reduce((s, t) => s + t.withCrashes, 0);
const WO = trials.reduce((s, t) => s + t.withoutCrashes, 0);
const N = trials.reduce((s, t) => s + t.armSize, 0);
const p = fisherOneSidedP(W, WO, N);
console.log(`\nPOOLED across ${trials.length} trials, ${N} children per arm`);
console.log(`  crash rate WITH lessons    ${(W / N * 100).toFixed(1)}%  (${W}/${N})`);
console.log(`  crash rate WITHOUT         ${(WO / N * 100).toFixed(1)}%  (${WO}/${N})`);
console.log(`  absolute reduction         ${((WO - W) / N * 100).toFixed(1)} points`);
console.log(`  one-sided Fisher exact p = ${p.toFixed(4)}  ->  ${p <= 0.05 ? "SIGNIFICANT at 0.05" : "not significant at 0.05"}`);
console.log(`  helped ${trials.filter(t=>t.withCrashes<t.withoutCrashes).length}, tied ${trials.filter(t=>t.withCrashes===t.withoutCrashes).length}, hurt ${trials.filter(t=>t.withCrashes>t.withoutCrashes).length}`);
console.log(`\nThis pools across DIFFERENT lessons: it tests whether lessons as a class`);
console.log(`reduce crashes, not whether any single lesson does. Declare that before the`);
console.log(`runs, not after reading this output.`);
