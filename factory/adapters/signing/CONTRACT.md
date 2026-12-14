# Signing adapter contract

Signs and verifies certificates and evidence roots (FR-CERT-05,
NFR-TRUST-02, design.md §9.7). Selected by `signing.provider` in
`agentic.config.yaml`. Private keys are referenced by environment variable
only; public keys, validity windows and revocations live in the committed
keyring (`factory/schema/contracts/signing-keyring.schema.yaml`), which the
caller extracts from the trusted policy ref and passes as
`TERA_SIGNING_KEYRING` — never read from the revision under test.

## Functions

```
tera_signing_sign    <payload_path>
tera_signing_verify  <payload_path> <signature> <key_id> <signed_at>
tera_signing_keys
```

- `sign` → `{"ok":true,"operation":"sign","signature":"<base64>","key_id","key_provider","rotation":{"valid_from","valid_until"?}}`
  with the keyring's `current` key. Refuses (`ok:false`) when the current key
  is revoked (`current_key_revoked`) or the private key does not match it
  (`key_mismatch`).
- `verify` → `{"ok":true,"operation":"verify","verified":true|false,"key_id","reason"}`.
  `verified` is true only for a genuine signature over the exact payload by a
  keyring key that is not revoked and was valid at `<signed_at>` (ISO 8601).
  Otherwise `reason` ∈ `unknown_key | revoked_key | key_not_valid_at_signing |
  signature_invalid`. Every one of these fails closed.
- `keys` → `{"ok":true,"operation":"keys","current","keys":[{"key_id","revoked","valid_from","valid_until"?}]}`.

A signature made while a key was valid stays valid after rotation; a
revoked key verifies nothing.

## "Not configured"

Returns `{"ok":false,"reason":"not_configured","operation":"<name>"}`. The
certifier then emits an unsigned certificate, labelled `unsigned`, which
`certify.refuse_unsigned` turns into `NOT_CERTIFIED`; verification of an
unsigned certificate fails closed.

## Implementations

- `none` — not configured.
- `ssh` — OpenSSH signatures (`ssh-keygen -Y sign|verify`, namespace
  `terafactory`). Env: `TERA_SIGNING_SSH_KEY` (path to the private key —
  unencrypted, or loaded in `ssh-agent`), `TERA_SIGNING_KEYRING`.

`cosign` is planned (design.md §9.7) and not shipped until it has an
implementation, golden tests and a credentialed integration test.
