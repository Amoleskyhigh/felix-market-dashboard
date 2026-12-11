#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/.."

REPO_STATUS="failed"
DATA_STATUS="Error [unknown]"
FORWARD_PE_STATUS="not run"
MISSING_FIELDS="[]"
SNAPSHOT_FILE="docs/market-data-snapshot.json"
ROOT_SNAPSHOT_FILE="market-data-snapshot.json"
LATEST_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
TMP_LOG="/tmp/cron-market-snapshot-$$.log"
STARTED_SERVER=0
READY_TO_UPDATE=1
NODE_BIN="${NODE_BIN:-/opt/homebrew/opt/node@24/bin/node}"
PORT="${MARKET_SNAPSHOT_PORT:-8899}"

if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

run_cmd() {
  "$@" >>"$TMP_LOG" 2>&1
}

validate_json() {
  python3 - <<'PY' "$1" >>"$TMP_LOG" 2>&1
import json, sys
path = sys.argv[1]
with open(path) as fh:
    data = json.load(fh)
if not isinstance(data, dict):
    raise SystemExit(f"{path}: top-level JSON is not an object")
if "timestamp" not in data:
    raise SystemExit(f"{path}: missing timestamp")
print(f"json ok: {path}")
PY
}

preserve_untracked_pull_blockers() {
  python3 - <<'PY' >>"$TMP_LOG" 2>&1
import pathlib
import shutil
import subprocess
import time

incoming = set(
    subprocess.check_output(["git", "diff", "--name-only", "HEAD..origin/main"], text=True).splitlines()
)
untracked = set(
    subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard"], text=True).splitlines()
)
blockers = sorted(path for path in untracked & incoming if path)
if not blockers:
    print("untracked pull blockers: none")
    raise SystemExit(0)

backup_root = pathlib.Path("/tmp/cron-market-snapshot-untracked-backups") / time.strftime("%Y%m%d-%H%M%S")
for rel in blockers:
    src = pathlib.Path(rel)
    if not src.exists():
        continue
    dst = backup_root / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dst))
print("preserved untracked pull blockers:", ", ".join(blockers))
print("backup dir:", backup_root)
PY
}

if run_cmd git fetch --prune origin main && preserve_untracked_pull_blockers && run_cmd git pull --rebase --autostash; then
  :
else
  DATA_STATUS="Error [git fetch/preserve/pull failed]"
  READY_TO_UPDATE=0
fi

CONFLICT_FILES="$(git diff --name-only --diff-filter=U 2>/dev/null || true)"
if [ -n "$CONFLICT_FILES" ]; then
  DATA_STATUS="Error [git conflict after pull: $(echo "$CONFLICT_FILES" | tr '\n' ' ' | sed 's/[[:space:]]*$//')]"
  READY_TO_UPDATE=0
fi

if [ "$READY_TO_UPDATE" -eq 1 ]; then
  if run_cmd "$NODE_BIN" scripts/update-forward-pe-history.js; then
    FORWARD_PE_STATUS="Success"
  else
    FORWARD_PE_STATUS="Error [scripts/update-forward-pe-history.js failed]"
  fi

  if ! run_cmd bash scripts/check-server-safe.sh "$PORT"; then
    if run_cmd nohup env PORT="$PORT" "$NODE_BIN" market-server.js >/tmp/market-server-"$PORT".log 2>&1 & then
      STARTED_SERVER=1
      sleep 3
    fi
  fi

  if run_cmd bash scripts/check-server-safe.sh "$PORT"; then
    if run_cmd env MARKET_SNAPSHOT_PORT="$PORT" CURL_URL="http://127.0.0.1:$PORT/api/data" bash scripts/update-snapshot-safe.sh; then
      if run_cmd cp "$SNAPSHOT_FILE" "$ROOT_SNAPSHOT_FILE" \
        && validate_json "$SNAPSHOT_FILE" \
        && validate_json "$ROOT_SNAPSHOT_FILE"; then
        DATA_STATUS="Success"
      else
        DATA_STATUS="Error [snapshot JSON validation failed]"
      fi
    else
      DATA_STATUS="Error [scripts/update-snapshot-safe.sh failed]"
    fi
  else
    DATA_STATUS="Error [server health check failed on $PORT]"
  fi
fi

if [ -f "$SNAPSHOT_FILE" ]; then
  SNAPSHOT_TIMESTAMP="$("$NODE_BIN" -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const t=d.timestamp;console.log(Number.isFinite(t)?new Date(t).toISOString():'N/A');" "$SNAPSHOT_FILE" 2>/dev/null || echo N/A)"
else
  SNAPSHOT_TIMESTAMP="N/A"
fi

if ! grep -q "MISSING_OR_STALE:" "$TMP_LOG"; then
  MISSING_FIELDS="[]"
else
  MISSING_FIELDS="$(grep 'MISSING_OR_STALE:' "$TMP_LOG" | tail -n1 | sed 's/^MISSING_OR_STALE:[[:space:]]*/[/' | sed 's/$/]/')"
fi

if [[ "$DATA_STATUS" == Success* ]] && ! git diff --quiet -- "$SNAPSHOT_FILE" "$ROOT_SNAPSHOT_FILE" forward-pe-history.json docs/forward-pe-history.json 2>/dev/null; then
  if run_cmd git add "$SNAPSHOT_FILE" "$ROOT_SNAPSHOT_FILE" forward-pe-history.json docs/forward-pe-history.json \
    && run_cmd git commit -m "chore: update market snapshot (cron, QA-gated)" \
    && run_cmd git push; then
    REPO_STATUS="updated and pushed"
    LATEST_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  else
    REPO_STATUS="failed"
    if [ "$DATA_STATUS" = "Success" ]; then
      DATA_STATUS="Error [git add/commit/push failed]"
    fi
  fi
else
  if [[ "$DATA_STATUS" == Success* ]]; then
    REPO_STATUS="no changes"
  else
    REPO_STATUS="skipped due data error"
  fi
fi

if [ "$STARTED_SERVER" -eq 1 ]; then
  pkill -f "node market-server.js" >/dev/null 2>&1 || true
fi

echo "Repo Status: $REPO_STATUS"
echo "Data Status: $DATA_STATUS"
echo "Forward P/E Status: $FORWARD_PE_STATUS"
echo "Missing Fields: $MISSING_FIELDS"
echo "Snapshot File: $SNAPSHOT_FILE"
echo "Snapshot Timestamp: $SNAPSHOT_TIMESTAMP"
echo "Latest Commit: $LATEST_COMMIT"
