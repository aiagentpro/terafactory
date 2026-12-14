# Notify adapter contract

Outbound notifications for terminal, HALT, release and rollback events
(FR-AUDIT-03, design.md §16.4). Selected by `project.notify` in
`agentic.config.yaml`. The caller (`cli/src/audit/notify.ts`) renders and
redacts the message; the adapter only delivers it.

## Functions

```
tera_notify_send  <channel> <subject> <body>
```

- `<channel>` — impl-specific destination (Slack channel ID or name);
  empty means the impl's configured default. Impls whose credential fixes
  the destination (a Discord webhook) ignore it.
- `<subject>` — one line. `<body>` — plain text / light markdown.
- Success: `{"ok":true,"operation":"send", ...}`.
- Failure: `{"ok":false,"reason":"<reason>", ...}` with a non-zero exit.
  Reasons: `env_not_set` (with `var`), `transport_error` (unreachable, or
  no response within `TERA_NOTIFY_TIMEOUT_S`, default 10s), and an
  impl-specific API error (`slack_api_error` with `error`,
  `discord_webhook_error` with `status`).

A delivery failure never blocks the outcome it reports; the caller
records it as a `notify.failed` event.

## "Not configured"

`none` returns `{"ok":true,"operation":"noop","channel":"...","subject":"..."}`
and logs the intent, so an audit shows what would have been sent.

## Implementations

- `none` — no-op (logged).
- `slack` — `chat.postMessage`. Env: `SLACK_BOT_TOKEN`, `SLACK_CHANNEL`
  (default channel). Text is capped at 3000 characters.
- `discord` — webhook. Env: `DISCORD_WEBHOOK_URL`. Content is capped at
  2000 characters (Discord's limit).
- `email` — SMTP through `curl`, TLS required. `<channel>` is the
  recipient's one address (anything that could start another header or
  recipient is refused, `bad_recipient`). Env: `SMTP_URL`
  (`smtps://host:465` or `smtp://host:587`), `SMTP_FROM`; optional
  `SMTP_USER`, `SMTP_PASSWORD`.

## Messages to one person

`cli/src/audit/people-notify.ts` sends a person's notifications through
`slack` (a direct message: `<channel>` is their member id) or `email`, as
each person chose on their profile, and records `notify.sent` /
`notify.failed` with `notification: person` and `to` (their sign-in id,
never their address).

Golden and failure-mode tests: `tests/adapters/notify.test.ts` (real
scripts, `curl` replaced on `PATH`).
