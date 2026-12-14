// The environment page (BOOT.7, BOOT.9, BOOT.11): the first thing a person
// sees terafactory do with their repository. It reads the project, runs its
// own install, build and tests, repairs what stops them, and shows each of
// those as it happens, from the bootstrap's event log (ADR-051). Where the
// commands run is said before anything runs; on the hosted platform, why
// nothing can run here yet is said in place of the button.

import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { BootstrapView } from "../../../cli/src/services/bootstrap-control.ts";
import type { BootstrapLive, LiveLane, LiveRepair, LiveStep } from "../../../cli/src/bootstrap/stream.ts";
import { duration } from "../../../cli/src/bootstrap/progress.ts";
import { fetchBootstrap, runBootstrap, subscribeBootstrap } from "../api.ts";
import { FindingRow } from "./BootstrapPanel.tsx";
import { Link } from "./Link.tsx";

// The running clock's tick: whole seconds are what a person reads.
const CLOCK_MS = 1_000;

const STEP_NAME: Readonly<Record<string, string>> = { install: "Install", build: "Build", test: "Test", holdout_canary: "Canary" };
const where = (dir: string): string => (dir === "." ? "the project" : dir);

const UNIT_WORDS: Readonly<Record<"files" | "packages" | "percent", (n: number) => string>> = {
  files: (n) => `${n} test ${n === 1 ? "file" : "files"} done`,
  packages: (n) => `${n} ${n === 1 ? "package" : "packages"} done`,
  percent: (n) => `${n}% done`,
};

/** What one station says: waiting, running for how long, or how it ended. */
function stationWords(s: LiveStep, now: number): string {
  switch (s.state) {
    case "pending": return "waiting";
    case "running": {
      const clock = s.started_at ? `running ${duration(Math.max(0, now - Date.parse(s.started_at)))}` : "running";
      return s.progress ? `${clock}, ${UNIT_WORDS[s.progress.unit](s.progress.done)}` : clock;
    }
    case "unfinished": return s.progress ? `ran as a sample, ${UNIT_WORDS[s.progress.unit](s.progress.done)}` : "ran as a sample";
    case "skipped": return "skipped";
    case "pass": return s.tests ? `${s.tests.total} tests pass` : "passed";
    case "tests_failed": return s.tests ? `${s.tests.failed} of ${s.tests.total} fail on the base` : "some tests fail on the base";
    case "no_tests": return "no tests found";
    case "timeout": return "timed out";
    case "environment": return "could not run";
  }
}

const tone = (s: LiveStep["state"]): string => (s === "pass" || s === "unfinished" ? "pass" : s === "tests_failed" ? "base" : s === "running" ? "running" : s === "pending" || s === "skipped" ? "idle" : "stop");

function Station({ s, now }: { s: LiveStep; now: number }): JSX.Element {
  return (
    <li class={`station station--${tone(s.state)} station--at-${s.step}`} aria-label={`${STEP_NAME[s.step] ?? s.step}: ${stationWords(s, now)}`}>
      <span class="station__name">{STEP_NAME[s.step] ?? s.step}</span>
      <span class="station__state">{stationWords(s, now)}</span>
      {s.duration_ms !== undefined && s.state !== "skipped" && <span class="station__time">{duration(s.duration_ms)}</span>}
    </li>
  );
}

function Lane({ lane, now }: { lane: LiveLane; now: number }): JSX.Element {
  const failed = lane.steps.find((s) => s.state === "environment" || s.state === "timeout" || s.state === "no_tests");
  const second = lane.checks.find((c) => c.purpose === "flaky_check");
  const canary = lane.checks.find((c) => c.purpose === "canary");
  const sampled = lane.steps.some((s) => s.state === "unfinished");
  return (
    <li class="lane">
      <div class="lane__who"><span class={lane.dir === "." ? "lane__dir lane__dir--root" : "lane__dir"}>{where(lane.dir)}</span><span class="lane__stack">{lane.stack}</span></div>
      {/* A service with no tests is proven by its build alone, after the recipe: those are its stations. */}
      <ol class="lane__stations">{(lane.steps.length > 0 ? lane.steps : lane.checks.filter((c) => c.purpose === "build_check")).map((s) => <Station key={s.step} s={s} now={now} />)}</ol>
      {failed && (
        <div class="lane__why">
          <p>{`${STEP_NAME[failed.step] ?? failed.step} stopped${failed.signature ? `: ${failed.signature}` : ""}`}</p>
          {failed.tail && <details><summary>Its last output</summary><pre class="live-pre">{failed.tail}</pre></details>}
        </div>
      )}
      {sampled && <p class="lane__checks">{"Its tests were run as a sample and cut off at the limit, to show they run here. The whole suite is your CI's to run on each pull request."}</p>}
      {(second || canary) && (
        <p class="lane__checks">
          {second && (second.state === "running" ? "Running the tests a second time to find flaky ones…" : second.state === "pass" || second.state === "tests_failed" ? "Its tests ran a second time, to tell flaky tests from failing ones." : "The second run of the tests could not run.")}
          {canary && ` ${canary.state === "pass" ? "Its holdout runner passed its canary, so hidden tests can run here." : canary.state === "running" ? "Proving a holdout runner with a canary test…" : "Its holdout runner did not pass a canary and is left out."}`}
        </p>
      )}
    </li>
  );
}

