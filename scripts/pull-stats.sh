#!/usr/bin/env bash
# Export FamiDuel's anonymous stats from the server that collects them (palworldcardsonline.com's
# events table, rows named 'famiduel'), read-only. Run on Chris's Mac (it has the SSH access):
#   bash scripts/pull-stats.sh stats.json && npm run metrics -- --file stats.json
# STATS_SSH overrides the host (default azureuser@20.106.152.163, from palworld-card-game's
# deploy/RUNBOOK.md); STATS_DB the database path.
set -euo pipefail
OUT="${1:-stats.json}"
HOST="${STATS_SSH:-azureuser@20.106.152.163}"
DB="${STATS_DB:-/var/lib/pcg/pcg_games.db}"
ssh -o BatchMode=yes "$HOST" "sqlite3 -json 'file:$DB?mode=ro' \"SELECT ts, props FROM events WHERE name = 'famiduel' ORDER BY id\"" > "$OUT"
echo "wrote $OUT ($(wc -c < "$OUT") bytes)"
