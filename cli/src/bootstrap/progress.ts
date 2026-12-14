// The terminal's view of a bootstrap as it happens (BOOT.10): one readable
// line per thing worth knowing, from the same events the log records. Steps
// are told as they finish; a start is not a line, so a quiet step is not noise.

import { extensions } from "../extension/registry.ts";
import type { BootstrapEvent } from "./types.ts";

const SECOND_MS = 1_000;
const MINUTE_S = 60;

/** 850ms, 12.3s, 4m05s. */
export function duration(ms: number): string {
  if (ms < SECOND_MS) return `${ms}ms`;
  const s = ms / SECOND_MS;
  if (s < MINUTE_S) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / MINUTE_S);
  return `${m}m${String(Math.round(s - m * MINUTE_S)).padStart(2, "0")}s`;
}

const where = (dir: unknown): string => (dir === "." ? "(root)" : String(dir));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const STEP_WORD: Readonly<Record<string, string>> = { install: "install", build: "build", test: "test", holdout_canary: "canary" };

/** The line a person reads for one event, or null for an event that is not one. */
export function progressLine(event: BootstrapEvent, d: Readonly<Record<string, unknown>>): string | null {
  switch (event) {
    case "bootstrap.host_execution":
      return "! no container sandbox is configured: the project's commands run on this machine, with a scrubbed environment";
    case "bootstrap.started":
      return `proving ${String(d["base_revision"]).slice(0, 12)} ${d["execution"] === "container" ? "in a container" : "on this machine"}${d["repair"] ? `, with up to ${String(d["max_iterations"])} repairs` : ", without repairs"} (limit ${String(d["max_wall_minutes"])} min)`;
    case "bootstrap.discovered": {
      const ws = (d["workspaces"] as { dir: string; stack: string }[] | undefined) ?? [];
      const tools = (d["toolchains"] as { name: string; version: string; source?: string }[] | undefined) ?? [];
      const services = (d["services"] as { name: string; image: string }[] | undefined) ?? [];
      const parts = [
        `${ws.length} workspace${ws.length === 1 ? "" : "s"}${ws.length > 0 ? ` (${ws.slice(0, 4).map((w) => `${where(w.dir)} ${w.stack}`).join(", ")}${ws.length > 4 ? ", …" : ""})` : ""}`,
        ...tools.map((t) => `${t.name} ${t.version}${t.source ? ` from ${t.source}` : ""}`),
        ...(services.length > 0 ? [`services ${services.map((s) => `${s.name} (${s.image})`).join(", ")}`] : []),
      ];
      return `  read: ${parts.join("; ")}`;
    }
    case "bootstrap.step_finished": {
      const cls = String(d["class"]);
      const purpose = d["purpose"] === "flaky_check" ? " (second run)" : "";
      const label = `${STEP_WORD[String(d["step"])] ?? String(d["step"])}${purpose} ${where(d["workspace"])}`;
      if (cls === "skipped") return `  - ${label}: skipped, an earlier step did not pass`;
      const tests = d["tests"] as { total: number; failed: number } | undefined;
      const counted = tests ? `${tests.total - tests.failed}/${tests.total} tests pass, ` : "";
      const time = duration(Number(d["duration_ms"] ?? 0));
      if (cls === "pass") return `  ✓ ${label}: ${counted}${time}`;
      if (cls === "unfinished") return `  ✓ ${label}: ran as a sample for ${time}, not the whole suite${typeof d["signature"] === "string" && d["signature"] !== "" ? ` (${d["signature"]})` : ""}`;
      if (cls === "tests_failed") return `  ✓ ${label}: ran, ${tests ? `${tests.failed} of ${tests.total} tests fail` : "some tests fail"} on the base, ${time}`;
      const why = typeof d["signature"] === "string" && d["signature"] !== "" ? `: ${d["signature"]}` : "";
      return `  ✗ ${label}: ${cls === "no_tests" ? "no tests found" : cls}${why} (${time})`;
    }
    case "bootstrap.probe_result":
      return d["outcome"] === "unconverged" && list(d["reasons"]).length > 0 ? `  round ${String(d["iteration"])} did not converge: ${list(d["reasons"])[0]}` : null;
    case "bootstrap.repair_proposed": {
      const fixes = (d["addressing"] as { workspace: string; step: string; signature: string | null }[] | undefined) ?? [];
      const target = fixes.length > 0 ? ` for ${fixes.slice(0, 2).map((f) => `${f.step} in ${where(f.workspace)}`).join(", ")}${fixes.length > 2 ? ", …" : ""}` : "";
      return `  ↻ repair ${String(d["iteration"])} (${d["source"] === "known_tool" ? "known tool" : "agent"})${target}: ${list(d["ops"]).join("; ")}`;
    }
    case "bootstrap.repair_refused":
      return `  ✗ ${d["stage"] === "holdout" ? "holdout runner" : `repair ${String(d["iteration"])}`} not applied (${String(d["kind"])}): ${list(d["problems"])[0] ?? ""}`;
    case "bootstrap.converged":
      return `✓ proven: ${String(d["outcome"]).replaceAll("_", " ")} after ${String(d["iterations"])} repair${d["iterations"] === 1 ? "" : "s"}`;
    case "bootstrap.unconverged":
      return `✗ stopped: ${typeof d["detail"] === "string" ? d["detail"] : String(d["outcome"]).replaceAll("_", " ")}`;
    case "bootstrap.finding_raised":
      return `  raised ${String(d["id"])} as ${String(d["ticket"])}`;
    case "bootstrap.step_started":
    case "bootstrap.step_progress":
    case "bootstrap.repair_applied":
    case "bootstrap.finished":
      return null;
    default:
      return extensions.setup()?.progress?.(event, d) ?? null;
  }
}
