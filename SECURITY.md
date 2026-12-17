# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| pre-v1 | Active development; security fixes go on `main` |

Once v1 ships, the supported-versions matrix will expand here.

## Reporting a vulnerability

**Do not file public GitHub issues, pull requests or discussions for security
vulnerabilities.**

Report privately through GitHub: open the repository's **Security** tab,
choose **Report a vulnerability**, and describe the problem, the version or
commit, and how to reproduce it. Only you and the maintainer see the report.

GitHub private vulnerability reporting is switched on for the repository
before it is made public; this repository cannot be reported to that way
while it is private. If the **Report a vulnerability** button is not shown to
you, open a public issue titled only "security contact request", with no
details, and the maintainer will arrange a private channel.

terafactory is maintained by one person, so these are targets, not
guarantees:

- Acknowledge a report within **7 days**.
- Give an initial assessment within **30 days**.
- Coordinate disclosure with the reporter; the default window is **90 days**
  from the report, shorter for a fix that is ready, longer only by agreement.

Reports are credited in the advisory unless the reporter asks otherwise.

## What's in scope

In scope:

- terafactory's own code: the engine (`cli/`), the adapters and schemas
  (`factory/adapters/`, `factory/schema/`), the Team
  Server (`cli/src/server/`, `factory/server/`), the session images and egress proxy
  (`factory/runner/`), and the floor's browser client (`floor-client/`).
- Escaping a ticket's sandbox: reaching the host, another ticket's
  sandbox, the platform's own services or the model keys the egress proxy
  holds.
- One organization reading or changing another's data, or a role doing
  what the server should refuse it.
- Trust-boundary regressions: secret leakage in logs, evidence or lessons;
  a certificate verifying when it should not; policy read from the change
  under test.

## What's out of scope

- Vulnerabilities in the customer's own repositories and the code agents
  write in them, beyond the factory's gates.
- Bugs in the coding agents themselves (Claude Code, Codex, and others)
  unrelated to terafactory's use of them: report them upstream.
- Bugs in upstream skill frameworks unrelated to terafactory's
  integration: report them upstream.

## Hardening checklist

Per `factory/guardrails.md` §7 (trust boundaries) and the contributing
rule that secrets live only in the environment:

- Secrets live exclusively in environment variables or the platform's
  credential store; agents' model keys stay in the egress proxy and never
  enter a sandbox.
- Adapters never log secret values; `tera_log` redacts known patterns.
- The audit log, halt log and lessons pass through redaction before write.
- A pre-commit hook and CI scan every change for committed secrets.
- Each ticket runs in its own gVisor sandbox. Its only way out is the
  egress proxy, which refuses private, loopback and link-local addresses,
  cloud metadata and the platform's own services (ADR-092).
- With no sandbox (development only), agents run under the per-call
  permission tiers and never with a bypass-all flag.
- Every role restriction is enforced on the server, and each
  organization's rows are fenced by row-level security (ADR-080).
- Bash adapter scripts use `set -euo pipefail` and are linted by
  shellcheck.

## Disclosure history

None yet. This file will be updated as advisories are published.
