# Deploy adapter contract

Health, env-var inspection, promotion, and rollback against deploy
targets (Vercel, Fly, Render, Netlify, Kubernetes, custom HTTP, none).


## Functions (POSIX shell)

Frozen release-loop core (`docs/design.md` §10.2, FR-RELEASE-02 —
both take an idempotency key so duplicate delivery returns the
existing deployment rather than deploying twice):

```
tera_deploy_promote          <env> <revision> <idempotency_key>   # → {deployment_id, artifact, already_existed}
tera_deploy_rollback         <env> <to_revision> <idempotency_key>
```

Supplementary read-only helpers, not part of the frozen core:

```
tera_deploy_health_check     <env>
tera_deploy_get_env_vars     <env>
tera_deploy_get_latest_sha   <env>
tera_deploy_get_current_sha  <env>
tera_deploy_logs             <env> <since>
```

`<env>` is a string matching `project.environments[*].name` from
`agentic.config.yaml`.

Output: stdout JSON. `tera_deploy_get_env_vars` outputs an array of
`{name: string}` objects — never values. Principle B: secrets stay
in env, never in adapter output.

## "Not configured" mode

Returns the standard `not_configured` JSON shape. An empty
`project.environments` (or no environment reaching this adapter)
means the release loop never invokes it (Release Handoff
configuration — existing CI/CD or humans deploy after certification).

## v1 implementations

- `none` — all functions return `not_configured`. Used for projects
  that don't run the release loop.
- `vercel`, `fly` — shipped against the pre-freeze `promote <from_env>
  <to_env>` / `rollback <env> <to_sha>` signature (no idempotency
  key); tracked to update to the frozen signature above under `W7`.

`render`, `netlify`, `k8s`, `custom-url` — v2 backlog.
