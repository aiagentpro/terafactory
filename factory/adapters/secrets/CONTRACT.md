# Secrets adapter contract

Read project secrets from the configured secret store. The adapter
NEVER outputs the secret value; it ensures the named env var is set in
the calling process and outputs only the env-var name + "ok".

Principle B
(secrets only in env) is enforced here.

## Functions

```
tera_secrets_load            <name>     # ensures env var <name> is exported
tera_secrets_check           <name>     # exit 0 iff <name> is non-empty
```

## "Not configured" / "missing"

- `tera_secrets_load missing_var` → exits non-zero, logs which var is
  missing (name only, never value).

## v1 implementations

- `env-file` — reads from `.env` / `.env.<environment>` (gitignored).
- (`vault`, `doppler`, `1password`, `ssm` — v2 backlog.)
