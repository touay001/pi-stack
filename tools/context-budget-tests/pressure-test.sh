#!/usr/bin/env bash
# Live pressure test for the context-budget extension (Phase 1).
#
# Drives a real pi session on llama-swap / qwen2.5-coder (16K window, usable
# budget 15,564 tokens) through escalating utilization by appending filler
# blobs turn after turn:
#
#   turn 1: ~63%  NORMAL
#   turn 2: ~76%  NORMAL (borderline)
#   turn 3: ~90%  WARNING  → Layer 1 compresses turns outside the recent-4 window
#   turn 4: tools enabled → real tool result enters context
#   turn 5: CRITICAL → Layers 1–3 + compaction escape valve
#
# All turns reuse one session id so history accumulates. --no-tools on most
# turns stops the 3B model from escaping into tool calls.
set -u
OUT=/tmp/pi-pressure-test
rm -rf "$OUT" && mkdir -p "$OUT"
SID=$(python3 -c "import uuid; print(uuid.uuid4())")
echo "session: $SID" | tee -a "$OUT/all.log"

blob() {  # blob <seed> → ~1.7K tokens of neutral filler
  python3 -c "print(' '.join('filler%05d' % (i + $1) for i in range(450)))"
}

run_turn() {  # run_turn <n> <extra-flags>
  local n="$1"; shift
  local extra=("$@")
  echo "════ TURN $n ════" | tee -a "$OUT/all.log"
  pi -p --provider llama-swap --model qwen2.5-coder \
     --session-dir "$OUT" --session-id "$SID" \
     "${extra[@]}" \
     "This is filler data for a storage experiment. Reply with exactly the word RECEIVED and nothing else.

$(blob $((n * 10000)))" >> "$OUT/turn-$n.log" 2>&1
  echo "exit=$?" >> "$OUT/turn-$n.log"
  grep -aE "\[context-budget\]|compac|Error|error" "$OUT/turn-$n.log" | tee -a "$OUT/all.log" | head -20
  echo "" | tee -a "$OUT/all.log"
}

run_turn 1 --no-tools
run_turn 2 --no-tools
run_turn 3 --no-tools
run_turn 4 --no-tools
run_turn 5 --no-tools
run_turn 6 --no-tools
run_turn 7 --no-tools

echo "════ context-budget telemetry across all turns ════"
grep -ahE "\[context-budget\]" "$OUT"/turn-*.log
