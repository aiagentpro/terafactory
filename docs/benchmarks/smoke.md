# Real-agent smoke runs

Written by `node --import tsx scripts/smoke.ts` before each release or demo. Each run must end CERTIFIED, merged by the factory and VERIFIED offline, on a fresh copy of the reference project and on a mature repository.

| When | terafactory installed (packed from) | Project | Ticket | Agents | Ended | Minutes | Pass |
|---|---|---|---|---|---|---|---|
| 2026-10-02 19:28 | 0.1.0-alpha.4 (5fdd3be) | fresh | DEMO-1 | claude-code builds, codex inspects | CERTIFIED, merged by the factory, VERIFIED | 2.0 | yes |
| 2026-10-02 19:28 | 0.1.0-alpha.4 (5fdd3be) | mature | AW-104 | as the repository's policy names | CERTIFIED, merged by the factory, VERIFIED | 8.9 | yes |
| 2026-10-03 12:04 | 0.1.0-alpha.4 (3da5f6f) | fresh | DEMO-1 | claude-code builds, opencode inspects | CERTIFIED, merged by the factory, VERIFIED | 3.7 | yes |
| 2026-10-03 12:04 | 0.1.0-alpha.4 (3da5f6f) | mature | AW-111 | as the repository's policy names | CERTIFIED, merged by the factory, VERIFIED | 5.4 | yes |
| 2026-10-04 12:46 | 0.1.0-alpha.4 (2523afe) | fresh | DEMO-1 | claude-code builds, opencode inspects | CERTIFIED, merged by the factory, VERIFIED | 1.8 | yes |
| 2026-10-04 12:46 | 0.1.0-alpha.4 (2523afe) | mature | - | as the repository's policy names | could not run: the floor refused the intake of AW-119: HTTP 404 {"ok":false,"failure_mode":"control.not_in_backlog","trace_id":"01a106f3-73e7-7e4a-a9f3-bc648bb858435","detail":"AW-119 is not waiting in the backlog (it may already be on the floor)","recovery_actions":[]} | 0.0 | **no** |
| 2026-10-04 13:15 | 0.1.0-alpha.4 (2523afe) | mature | AW-120 | as the repository's policy names | CERTIFIED in 4.5 min, then merged by aiagentpro (policy has auto_merge off), VERIFIED | 27.9 | yes |
