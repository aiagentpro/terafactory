// Minimal-diff edits to a project's YAML (agentic.config.yaml, WORKFLOW.md
// front matter): set one `section.key` line and leave every other byte as
// the person wrote it — comments, spacing, flow style. Re-serializing the
// whole document would reformat lines nobody changed. Each edit is checked
// by parsing the result; a file this cannot edit safely throws.

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export class YamlEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YamlEditError";
  }
}

const PLAIN = /^[A-Za-z0-9_./@-]+$/;

/** A scalar as YAML: plain when unambiguous, otherwise double-quoted. */
function scalar(value: string): string {
  return PLAIN.test(value) && !/^(true|false|null|yes|no|on|off|~|\d.*)$/i.test(value) ? value : JSON.stringify(value);
}

function flowList(values: readonly string[]): string {
  return `[${values.map(scalar).join(", ")}]`;
}

/** Sets `section.key` to a scalar, a whole number or a flow list, adding the key (or the section) when absent. */
export function setYamlValue(text: string, section: string, key: string, value: string | number | boolean | readonly string[]): string {
  return setYamlPath(text, [section, key], value);
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * Sets the key at `path` (`["project", "commands", "install"]`) to a scalar,
 * a whole number, a boolean or a flow list, editing that one line, or adding the key and
 * any missing parent maps at the end of their parent.
 */
export function setYamlPath(text: string, path: readonly string[], value: string | number | boolean | readonly string[]): string {
  const name = path.join(".");
  if (path.length < 2) throw new YamlEditError(`${name}: a path names a section and a key`);
  if (typeof value === "number" && !Number.isInteger(value)) throw new YamlEditError(`${name} takes a whole number`);
  const rendered = typeof value === "number" || typeof value === "boolean" ? String(value) : typeof value === "string" ? scalar(value) : flowList(value);
  const out = text.split("\n");
  if (out.length > 0 && out[out.length - 1] === "" && text.length > 0) out.pop();
  // The block being searched: lines [from, to) holding the children of a map at `indent` (-1 is the document).
  let from = 0;
  let to = out.length;
  let indent = -1;
  for (let depth = 0; depth < path.length; depth++) {
    const seg = path[depth]!;
    const last = depth === path.length - 1;
    const childIndent = " ".repeat(indent < 0 ? 0 : out.slice(from, to).find((l) => l.trim() !== "" && !l.trimStart().startsWith("#"))?.match(/^(\s*)/)?.[1]?.length ?? indent + 2);
    const at = out.findIndex((l, i) => i >= from && i < to && l.startsWith(`${childIndent}${seg}:`) && indentOf(l) === childIndent.length);
    if (at === -1) {
      // Absent: append it, and any deeper parents, after the block's last content line.
      let insertAt = to;
      while (insertAt > from && out[insertAt - 1]!.trim() === "") insertAt--;
      const added = path.slice(depth).map((k, i) => `${childIndent}${"  ".repeat(i)}${k}:${depth + i === path.length - 1 ? ` ${rendered}` : ""}`);
      out.splice(insertAt, 0, ...added);
      break;
    }
    const rest = out[at]!.slice(childIndent.length + seg.length + 1);
    if (last) {
      const next = out[at + 1] ?? "";
      // A key whose value continues on the next lines is not a scalar to replace, unless it is a list (a flow list a writer broke over lines, or a block list) and a list is what is set.
      if ((rest.trim() === "" || rest.trim().startsWith("#")) && next.trim() !== "" && indentOf(next) > childIndent.length) {
        const isList = /^(\[|- )/.test(next.trim());
        if (!(isList && Array.isArray(value))) throw new YamlEditError(`${name} is a nested block; edit it by hand`);
        let end = at + 1;
        while (end < out.length && (out[end]!.trim() === "" || indentOf(out[end]!) > childIndent.length)) end++;
        while (end > at + 1 && out[end - 1]!.trim() === "") end--;
        out.splice(at + 1, end - at - 1);
        to -= end - at - 1;
      }
      const comment = /\s(#.*)$/.exec(rest)?.[1];
      // The spacing after the colon stays, so aligned values stay aligned.
      const pad = /^ +/.exec(rest)?.[0] ?? " ";
      const head = `${childIndent}${seg}:${pad}${rendered}`;
      // A trailing comment keeps its column when the new value leaves room, else sits two spaces after it.
      const column = comment ? out[at]!.lastIndexOf(comment) : -1;
      out[at] = comment ? `${head}${" ".repeat(Math.max(2, column - head.length))}${comment}` : head;
      break;
    }
    if (rest.trim() !== "" && !rest.trim().startsWith("#")) {
      // An empty flow map ({} or []), with or without a trailing comment, that gains a child becomes a block (a fresh `install` writes `commands: {}`).
      const bare = rest.replace(/\s+#.*$/, "").trim();
      if (bare === "{}" || bare === "[]") out[at] = `${childIndent}${seg}:`;
      else throw new YamlEditError(`${path.slice(0, depth + 1).join(".")} is not a map; edit it by hand`);
    }
    indent = childIndent.length;
    from = at + 1;
    to = from;
    // Children are the lines indented deeper; blank lines and comments inside the block belong to it.
    while (to < out.length && (out[to]!.trim() === "" || indentOf(out[to]!) > indent || (indent === 0 && out[to]!.startsWith("#")))) to++;
  }
  const result = `${out.join("\n")}\n`;
  let parsed: unknown;
  try {
    parsed = parseYaml(result);
  } catch (cause) {
    throw new YamlEditError(`setting ${name} would break the file: ${(cause as Error).message}`);
  }
  const got = path.reduce<unknown>((node, k) => (node && typeof node === "object" ? (node as Record<string, unknown>)[k] : undefined), parsed);
  if (JSON.stringify(got) !== JSON.stringify(value)) throw new YamlEditError(`could not set ${name}; edit it by hand`);
  return text.endsWith("\n") || text === "" ? result : result.slice(0, -1);
}

/**
 * Removes the key at `path` with every line of its value, and any parent map
 * the removal leaves empty, editing no other line. A key that is absent
 * leaves the text as it was; a file this cannot edit safely throws.
 */
export function deleteYamlPath(text: string, path: readonly string[]): string {
  const name = path.join(".");
  const out = text.split("\n");
  if (out.length > 0 && out[out.length - 1] === "" && text.length > 0) out.pop();
  // Each level's key line and the end of its block, outermost first.
  const found: { at: number; end: number }[] = [];
  let from = 0;
  let to = out.length;
  let indent = -1;
  for (const seg of path) {
    // A direct child sits at the indent of the block's first key.
    const first = out.slice(from, to).find((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
    const child = indent < 0 ? 0 : first ? indentOf(first) : indent + 2;
    const at = out.findIndex((l, i) => i >= from && i < to && indentOf(l) === child && l.trimStart().startsWith(`${seg}:`));
    if (at === -1) return text;
    indent = indentOf(out[at]!);
    let end = at + 1;
    while (end < out.length && (out[end]!.trim() === "" || indentOf(out[end]!) > indent)) end++;
    // Trailing blank lines separate blocks; they are not the key's.
    while (end > at + 1 && out[end - 1]!.trim() === "") end--;
    found.push({ at, end });
    from = at + 1;
    to = end;
  }
  let level = found.length - 1;
  let { at, end } = found[level]!;
  // A parent left with nothing but blank lines and comments goes with it.
  while (level > 0 && out.slice(found[level - 1]!.at + 1, found[level - 1]!.end).every((l, i) => { const n = found[level - 1]!.at + 1 + i; return (n >= at && n < end) || l.trim() === "" || l.trimStart().startsWith("#"); })) {
    level--;
    ({ at, end } = found[level]!);
  }
  out.splice(at, end - at);
  const result = `${out.join("\n")}\n`;
  let parsed: unknown;
  try {
    parsed = parseYaml(result);
  } catch (cause) {
    throw new YamlEditError(`removing ${name} would break the file: ${(cause as Error).message}`);
  }
  const got = path.reduce<unknown>((node, k) => (node && typeof node === "object" ? (node as Record<string, unknown>)[k] : undefined), parsed);
  if (got !== undefined) throw new YamlEditError(`could not remove ${name}; edit it by hand`);
  return text.endsWith("\n") || text === "" ? result : result.slice(0, -1);
}

/**
 * Sets the key at `path` to any value (a nested map or a list of maps),
 * written as a YAML block under its parent: the key's own lines are replaced,
 * or the key and any missing parents are added at the end of their parent,
 * and every other line stays as the person wrote it. Checked by parsing the
 * result and reading the value back; a file this cannot edit safely throws.
 */
export function setYamlBlock(text: string, path: readonly string[], value: unknown): string {
  const name = path.join(".");
  if (path.length < 1) throw new YamlEditError("a path names a key");
  const block = stringifyYaml(value, { indent: 2, lineWidth: 0 }).trimEnd().split("\n");
  const out = text.split("\n");
  if (out.length > 0 && out[out.length - 1] === "" && text.length > 0) out.pop();
  const isContent = (l: string): boolean => l.trim() !== "" && !l.trimStart().startsWith("#");
  let from = 0;
  let to = out.length;
  let indent = -1;
  for (let depth = 0; depth < path.length; depth++) {
    const seg = path[depth]!;
    const last = depth === path.length - 1;
    const first = out.slice(from, to).find(isContent);
    const child = indent < 0 ? 0 : first ? indentOf(first) : indent + 2;
    const pad = " ".repeat(child);
    const at = out.findIndex((l, i) => i >= from && i < to && indentOf(l) === child && l.startsWith(`${pad}${seg}:`));
    if (at === -1) {
      let insertAt = to;
      while (insertAt > from && out[insertAt - 1]!.trim() === "") insertAt--;
      const parents = path.slice(depth, -1).map((k, i) => `${" ".repeat(child + 2 * i)}${k}:`);
      const leaf = `${" ".repeat(child + 2 * (path.length - 1 - depth))}${path.at(-1)}:`;
      const body = block.map((l) => `${" ".repeat(child + 2 * (path.length - depth))}${l}`);
      out.splice(insertAt, 0, ...parents, leaf, ...body);
      break;
    }
    // A trailing comment is not part of the value: `commands: {}   # run through ...` is an empty map.
    const rest = out[at]!.slice(child + seg.length + 1).replace(/\s+#.*$/, "").trim();
    let end = at + 1;
    while (end < out.length && (out[end]!.trim() === "" || indentOf(out[end]!) > child)) end++;
    while (end > at + 1 && out[end - 1]!.trim() === "") end--;
    if (last) {
      out.splice(at, end - at, `${pad}${seg}:`, ...block.map((l) => `${" ".repeat(child + 2)}${l}`));
      break;
    }
    if (rest !== "" && !rest.startsWith("#")) {
      // An empty flow map ({} or []) that gains a child becomes a block; anything else is not ours to rewrite.
      if (rest === "{}" || rest === "[]") out[at] = `${pad}${seg}:`;
      else throw new YamlEditError(`${path.slice(0, depth + 1).join(".")} is not a map; edit it by hand`);
    }
    indent = child;
    from = at + 1;
    to = end;
  }
  const result = `${out.join("\n")}\n`;
  let parsed: unknown;
  try {
    parsed = parseYaml(result);
  } catch (cause) {
    throw new YamlEditError(`setting ${name} would break the file: ${(cause as Error).message}`);
  }
  const got = path.reduce<unknown>((node, k) => (node && typeof node === "object" ? (node as Record<string, unknown>)[k] : undefined), parsed);
  if (JSON.stringify(got) !== JSON.stringify(value)) throw new YamlEditError(`could not set ${name}; edit it by hand`);
  return text.endsWith("\n") || text === "" ? result : result.slice(0, -1);
}