function ReadBand({ live }: { live: BootstrapLive }): JSX.Element {
  const d = live.discovered;
  return (
    <section class="read-band" aria-labelledby="read-title">
      <h2 id="read-title">What it read</h2>
      {!d ? <p class="read-band__line">Reading the repository at {live.base_revision ? <code>{live.base_revision.slice(0, 12)}</code> : "its default branch"}…</p> : (
        <ul class="read-band__lines">
          <li>{`${d.workspaces.length} ${d.workspaces.length === 1 ? "place" : "places"} to build and test: `}{d.workspaces.map((w, i) => <span key={w.dir}>{i > 0 && ", "}{w.dir === "." ? "the project" : <code>{w.dir}</code>}{` (${w.stack})`}</span>)}</li>
          {d.toolchains.map((t) => <li key={t.name}>{`${t.name} ${t.version}`}{t.source ? <>{", as "}<code>{t.source}</code>{" says"}</> : ", the default"}</li>)}
          {d.services.length > 0 && <li>{"Services it starts for the tests: "}{d.services.map((s, i) => <span key={s.name}>{i > 0 && ", "}{s.name} <code>{s.image}</code></span>)}</li>}
          {d.env.length > 0 && <li>{`${d.env.length} environment variable${d.env.length === 1 ? "" : "s"} by name, never by value: `}{d.env.slice(0, 6).map((e, i) => <span key={e.name}>{i > 0 && ", "}<code>{e.name}</code></span>)}{d.env.length > 6 ? ", …" : ""}</li>}
          {d.system_packages.length > 0 && <li>{"System packages: "}{d.system_packages.join(", ")}</li>}
          {d.uncovered.length > 0 && <li>{`No build or test command found for ${d.uncovered.join(", ")}.`}</li>}
        </ul>
      )}
    </section>
  );
}

function resultWords(r: LiveRepair): string {
  if (r.status === "refused") return `Not applied: ${r.problems?.[0] ?? "the answer was not a valid change to the recipe"}.`;
  if (r.stage === "holdout") return "Added holdout runners, proven by a canary before they are kept.";
  if (r.result === undefined) return r.status === "applied" ? "Running the project again with it…" : "Applying it…";
  if (r.result === "green" || r.result === "green_with_baseline") return "Then everything ran.";
  if (r.result === "needs_input") return "Then only things a person must supply were left.";
  return "It still did not all run, so it tried again.";
}

