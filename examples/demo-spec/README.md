# demo-spec — the reference project

A small product (`PRD.md`: a local-first TODO sync engine), a TypeScript
scaffold with one tested module, three described tickets in `kanban.md`
(one Ready, two waiting in Backlog for the floor's drag and drop), each
with acceptance criteria written as `AC` lines that name the test proving
them (they show under Spec & ACs and in the QA view),
and rules that every change must pass install, type check and tests. It
needs no tracker or git-host account (`tracker: none`, `git_host: none`).

## The demo, end to end

Needs Node 20.6+, git, and a coding agent: Claude Code (over its ACP
adapter, fetched by `npx`) or Codex (`codex app-server`), signed in. With
no sandbox here, the agent runs under the per-call permission tiers.
`docs/quickstart.md` has the same steps with the build of the engine
first; `npm run try` in a checkout does steps 1–4 for you.

```bash
# 1. Install the engine (from a checkout: npm ci, npm run build:floor:open,
#    npm pack --ignore-scripts) and copy the project into its own repository
npm i -g ./terafactory-*.tgz
cp -r examples/demo-spec ~/tera-demo && cd ~/tera-demo
git init -q -b main && git add -A && git commit -qm "reference project"

# 2. Choose the agent: set factory.harness to claude-code or codex in
#    agentic.config.yaml, then commit. WORKFLOW.md already names each
#    agent's command, so nothing else changes when you switch.

# 3. Turn signing on — key outside the repo, public key in the keyring
terafactory signing init --commit
terafactory signing status               # "New certificates will be signed."

# 4. Open the floor (another terminal) and sign in as operator
terafactory floor                        # http://127.0.0.1:7433

# 5. Hand it work: on the floor, drag DEMO-2 from Backlog onto Planned
#    (or press its Send to factory button). DEMO-1 is already Ready.

# 6. Run the factory: press Start the line on the floor, or in a terminal
terafactory run                          # the floor and the line, until Ctrl-C (--no-ui: the loop alone; --once: one pass)
```

What happens per ticket: a worktree on branch `tera/<ticket>`, the agent
reads `WORKFLOW.md`, `AGENTS.md` and the ticket, writes code and tests, the
loop commits it, runs `npm install`, `npm run typecheck` and `npm test` with
the commands from `main`, feeds any failure back to the agent, certifies
and signs the result, and merges it into `main` (`auto_merge: true`, local
merge queue); the ticket's card moves to Done. Each ticket takes a few
minutes with a real agent.

## Check the proof

```bash
CERT=$(ls .terafactory/certificates/*/*.json | grep -v intoto | head -1)
terafactory certify verify "$CERT" --policy-ref main    # VERIFIED, signed by <key>
terafactory audit verify                                # every event chain intact
```

Tamper with it. Work on a copy so the original keeps verifying: change only
the value of `signature.sig` (its first character, say), leaving every key as
it is.

```bash
node -e 'const fs=require("fs"),c=JSON.parse(fs.readFileSync(process.argv[1]));
c.signature.sig=(c.signature.sig[0]=="A"?"B":"A")+c.signature.sig.slice(1);
fs.writeFileSync("/tmp/tampered.json",JSON.stringify(c))' "$CERT"
terafactory certify verify /tmp/tampered.json --policy-ref main
# terafactory/certify verify: NOT VERIFIED — certificate: signature_invalid   (exit 1)
```

Changing any other value the signature covers (the verdict, a gate outcome)
gives the same `signature_invalid`. Adding, removing or renaming a key is not
a tamper test: the certificate then fails its schema and `verify` says
`malformed certificate` instead. Editing an evidence file under
`.terafactory/evidence/` makes `verify` report `evidence: content_hash_mismatch`;
recomputing with `terafactory certify --subject tera/DEMO-1 --policy-ref main`
throws the edited record out and the verdict is FAILED.

## Without an agent (CI)

With `factory.harness: none` (the committed default) the loop runs with no
agent: `terafactory run --once` takes DEMO-1 to `verifying`, runs no
checks and certifies nothing, because the none agent changes nothing; the
lesson in `AGENTS.memory.md` is `NOT_RUN`. Running it again skips the
tickets: intake is idempotent. The negative corpus lives in
`examples/seeded-failures/`.
