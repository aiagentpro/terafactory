#!/usr/bin/env bash
# signing=ssh — OpenSSH signatures via `ssh-keygen -Y` (namespace
# "terafactory"). See adapters/signing/CONTRACT.md.
#
# Required env vars:
#   TERA_SIGNING_SSH_KEY   — path to the private key (never logged, never printed)
#   TERA_SIGNING_KEYRING   — public keyring JSON, extracted from the trusted ref by the caller

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

readonly _SIG_NAMESPACE="terafactory"

_ssh_fail() {
  python3 -c 'import json,sys; print(json.dumps({"ok": False, "reason": sys.argv[1], "operation": sys.argv[2], **({"detail": sys.argv[3][:300]} if len(sys.argv) > 3 else {})}))' "$@"
}

_ssh_require() {
  local op="$1"; shift
  if ! command -v ssh-keygen >/dev/null 2>&1; then _ssh_fail "tool_not_installed" "$op"; return 1; fi
  local var
  for var in "$@"; do
    if [ -z "${!var:-}" ]; then _ssh_fail "env_not_set" "$op" "$var"; return 1; fi
  done
  if [ ! -f "$TERA_SIGNING_KEYRING" ]; then _ssh_fail "keyring_missing" "$op"; return 1; fi
}

# _keyring_field <key_id|@current> <field> — prints one field of a keyring entry, empty when absent.
_keyring_field() {
  python3 -c '
import json, sys
ring = json.load(open(sys.argv[1], encoding="utf-8"))
key_id = ring["current"] if sys.argv[2] == "@current" else sys.argv[2]
entry = next((k for k in ring["keys"] if k["key_id"] == key_id), None)
if entry is not None:
    value = entry.get(sys.argv[3], "")
    print(("true" if value else "false") if isinstance(value, bool) else value)
' "$TERA_SIGNING_KEYRING" "$1" "$2"
}

# tera_signing_sign <payload_path>
tera_signing_sign() {
  local payload="$1"
  _ssh_require "sign" TERA_SIGNING_SSH_KEY TERA_SIGNING_KEYRING || return 1
  local key_id; key_id=$(_keyring_field "@current" key_id)
  if [ -z "$key_id" ]; then _ssh_fail "unknown_key" "sign"; return 1; fi
  if [ "$(_keyring_field "$key_id" revoked)" = "true" ]; then _ssh_fail "current_key_revoked" "sign"; return 1; fi
  tera_log "signing.sign" "key_id=$key_id" >&2

  # The private key must be the one the keyring publishes as current.
  local derived expected
  derived=$(ssh-keygen -y -f "$TERA_SIGNING_SSH_KEY" </dev/null 2>/dev/null | awk '{print $1" "$2}') || true
  expected=$(_keyring_field "$key_id" public_key | awk '{print $1" "$2}')
  if [ -z "$derived" ] || [ "$derived" != "$expected" ]; then _ssh_fail "key_mismatch" "sign"; return 1; fi

  local work; work=$(mktemp -d)
  trap 'rm -rf "$work"' RETURN
  cp "$payload" "$work/payload"
  if ! ssh-keygen -Y sign -q -f "$TERA_SIGNING_SSH_KEY" -n "$_SIG_NAMESPACE" "$work/payload" </dev/null >/dev/null 2>&1; then
    _ssh_fail "sign_failed" "sign"; return 1
  fi
  python3 -c '
import base64, json, sys
sig = base64.b64encode(open(sys.argv[1], "rb").read()).decode()
entry = {"valid_from": sys.argv[3]}
if sys.argv[4]:
    entry["valid_until"] = sys.argv[4]
print(json.dumps({"ok": True, "operation": "sign", "signature": sig, "key_id": sys.argv[2], "key_provider": "ssh", "rotation": entry}))
' "$work/payload.sig" "$key_id" "$(_keyring_field "$key_id" valid_from)" "$(_keyring_field "$key_id" valid_until)"
}

# tera_signing_verify <payload_path> <signature_base64> <key_id> <signed_at>
tera_signing_verify() {
  local payload="$1" signature="$2" key_id="$3" signed_at="$4"
  _ssh_require "verify" TERA_SIGNING_KEYRING || return 1
  tera_log "signing.verify" "key_id=$key_id" >&2

  local verdict
  verdict=$(python3 -c '
import json, sys
from datetime import datetime
ring = json.load(open(sys.argv[1], encoding="utf-8"))
entry = next((k for k in ring["keys"] if k["key_id"] == sys.argv[2]), None)
def ts(v): return datetime.fromisoformat(v.replace("Z", "+00:00"))
if entry is None: print("unknown_key")
elif entry["revoked"]: print("revoked_key")
else:
    at = ts(sys.argv[3])
    until = entry.get("valid_until")
    print("key_not_valid_at_signing" if at < ts(entry["valid_from"]) or (until and at >= ts(until)) else "candidate")
' "$TERA_SIGNING_KEYRING" "$key_id" "$signed_at" 2>/dev/null || printf 'signature_invalid')

  if [ "$verdict" = "candidate" ]; then
    local work; work=$(mktemp -d)
    trap 'rm -rf "$work"' RETURN
    printf '%s namespaces="%s" %s\n' "$key_id" "$_SIG_NAMESPACE" "$(_keyring_field "$key_id" public_key)" > "$work/allowed_signers"
    if printf '%s' "$signature" | base64 -d > "$work/sig" 2>/dev/null \
      && ssh-keygen -Y verify -f "$work/allowed_signers" -I "$key_id" -n "$_SIG_NAMESPACE" -s "$work/sig" < "$payload" >/dev/null 2>&1; then
      verdict="verified"
    else
      verdict="signature_invalid"
    fi
  fi

  python3 -c '
import json, sys
ok = sys.argv[2] == "verified"
print(json.dumps({"ok": True, "operation": "verify", "verified": ok, "key_id": sys.argv[1], "reason": None if ok else sys.argv[2]}))
' "$key_id" "$verdict"
}

tera_signing_keys() {
  _ssh_require "keys" TERA_SIGNING_KEYRING || return 1
  python3 -c '
import json, sys
ring = json.load(open(sys.argv[1], encoding="utf-8"))
keys = [{k: v for k, v in e.items() if k != "public_key"} for e in ring["keys"]]
print(json.dumps({"ok": True, "operation": "keys", "current": ring["current"], "keys": keys}))
' "$TERA_SIGNING_KEYRING"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
