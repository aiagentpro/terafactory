// (ADR-092 point 3, W15): inside gVisor or a VM the agent's session
// runs as root with the few capabilities a package manager needs, so it can
// install what the ticket needs; its checks still run as the loop's user;
// everything the session made is handed back to the loop's user before the
// loop commits or removes it; and under the host's kernel nothing changes.
// Without a daemon: a fake `docker` records every call, and the session's
// wrapper runs under sh on this host with stand-ins for find and dpkg-query.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { dockerChecks, dockerRunner, installedPackagesIn, INSTALLED_PACKAGES_FILE, ROOT_SESSION_CAPS, rootSessionScript } from "../../cli/src/runtime/runner/docker.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";

const IMAGE = `node@sha256:${"a".repeat(64)}`;
const PROXY_IMAGE = `node@sha256:${"b".repeat(64)}`;
const LOOP_USER = `${process.getuid!()}:${process.getgid!()}`;

/** A git checkout the runner can make a unit's worktree in. */
function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-root-session-"));
  writeFileSync(join(root, "README.md"), "base\n");
  const git = (...a: string[]): void => void spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: root });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A `docker` that logs each call's argv, and for a container with no network whether its first mount's source still exists. */
function fakeDocker(): { bin: string; calls: () => { argv: string[]; mounted?: boolean }[] } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-root-"));
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "docker");
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require("fs");const a=process.argv.slice(2);const e={argv:a};\nconst n=a.indexOf("--network");if(a[0]==="run"&&a[n+1]==="none"){const v=a[a.indexOf("-v")+1];e.mounted=fs.existsSync(v.split(":")[0]);}\nfs.appendFileSync(${JSON.stringify(log)},JSON.stringify(e)+"\\n");\nif(a[0]==="version")console.log("29.4.1");\nif(a[0]==="inspect")console.log("172.30.0.4");\nif(a[0]==="info")console.log(JSON.stringify({runc:{},runsc:{},"kata-fc":{}}));\n`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; mounted?: boolean }) };
}

const policy = (docker: Partial<RunnerConfig["docker"]>): RunnerConfig => ({ by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [], ...docker }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } });

/** A launch line's argv, as the shell would split it, after the docker binary. */
const argvOf = (line: string): string[] => {
  const r = spawnSync("bash", ["-c", `for a in ${line.slice(line.indexOf(" ") + 1)}; do printf '%s\\0' "$a"; done`], { encoding: "utf8" });
  return r.stdout.split("\0").slice(0, -1);
};
const pair = (argv: readonly string[], k: string, v: string): boolean => argv.some((a, i) => a === k && argv[i + 1] === v);
const sources = (argv: readonly string[]): string[] => argv.flatMap((a, i) => (a === "-v" ? [argv[i + 1]!.split(":")[0]!] : a === "--mount" ? [argv[i + 1]!] : []));
const isReclaim = (argv: readonly string[]): boolean => argv[0] === "run" && pair(argv, "--network", "none") && argv.some((a) => a.includes("-reclaim-"));
const gitDirs = (worktree: string): { common: string; own: string } => {
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: worktree, encoding: "utf8" }).stdout.trim();
  return { common, own: `${common}/worktrees/${worktree.split("/").at(-1)}` };
};

describe("a root session inside gVisor (KT-481)", () => {
  it("runs the agent's session as root with only a package manager's capabilities, privileges still fixed and its home the unit's", () => {
    const r = repo();
    const f = fakeDocker();
    try {
      for (const runtime of ["runsc", "kata-fc"]) {
        const runner = dockerRunner(r.root, policy({ image: IMAGE, runtime }), f.bin);
        const ws = runner.prepare("PKG-1", "main", "tera/PKG-1", false);
        const argv = argvOf(runner.launch(ws, "npx agent --acp"));
        assert.ok(pair(argv, "--user", "0:0"), `root under ${runtime}`);
        assert.ok(pair(argv, "--cap-drop", "ALL") && pair(argv, "--security-opt", "no-new-privileges"), "every other capability dropped, and no setuid program raises privileges");
        assert.deepEqual(argv.flatMap((a, i) => (a === "--cap-add" ? [argv[i + 1]] : [])), [...ROOT_SESSION_CAPS]);
        for (const cap of ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL", "NET_BIND_SERVICE", "AUDIT_WRITE"]) assert.ok(ROOT_SESSION_CAPS.includes(cap), cap);
        for (const never of ["ALL", "SYS_ADMIN", "MKNOD", "NET_RAW", "SYS_PTRACE", "NET_ADMIN"]) assert.ok(!ROOT_SESSION_CAPS.includes(never), never);
        assert.ok(pair(argv, "-e", "HOME=/tera-home"), "its home is still the unit's");
        const [uid, gid] = LOOP_USER.split(":");
        assert.ok(pair(argv, "-e", `TERA_OWNER_UID=${uid}`) && pair(argv, "-e", `TERA_OWNER_GID=${gid}`), "the loop's user, passed in to hand files back to");
        const script = argv.at(-1)!;
        assert.deepEqual(argv.slice(-4, -1), [IMAGE, "sh", "-c"]);
        const { own } = gitDirs(ws.path);
        assert.ok(script.includes("sh -c 'npx agent --acp'") && script.includes(`'${ws.path}' '${own}' '/tera-home'`) && script.includes("chown -h"), "the agent's command, wrapped to hand the checkout, its git folder and its home back");
        runner.destroy(ws);
      }
    } finally {
      r.cleanup();
    }
  });

  it("runs its checks as the loop's user, a clean room for evidence", async () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc" }), f.bin);
      const ws = runner.prepare("PKG-2", "main", "tera/PKG-2", false);
      await runner.exec(ws, "npm test", ws.path, 10_000, process.env);
      const checks = dockerChecks(r.root, { image: IMAGE, proxy_image: PROXY_IMAGE, egress: [], cache: false }, f.bin, process.env, { runtime: "runsc" });
      const cws = checks.attach(ws);
      await checks.exec(cws, "npm test", ws.path, 10_000, process.env);
      const runs = f.calls().map((c) => c.argv).filter((a) => a[0] === "run" && a.at(-1) === "npm test");
      assert.equal(runs.length, 2, "the runner's check and the checks container's");
      for (const argv of runs) {
        assert.ok(pair(argv, "--user", LOOP_USER) && !argv.includes("--cap-add") && !argv.some((a) => a.startsWith("TERA_OWNER_")), argv.join(" "));
      }
      checks.detach(cws);
      runner.destroy(ws);
    } finally {
      r.cleanup();
    }
  });

  it("hands the session's files back in a container with no network before the loop goes on, and before the worktree is removed", () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc" }), f.bin);
      const ws = runner.prepare("PKG-3", "main", "tera/PKG-3", false);
      runner.reclaim!(ws);
      assert.ok(!f.calls().some((c) => isReclaim(c.argv)), "nothing to hand back before a session has run");
      runner.launch(ws, "agent");
      runner.reclaim!(ws);
      const reclaims = f.calls().filter((c) => isReclaim(c.argv));
      assert.equal(reclaims.length, 1);
      const argv = reclaims[0]!.argv;
      const { common, own } = gitDirs(ws.path);
      assert.ok(pair(argv, "--runtime", "runsc") && pair(argv, "--user", "0:0") && pair(argv, "--cap-drop", "ALL") && pair(argv, "--security-opt", "no-new-privileges"));
      assert.deepEqual(argv.flatMap((a, i) => (a === "--cap-add" ? [argv[i + 1]] : [])), ["CHOWN", "FOWNER", "DAC_OVERRIDE", "DAC_READ_SEARCH"]);
      assert.deepEqual(argv.flatMap((a, i) => (a === "-v" ? [argv[i + 1]] : [])), [`${ws.path}:${ws.path}`, `${own}:${own}`, `${join(tmpdir(), "tera-home", ws.id)}:/tera-home`], "the checkout, its own git folder and its home: never the repository's git directory");
      assert.ok(!sources(argv).includes(common));
      assert.deepEqual(argv.slice(-4, -1), [IMAGE, "sh", "-c"]);
      assert.match(argv.at(-1)!, /-xdev .*chown -h "\$TERA_OWNER_UID:\$TERA_OWNER_GID"/);
      runner.reclaim!(ws);
      assert.equal(f.calls().filter((c) => isReclaim(c.argv)).length, 1, "handed back once per session");

      runner.launch(ws, "agent");
      const before = f.calls().length;
      runner.destroy(ws);
      const after = f.calls().slice(before);
      const i = after.findIndex((c) => isReclaim(c.argv));
      assert.ok(i >= 0 && after[i]!.mounted === true, "handed back while the worktree is still there");
      assert.ok(i < after.findIndex((c) => c.argv[0] === "network" && c.argv[1] === "rm"), "before the unit's sandbox is taken down");
      assert.ok(!existsSync(ws.path) && !existsSync(join(tmpdir(), "tera-home", ws.id)), "and the worktree and home are then removed as the loop's user");
    } finally {
      r.cleanup();
    }
  });

  it("hands back the inspector's checkout and its own home, never the builder's for it", () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc" }), f.bin);
      const ws = runner.prepare("PKG-4", "main", "tera/PKG-4", false);
      const holdout = mkdtempSync(join(tmpdir(), "tera-inspect-"));
      const line = runner.launchAt!(ws, holdout, "inspector", "agent");
      assert.ok(pair(argvOf(line), "--user", "0:0"));
      runner.reclaim!(ws, holdout);
      const argv = f.calls().map((c) => c.argv).find(isReclaim)!;
      assert.deepEqual(argv.flatMap((a, i) => (a === "-v" ? [argv[i + 1]] : [])), [`${holdout}:${holdout}`, `${join(tmpdir(), "tera-home", `${ws.id}-inspector`)}:/tera-home`]);
      runner.destroy(ws);
      rmSync(holdout, { recursive: true, force: true });
    } finally {
      r.cleanup();
    }
  });

  it("hands back a worktree a crashed process left before it is replaced", () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const first = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc" }), f.bin);
      const ws = first.prepare("PKG-5", "main", "tera/PKG-5", false);
      // A new process, as after a crash: it never saw the session that ran.
      const again = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc" }), f.bin);
      const before = f.calls().length;
      const ws2 = again.prepare("PKG-5", "main", "tera/PKG-5", true);
      const reclaim = f.calls().slice(before).find((c) => isReclaim(c.argv));
      assert.ok(reclaim && reclaim.mounted === true && pair(reclaim.argv, "-v", `${ws.path}:${ws.path}`));
      again.destroy(ws2);
    } finally {
      r.cleanup();
    }
  });

  it("never gives root in the sandbox the host's Docker socket or another unit's paths", () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, runtime: "runsc" }), f.bin);
      const a = runner.prepare("PKG-6", "main", "tera/PKG-6", false);
      const b = runner.prepare("PKG-7", "main", "tera/PKG-7", false);
      const argv = argvOf(runner.launch(a, "agent"));
      runner.reclaim!(a);
      const { common, own } = gitDirs(a.path);
      const home = join(tmpdir(), "tera-home", a.id);
      for (const call of [argv, f.calls().map((c) => c.argv).find(isReclaim)!]) {
        assert.ok(!call.some((x) => x.includes("docker.sock") || x.includes("/var/run/docker")), "never the host's Docker");
        assert.ok(!call.some((x) => x.includes(b.path) || x.includes(b.id)), "never another unit's worktree, git folder or home");
        assert.ok(sources(call).every((s) => [a.path, common, own, home].includes(s)), `only the unit's own paths: ${sources(call).join(", ")}`);
        assert.ok(!call.includes("--privileged") && !pair(call, "--pid", "host") && !pair(call, "--network", "host"));
      }
      assert.ok(pair(argv, "-v", `${common}:${common}:ro`), "the repository's git directory stays read-only, root or not");
      runner.destroy(a);
      runner.destroy(b);
    } finally {
      r.cleanup();
    }
  });
});

