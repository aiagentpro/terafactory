#!/usr/bin/env bash
# Try the current checkout end to end: pack it, install it, create a fresh
# copy of the reference project and open the floor. Maintainer tooling; the
# steps mirror docs/live-demo-plan.md "Final rehearsal" 1–2.
#
# Usage: npm run try -- [--target DIR] [--harness claude-code|codex|none]
#                        [--skip-build] [--no-sign] [--no-floor] [--install-only]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$HOME/code/tera-demo/track-a"
HARNESS="claude-code"
BUILD=1
SIGN=1
FLOOR=1
INSTALL_ONLY=0
FLOOR_URL="http://127.0.0.1:7433"
# Marks a directory this script created, so it never deletes anything else.
MARKER=".git/tera-try-local"

die() { printf 'try-local: %s\n' "$1" >&2; exit 1; }
step() { printf '\n==> %s\n' "$1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:?--target needs a directory}"; shift 2 ;;
    --harness) HARNESS="${2:?--harness needs a value}"; shift 2 ;;
    --skip-build) BUILD=0; shift ;;
    --no-sign) SIGN=0; shift ;;
    --no-floor) FLOOR=0; shift ;;
    --install-only) INSTALL_ONLY=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done

case "$HARNESS" in
  claude-code) AGENT_BIN="claude" ;;
  codex) AGENT_BIN="codex" ;;
  none) AGENT_BIN="" ;;
  *) die "--harness must be claude-code, codex or none" ;;
esac

step "Checking prerequisites"
for bin in node npm git $AGENT_BIN; do
  command -v "$bin" >/dev/null || die "$bin is not on PATH"
done
[ -z "$AGENT_BIN" ] || "$AGENT_BIN" --version

if [ "$BUILD" -eq 1 ]; then
  step "Packing $REPO_ROOT (builds the floor and runs the full CI)"
  PACK_DIR="$(mktemp -d)"
  trap 'rm -rf "$PACK_DIR"' EXIT
  (cd "$REPO_ROOT" && npm ci && npm pack --pack-destination "$PACK_DIR")
  TARBALL="$(ls "$PACK_DIR"/*.tgz)"

  step "Installing $(basename "$TARBALL") globally"
  # An old `npm link` of the source tree owns the bin and makes the install fail with EEXIST.
  npm uninstall -g @terafactory/terafactory >/dev/null 2>&1 || printf 'no previous global install\n'
  npm install -g "$TARBALL"
fi
command -v terafactory >/dev/null || die "terafactory is not installed; run without --skip-build"
terafactory --help | head -1
if [ "$INSTALL_ONLY" -eq 1 ]; then
  printf '\nInstalled. In a new empty folder, run terafactory and choose "Start with the example project".\n'
  exit 0
fi

step "Creating a fresh reference project in $TARGET"
if [ -e "$TARGET" ]; then
  [ -f "$TARGET/$MARKER" ] || die "$TARGET exists and was not created by this script; pick another --target"
  rm -rf "$TARGET"
fi
mkdir -p "$(dirname "$TARGET")"
cp -R "$REPO_ROOT/examples/demo-spec" "$TARGET"
cd "$TARGET"
git init -q -b main
touch "$MARKER"
sed -i.bak "s/^\(  harness:\) none /\1 $HARNESS /" agentic.config.yaml && rm agentic.config.yaml.bak
grep -q "harness: $HARNESS" agentic.config.yaml || die "could not set factory.harness in agentic.config.yaml"
git add -A && git commit -qm "reference project"

if [ "$SIGN" -eq 1 ]; then
  step "Turning on certificate signing"
  terafactory signing init --commit
  terafactory signing status
fi

step "Checking the project"
terafactory doctor

printf '\nReady: %s (harness: %s)\n' "$TARGET" "$HARNESS"
if [ "$FLOOR" -eq 0 ]; then
  printf 'Start the floor with: cd %s && terafactory floor\n' "$TARGET"
  exit 0
fi

step "Starting the floor at $FLOOR_URL (Ctrl+C to stop)"
printf 'Sign in as operator, drag a ticket onto Planned, then press Start the line.\n'
( until curl -fs -o /dev/null "$FLOOR_URL"; do sleep 1; done; open "$FLOOR_URL" ) &
exec terafactory floor
