// The viewer's theme (docs/design.md §13.7 Tokens). The system setting
// decides until the viewer chooses; the choice is a display preference kept
// in this browser, never lifecycle state, and needs no server call.

import type { Theme, ThemeChoice } from "./tokens.ts";

export const THEME_KEY = "tera.floor.theme";

/** A stored choice, or null when there is none or storage is unavailable (private windows, locked-down browsers). */
export function storedTheme(storage: Pick<Storage, "getItem"> | undefined): Theme | null {
  try {
    const v = storage?.getItem(THEME_KEY);
    return v === "dark" || v === "light" ? v : null;
  } catch {
    return null;
  }
}

/** The theme to show: the viewer's choice, else the system's. */
export function effectiveTheme(stored: Theme | null, systemPrefersLight: boolean): Theme {
  return stored ?? (systemPrefersLight ? "light" : "dark");
}

/** Records the choice and applies it; returns false when it could only be applied, not kept. */
export function chooseTheme(theme: Theme, root: { setAttribute(k: string, v: string): void }, storage: Pick<Storage, "setItem"> | undefined): boolean {
  root.setAttribute("data-theme", theme);
  try {
    storage?.setItem(THEME_KEY, theme);
    return storage !== undefined;
  } catch {
    return false;
  }
}

/** Applies a choice: a theme is kept and set, "system" forgets any choice so the system setting decides again. */
export function applyThemeChoice(choice: ThemeChoice, root: { setAttribute(k: string, v: string): void; removeAttribute(k: string): void }, storage: Pick<Storage, "setItem" | "removeItem"> | undefined): boolean {
  if (choice !== "system") return chooseTheme(choice, root, storage);
  root.removeAttribute("data-theme");
  try {
    storage?.removeItem(THEME_KEY);
    return storage !== undefined;
  } catch {
    return false;
  }
}
