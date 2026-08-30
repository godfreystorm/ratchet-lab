#!/usr/bin/env bash
# Ratchet Lab Run 10 — the gpt-oss-20b replication, then its own pooled analysis.
# Pre-registration: Obsidian Vault/Projects/Ratchet Lab/Ratchet Lab Run 10 - Replication Pre-Registration.md
# NOTE: 20b data has its own baseline and is NEVER pooled with 120b. Different
# model, different crash profile. Mixing them would be a self-inflicted fourth
# instrument failure after the trial, the coverage metric and the cost meter.
# Safe to re-run: completed colonies are skipped, partial ones resume where they stopped.

set -u
cd "$(dirname "$0")/.." || exit 1
source ~/.config/secrets/claude.env 2>/dev/null

COLONIES=14
GENS=300
LOGDIR="run10-logs"
mkdir -p "$LOGDIR"
say() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOGDIR/run9.log"; }

# ---- preflight -------------------------------------------------------------
[ -n "${GROQ_API_KEY:-}" ] || { echo "GROQ_API_KEY not set — source ~/.config/secrets/claude.env"; exit 1; }
FREE_GB=$(df -g . | awk 'NR==2{print $4}')
say "preflight: key present, ${FREE_GB}GB free (need ~1GB for 14 colonies)"
[ "$FREE_GB" -lt 2 ] && { say "ABORT: under 2GB free"; exit 1; }
say "starting $COLONIES colonies x $GENS gens on openai/gpt-oss-20b, concurrency 4"

# ---- the colonies ----------------------------------------------------------
for i in $(seq 1 $COLONIES); do
  DIR="data-run10-20b$i"
  # Completion is measured from metrics.jsonl, NOT run_state.json: with async
  # concurrency the run_state checkpoint lags the highest finished generation,
  # so trusting it marks finished colonies as partial and re-runs them.
  MAXGEN=$(python3 -c "
import json
print(max(json.loads(l)['gen'] for l in open('$DIR/metrics.jsonl') if l.strip()))" 2>/dev/null || echo 0)
  if [ "$MAXGEN" -ge "$GENS" ]; then say "colony $i/$COLONIES already complete ($MAXGEN gens) — skipping"; continue; fi
  [ "$MAXGEN" -gt 0 ] && say "colony $i/$COLONIES resuming (had $MAXGEN gens)"

  for attempt in 1 2 3; do
    say "colony $i/$COLONIES attempt $attempt"
    GROQ_MODEL=openai/gpt-oss-20b GROQ_PRICE_IN=0.075 GROQ_PRICE_OUT=0.30 \
      node run.js evolve --run-dir "$DIR" --seed "ratchet-20b$i" \
      --engine groq --gens $GENS --concurrency 4 >> "$LOGDIR/pool$i.log" 2>&1 && break
    say "colony $i attempt $attempt FAILED (see $LOGDIR/pool$i.log) — waiting 3m then resuming"
    sleep 180
  done

  DONE=$(python3 -c "
import json
print(max(json.loads(l)['gen'] for l in open('$DIR/metrics.jsonl') if l.strip())+1)" 2>/dev/null || echo 0)
  COST=$(python3 -c "import json;d=json.load(open('$DIR/spend.json'));print('%.2f-%.2f USD'%(d['costLowerBoundUSD'],d['costUpperBoundUSD']))" 2>/dev/null || echo "?")
  TRIALS=$(python3 -c "import json;print(len(json.load(open('$DIR/lessons.json')).get('trials',[])))" 2>/dev/null || echo 0)
  say "colony $i/$COLONIES done — reached gen $((DONE-1)), $TRIALS trials, $COST"
done

# ---- registered primary analysis ------------------------------------------
say "all colonies finished — running the REGISTERED REPLICATION analysis (20b only, never pooled with 120b)"
{
  echo "=============================================================="
  echo " RUN 10 — REGISTERED REPLICATION (openai/gpt-oss-20b)"
  echo " one-sided Fisher exact, alpha 0.05, 20b data ONLY - never pooled with 120b"
  echo " pre-registered 2026-08-30 before any Run 10 data existed"
  echo "=============================================================="
  node scripts/pool-trials.mjs data-run10-20b{1..14}
} 2>&1 | tee "$LOGDIR/RUN10-RESULT.txt"

TOT=$(python3 -c "
import json,glob
lo=hi=0.0;c=0
for f in glob.glob('data-run10-20b*/spend.json'):
    d=json.load(open(f)); lo+=d['costLowerBoundUSD']; hi+=d['costUpperBoundUSD']; c+=d['calls']
print('%s calls, %.2f-%.2f USD'%(format(c,','),lo,hi))
" 2>/dev/null || echo "?")
say "TOTAL SPEND: $TOT"
say "result saved to $LOGDIR/RUN10-RESULT.txt"
say "DONE. Read $LOGDIR/RUN10-RESULT.txt first - the PRIMARY block is the registered result."
