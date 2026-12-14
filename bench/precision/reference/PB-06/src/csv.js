/** Parses CSV text into rows of fields. */
export function parseCsv(text) {
  return text.trim().split("\n").map((line) => line.split(","));
}

/** Rows of fields as CSV text, quoting fields that need it. */
export function toCsv(rows) {
  const field = (v) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return rows.map((r) => r.map(field).join(",")).join("\n") + "\n";
}
