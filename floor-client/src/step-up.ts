// A guarded action refused for a sign-in that is too old (ADR-089): the
// floor answers 403 floor.step_up_required, and the person is offered the
// one way forward, signing in again and coming back to this page. Every API
// call goes through fetch, so one wrapper covers them all.

export const STEP_UP_FAILURE = "floor.step_up_required";
const NOTICE_ID = "step-up-notice";

/** Where signing in again leads, and back to where the person was. */
export function stepUpHref(here: string): string {
  return `/auth/login?step_up=1&next=${encodeURIComponent(here)}`;
}

/** Whether a response is the step-up refusal. */
export async function isStepUpRefusal(r: Response): Promise<{ readonly detail: string } | null> {
  if (r.status !== 403) return null;
  const body = (await r.clone().json().catch(() => null)) as { failure_mode?: string; detail?: string } | null;
  return body?.failure_mode === STEP_UP_FAILURE ? { detail: body.detail ?? "Sign in again to do this." } : null;
}

function showNotice(doc: Document, href: string): void {
  if (doc.getElementById(NOTICE_ID)) return;
  const bar = doc.createElement("div");
  bar.id = NOTICE_ID;
  bar.className = "notice notice--wait";
  bar.setAttribute("role", "alert");
  const lead = doc.createElement("strong");
  lead.textContent = "Sign in again to do that. ";
  const why = doc.createElement("span");
  why.textContent = "It changes how the factory runs or who can sign in, so it asks for a recent sign-in. You stay signed in as you are, and come back here. ";
  const again = doc.createElement("a");
  again.className = "action__button action__button--primary";
  again.href = href;
  again.textContent = "Sign in again";
  const later = doc.createElement("button");
  later.type = "button";
  later.className = "link-button";
  later.textContent = "Not now";
  later.addEventListener("click", () => bar.remove());
  bar.append(lead, why, again, " ", later);
  doc.body.prepend(bar);
}

const REDIRECTED_AT = "tera_step_up_redirected_at";
// A second refusal this soon after coming back from signing in is not a stale sign-in; show the notice rather than loop.
const REDIRECT_LOOP_MS = 30_000;

function redirectedRecently(win: Window & typeof globalThis): boolean {
  try {
    return Date.now() - Number(win.sessionStorage.getItem(REDIRECTED_AT) ?? 0) < REDIRECT_LOOP_MS;
  } catch {
    return false;
  }
}

/**
 * Wraps fetch so a step-up refusal sends the person straight to signing in
 * again, and back to this page; the response itself is passed on unchanged.
 * Where that would loop, the notice is shown instead.
 */
export function installStepUp(win: Window & typeof globalThis = window): void {
  const original = win.fetch.bind(win);
  win.fetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const r = await original(...args);
    if (await isStepUpRefusal(r)) {
      const href = stepUpHref(win.location.pathname + win.location.search);
      if (redirectedRecently(win) || typeof win.location.assign !== "function") showNotice(win.document, href);
      else {
        try {
          win.sessionStorage.setItem(REDIRECTED_AT, String(Date.now()));
        } catch {
          // Private browsing may refuse storage; the redirect still happens.
        }
        win.location.assign(href);
      }
    }
    return r;
  };
}
