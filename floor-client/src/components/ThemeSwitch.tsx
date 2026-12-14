// System / Dark / Light switch shown at the top of every view (§13.7).

import type { JSX } from "preact";
import type { ThemeChoice } from "../tokens.ts";

export function ThemeSwitch({ theme, onChoose }: { theme: ThemeChoice; onChoose: (t: ThemeChoice) => void }): JSX.Element {
  const option = (t: ThemeChoice, label: string, icon: JSX.Element): JSX.Element => (
    <button type="button" class="theme-switch__option" aria-pressed={theme === t} onClick={() => onChoose(t)}>
      {icon}
      <span class="theme-switch__label">{label}</span>
    </button>
  );
  return (
    <div class="theme-switch" role="group" aria-label="Theme">
      {option("system", "System", <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="3" width="12" height="8" rx="1.5" stroke="currentColor" stroke-width="1.5" /><path d="M6 14h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>)}
      {option("dark", "Dark", <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>)}
      {option("light", "Light", <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.5" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>)}
    </div>
  );
}
