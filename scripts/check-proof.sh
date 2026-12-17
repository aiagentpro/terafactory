#!/usr/bin/env bash
# Check the proof of a finished run: the certificate verifies against main,
# the event history is intact, and tampering with the certificate or its
# evidence is caught. Maintainer tooling; the steps mirror
# docs/live-demo-plan.md "Final rehearsal" 4 and docs/factory-test.md step 4.
#
# Usage: npm run try:proof -- [--target DIR]
set -euo pipefail

TARGET="$HOME/code/tera-demo/track-a"

die() { printf 'check-proof: %s\n' "$1" >&2; exit 1; }
step() { printf '\n==> %s\n' "$1"; }
FAILED=0
fail() { printf 'FAIL: %s\n' "$1"; FAILED=1; }
pass() { printf 'PASS: %s\n' "$1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:?--target needs a directory}"; shift 2 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done

command -v terafactory >/dev/null || die "terafactory is not installed; run npm run try first"
[ -d "$TARGET/.terafactory/certificates" ] || die "no certificates in $TARGET yet; let a ticket reach Certified on the floor first"
cd "$TARGET"

CERT="$(find .terafactory/certificates -name '*.json' ! -name '*.intoto.json' | head -1)"
[ -n "$CERT" ] || die "no certificate in $TARGET/.terafactory/certificates"
# The record the certificate rests on: a refused earlier attempt leaves one of its own beside it.
EVIDENCE_ID="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=c.checks.required.find((x)=>x.gate_id==="command.test_unit");process.stdout.write(r?r.evidence_id:"")' "$CERT")"
[ -n "$EVIDENCE_ID" ] || die "the certificate requires no command.test_unit evidence"
EVIDENCE="$(find .terafactory/evidence -name "$EVIDENCE_ID.yaml" | head -1)"
[ -n "$EVIDENCE" ] || die "no command.test_unit evidence in $TARGET/.terafactory/evidence"

SCRATCH="$(mktemp -d)"
cp "$EVIDENCE" "$SCRATCH/evidence.yaml"
# The evidence tamper edits the real file; put it back however the script ends.
trap 'cp "$SCRATCH/evidence.yaml" "$EVIDENCE"; rm -rf "$SCRATCH"' EXIT

step "The work is on main"
git log --format='%an  %s' -5 main

# Runs verify on a certificate and passes only when the output names `expect`.
expect_verify() {
  local cert="$1" expect="$2" label="$3" out
  out="$(terafactory certify verify "$cert" --policy-ref main 2>&1 || true)"
  printf '%s\n' "$out"
  if printf '%s' "$out" | grep -q "$expect"; then pass "$label"; else fail "$label (expected \"$expect\")"; return 1; fi
}

step "The certificate verifies against the policy on main"
# "NOT VERIFIED — CERTIFIED" cannot occur: a refusal names the broken part instead.
expect_verify "$CERT" "VERIFIED — CERTIFIED" "certificate verified and signed" ||
  die "the certificate does not verify, so the tamper checks would prove nothing; turn signing on (terafactory signing init --commit) before the run"

step "The event history is intact"
if terafactory audit verify; then pass "event history intact"; else fail "event history broken"; fi

step "Tamper 1: change PASS to FAIL in a copy of the certificate"
sed 's/"PASS"/"FAIL"/' "$CERT" > "$SCRATCH/cert.json"
expect_verify "$SCRATCH/cert.json" "signature_invalid" "edited certificate refused: signature_invalid"

step "Tamper 2: change one evidence record's outcome (restored afterwards)"
sed 's/^outcome: PASS/outcome: FAIL/' "$SCRATCH/evidence.yaml" > "$EVIDENCE"
expect_verify "$CERT" "content_hash_mismatch" "edited evidence refused: content_hash_mismatch"

if [ "$FAILED" -eq 0 ]; then printf '\nAll proof checks passed.\n'; else printf '\nSome proof checks failed; see above.\n'; exit 1; fi
