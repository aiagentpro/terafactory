// Why a test failed, read from its runner's output: an
// assertion that did not hold, or an error raised before or around one; the
// exception's type and message; and the last frames inside the project's
// own code. The builder is told the cause, never the test; a test that
// errors the same way before and after the change is the inspector's.

/** A test's failure: whether an assertion failed or something raised, and what. */
export interface TestFailure {
  readonly kind: "assertion" | "error";
  /** The exception's type (AssertionError, TypeError, ExceptionGroup → its first sub-exception's). */
  readonly type: string;
  readonly message: string;
  /** The last frames in the project's own files, `path:line in function`, outermost first. */
  readonly frames: readonly string[];
}

// The runner's own summary line: pytest's `FAILED path::test - Type: message` or `ERROR path::test`.
const PYTEST_SUMMARY = /^(FAILED|ERROR) (\S+)(?: - (.*))?$/;
// An exception line as Python, Node and their runners print it, optionally inside an exception group's `|` margin.
const EXCEPTION_LINE = /^\s*(?:[|+]\s*)*(?:E\s+)?([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Group|Warning|Failure|Failed)):\s?(.*)$/;
const ASSERTION_TYPES: ReadonlySet<string> = new Set(["AssertionError", "AssertionFailedError", "Failed", "pytest.fail.Exception", "_pytest.outcomes.Failed"]);
// pytest's bare `assert` rewrite and vitest/jest/node expectation words.
const ASSERTION_TEXT = /^(?:assert\b|expected\b|Expected\b|\+ actual - expected)/;
// A Python frame (`File "path", line N, in fn`), pytest's short frame (`path.py:N: in fn`), a JS frame (`at fn (path:N:C)` or `❯ path:N:C`).
const PY_FRAME = /File "([^"]+)", line (\d+), in (\S+)/;
const PYTEST_FRAME = /^(\S+\.py):(\d+): (?:in (\S+)|\w+)/;
const JS_FRAME = /(?:\bat (?:(\S+) )?\(?|❯ )([^\s()]+\.[cm]?[jt]sx?):(\d+)(?::\d+)?\)?/;
// Code that is not the project's: installed packages, the interpreter, the runner, and the hidden tests themselves.
const NOT_THE_PROJECTS = /(?:site-packages|dist-packages|node_modules|\/lib\/python\d|<frozen |node:internal|\bholdout[\\/]|\/usr\/lib\/|\/usr\/local\/lib\/)/;
// Enough frames to place the failure, few enough to read.
const MAX_FRAMES = 3;
// A message long enough to say what happened and no more.
const MAX_MESSAGE_CHARS = 300;

/** `path` relative to `root` when it is inside it; as given otherwise. */
const underRoot = (path: string, root: string): string => (root !== "" && path.startsWith(`${root.replace(/\/$/, "")}/`) ? path.slice(root.replace(/\/$/, "").length + 1) : path);

/** The project's own frames in `output`, newest last, at most MAX_FRAMES. */
function projectFrames(lines: readonly string[], root: string): string[] {
  const frames: string[] = [];
  for (const line of lines) {
    const py = PY_FRAME.exec(line);
    const pt = py ? null : PYTEST_FRAME.exec(line.trim());
    const js = py || pt ? null : JS_FRAME.exec(line);
    const [path, at, fn] = py ? [py[1]!, py[2]!, py[3]] : pt ? [pt[1]!, pt[2]!, pt[3]] : js ? [js[2]!, js[3]!, js[1]] : [null, null, null];
    if (!path || NOT_THE_PROJECTS.test(path)) continue;
    const frame = `${underRoot(path, root)}:${at}${fn ? ` in ${fn}` : ""}`;
    if (frames.at(-1) !== frame) frames.push(frame);
  }
  return [...new Set(frames)].slice(-MAX_FRAMES);
}

const classed = (type: string, message: string): "assertion" | "error" => (ASSERTION_TYPES.has(type) || ASSERTION_TEXT.test(message) ? "assertion" : "error");

/**
 * The failure `output` reports, or null when it names none. An exception
 * group is described by its first sub-exception, which is what raised.
 * `root` is the folder the test ran in: frames under it are shown relative.
 */
