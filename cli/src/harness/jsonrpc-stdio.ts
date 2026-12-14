// Newline-delimited JSON-RPC over stdio — the transport both the Codex
// app-server client (W3-RUNNER-001) and the ACP client (W3-RUNNER-002)
// are built on. One JSON-RPC message per line. The Codex app-server omits
// the "jsonrpc":"2.0" envelope field; ACP requires it (a real ACP agent
// drops messages without it), so it is a per-session wire dialect.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export interface RpcRequest {
  readonly method: string;
  readonly id?: number;
  readonly params?: unknown;
}
export interface RpcSuccess {
  readonly id: number;
  readonly result: unknown;
}
export interface RpcError {
  readonly id: number;
  readonly error: { readonly code: number; readonly message: string };
}
export type RpcNotification = { readonly method: string; readonly params?: unknown };
export type RpcMessage = RpcSuccess | RpcError | RpcNotification;

export function isRpcError(msg: RpcMessage): msg is RpcError {
  return "error" in msg;
}
export function isNotification(msg: RpcMessage): msg is RpcNotification {
  return "method" in msg && !("id" in msg);
}

// JSON-RPC 2.0 §5.1: the method does not exist / is not available.
const METHOD_NOT_FOUND = -32601;

/** How much of the agent's own stderr is kept: the end of a crash or a sign-in prompt, bounded so a chatty agent cannot grow it. */
export const STDERR_TAIL_LINES = 200;
export const STDERR_TAIL_BYTES = 64 * 1024;
// One line longer than this is cut, so a single huge line cannot push every other line out.
const STDERR_LINE_MAX = 4096;

export class RpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`no response to "${method}" within ${timeoutMs}ms`);
    this.name = "RpcTimeoutError";
  }
}

export class RpcRemoteError extends Error {
  constructor(
    method: string,
    public readonly code: number,
    /** The remote's own error message, kept so a caller can tell why it refused. */
    public readonly remoteMessage: string = "",
  ) {
    super(`${method} failed: ${code}${remoteMessage ? ` ${remoteMessage}` : ""}`);
    this.name = "RpcRemoteError";
  }
}

/**
 * A live JSON-RPC-over-stdio session against a subprocess. Never a PTY —
 * stdio is always three plain pipes, so there is no interactive TUI to
 * accidentally attach to (Symphony SPEC.md §10.1).
 *
 * Spawned with `detached: true` (its own process group) so `close()` can
 * SIGTERM the whole group, not just the direct bash child — consistent
 * with the process-group-wide kill semantics ProcessRegistry/stop.ts
 * (W3-CORE-006) uses elsewhere. This requires the test suite to run
 * with bounded file concurrency (`npm test`'s `--test-concurrency=1`):
 * a detached grandchild reliably hung whichever test file ran after
 * this one under node:test's default parallel-file execution, which by
 * itself already runs many other real-subprocess-spawning test files
 * concurrently — an environment/orchestration interaction, not a bug in
 * the JSON-RPC logic itself.
 */
export class JsonRpcStdioSession {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly rl: ReturnType<typeof createInterface>;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly notificationHandlers = new Set<(msg: RpcNotification) => void>();
  private readonly requestHandlers = new Map<string, (params: unknown, id: number) => void>();
  private readonly exitHandlers = new Set<() => void>();
  private readonly unhandledRequestObservers = new Set<(method: string, params: unknown) => void>();
  private closed = false;
  private stderrLines: string[] = [];
  private stderrBytes = 0;
  private stderrPartial = "";
  private stderrEnded = false;
  private readonly stderrEndWaiters = new Set<() => void>();

  private readonly envelope: { readonly jsonrpc?: "2.0" };

