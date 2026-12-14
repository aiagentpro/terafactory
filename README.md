# terafactory

terafactory is an autonomous software factory you run yourself. It polls a
tracker (GitHub, Jira or Linear), gives each ticket its own workspace, runs
your coding agent (Codex, Claude Code) in it, publishes the change as a pull
request, and certifies it with evidence: typed gates, a signed certificate,
and a provenance record for every attempt. A floor in the browser shows the
line, with a view per role.

The coding agent owns the inner loop. terafactory decides what runs where,
what proof a change must carry, and whether it is certified. `CERTIFIED` is
never production approval, and certification fails closed.

## Try it with no accounts

`examples/demo-spec` is a small reference project that needs no tracker,
git-host or model account (`tracker: none`, `git_host: none`); only a coding
agent you are signed in to, Claude Code or Codex. Its `README.md` walks one
ticket from the board to a certified merge. `docs/` covers connecting a
tracker and a git host.

## Status

Proven against real systems: the loop with the Codex app-server and Claude
Code over ACP, GitHub and Jira intake, certification and signing, and the
local, Docker and Kubernetes runners (each has a credentialed integration
test under `tests/integration/`, gated by environment variables).

Not yet proven: the Fargate runner is built with golden tests only, and
adapters without a credentialed test are not claimed as supported. A pull
request certified outside the loop carries a thinner provenance record than
one the factory built.

## Contributing

Read `CONTRIBUTING.md`. Outside contributions come under the agreement in
`CLA.md`. Report vulnerabilities as `SECURITY.md` describes.

## Licence

Apache-2.0. See `LICENSE` and `NOTICE`. The name terafactory is a trademark
of its owner; the licence grants no right to use it.
