# Observability adapter contract

Read-only access to logs / metrics / error rates from production
observability tools. Used by release (canary gates) and v2 operate.


## Functions

Frozen release-loop core (`docs/design.md` §10.2):

```
tera_observability_health    <env> <signal_id> <window>   # → {signal_id, value, threshold, decision: PASS|FAIL|INCONCLUSIVE}
```

`signal_id` names one of the adapter's underlying signal sources
(`error_rate`, `latency_p95`, `alarm_count`, ...); the health check
loads the matching entry from `release.health[]`
(`agentic.config.yaml`) for its `threshold`/`window_s`/`soak_s` and
computes the `decision` itself — it never returns a bare metric value
with no decision, so the release loop never has to embed threshold
logic outside policy.

Supplementary read-only signal-source helpers, not part of the frozen
core (an implementation may call these internally to answer
`tera_observability_health`, or expose them for other tooling):

```
tera_observability_error_rate     <env> <window>
tera_observability_latency_p95    <env> <window>
tera_observability_alarm_count    <env> <window>
```

`<window>` is an ISO 8601 duration (`PT15M`, `PT1H`, `P1D`).

## v1 implementations

- `none` — returns `not_configured`. The release loop's health gate
  HALTs when a signal in `release.health[]` has no configured
  adapter.
- `sentry` — shipped against the pre-freeze `error_rate`/
  `latency_p95`/`alarm_count` signature with no `tera_observability_health`
  entry point; tracked to add the frozen signature under `W7`.
