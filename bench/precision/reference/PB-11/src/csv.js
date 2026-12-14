/** Parses CSV text into rows of fields; a quoted field may hold commas and doubled quotes. */
export function parseCsv(text) {
  return text.trim().split("\n").map((line) => {
    const fields = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") { fields.push(field); field = ""; }
      else field += c;
    }
    fields.push(field);
    return fields;
  });
}
