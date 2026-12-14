// A terminal's colour codes are not text a pattern should have to see around (vitest paints "No test files found").
const ANSI = new RegExp("[\\u001b\\u009b]\\[[0-9;?]*[A-Za-z]", "g");

/** `text` without its ANSI escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}
