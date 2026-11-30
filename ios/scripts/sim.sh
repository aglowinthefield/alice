#!/usr/bin/env bash
# Build the iOS app on the Mac (MAC_HOST), install it on the booted simulator, launch it,
# and pull a screenshot back. Usage: ios/scripts/sim.sh [build|run|shot NAME] [launch args...]
set -euo pipefail
HOST=${MAC_HOST:?set MAC_HOST to the Mac that builds the app}
HERE=$(cd "$(dirname "$0")/.." && pwd)
REMOTE=code/topiary-ios
mode=${1:-run}; shift || true
if [ "$mode" = test ]; then : "${TOPIARY_URL:?set TOPIARY_URL}" "${TOPIARY_BOARD:?set TOPIARY_BOARD}"; fi
rsync -az --delete --exclude build --exclude '*.xcodeproj' "$HERE/" "$HOST:$REMOTE/"
ssh -o BatchMode=yes "$HOST" env TOPIARY_BOARD="${TOPIARY_BOARD:-}" TOPIARY_CARD="${TOPIARY_CARD:-}" TEST_FILTER="${TEST_FILTER:-}" TOPIARY_URL="${TOPIARY_URL:-}" TOPIARY_HTTPS_HOST="${TOPIARY_HTTPS_HOST:-}" bash -s -- "$mode" "$@" <<'REMOTE'
set -euo pipefail
export PATH=/opt/homebrew/bin:$PATH
cd ~/code/topiary-ios
mode=$1; shift
xcodegen generate --quiet
DEV=$(xcrun simctl list devices booted | grep -m1 -oE '[0-9A-F-]{36}')
if [ "$mode" = test ]; then
  # TEST_RUNNER_ vars reach the test process; TOPIARY_BOARD names the board the flows use.
  rm -f /tmp/topiary-uitest-*.png
  TEST_RUNNER_TOPIARY_CARD=${TOPIARY_CARD:-} TEST_RUNNER_TOPIARY_BOARD=$TOPIARY_BOARD TEST_RUNNER_TOPIARY_URL=$TOPIARY_URL TEST_RUNNER_TOPIARY_HTTPS_HOST=${TOPIARY_HTTPS_HOST:-} \
  xcodebuild -project Topiary.xcodeproj -scheme Topiary -sdk iphonesimulator -destination "id=$DEV" \
    -derivedDataPath build CODE_SIGNING_ALLOWED=NO ${TEST_FILTER:+-only-testing:TopiaryUITests/$TEST_FILTER} test 2>&1 \
    | grep -E 'error:|Test Case.*(passed|failed|skipped)|skipped|XCTAssert|TEST (SUCCEEDED|FAILED)' | head -60 || true
  exit 0
fi
xcodebuild -project Topiary.xcodeproj -scheme Topiary -configuration Debug -sdk iphonesimulator \
  -destination "id=$DEV" -derivedDataPath build CODE_SIGNING_ALLOWED=NO build 2>&1 \
  | grep -E 'error:|warning: unre|BUILD (SUCCEEDED|FAILED)' | grep -v '^ld: warning' | head -60
test -d build/Build/Products/Debug-iphonesimulator/Topiary.app || exit 1
[ "$mode" = build ] && exit 0
xcrun simctl terminate "$DEV" dev.topiary.ios 2>/dev/null || true
xcrun simctl install "$DEV" build/Build/Products/Debug-iphonesimulator/Topiary.app
if [ "$mode" = shot ]; then
  name=$1; shift
  xcrun simctl launch "$DEV" dev.topiary.ios "$@" >/dev/null
  sleep ${SHOT_WAIT:-5}
  xcrun simctl io "$DEV" screenshot "/tmp/topiary-$name.png" >/dev/null 2>&1
  echo "shot /tmp/topiary-$name.png"
else
  xcrun simctl launch "$DEV" dev.topiary.ios "$@"
fi
REMOTE
if [ "$mode" = test ]; then
  mkdir -p /tmp/topiary-ios-shots
  ssh "$HOST" bash -c "'cd /tmp && tar cf - topiary-uitest-*.png'" | tar xf - -C /tmp/topiary-ios-shots || echo "no screenshots"
  exit 0
fi
if [ "$mode" = shot ]; then
  mkdir -p /tmp/topiary-ios-shots
  scp -q "$HOST:/tmp/topiary-$1.png" "/tmp/topiary-ios-shots/$1.png"
  magick "/tmp/topiary-ios-shots/$1.png" -resize 50% "/tmp/topiary-ios-shots/$1.small.png" 2>/dev/null || true
  echo "/tmp/topiary-ios-shots/$1.small.png"
fi