  constructor(command: string, cwd: string, options: { readonly jsonrpc2?: boolean; readonly env?: Readonly<Record<string, string>>; /** Inherited variables the process must not see (another agent's credential). */ readonly unset?: readonly string[] } = {}) {
    this.envelope = options.jsonrpc2 ? { jsonrpc: "2.0" } : {};
    const env = options.env || options.unset ? sessionEnv(process.env, options.env ?? {}, options.unset ?? []) : undefined;
    this.proc = spawn("bash", ["-lc", command], { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true, ...(env ? { env } : {}) });
    // Always drained, so a full pipe never blocks the child; its tail is kept for the attempt's record.
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk: string) => this.keepStderr(chunk));
    this.proc.stderr.on("end", () => {
      if (this.stderrPartial !== "") this.pushStderrLine(this.stderrPartial);
      this.stderrPartial = "";
      this.stderrEnded = true;
      for (const w of this.stderrEndWaiters) w();
    });
    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this.handleLine(line));
    // An agent that dies as a message is written to it (EPIPE) fails the requests waiting on it; it never crashes the line (found in CI, 2026-09-30).
    this.proc.stdin.on("error", (err) => {
      for (const { reject } of this.pending.values()) reject(new Error(`the agent stopped reading its input: ${err.message}`));
      this.pending.clear();
    });
    this.proc.on("exit", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("subprocess exited before responding"));
      this.pending.clear();
      this.rl.close();
      for (const handler of this.exitHandlers) handler();
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  /** The last lines the agent wrote to stderr, raw (unredacted), oldest first. */
  stderrTail(): readonly string[] {
    return this.stderrPartial === "" ? [...this.stderrLines] : [...this.stderrLines, this.stderrPartial];
  }

  /** Resolves once the agent's stderr has closed, or after `ms`: an exiting process's last words can arrive after its exit. */
  stderrSettled(ms: number): Promise<void> {
    if (this.stderrEnded) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.stderrEndWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.stderrEndWaiters.add(done);
    });
  }

  private keepStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = parts.pop() ?? "";
    for (const line of parts) this.pushStderrLine(line);
    // A line with no newline yet cannot grow without bound either.
    if (this.stderrPartial.length > STDERR_TAIL_BYTES) this.stderrPartial = this.stderrPartial.slice(-STDERR_TAIL_BYTES);
  }

  private pushStderrLine(full: string): void {
    const line = full.length > STDERR_LINE_MAX ? `${full.slice(0, STDERR_LINE_MAX)}…` : full;
    this.stderrLines.push(line);
    this.stderrBytes += line.length + 1;
    while (this.stderrLines.length > STDERR_TAIL_LINES || this.stderrBytes > STDERR_TAIL_BYTES) this.stderrBytes -= this.stderrLines.shift()!.length + 1;
  }

  private handleLine(line: string): void {
    if (line.trim() === "") return;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line);
    } catch {
      return; // malformed line — the caller's own notification handler can watch for "malformed" if needed
    }

    const hasMethod = typeof raw.method === "string";
    const hasId = typeof raw.id === "number";

    if (hasMethod && hasId) {
      // A request FROM the server (e.g. an approval request) — needs a reply.
      const handler = this.requestHandlers.get(raw.method as string);
      if (handler) {
        handler(raw.params, raw.id as number);
        return;
      }
      // Never leave a server request unanswered: the agent would wait on it forever.
      for (const observer of this.unhandledRequestObservers) observer(raw.method as string, raw.params);
      this.write({ id: raw.id, error: { code: METHOD_NOT_FOUND, message: `terafactory does not handle "${raw.method as string}"` } });
      return;
    }
    if (hasMethod) {
      for (const handler of this.notificationHandlers) handler(raw as unknown as RpcNotification);
      return;
    }
    if (hasId) {
      const msg = raw as unknown as RpcMessage;
      const pending = this.pending.get(raw.id as number);
      if (!pending) return;
      this.pending.delete(raw.id as number);
      if (isRpcError(msg)) pending.reject(new RpcRemoteError(String(raw.id), msg.error.code, typeof msg.error.message === "string" ? msg.error.message : ""));
      else pending.resolve((msg as RpcSuccess).result);
    }
  }

  onNotification(handler: (msg: RpcNotification) => void): void {
    this.notificationHandlers.add(handler);
  }

  /** Called once when the subprocess exits, after pending requests are rejected. */
  onExit(handler: () => void): void {
    this.exitHandlers.add(handler);
  }

  /** Observes a server request no handler answers; the session has already replied METHOD_NOT_FOUND. */
  onUnhandledRequest(observer: (method: string, params: unknown) => void): void {
    this.unhandledRequestObservers.add(observer);
  }

  /** Handles an incoming server-initiated request (e.g. an approval request), replying with `respond`. */
  onRequest(method: string, handler: (params: unknown, respond: (result: unknown) => void) => void): void {
    this.requestHandlers.set(method, (params, id) => {
      handler(params, (result) => this.write({ id, result }));
    });
  }

  private write(obj: object): void {
    this.proc.stdin.write(JSON.stringify({ ...this.envelope, ...obj }) + "\n");
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write({ method, params });
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`session closed, cannot send "${method}"`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ method, id, params });
    });
  }

  close(): void {
    this.closed = true;
    this.rl.close();
    this.proc.stdin.end();
    // Destroying the pipes (rather than waiting for the child's own exit
    // to close them) means this session can never keep the parent
    // process's event loop alive, regardless of how quickly the child
    // actually terminates after the signal below.
    this.proc.stdout.destroy();
    this.proc.stderr.destroy();
    if (this.proc.pid) {
      try {
        process.kill(-this.proc.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    this.proc.unref();
  }
}

/** `base` without `unset`, then `set` over it: a session's environment. */
export function sessionEnv(base: NodeJS.ProcessEnv, set: Readonly<Record<string, string>>, unset: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of unset) delete env[name];
  return { ...env, ...set };
}
