// `terafactory floor` (design.md §13.1; FR-PERSONA-02).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { parseFloorArgs, splitBind } from "../../cli/src/cli/floor.ts";

const BIN = resolve(import.meta.dirname, "..", "..", "cli", "bin", "terafactory.mjs");
const CONFIG = `project:
  name: floor-test
  languages: [typescript]
  default_base: main
  tracker: none
  git_host: none
`;

function consumer(extra = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "tera-floor-cli-"));
  writeFileSync(join(dir, "agentic.config.yaml"), CONFIG + extra);
  return dir;
}

/** Runs the CLI until it prints `until` (then SIGTERMs it) or exits on its own. */
function run(cwd: string, args: string[], until?: RegExp): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, NO_COLOR: "1" } });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout.on("data", (c) => {
      out += c;
      if (until && until.test(out)) child.kill("SIGTERM");
    });
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, out, err });
    });
  });
}

describe("terafactory floor", () => {
  it("parses its flags and bind addresses", () => {
    assert.deepEqual(parseFloorArgs(["--bind", "0.0.0.0:8080", "--tls", "c.pem,k.pem", "--behind-proxy", "--public-url", "https://f.example"]), {
      bind: "0.0.0.0:8080", tls: { cert: "c.pem", key: "k.pem" }, behindProxy: true, publicUrl: "https://f.example",
    });
    assert.throws(() => parseFloorArgs(["--tls", "only-one"]), /cert.pem,key.pem/);
    assert.throws(() => parseFloorArgs(["--open"]), /unknown flag/);
    assert.deepEqual(splitBind("127.0.0.1:7433"), { host: "127.0.0.1", port: 7433 });
    assert.deepEqual(splitBind("[::1]:9000"), { host: "[::1]", port: 9000 });
    assert.deepEqual(splitBind("localhost"), { host: "localhost", port: 7433 });
  });

  it("refuses to serve the local provider beyond this machine", async () => {
    const dir = consumer();
    const r = await run(dir, ["floor", "--bind", "0.0.0.0:0"]);
    assert.equal(r.code, 78);
    assert.match(r.err, /floor\.bind_refused/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts on loopback with the labelled local provider and stops cleanly", async () => {
    const dir = consumer();
    const r = await run(dir, ["floor", "--bind", "127.0.0.1:0"], /Trial sign-in, with no password/);
    assert.match(r.out, /Floor running at http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(r.code, 0);
    assert.equal(existsSync(join(dir, ".terafactory", "runtime", "floor.json")), false, "a stopped floor removes its record");
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to start beside a line running another terafactory install (KT-205)", async () => {
    const dir = consumer();
    mkdirSync(join(dir, ".terafactory", "runtime"), { recursive: true });
    // The test process stands in for a live loop from a global install.
    writeFileSync(join(dir, ".terafactory", "runtime", "line.json"), JSON.stringify({ schema_version: 1, pid: process.pid, host: hostname(), started_at: "2026-09-29T16:00:00Z", interval_ms: 30000, state: "waiting", next_pass_at: null, last_pass: null }));
    const r = await run(dir, ["floor", "--bind", "127.0.0.1:0"], /Floor running/);
    assert.equal(r.code, 1);
    assert.match(r.err, /the line \(pid \d+ on .+\) runs an older terafactory that does not record its build.*\(runtime\.build_mismatch\)/);
    assert.doesNotMatch(r.out, /Floor running/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("one command from a fresh repository to the floor (KT-175)", () => {
  it("in a folder that is neither a git repository nor empty says why, with no stack trace, bare or as floor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-floor-cli-"));
    // An empty folder opens setup instead, to start with the example project.
    writeFileSync(join(dir, "notes.txt"), "mine\n");
    try {
      for (const args of [[], ["floor"]]) {
        const r = await run(dir, args);
        assert.equal(r.code, 2, args.join(" ") || "bare");
        assert.match(r.err, /is not a git repository\.\nRun terafactory inside the repository you want to set up, or in a new empty folder to start with the example project/);
        assert.doesNotMatch(r.err, /\n\s+at /, "no stack trace");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves setup in a repository not set up, then the floor on the same address, the same sign-in still valid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-floor-setup-"));
    const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    // Repo-local identity: the floor's setup commits with plain `git commit`, and CI runners have no global identity.
    git("config", "user.name", "CI");
    git("config", "user.email", "ci@test");
    writeFileSync(join(dir, "README.md"), "# App\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    // Setup turns signing on: the key goes to a home of the test's own, never the person's.
    const home = mkdtempSync(join(tmpdir(), "tera-floor-home-"));
    const child = spawn(process.execPath, [BIN, "floor", "--bind", "127.0.0.1:0"], { cwd: dir, env: { ...process.env, HOME: home, NO_COLOR: "1" } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    const waitFor = async (re: RegExp): Promise<RegExpExecArray> => {
      for (let i = 0; i < 400; i++) {
        const m = re.exec(out);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${re}: ${out}`);
    };
    try {
      const url = (await waitFor(/Open (http:\/\/127\.0\.0\.1:\d+) to set it up/))[1]!;
      const signIn = await fetch(`${url}/auth/local`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "user=local-admin", redirect: "manual" });
      const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0]!;
      const me = (await (await fetch(`${url}/api/me`, { headers: { cookie } })).json()) as { setup_required?: boolean };
      assert.equal(me.setup_required, true);
      const status = (await (await fetch(`${url}/api/setup`, { headers: { cookie } })).json()) as { branch: string; configured: boolean };
      assert.deepEqual([status.branch, status.configured], ["main", false]);
      assert.equal((await fetch(`${url}/api/floor`, { headers: { cookie } })).status, 404, "only setup is served until it is done");
      const setup = await fetch(`${url}/api/actions/setup`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      assert.equal(setup.status, 202);
      assert.equal(((await setup.json()) as { next: string }).next, "/connections?setup=1");
      await waitFor(new RegExp(`Floor running at ${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      const after = (await (await fetch(`${url}/api/me`, { headers: { cookie } })).json()) as { setup_required?: boolean; actions: { configure: boolean } };
      assert.equal(after.setup_required, undefined, "the full floor answers, same address");
      assert.equal(after.actions.configure, true, "the person who set it up is still signed in");
      assert.match(git("log", "-1", "--format=%B").stdout, /^Set up terafactory \(terafactory floor\)\n\nTera-Operator: local-admin/);
      assert.equal(git("status", "--porcelain").stdout.trim(), "");
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("close", r));
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
