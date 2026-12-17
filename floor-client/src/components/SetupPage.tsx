// Setting a repository up from the browser: the one screen the
// floor shows until agentic.config.yaml exists. It says what setup writes,
// with the name and branch taken from the repository, refuses what it cannot
// commit cleanly, and hands over to Connections, Settings and the board. An
// empty folder or repository can start with the example project instead
//, straight to the board.

import { at } from "../base.ts";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ExampleStatus } from "../../../cli/src/services/setup.ts";
import { chooseSetupBase, fetchMe, fetchSetup, runExampleSetup, runSetup, type SetupView } from "../api.ts";
import { Link } from "./Link.tsx";

// How long to wait for the full floor after setup, polling this often.
const TAKEOVER_POLL_MS = 500;
const TAKEOVER_TRIES = 40;

export function SetupForm({ status, onDone, onStatus = () => undefined }: { status: SetupView; onDone: (next: string) => void; /** The setup as it stands after another branch is chosen. */ onStatus?: (s: SetupView) => void }): JSX.Element {
  const [name, setName] = useState(status.name);
  const [samples, setSamples] = useState(false);
  const [direct, setDirect] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = !status.git ? "This folder is not a git repository. Run terafactory inside the repository you want to set up."
    : !status.branch ? "No branch is checked out. Check out the default branch, then reload."
    : status.dirty.length > 0 ? `Commit or stash your changes first, so the setup commit holds only the setup: ${status.dirty.join(", ")}.`
    : null;
  const submit = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    const r = await runSetup(name, samples, direct && !status.hosted);
    if (!r.ok) {
      setBusy(false);
      return setProblem(r.detail);
    }
    onDone(r.body.next);
  };
  return (
    <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {blocked && <p class="notice" role="alert">{blocked}</p>}
      <div class="connection__field">
        <label for="setup-name">Project name</label>
        <input id="setup-name" class="text-input" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      </div>
      {(status.branches ?? []).length > 1 ? (
        <div class="connection__field">
          <label for="setup-base">Default branch <span class="muted">(where tickets' pull requests go, and whose rules certification trusts)</span></label>
          <select id="setup-base" class="text-input mono" value={status.branch ?? ""} disabled={busy} onChange={(e) => {
            const base = (e.target as HTMLSelectElement).value;
            setBusy(true);
            setProblem(null);
            void chooseSetupBase(base).then((r) => { setBusy(false); if (r.ok) onStatus(r.body); else setProblem(r.detail); });
          }}>
            {status.branches!.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
        </div>
      ) : (
        <dl class="ran-by">
          <div><dt>Default branch</dt><dd class="mono">{status.branch ?? "none checked out"}</dd></div>
        </dl>
      )}
      <p class="muted">{status.hosted ? `Setup writes nothing to your repository: what it decides is kept with this project's settings in Terafactory. The first change your repository sees is a ticket's own pull request into ${status.branch ?? "the default branch"}.` : `Setup writes ${status.writes.join(", ")} (keeping any you already have) and commits them ${(status.branches ?? []).length === 0 ? `on ${status.branch ?? "the default branch"}` : direct ? `straight to ${status.branch ?? "the default branch"}` : `on a branch of their own, with a pull request into ${status.branch ?? "the default branch"} for you to review and merge`}.${status.hosted ? "" : " Your agent CLIs and their sign-in stay yours; Settings checks them."}`}</p>
      {(status.decisions ?? []).length > 0 && (
        <section aria-labelledby="setup-decides">
          <h2 id="setup-decides">What setup decides for you</h2>
          <p class="muted">{status.hosted ? "From this repository and your organization's connections; change any of them later in Settings or Connections." : "From this repository and this machine; change any of them later in Settings or Connections."}</p>
          <dl class="ran-by setup-decisions">
            {status.decisions!.map((d) => <div key={d.setting}><dt>{d.setting}</dt><dd><strong>{d.value}</strong> <span class="muted">{d.why}</span></dd></div>)}
          </dl>
        </section>
      )}
      {!status.hosted && <label class="connection__check">
        <input type="checkbox" checked={samples} onChange={(e) => setSamples((e.target as HTMLInputElement).checked)} />
        {" Add a sample sign-in for each role, to see each role's view (local sign-in, for development; change people later in Settings)"}
      </label>}
      {!status.hosted && (status.branches ?? []).length > 0 && <label class="connection__check">
        <input type="checkbox" checked={direct} onChange={(e) => setDirect((e.target as HTMLInputElement).checked)} />
        {` Commit straight to ${status.branch ?? "the default branch"}, without a pull request. If the branch is protected, a pull request is opened instead.`}
      </label>}
      {problem && <p class="notice connection__status--bad" role="alert">{problem}</p>}
      <div class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={busy || blocked !== null}>{busy ? "Setting up…" : "Set up this repository"}</button></div>
    </form>
  );
}

const AGENT_LABEL: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex" };

/** The example project: a small product with three tickets, the chosen agent and signing, committed in one step. */
export function ExampleForm({ example, onDone }: { example: ExampleStatus; onDone: (next: string) => void }): JSX.Element {
  const firstReady = example.agents.find((a) => a.ready)?.agent ?? "none";
  const [agent, setAgent] = useState<string>(firstReady);
  const [sign, setSign] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    const r = await runExampleSetup(agent, sign);
    if (!r.ok) {
      setBusy(false);
      return setProblem(r.detail);
    }
    onDone(r.body.next);
  };
  return (
    <form class="connection__form" aria-labelledby="example-title" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h2 id="example-title">Start with the example project</h2>
      <p class="muted">A small TODO sync engine with three tickets, each with acceptance criteria that name the test proving them. It needs no tracker, git host or cloud account: the factory builds each ticket with your agent, checks it, signs a certificate and merges it here.</p>
      <fieldset class="connection__field">
        <legend>Agent that builds the tickets</legend>
        {example.agents.map((a) => (
          <label key={a.agent}>
            <input type="radio" name="example-agent" value={a.agent} checked={agent === a.agent} disabled={!a.ready} onChange={() => setAgent(a.agent)} />
            {`${AGENT_LABEL[a.agent] ?? a.agent} `}<span class="muted">{a.ready ? `ready${a.version ? `, ${a.version}` : ""}` : `not ready: ${a.fix ?? "not installed"}`}</span>
          </label>
        ))}
        <label>
          <input type="radio" name="example-agent" value="none" checked={agent === "none"} onChange={() => setAgent("none")} />
          {"No agent yet "}<span class="muted">the line runs but builds nothing; choose one later in Settings</span>
        </label>
      </fieldset>
      <fieldset class="connection__field">
        <legend>Certificates</legend>
        <label>
          <input type="checkbox" checked={sign} onChange={(e) => setSign((e.target as HTMLInputElement).checked)} />
          {"Sign them "}<span class="muted">creates a key in ~/.config/terafactory/keys, outside the repository, and commits its public half</span>
        </label>
      </fieldset>
      {problem && <p class="notice connection__status--bad" role="alert">{problem}</p>}
      <div class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={busy}>{busy ? "Setting up…" : "Start with the example project"}</button></div>
    </form>
  );
}

