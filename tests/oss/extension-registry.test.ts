import assert from "node:assert/strict";
import { test } from "node:test";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import type { Extension } from "../../cli/src/extension/extension.ts";
import { ExtensionError, ExtensionRegistry } from "../../cli/src/extension/registry.ts";

const policy = {} as TrustedPolicy;
const issue = { identifier: "T-1", description: "d", labels: [] as string[] };
const input = { unitId: "T-1", repoRoot: "/r", workspacePath: "/w", issue, env: {} };

test("a registry with no extensions adds nothing", async () => {
  const r = new ExtensionRegistry();
  assert.deepEqual(await r.unit(input), { contextProviders: [], prompt: {}, state: {} });
  assert.deepEqual(r.gateIds(policy), []);
  assert.equal(r.gateOwner(policy, "x"), undefined);
  assert.equal(r.holds(issue), false);
});

test("an extension's unit state is handed back only to it", async () => {
  const r = new ExtensionRegistry();
  const seen: unknown[] = [];
  r.register({ id: "a", unit: async () => ({ prompt: { fence: "f" }, state: { n: 1 } }), report: ({ state }) => { seen.push(state); return [{ title: "A", markdown: "m" }]; } });
  r.register({ id: "b", unit: async () => undefined, report: ({ state }) => { seen.push(state); return []; } });
  const u = await r.unit(input);
  assert.deepEqual(u.prompt, { fence: "f" });
  assert.deepEqual(r.report("/run", "T-1", u.state), [{ title: "A", markdown: "m" }]);
  assert.deepEqual(seen, [{ n: 1 }, {}]);
});

test("gates are routed to the extension that owns them", () => {
  const r = new ExtensionRegistry();
  const e: Extension = { id: "g", gates: { owns: (_p, id) => id === "x.one", ids: () => ["x.one"], run: async () => [] } };
  r.register(e);
  assert.equal(r.gateOwner(policy, "x.one"), e);
  assert.equal(r.gateOwner(policy, "other"), undefined);
  assert.deepEqual(r.gateIds(policy), ["x.one"]);
});

test("the same extension id twice is refused", () => {
  const r = new ExtensionRegistry();
  r.register({ id: "a" });
  assert.throws(() => r.register({ id: "a" }), ExtensionError);
});

test("a floor request goes to each extension's route until one answers", async () => {
  const r = new ExtensionRegistry();
  const calls: string[] = [];
  r.register({ id: "a", route: async () => { calls.push("a"); return false; } });
  r.register({ id: "b", route: async () => { calls.push("b"); return true; } });
  r.register({ id: "c", route: async () => { calls.push("c"); return true; } });
  assert.equal(await r.route({} as never), true);
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(await new ExtensionRegistry().route({} as never), false);
});

test("TERA_EXTENSIONS loads each module's default export once", async () => {
  const { loadExtensions } = await import("../../cli/src/extension/load.ts");
  const r = new ExtensionRegistry();
  const mods: Record<string, unknown> = { one: { default: { id: "one" } }, many: { default: [{ id: "one" }, { id: "two" }] }, none: {} };
  const ids = await loadExtensions({ TERA_EXTENSIONS: "one, many" }, r, async (s) => mods[s]);
  assert.deepEqual(ids, ["one", "two"]);
  await assert.rejects(loadExtensions({ TERA_EXTENSIONS: "none" }, new ExtensionRegistry(), async (s) => mods[s]), ExtensionError);
  assert.deepEqual(await loadExtensions({}, new ExtensionRegistry()), []);
});

test("extension commands are listed once, the first extension keeping a clash", () => {
  const r = new ExtensionRegistry();
  const run = async (): Promise<number> => 0;
  r.register({ id: "a", commands: { hello: { summary: "from a", run } } });
  r.register({ id: "b", commands: { hello: { summary: "from b", run }, other: { summary: "o", run } } });
  assert.deepEqual([...r.commands()].map(([n, c]) => [n, c.summary]), [["hello", "from a"], ["other", "o"]]);
  assert.equal(new ExtensionRegistry().commands().size, 0);
});

test("the open CLI offers no platform command when no extension is loaded", async () => {
  const { spawnSync } = await import("node:child_process");
  const cli = new URL("../../cli/bin/terafactory.mjs", import.meta.url).pathname;
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", env: { ...process.env, TERA_EXTENSIONS: "" } }).stdout;
  assert.doesNotMatch(help, /platform/i);
});
