#!/bin/bash
# Launch the BUILT SVG Studio against a scratch home + PEBBLE_LIBRARY_DIR (never the user's real
# ~/PebbleAlbum or provider settings). Usage:
#   tools/svg-studio/test/launch-scratch.sh <scratchDir> [port=9341] [provider: mock|real]
# provider=mock writes <scratch>/Documents/Pebble/ai-provider.json = {"provider":"mock"};
# provider=real copies NOTHING — set PEBBLE_HOME yourself to use real settings (read-only).
# Logs: <scratch>/studio.log. Stop: kill $(cat <scratch>/studio.pid)
set -e
S="${1:?scratch dir}"; PORT="${2:-9341}"; PROV="${3:-mock}"
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
mkdir -p "$S/Documents/Pebble" "$S/userData"
if [ "$PROV" = mock ] && [ ! -f "$S/Documents/Pebble/ai-provider.json" ]; then
  echo '{"provider":"mock"}' > "$S/Documents/Pebble/ai-provider.json"
fi
cd "$REPO"
HOME="$S" PEBBLE_LIBRARY_DIR="$S/PebbleAlbum" PEBBLE_HOME="${PEBBLE_HOME:-$S/Documents/Pebble}" STUDIO_USER_DATA="$S/userData" STUDIO_DEBUG_PORT="$PORT" \
  nohup "$(node -p "require('electron')")" tools/svg-studio/out/main/index.js > "$S/studio.log" 2>&1 &
echo $! > "$S/studio.pid"
for i in $(seq 1 40); do curl -s "http://127.0.0.1:$PORT/json" >/dev/null 2>&1 && break; sleep 0.25; done
echo "SVG Studio pid $(cat "$S/studio.pid") on CDP :$PORT (HOME=$S)"
