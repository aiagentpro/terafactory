#!/usr/bin/env bash
# Quick CI for a change on qa: typecheck, lint of the changed files, and the
# tests the change touches, in parallel. Full CI (`npm run ci`) runs before a
# merge to main. Maintainer tooling; never shipped.
#
# Usage: npm run ci:quick [-- <base ref>]   (default: the commits not yet on origin/qa, plus the working tree)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
BASE="${1:-origin/qa}"

# Changed files: committed since the base, staged, unstaged and new.
changed="$( { git diff --name-only "$BASE"...HEAD 2>/dev/null || true; git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u)"
if [ -z "$changed" ]; then
  printf 'quick ci: nothing changed against %s\n' "$BASE"
  exit 0
fi

printf '==> typecheck\n'
npx tsc --noEmit

lintable="$(printf '%s\n' "$changed" | grep -E '\.(ts|tsx|mjs)$' | grep -E '^(cli|tests|floor-client|scripts)/' | while read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done || true)"
if [ -n "$lintable" ]; then
  printf '==> lint (%s files)\n' "$(printf '%s\n' "$lintable" | wc -l | tr -d ' ')"
  # shellcheck disable=SC2086 # one argument per file, none with spaces.
  npx eslint $lintable
fi

shells="$(printf '%s\n' "$changed" | grep -E '\.sh$' | while read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done || true)"
if [ -n "$shells" ] && command -v shellcheck >/dev/null; then
  printf '==> shellcheck\n'
  # shellcheck disable=SC2086 # one argument per file, none with spaces.
  shellcheck -S warning $shells
fi

# Tests: every changed test file, and every test that names a changed source module or schema by its file name.
tests="$(printf '%s\n' "$changed" | grep -E '^tests/.*\.test\.tsx?$' | while read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done || true)"
for f in $(printf '%s\n' "$changed" | grep -E '^(cli|floor-client|factory|packs|scripts)/' || true); do
  name="$(basename "$f")"; stem="${name%.*}"
  [ -n "$stem" ] || continue
  tests="$tests"$'\n'"$(grep -rlE --include='*.test.ts' --include='*.test.tsx' "(/|\")${stem}(\.ts|\.tsx|\.sh|\.yaml|\.md|\")" tests 2>/dev/null || true)"
done
tests="$(printf '%s\n' "$tests" | grep -v '^$' | grep -v '^tests/integration/' | sort -u || true)"
if [ -z "$tests" ]; then
  printf '==> no tests touch this change\n'
  exit 0
fi
printf '==> %s test files\n' "$(printf '%s\n' "$tests" | wc -l | tr -d ' ')"
# shellcheck disable=SC2086 # one argument per file, none with spaces.
node --import tsx --import ./tests/support/no-real-agents.ts --test $tests