/** Waits for the full floor to answer, then goes to `next`. */
async function takeOver(next: string): Promise<void> {
  for (let i = 0; i < TAKEOVER_TRIES; i++) {
    const r = await fetchMe().catch(() => null);
    if (r?.kind === "ok" && !r.me.setup_required) {
      window.location.assign(at(next));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, TAKEOVER_POLL_MS));
  }
  // Under the project's own address on the platform.
  window.location.assign(at(next));
}

export function SetupPage({ initial = null }: { initial?: SetupView | null }): JSX.Element {
  const [status, setStatus] = useState<SetupView | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!initial) void fetchSetup().then((r) => (r.ok ? setStatus(r.body) : setProblem(r.detail)));
  }, []);
  if (problem) return <p class="notice">{`Setup could not load: ${problem}.`}</p>;
  if (!status) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading setup"></div>;
  const example = status.example?.allowed ? status.example : null;
  const done = (next: string): void => void takeOver(next);
  return (
    <section class="connections" aria-labelledby="setup-title">
      <h1 id="setup-title">{example?.init || !status.git ? "Start here" : "Set up this repository"}</h1>
      {example && <ExampleForm example={example} onDone={done} />}
      {/* An empty folder that is not a repository of its own has nothing of its own to set up. */}
      {(!example || (status.git && !example.init)) && (
        <>
          {example && <h2>Or set up this repository as it is</h2>}
          <SetupSteps at="setup" />
          <SetupForm status={status} onDone={done} onStatus={setStatus} />
        </>
      )}
    </section>
  );
}

const STEPS = [["setup", "Set up", null], ["connections", "Connect the tracker, git host and signing", "/connections?setup=1"], ["settings", "Choose the agent and checks", "/settings?setup=1"], ["prove", "Prove the environment", "/environment?setup=1"], ["board", "Start the line on the board", "/"]] as const;

/** Where a first-time setup stands, from setup to the board; `held` stands in for the next step until this one is decided. */
export function SetupSteps({ at, held }: { at: (typeof STEPS)[number][0]; held?: JSX.Element }): JSX.Element {
  const index = STEPS.findIndex(([id]) => id === at);
  const next = STEPS[index + 1];
  return (
    <nav class="setup-steps" aria-label="Setting up">
      <ol>
        {STEPS.map(([id, label], i) => <li key={id} class={i < index ? "setup-steps__done" : i === index ? "setup-steps__now" : ""} aria-current={i === index ? "step" : undefined}>{label}</li>)}
      </ol>
      {held ?? (next && at !== "setup" && <Link href={next[2]!}>{`Next: ${next[1]}`}</Link>)}
    </nav>
  );
}
