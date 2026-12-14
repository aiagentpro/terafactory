# conformance/reference-unit

The one unit every coding agent terafactory drives must complete the same
way (W3-RUNNER-011, PRD §10.6 exit evidence item 3): ticket `CONF-1` asks
the agent to make `npm test` pass by implementing `src/slugify.js`. The
correct terminal outcome is the unit reaching `verifying` with the
repository's own test suite green in the unit's worktree — judged by
running the tests, not by the agent's report.

`tests/integration/harness-conformance.test.ts` runs it through
`terafactory run --once` once per agent (Codex over the app-server
protocol; Claude Code over ACP). It launches real agents and spends real
credits, so it runs only with `TERA_CONFORMANCE=1` and each agent's
command available.