describe("under the host's kernel nothing changes (KT-481)", () => {
  it("runs every session as the loop's user with no capability, its command as given, and hands nothing back", () => {
    const r = repo();
    try {
      for (const runtime of [undefined, "runc"]) {
        const f = fakeDocker();
        const runner = dockerRunner(r.root, policy({ image: IMAGE, ...(runtime ? { runtime } : {}) }), f.bin);
        const ws = runner.prepare("PKG-8", "main", "tera/PKG-8", false);
        const argv = argvOf(runner.launch(ws, "npx agent --acp"));
        assert.ok(pair(argv, "--user", LOOP_USER), `${runtime ?? "default"}: the loop's user`);
        assert.ok(!argv.includes("--cap-add") && !argv.includes("0:0") && !argv.some((a) => a.startsWith("TERA_OWNER_")));
        assert.deepEqual(argv.slice(-4), [IMAGE, "sh", "-c", "npx agent --acp"], "the agent's command exactly as before");
        runner.reclaim!(ws);
        runner.destroy(ws);
        assert.ok(!f.calls().some((c) => isReclaim(c.argv)), "no hand-back container");
        assert.deepEqual(runner.installedPackages!(ws), []);
      }
    } finally {
      r.cleanup();
    }
  });
});

describe("the root session's wrapper (KT-481)", () => {
  /** Stand-ins for find (logging what it was asked and as whom) and dpkg-query (one package more after the session than before). */
  function standIns(): { bin: string; home: string; work: string; findLog: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "tera-wrapper-"));
    const bin = join(dir, "bin");
    const home = join(dir, "home");
    const work = join(dir, "work tree");
    for (const d of [bin, home, work]) mkdirSync(d);
    const findLog = join(dir, "find.log");
    writeFileSync(join(bin, "find"), `#!/bin/sh\nprintf 'owner=%s:%s' "$TERA_OWNER_UID" "$TERA_OWNER_GID" >> '${findLog}'\nfor a in "$@"; do printf ' [%s]' "$a" >> '${findLog}'; done\necho >> '${findLog}'\n`);
    writeFileSync(join(bin, "dpkg-query"), `#!/bin/sh\nn=$(cat '${dir}/n' 2>/dev/null || echo 0); echo $((n+1)) > '${dir}/n'\nprintf 'libc6\\nbase-files\\n'\n[ "$n" -gt 0 ] && printf 'jq\\npostgresql-client\\n'\nexit 0\n`);
    chmodSync(join(bin, "find"), 0o755);
    chmodSync(join(bin, "dpkg-query"), 0o755);
    return { bin, home, work, findLog, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  const envFor = (s: { bin: string; home: string }): NodeJS.ProcessEnv => ({ ...process.env, PATH: `${s.bin}:${process.env.PATH}`, HOME: s.home, TERA_OWNER_UID: "1000", TERA_OWNER_GID: "1000" });

  it("gives the session its stdin and exit status, then lists what it installed and hands its paths back", () => {
    const s = standIns();
    try {
      const r = spawnSync("sh", ["-c", rootSessionScript("cat; echo \"it's done\"; exit 3", [s.work, "/tera-home"])], { input: "ping\n", encoding: "utf8", env: envFor(s) });
      assert.equal(r.stdout, "ping\nit's done\n", "the session's own stdin, and a quote in its command kept");
      assert.equal(r.status, 3, "its exit status");
      const calls = readFileSync(s.findLog, "utf8").trim().split("\n");
      assert.equal(calls.length, 2);
      assert.ok(calls.every((c) => c.startsWith("owner=1000:1000 ") && c.includes(`[${s.work}] [/tera-home] [-xdev]`)), calls.join("\n"));
      assert.match(calls[0]!, /\[-exec\] \[chown\] \[-h\] \[1000:1000\]/);
      assert.match(calls[1]!, /\[!\] \[-type\] \[l\] \[-perm\] \[\/6000\] \[-exec\] \[chmod\] \[ug-s\]/);
      assert.deepEqual(readFileSync(join(s.home, INSTALLED_PACKAGES_FILE), "utf8").trim().split("\n"), ["jq", "postgresql-client"]);
      assert.deepEqual(installedPackagesIn(s.home), ["jq", "postgresql-client"]);
    } finally {
      s.cleanup();
    }
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`passes ${signal} on to the session and still hands its paths back`, async () => {
      const s = standIns();
      try {
        const child = spawn("sh", ["-c", rootSessionScript("trap 'echo stopped; exit 143' TERM; echo ready; while :; do sleep 0.05; done", [s.work])], { env: envFor(s) });
        let out = "";
        await new Promise<void>((done) => child.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          if (out.includes("ready")) done();
        }));
        const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
        child.kill(signal);
        assert.equal(await exited, 143);
        assert.match(out, /stopped/, "the session got TERM");
        assert.equal(readFileSync(s.findLog, "utf8").trim().split("\n").length, 2, "and its files were handed back");
      } finally {
        s.cleanup();
      }
    });
  }

  it("keeps only names a Debian package can have from the sandbox's list", () => {
    const home = mkdtempSync(join(tmpdir(), "tera-pkgs-"));
    try {
      mkdirSync(join(home, ".tera"));
      writeFileSync(join(home, INSTALLED_PACKAGES_FILE), ["jq", "jq", "libssl3", "g++", "evil; rm -rf /", "../etc", "Upper", "x", `a${"b".repeat(120)}`, "$(id)", ""].join("\n"));
      assert.deepEqual(installedPackagesIn(home), ["g++", "jq", "libssl3"]);
      writeFileSync(join(home, INSTALLED_PACKAGES_FILE), Array.from({ length: 500 }, (_, i) => `pkg${i}`).join("\n"));
      assert.equal(installedPackagesIn(home).length, 200, "a list longer than any toolchain is not believed past its cap");
      assert.deepEqual(installedPackagesIn(join(home, "none")), []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
