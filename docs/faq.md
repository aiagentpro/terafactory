# Frequently asked questions

## Is Terafactory hosted?

No. This repository is software you build and run yourself: on one machine,
or as a Team Server container you build from the repository. It needs no
account with Terafactory. On one machine the agent uses its own sign-in (or a
key of yours); on a Team Server it runs on credentials your organization saves
(`credentials.md`). A hosted service belongs to the commercial edition, Terafactory Enterprise.

## Which agents does it run?

Claude Code (over ACP) and Codex (the app-server) are proven against the real
agents. OpenCode (over ACP) has certified a reference ticket in a manual run,
without an integration test yet, so it is not claimed as proven. Cline, Kimi
Code and DSH can be selected in config but are not claimed as proven. Another
agent that speaks ACP or has an app-server can be added as a runner client
under `cli/src/harness/` (see the contract there). Terafactory ships no coding agent of its own. See the
table in the [README](../README.md#supported-agents-trackers-git-hosts-and-runners).

## Is it safe to let an agent run unattended?

It is bounded, not risk-free. On the host the agent runs under permission
tiers with a command, path and network allowlist, and nothing turns off its
approvals. Fully autonomous agent modes are used only inside a container,
gVisor or VM sandbox that the runner enforces; whether a session is sandboxed
is decided by the runner, never by the agent. The rules, HALT codes and trust
boundaries are in `factory/guardrails.md`. Secrets stay in the environment and
are redacted from logs. Run it on a machine and with credentials you are
willing to give an agent.

## What does CERTIFIED mean?

That the recorded evidence satisfied the policy on the default branch: the
required checks passed, the inspector's holdout tests passed, and no test was
removed. It does not mean the change is correct in every way, nor approved
for production. Certification fails closed: missing, stale, tampered or
policy-mismatched evidence is refused. A certificate says what it did not
prove too, for example `project_checks: none_required` when a project
requires no checks of its own.

## Can I check a certificate without Terafactory?

Yes. `terafactory certify verify <file> --policy-ref main` needs only the
certificate and the keyring, and the certificate is an in-toto predicate.

## How do I add checks?

Name each command under `project.commands` in `agentic.config.yaml` and
require it in `certify.required_gates` as `command.<name>`; a check passes
when its command exits 0. `terafactory bootstrap` can find and prove them for
you. For rules a command cannot express, write a pack:
[packs.md](packs.md). Both are walked through in [quickstart.md](quickstart.md).

## What happens when something goes wrong?

The ticket stops with a typed HALT that names one recovery (`resume`,
`repair_environment`, `correct_input`, `change_policy` or
`supersede_revision`). `terafactory status` lists stops;
[troubleshooting.md](troubleshooting.md) explains each.

## Does it send my code or data anywhere?

Not to Terafactory: there is no Terafactory service in this edition. Your code
goes to the git host, tracker and model provider you configure. Telemetry
sharing is opt-in; every field is listed in [data-inventory.md](data-inventory.md).

## What is the licence?

Apache-2.0 ([LICENSE](../LICENSE)). The name and logo are not licensed;
see the README's Trademarks section. Outside contributions come under
[CLA.md](../CLA.md).

## How is Terafactory Enterprise different?

It is the commercial edition: multi-organization hosting, regulatory packs and
operated sandboxes, with support; this open edition is complete on its own.
