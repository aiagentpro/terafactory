#!/usr/bin/env bash
# Says whether a change touches only reader-facing documentation, so CI can skip the full suite and
# the image build. Reads changed paths on stdin, one per line. Prints "true" or "false".
# Anything not listed here, or no path at all, is "false": CI then runs everything.
# Markdown under factory/ and examples/ is read by agents at run time, so it is not documentation.
set -euo pipefail

any=false
while IFS= read -r path; do
  [ -n "$path" ] || continue
  any=true
  case "$path" in
    # The published benchmarks are recomputed by a slow test, which only the full run has.
    docs/benchmarks/*) echo false; exit 0 ;;
    docs/* | README.md | CHANGELOG.md | AUTHORS.md | CLA.md | CODE_OF_CONDUCT.md | CONTRIBUTING.md | GOVERNANCE.md | SECURITY.md | SUPPORT.md) ;;
    *) echo false; exit 0 ;;
  esac
done
echo "$any"
