// Your notifications: how you are told (a Slack direct message or
// an email) and which of the events your roles are told about. Yours alone:
// nobody else sets it, and the floor never shows anyone else's.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchNotifications, fetchSessions, revokeSession, saveNotifications, type NotificationsView, type SessionView } from "../api.ts";

const EVENT_WORDS: Readonly<Record<string, string>> = {
  ticket_done: "A ticket you asked for is certified or merged",
  ticket_needs_you: "A ticket you asked for, or are assigned, needs you",
  review_waiting: "A pull request waits for review",
  ready_to_verify: "A ticket is ready to verify",
  line_stopped: "The line or a unit stops",
  weekly_summary: "The week's numbers, once a week",
  connection_failed: "A connection or agent credential fails",
  server_failing: "The server cannot restart a line or back itself up",
};

export function NotificationsForm({ view }: { view: NotificationsView }): JSX.Element {
  const [via, setVia] = useState(view.preference?.via ?? "none");
  const [address, setAddress] = useState(view.preference?.address ?? "");
  const [events, setEvents] = useState<string[]>([...(view.preference?.events ?? view.allowed)]);
  const [note, setNote] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const save = async (): Promise<void> => {
    const r = await saveNotifications({ via, address, events });
    setNote(r.ok ? { ok: true, text: via === "none" ? "Saved: you are told nothing." : `Saved: you are told by ${via === "slack" ? "Slack" : "email"}.` } : { ok: false, text: r.detail });
  };
  return (
    <form class="connection__form" aria-label="Your notifications" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label for="notify-via">Tell me by</label>
      <select id="notify-via" class="text-input" value={via} onChange={(e) => setVia((e.target as HTMLSelectElement).value as typeof via)}>
        <option value="none">Nothing</option>
        <option value="slack">Slack direct message</option>
        <option value="email">Email</option>
      </select>
      {via !== "none" && (
        <>
          <label for="notify-address">{via === "slack" ? "Your Slack member ID (Profile → Copy member ID)" : "Your email address"}</label>
          <input id="notify-address" class="text-input mono" value={address} placeholder={via === "slack" ? "U012ABCDEF" : "you@example.com"} onInput={(e) => setAddress((e.target as HTMLInputElement).value)} />
        </>
      )}
      <fieldset class="settings__roles" aria-label="What you are told about">
        {view.allowed.map((e) => (
          <label key={e}><input type="checkbox" checked={events.includes(e)} onChange={(x) => setEvents((x.target as HTMLInputElement).checked ? [...events, e] : events.filter((y) => y !== e))} />{EVENT_WORDS[e] ?? e}</label>
        ))}
      </fieldset>
      {view.allowed.length === 0 && <p class="muted">Your roles are not told about anything yet.</p>}
      <span class="connection__actions"><button type="submit" class="action__button action__button--primary">Save</button></span>
      {note && <p class={`connection__status connection__status--${note.ok ? "ok" : "bad"}`} role="status" aria-live="polite">{note.text}</p>}
    </form>
  );
}

const VIA_WORDS: Readonly<Record<string, string>> = { local: "trial sign-in", oidc: "single sign-on", github: "GitHub", email: "email link", google: "Google", sso: "company sign-on" };

/** Where the viewer is signed in, and a way to end any of those sessions (ADR-089). */
export function SessionsList({ initial = null }: { initial?: { readonly sessions: readonly SessionView[]; readonly step_up_minutes: number } | null }): JSX.Element {
  const [view, setView] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const load = (): void => void fetchSessions().then((r) => (r.ok ? setView(r.body) : setProblem(r.detail)));
  useEffect(() => { if (!initial) load(); }, []);
  if (problem) return <p class="notice">{`Your sessions could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading your sessions"></div>;
  const end = async (s: SessionView): Promise<void> => {
    const r = await revokeSession(s.ref);
    if (!r.ok) return setProblem(r.detail);
    if (s.current) window.location.assign("/auth/login");
    else load();
  };
  return (
    <>
      <p class="muted">{`A session ends after a week unused, or a month from sign-in. Changing policy, people, secrets or connections, signing a control and stopping the line ask you to have signed in within the last ${view.step_up_minutes % 60 === 0 && view.step_up_minutes >= 60 ? `${view.step_up_minutes / 60} hours` : `${view.step_up_minutes} minutes`}.`}</p>
      <ul class="sessions" aria-label="Your sessions">
        {view.sessions.map((s) => (
          <li key={s.ref} class="sessions__row">
            <span>{VIA_WORDS[s.via] ?? s.via}{s.current ? " · this browser" : ""}</span>
            <span class="muted">{`signed in ${new Date(s.started_at).toLocaleString()}, last used ${new Date(s.last_seen_at).toLocaleString()}`}</span>
            <button type="button" class="link-button" onClick={() => void end(s)}>{s.current ? "Sign out" : "End session"}</button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function ProfilePage({ initial = null }: { initial?: NotificationsView | null }): JSX.Element {
  const [view, setView] = useState<NotificationsView | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (initial) return;
    void fetchNotifications().then((r) => (r.ok ? setView(r.body) : setProblem(r.detail)));
  }, []);
  if (problem) return <p class="notice">{`Your notifications could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading your notifications"></div>;
  return (
    <section class="connections" aria-labelledby="profile-title">
      <h1 id="profile-title">Your notifications</h1>
      <p class="muted">Messages link to the floor page that acts on them, and never carry code or a secret.</p>
      <NotificationsForm view={view} />
      <h2 id="sessions-title">Where you are signed in</h2>
      <SessionsList />
    </section>
  );
}