export function testFailure(output: string, root = ""): TestFailure | null {
  const lines = output.split("\n").map((l) => l.trimEnd());
  const frames = projectFrames(lines, root);
  const exceptions = lines.map((l) => EXCEPTION_LINE.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  // Inside a group the sub-exception says what raised; the group's own line only that something in it did.
  const sub = exceptions.find((m) => !/Group$/.test(m[1]!) && lines.some((l) => /ExceptionGroup|BaseExceptionGroup/.test(l)));
  const summary = lines.map((l) => PYTEST_SUMMARY.exec(l.trim())).find((m): m is RegExpExecArray => m !== null);
  if (summary) {
    const said = (summary[3] ?? "").trim();
    const typed = /^([A-Za-z_][\w.]*):\s?(.*)$/.exec(said);
    // An error at setup or collection (pytest's ERROR) never reached the test's assertions.
    if (summary[1] === "ERROR") {
      const found = sub ?? exceptions.at(-1);
      return { kind: "error", type: typed?.[1] ?? found?.[1] ?? "Error", message: (typed?.[2] ?? found?.[2] ?? said).slice(0, MAX_MESSAGE_CHARS), frames };
    }
    if (typed && /Group$/.test(typed[1]!) && sub) return { kind: classed(sub[1]!, sub[2]!), type: sub[1]!, message: sub[2]!.slice(0, MAX_MESSAGE_CHARS), frames };
    if (typed) return { kind: classed(typed[1]!, typed[2]!), type: typed[1]!, message: typed[2]!.slice(0, MAX_MESSAGE_CHARS), frames };
    if (ASSERTION_TEXT.test(said)) return { kind: "assertion", type: "AssertionError", message: said.slice(0, MAX_MESSAGE_CHARS), frames };
  }
  // dotnet test (xUnit, NUnit, MSTest): the message is the lines under "Error Message:", up to "Stack Trace:" (ADR-097).
  const dotnet = lines.findIndex((l) => /^\s*Error Message:\s*$/.test(l));
  if (dotnet >= 0) {
    const end = lines.findIndex((l, i) => i > dotnet && /^\s*Stack Trace:\s*$/.test(l));
    const said = lines.slice(dotnet + 1, end < 0 ? undefined : end).map((l) => l.trim()).filter(Boolean).join("\n");
    if (said !== "") {
      const typed = /^([A-Z][\w.]*(?:Exception|Error))\s*:\s*([\s\S]*)$/.exec(said);
      return typed ? { kind: classed(typed[1]!, typed[2]!), type: typed[1]!, message: typed[2]!.slice(0, MAX_MESSAGE_CHARS), frames } : { kind: "assertion", type: "AssertionError", message: said.slice(0, MAX_MESSAGE_CHARS), frames };
    }
  }
  const found = sub ?? exceptions.find((m) => ASSERTION_TYPES.has(m[1]!)) ?? exceptions.at(-1);
  if (found) return { kind: classed(found[1]!, found[2]!), type: found[1]!, message: found[2]!.slice(0, MAX_MESSAGE_CHARS), frames };
  // An expectation printed without a type (node:test's `Expected values…`, vitest's `expected 3 to be 4`).
  const expectation = lines.find((l) => ASSERTION_TEXT.test(l.trim()));
  return expectation ? { kind: "assertion", type: "AssertionError", message: expectation.trim().slice(0, MAX_MESSAGE_CHARS), frames } : null;
}

/** Whether two failures are the same one: the same kind, type and message once addresses, numbers and paths are set aside. */
export function sameFailure(a: TestFailure, b: TestFailure): boolean {
  const plain = (s: string): string => s.replace(/0x[0-9a-f]+/gi, "").replace(/\d+/g, "").replace(/(['"])[^'"]*[\\/][^'"]*\1/g, "").replace(/\s+/g, " ").trim();
  return a.kind === b.kind && a.type === b.type && plain(a.message) === plain(b.message);
}

/** A failure as the builder is told it: what raised or which assertion failed, and where in the project's code. */
export function failureText(f: TestFailure): string {
  const what = f.kind === "assertion" ? `An assertion failed: ${f.type === "AssertionError" ? "" : `${f.type}: `}${f.message}` : `It raised ${f.type}${f.message ? `: ${f.message}` : ""}`;
  return f.frames.length > 0 ? `${what}\nIn the project's code: ${f.frames.join(" → ")}` : what;
}
