#!/usr/bin/env bash
# Point the store build's anonymous stats at a collecting endpoint (engine/telemetry.ts):
#   bash scripts/ios-set-telemetry.sh https://palworldcardsonline.com/api/telemetry
# Writes VITE_STATS_URL into .env.production (read by Vite at build time). An empty value
# turns stats off. Then `npm run ios:sync` (or ios:release) picks it up.
set -euo pipefail
URL="${1-}"
ENV=.env.production
touch "$ENV"
grep -v '^VITE_STATS_URL=' "$ENV" > "$ENV.tmp" || true
echo "VITE_STATS_URL=$URL" >> "$ENV.tmp"
mv "$ENV.tmp" "$ENV"
echo "VITE_STATS_URL=$URL written to $ENV"
