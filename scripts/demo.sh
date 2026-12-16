#!/usr/bin/env bash
# One command, no accounts and no model spend: run the real loop on the reference project with a
# scripted stand-in for the agent. The builder's first attempt passes its own tests and is refused
# by the inspector's hidden ones; the second is certified and signed. Then tamper with the proof and
# watch verification refuse. The agent is scripted; the loop, gates, certifier and signature are real.
#
# Usage: npm run demo -- [--keep] [--target DIR]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET=""
KEEP=0

die() { printf 'demo: %s\n' "$1" >&2; exit 1; }
step() { printf '\n==> %s\n' "$1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --target) TARGET="${2:?--target needs a directory}"; KEEP=1; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done

for bin in node npm git; do command -v "$bin" >/dev/null || die "$bin is not on PATH"; done
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=6)?0:1)' || die "Node 20.6 or newer is needed"

WORK="$(mktemp -d)"
[ -n "$TARGET" ] || TARGET="$WORK/project"
[ ! -e "$TARGET" ] || die "$TARGET already exists; pick another --target"
cleanup() { [ "$KEEP" -eq 1 ] || rm -rf "$WORK"; }
trap cleanup EXIT

# A `terafactory` on PATH that runs this checkout, so check-proof.sh needs no global install.
mkdir -p "$WORK/bin"
printf '#!/bin/sh\nexec node "%s/cli/bin/terafactory.mjs" "$@"\n' "$REPO_ROOT" > "$WORK/bin/terafactory"
chmod +x "$WORK/bin/terafactory"
export PATH="$WORK/bin:$PATH"

[ -d "$REPO_ROOT/node_modules" ] || { step "Installing dependencies (once)"; (cd "$REPO_ROOT" && npm ci --no-audit --no-fund); }

step "A fresh copy of the reference project, with a scripted agent"
mkdir -p "$(dirname "$TARGET")"
cp -R "$REPO_ROOT/examples/demo-spec" "$TARGET"
cd "$TARGET"
sed -i.bak 's/^  harness: none .*/  harness: codex/' agentic.config.yaml && rm agentic.config.yaml.bak
grep -q '^  harness: codex' agentic.config.yaml || die "could not set factory.harness"
sed -i.bak 's#^agent:#agent:\n  command: node scripted-agent/agent.mjs#' WORKFLOW.md && rm WORKFLOW.md.bak
grep -q 'scripted-agent/agent.mjs' WORKFLOW.md || die "could not point WORKFLOW.md at the scripted agent"
# DEMO-1 as committed names the builder's own tests as its proof. Hand that to the inspector instead.
sed -i.bak 's/^\(  DEMO-1-AC.* (check: \)[^)]*)\./\1holdout.acceptance)./' kanban.md && rm kanban.md.bak
grep -q '^  DEMO-1-AC.*(check: holdout.acceptance)' kanban.md || die "could not leave DEMO-1's proof to the inspector"
git init -q -b main && git add -A && git -c user.name=demo -c user.email=demo@example.invalid commit -qm "reference project"
git config user.name demo && git config user.email demo@example.invalid

step "Turning on signing (a throwaway key, kept outside the repository)"
terafactory signing init --key "$WORK/demo-signing-key" --commit

step "Running the line on ticket DEMO-1: build, check, certify, sign, merge"
terafactory run --once

step "What happened to attempt 1: its own tests passed, the inspector's hidden tests did not"
# shellcheck disable=SC2016 # the script is JavaScript; the shell must not expand it
node -e '
const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
const at = lines.findIndex((e) => e.type === "attempt.feedback");
if (at < 0) process.exit(1);
const first = Object.fromEntries(lines.slice(0, at).filter((e) => e.type === "gate.finished").map((e) => [e.payload.gate_id, e.payload.outcome]));
// The point of the demo, so CI fails if it stops being true.
if (first["command.test_unit"] !== "PASS" || first["holdout.acceptance"] !== "FAIL") process.exit(1);
for (const [gate, outcome] of Object.entries(first)) console.log(`  ${outcome}  ${gate}`);
const told = lines[at].payload.text.split("\n").filter((l) => /^- |error: .*must/.test(l)).map((l) => `  ${l.trim()}`);
console.log(["\nThe builder never saw the test. From what it was told:", ...told].join("\n"));
' "$(find .terafactory/runtime/runs -mindepth 2 -maxdepth 2 -name events.jsonl | head -1)" || die "attempt 1 was not refused"

step "The certified change is on main"
git log --format='%h  %s' -3 main

printf '\n'
bash "$REPO_ROOT/scripts/check-proof.sh" --target "$TARGET"

if [ "$KEEP" -eq 1 ]; then printf '\nKept: %s\n' "$TARGET"; fi