function Repairs({ repairs }: { repairs: readonly LiveRepair[] }): JSX.Element {
  return (
    <section class="repairs" aria-labelledby="repairs-title">
      <h2 id="repairs-title">What it repaired</h2>
      <ol class="repairs__list">
        {repairs.map((r, i) => (
          <li key={`${r.iteration}-${r.stage}-${i}`} class={`repair repair--${r.status}`}>
            <p class="repair__round">{r.stage === "holdout" ? "Holdout runners" : `Round ${r.iteration}`}<span class="repair__by">{r.source === "known_tool" ? "a known fix" : "your agent, read-only"}</span></p>
            {r.addressing.length > 0 && <p><span class="repair__label">Saw</span>{r.addressing.slice(0, 3).map((a) => `${STEP_NAME[a.step] ?? a.step} in ${where(a.workspace)}${a.signature ? `: ${a.signature}` : ""}`).join("; ")}</p>}
            {r.ops.length > 0 && <p><span class="repair__label">Changed</span>{r.ops.map((o, j) => <code key={j}>{o}</code>)}</p>}
            <p class="repair__result">{resultWords(r)}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function ProofCard({ live, view }: { live: BootstrapLive; view: BootstrapView }): JSX.Element | null {
  const f = live.finished;
  if (!f || f.state !== "finished") return null;
  const repairs = live.repairs.filter((r) => r.status === "applied" && r.stage === "repair").length;
  const b = f.baseline;
  const facts: [string, string][] = [
    ...(b && b.partial ? [["sampled", "its tests ran, not the whole suite"] as [string, string]] : []),
    ...(f.ci?.state === "read" ? [[`${f.ci.passing ?? 0}/${(f.ci.passing ?? 0) + (f.ci.failing ?? 0)}`, `of your CI's checks pass on ${view.base}`] as [string, string]] : []),
    ...(b && b.tests_ran && !b.partial && b.total > 0 ? [[String(b.total - b.failing), "tests pass"] as [string, string]] : []),
    ...(b && !b.tests_ran ? [["0", "tests ran"] as [string, string]] : []),
    ...(b && b.failing > 0 ? [[String(b.failing), `fail on ${view.base} already`] as [string, string]] : []),
    ...(b && b.flaky > 0 ? [[String(b.flaky), "flaky"] as [string, string]] : []),
    [String(repairs), repairs === 1 ? "repair" : "repairs"],
    [duration(f.duration_ms), "start to finish"],
    ...(f.cost_usd !== undefined && f.cost_usd > 0 ? [[`$${f.cost_usd.toFixed(2)}`, view.where.worker ? "on your organization's model key" : "on your model key"] as [string, string]] : []),
  ];
  return (
    <section class={`proof proof--${view.readiness.tone}`} aria-labelledby="proof-title">
      <h2 id="proof-title" class="visually-hidden">The proof</h2>
      <dl class="proof__facts">{facts.map(([v, k]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      {live.converged && <p class="proof__digest">Recipe <code>{live.converged.recipe_digest.slice(0, 19)}</code>{` on ${view.base} at `}<code>{(live.base_revision ?? "").slice(0, 12)}</code>{`, ran ${live.execution === "container" ? "in a container" : "on this machine"}.`}</p>}
    </section>
  );
}

/** Whether opening the page during setup starts the proof by itself: only in a container, only before any run, only once (BOOT.9). */
export function startsByItself(view: BootstrapView, settingUp: boolean, alreadyStarted: boolean): boolean {
  return settingUp && !alreadyStarted && view.where.execution === "container" && view.where.can_start && view.run.state === "idle" && view.live === null;
}

const elapsed = (live: BootstrapLive | null, running: boolean, now: number): string | null => {
  if (!live) return null;
  if (live.finished) return duration(live.finished.duration_ms);
  return running ? duration(Math.max(0, now - Date.parse(live.started_at))) : null;
};

export function EnvironmentPage({ settingUp = false, initial = null }: { settingUp?: boolean; /** A view to show before the stream's first, for tests. */ initial?: BootstrapView | null }): JSX.Element {
  const [view, setView] = useState<BootstrapView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const autoStarted = useRef(false);
  useEffect(() => subscribeBootstrap((v) => { setView(v); setError(null); }, setError), []);
  const running = view?.run.state === "running" || view?.run.state === "queued";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(t);
  }, [running]);
  const start = async (write: boolean): Promise<void> => {
    setBusy(true);
    const r = await runBootstrap(write);
    setBusy(false);
    if (!r.ok) return setError(r.detail);
    // Queued for a worker changes nothing on disk yet: the view is read once so the page says it is waiting.
    const v = await fetchBootstrap();
    if (v.ok) setView(v.body);
  };
  // Setting up with a container sandbox, nothing run yet: the proof starts by itself, once (BOOT.9). On this machine it waits for a click.
  useEffect(() => {
    if (!view || !startsByItself(view, settingUp, autoStarted.current)) return;
    autoStarted.current = true;
    void start(true);
  }, [settingUp, view]);

  if (error && !view) return <p class="notice connection__status--bad" role="status">{`The environment could not be read: ${error}`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Reading the environment"></div>;
  const live = view.live;
  const open = view.findings.filter((f) => f.status === "open");
  const handled = view.findings.filter((f) => f.status !== "open" && f.status !== "resolved");
  const clock = elapsed(live, running, now);
  const r = view.readiness;
  return (
    <section class="env" aria-labelledby="env-title">
      <header class="env__head">
        <h1 id="env-title">Prove the environment</h1>
        <p class="env__lead">{`terafactory runs this repository's own install, build and tests on ${view.base}, repairs what stops them without touching your code, and keeps the proof every ticket starts from.`}</p>
      </header>

      <div class={`verdict verdict--${r.tone}`} role="status" aria-live="polite">
        <span class="verdict__lamp" aria-hidden="true"></span>
        <div class="verdict__text">
          <p class="verdict__headline">{r.headline}</p>
          {r.detail && <p class="verdict__detail">{r.detail}</p>}
          {r.asks.length > 0 && <ul class="verdict__asks">{r.asks.map((a) => <li key={a.name}><code>{a.name}</code>{` ${a.why}`}</li>)}</ul>}
        </div>
        {clock && <p class="verdict__clock" aria-label={`${running ? "Running for" : "Took"} ${clock}`}>{clock}{running && live ? <span>{live.test_soft_cut_minutes && live.test_smoke_minutes ? ` · tests are sampled for ${live.test_soft_cut_minutes} to ${live.test_smoke_minutes} min` : live.test_smoke_minutes ? ` · tests are sampled for up to ${live.test_smoke_minutes} min` : live.max_wall_minutes ? ` · gives up after ${live.max_wall_minutes} min` : ""}</span> : null}</p>}
      </div>

      {running && (
        <p class="notice notice--wait" role="status">
          {"You do not have to wait here. The proof runs on its own and this page says when it is ready; the rest of setup, and the board, do not depend on it. "}
          <Link href="/">{settingUp ? "Start the line on the board" : "Open the board"}</Link>
        </p>
      )}
      {!view.where.can_start ? (
        <p class="notice notice--wait" role="status">{view.where.why_not}</p>
      ) : (
        <div class="env__start">
          <p class="env__where">{view.where.worker
            ? "It runs on terafactory's workers, in your organization's sandbox: the repository its only mount, nothing private reachable. Repairs are asked of your organization's agent on its own model key, read-only, and what they cost counts in its monthly spend."
            : view.where.execution === "container"
            ? "It runs in a container, with the repository its only mount and the sandbox's own network rules."
            : "No container sandbox is configured, so it runs the project's commands on this machine, the way its own checks run here, with your credentials kept out of their environment."}</p>
          <div class="connection__actions">
            <button type="button" class="action__button action__button--primary" disabled={busy || running} onClick={() => void start(true)}>{view.run.state === "queued" ? "Waiting for a worker…" : running ? "Proving…" : live ? "Prove it again and record the recipe" : "Prove it and record the recipe"}</button>
            <button type="button" class="action__button" disabled={busy || running} onClick={() => void start(false)}>Prove it without recording</button>
          </div>
          <p class="field__hint">Recording puts the proven recipe on the policy branch as a change for you to review. Nothing is recorded unless the project's own commands agree.</p>
        </div>
      )}
      {error && view && <p class="notice connection__status--bad" role="status">{error}</p>}

      {live && <ReadBand live={live} />}
      {live && live.lanes.length > 0 && (
        <section class="lanes" aria-labelledby="lanes-title">
          <h2 id="lanes-title">{live.iteration > 0 ? `What it ran, round ${live.iteration}` : "What it ran"}</h2>
          <ol class="lanes__list">{live.lanes.map((l) => <Lane key={l.dir} lane={l} now={now} />)}</ol>
        </section>
      )}
      {live && live.repairs.length > 0 && <Repairs repairs={live.repairs} />}
      {live && <ProofCard live={live} view={view} />}

      {(open.length > 0 || handled.length > 0) && (
        <section class="env__findings" aria-labelledby="findings-title">
          <h2 id="findings-title">{open.length > 0 ? `What it could not fix by itself (${open.length})` : "What it could not fix by itself"}</h2>
          {open.length > 0 && <ul class="findings">{open.map((f) => <FindingRow key={f.id} f={f} tracker={view.tracker} onChanged={() => undefined} />)}</ul>}
          {handled.length > 0 && <p class="field__hint">{`Handled: ${handled.map((f) => `${f.title} (${f.status}${f.ticket ? ` as ${f.ticket}` : ""})`).join("; ")}.`}</p>}
          <p class="field__hint">{view.policy.mode === "auto_raise" ? `Findings of ${view.policy.auto_raise_min_severity} severity or more are raised as stories automatically, up to ${view.policy.max_stories_per_run} per run.` : view.policy.mode === "off" ? "Recommendations are off: findings are listed only." : "Each one waits for you: apply its fix, raise it as a story, or dismiss it."}</p>
        </section>
      )}
    </section>
  );
}
