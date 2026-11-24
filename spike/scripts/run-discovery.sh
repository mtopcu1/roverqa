#!/usr/bin/env bash
# One discovery run: fresh app, then Claude sessions (resumed in a loop) until the deadline. Logs stream-json per session.
set -uo pipefail
cd "$(dirname "$0")/.."
MINUTES="${1:-60}"
MODEL="${SPIKE_MODEL:-sonnet}"
export SPIKE_OUT="${SPIKE_OUT:-/root/spike-s0/run}"
mkdir -p "$SPIKE_OUT/claude" /root/spike-s0/agent-cwd
END=$(( $(date +%s) + MINUTES*60 ))
scripts/usage.sh >> "$SPIKE_OUT/usage.jsonl"
( while sleep 300; do scripts/usage.sh >> "$SPIKE_OUT/usage.jsonl"; done ) & SAMPLER=$!
scripts/reset-app.sh
SESSION=""
n=0
while [ "$(date +%s)" -lt "$END" ]; do
  n=$((n+1)); LEFT=$(( END - $(date +%s) ))
  if [ -z "$SESSION" ]; then MSG="Begin exploring the app on screen."; RES=(); else MSG="Continue exploring. Remember: never stop on your own."; RES=(--resume "$SESSION"); fi
  echo "[run] session part $n, ${LEFT}s left" >&2
  ( cd /root/spike-s0/agent-cwd && echo "$MSG" | CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 MCP_TOOL_TIMEOUT=600000 MCP_TIMEOUT=120000 \
    timeout --signal=TERM "$LEFT" claude -p --model "$MODEL" --output-format stream-json --verbose \
      --mcp-config /root/projects/roverqa/spike/mcp.json --strict-mcp-config --tools "" \
      --allowedTools "mcp__rover__look,mcp__rover__act,mcp__rover__report_finding" \
      --system-prompt "$(cat /root/projects/roverqa/spike/persona.md)" --permission-mode bypassPermissions "${RES[@]}" ) \
    > "$SPIKE_OUT/claude/part-$n.jsonl" 2> "$SPIKE_OUT/claude/part-$n.err"
  S=$(jq -r 'select(.type=="system" and .subtype=="init") | .session_id' "$SPIKE_OUT/claude/part-$n.jsonl" | head -1)
  [ -n "$S" ] && SESSION="$S"
  sleep 2
done
kill $SAMPLER 2>/dev/null
scripts/usage.sh >> "$SPIKE_OUT/usage.jsonl"
echo "[run] done" >&2
