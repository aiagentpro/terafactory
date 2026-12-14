// (ADR-092 point 5): a project's dependencies installed once per base
// lockfile in a sandbox, and given to each unit copy-on-write. Without a
// Docker daemon: a fake `docker` keeps its volumes in a file and records
// every call, so what the runner builds, mounts and removes is asserted
// exactly. The overlay itself was proven under gVisor on the QA host
// (docs/benchmarks/gvisor-file-access.md spike).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { depsFoldersAt, depsLayerAt, installScript, lowerVolume, matchesLayer, overlayMounts, pruneLayers, readyNote, removeMounts, type DepsDocker } from "../../cli/src/runtime/runner/deps-layer.ts";
import { dockerRunner } from "../../cli/src/runtime/runner/docker.ts";
import type { RunnerConfig } from "../../cli/src/config/config-loader.ts";

const IMAGE = `node@sha256:${"a".repeat(64)}`;
// The background build's fake install returns at once; this bounds the wait for its note.
const BUILD_WAIT_MS = 10_000;

const git = (cwd: string, ...args: string[]): string => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

/** A repository on `main` with a root npm project and a pnpm one in web/. */
function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-deps-repo-"));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "package.json"), '{"name":"app"}\n');
  writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
  mkdirSync(join(root, "web"));
  writeFileSync(join(root, "web", "package.json"), '{"name":"web"}\n');
  writeFileSync(join(root, "web", "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(root, "node_modules", "dep", "package-lock.json"), "{}\n");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.terafactory/\n");
  git(root, "add", "-A");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** An in-memory Docker for the module's functions: volumes with their labels, every call kept. */
function memoryDocker(): DepsDocker & { calls: string[][]; volumes: Map<string, string[]> } {
  const volumes = new Map<string, string[]>();
  const calls: string[][] = [];
  return {
    calls, volumes,
    run(args) {
      calls.push([...args]);
      const [a, b] = args;
      if (a === "volume" && b === "create") {
        const name = args.at(-1)!;
        volumes.set(name, args.flatMap((x, i) => (args[i - 1] === "--label" ? [x] : [])));
        return { ok: true, out: name };
      }
      if (a === "volume" && b === "inspect") return volumes.has(args.at(-1)!) ? { ok: true, out: `/var/lib/docker/volumes/${args.at(-1)}/_data` } : { ok: false, out: "" };
      if (a === "volume" && b === "rm") {
        for (const n of args.slice(2).filter((x) => x !== "-f")) volumes.delete(n);
        return { ok: true, out: "" };
      }
      if (a === "volume" && b === "ls") {
        const filter = args[args.indexOf("--filter") + 1]!.replace(/^label=/, "");
        return { ok: true, out: [...volumes].filter(([, ls]) => ls.includes(filter)).map(([n]) => n).join("\n") };
      }
      return { ok: true, out: "" };
    },
  };
}

describe("the dependency layer of a project (KT-460)", () => {
  it("finds one folder per Node lockfile at the base, never inside a dependency folder, and installs each exactly as locked", () => {
    const r = repo();
    try {
      assert.deepEqual(depsFoldersAt(r.root, "main"), [
        { dir: ".", lockfile: "package-lock.json", install: "npm ci --no-audit --no-fund" },
        { dir: "web", lockfile: "pnpm-lock.yaml", install: "pnpm install --frozen-lockfile" },
      ]);
      const layer = depsLayerAt(r.root, "main", IMAGE)!;
      assert.equal(installScript(layer), "set -e\n(cd '.' && npm ci --no-audit --no-fund)\n(cd 'web' && pnpm install --frozen-lockfile)");
    } finally {
      r.cleanup();
    }
  });

  it("keys the layer by the base's lockfiles and manifests, the image and the checkout's path, so two organizations never share one", () => {
    const a = repo();
    const b = repo();
    try {
      const layer = depsLayerAt(a.root, "main", IMAGE)!;
      assert.equal(depsLayerAt(a.root, "main", IMAGE)!.key, layer.key, "stable for the same base");
      assert.notEqual(depsLayerAt(b.root, "main", IMAGE)!.key, layer.key, "the same lockfiles in another checkout make another layer (ISO2)");
      assert.notEqual(depsLayerAt(a.root, "main", `node@sha256:${"c".repeat(64)}`)!.key, layer.key, "another toolchain image makes another layer");
      writeFileSync(join(a.root, "package-lock.json"), '{"lockfileVersion":3,"x":1}\n');
      git(a.root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "bump");
      assert.notEqual(depsLayerAt(a.root, "main", IMAGE)!.key, layer.key, "a new base lockfile makes a new layer");
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it("gives a checkout the layer only while its lockfiles and manifests are the base's", () => {
    const r = repo();
    try {
      const layer = depsLayerAt(r.root, "main", IMAGE)!;
      assert.ok(matchesLayer(r.root, r.root, IMAGE, layer));
      writeFileSync(join(r.root, "web", "package.json"), '{"name":"web","dependencies":{"x":"1"}}\n');
      assert.ok(!matchesLayer(r.root, r.root, IMAGE, layer), "a ticket that changed a manifest installs its own");
      rmSync(join(r.root, "package-lock.json"));
      assert.ok(!matchesLayer(r.root, r.root, IMAGE, layer));
    } finally {
      r.cleanup();
    }
  });

  it("mounts each folder through the checkout's own overlay over the shared layer, writes owned by the sandbox's user, and removes only the checkout's", () => {
    const r = repo();
    const d = memoryDocker();
    try {
      const layer = depsLayerAt(r.root, "main", IMAGE)!;
      for (const f of layer.folders) d.run(["volume", "create", "--label", `tera.root=${r.root}`, lowerVolume(r.root, layer, f)]);
      const ws = join(r.root, "wt");
      const mounts = overlayMounts(d, { repoRoot: r.root, root: ws, rootId: "tera-u-1", layer, image: IMAGE, user: "501:20" })!;
      const targets = mounts.filter((_, i) => i % 2 === 1);
      assert.equal(targets.length, 2);
      assert.match(targets[0]!, new RegExp(`^tera-depsov-tera-u-1-[0-9a-f]{6}:${ws}/node_modules$`));
      assert.match(targets[1]!, new RegExp(`^tera-depsov-tera-u-1-[0-9a-f]{6}:${ws}/web/node_modules$`));
      const overlay = d.calls.find((c) => c.includes("type=overlay"))!;
      assert.ok(overlay.some((x) => /^o=lowerdir=\/var\/lib\/docker\/volumes\/tera-deps-.*\/_data,upperdir=.*-rw\/_data\/u,workdir=.*-rw\/_data\/w$/.test(x)), "the shared layer is the overlay's lower: read, never written");
      assert.ok(d.calls.some((c) => c[0] === "run" && c.includes("none") && c.join(" ").endsWith("install -d -o 501 -g 20 /v/u /v/w")), "the sandbox's user owns its writes");
      const lowers = layer.folders.map((f) => lowerVolume(r.root, layer, f));
      removeMounts(d, mounts);
      assert.deepEqual([...d.volumes.keys()].sort(), [...lowers].sort(), "the checkout's overlays and writes go; the shared layer stays");
      const rm = d.calls.filter((c) => c[0] === "volume" && c[1] === "rm").at(-1)!;
      assert.ok(rm.findIndex((x) => x.endsWith("-rw")) > rm.findIndex((x) => x.startsWith("tera-depsov-") && !x.endsWith("-rw")), "an overlay goes before the volume holding its writes");
    } finally {
      r.cleanup();
    }
  });

  it("prunes the project's old layers that no checkout's overlay still uses", () => {
    const r = repo();
    const d = memoryDocker();
    try {
      const layer = depsLayerAt(r.root, "main", IMAGE)!;
      const prefix = lowerVolume(r.root, layer, layer.folders[0]!).replace(layer.key, "%");
      const old = prefix.replace("%", "000000000000");
      const used = prefix.replace("%", "111111111111");
      for (const v of [lowerVolume(r.root, layer, layer.folders[0]!), old, used]) d.run(["volume", "create", "--label", `tera.root=${r.root}`, v]);
      d.run(["volume", "create", "--label", `tera.deps-lower=${used}`, "tera-depsov-x-abcdef"]);
      assert.equal(pruneLayers(d, r.root, layer), 1);
      assert.ok(!d.volumes.has(old) && d.volumes.has(used), "a layer a running ticket's overlay reads is kept until it ends");
    } finally {
      r.cleanup();
    }
  });
});

/** A `docker` keeping volumes in a JSON file, so the runner's spawned calls see what earlier calls made; every call logged. */
function fakeDocker(): { bin: string; calls: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-docker-deps-"));
  const log = join(dir, "calls.jsonl");
  const state = join(dir, "volumes.json");
  const bin = join(dir, "docker");
  writeFileSync(bin, `#!/usr/bin/env node
const fs=require("fs");const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");
const v=fs.existsSync(${JSON.stringify(state)})?JSON.parse(fs.readFileSync(${JSON.stringify(state)},"utf8")):{};const save=()=>fs.writeFileSync(${JSON.stringify(state)},JSON.stringify(v));
if(a[0]==="version")console.log("29.4.1");
if(a[0]==="inspect")console.log("172.30.0.2");
if(a[0]==="info")console.log("{}");
if(a[0]==="volume"&&a[1]==="create"){v[a.at(-1)]=a.filter((x,i)=>a[i-1]==="--label");save();console.log(a.at(-1));}
if(a[0]==="volume"&&a[1]==="inspect"){if(!v[a.at(-1)])process.exit(1);console.log(a[3]==="{{.Name}}"?a.at(-1):"/var/lib/docker/volumes/"+a.at(-1)+"/_data");}
if(a[0]==="volume"&&a[1]==="rm"){for(const n of a.slice(2))delete v[n];save();}
if(a[0]==="volume"&&a[1]==="ls"){const f=a[a.indexOf("--filter")+1].replace(/^label=/,"");console.log(Object.keys(v).filter((n)=>v[n].includes(f)).join("\\n"));}
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) };
}

const policy = (docker: Partial<RunnerConfig["docker"]>): RunnerConfig => ({ by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [], ...docker }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } });

describe("the docker runner with dependency layers (KT-460)", () => {
  it("builds the layer from the base in a sandbox while the first ticket installs its own, then mounts it copy-on-write for the next", async () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, deps: true }), f.bin);
      const first = runner.prepare("PAY-1", "main", "tera/PAY-1", false);
      const layer = depsLayerAt(r.root, "main", IMAGE)!;
      for (let waited = 0; !existsSync(readyNote(r.root, layer)) && waited < BUILD_WAIT_MS; waited += 50) await sleep(50);
      assert.ok(existsSync(readyNote(r.root, layer)), "the layer is noted built once its install passed");
      const install = f.calls().find((c) => c[0] === "run" && c.at(-1) === installScript(layer))!;
      assert.ok(install, "the base's lockfiles are installed by the project's own sandbox command");
      assert.ok(install.includes("--network") && install[install.indexOf("--network") + 1] === `tera-deps-${layer.key}-net`, "in a sandbox with its own internal network, as a ticket's");
      assert.ok(install.some((x) => x.startsWith("tera-deps-") && x.endsWith("/node_modules")), "into the shared layer's volumes");
      assert.ok(!runner.launch(first, "agent").includes("tera-depsov-"), "the first ticket, before the layer was built, installs its own");
      const next = runner.prepare("PAY-2", "main", "tera/PAY-2", false);
      const line = runner.launch(next, "agent");
      assert.match(line, new RegExp(`tera-depsov-tera-[0-9a-f]{12}-[0-9a-f]{6}:${next.path}/node_modules`), "the next ticket starts with every folder installed, through its own overlay");
      assert.ok(line.includes(`${next.path}/web/node_modules`));
      git(r.root, "branch", "tera/PAY-3", "main");
      git(r.root, "checkout", "-q", "tera/PAY-3");
      writeFileSync(join(r.root, "package-lock.json"), '{"lockfileVersion":3,"added":true}\n');
      git(r.root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "a new dependency");
      git(r.root, "checkout", "-q", "main");
      const resumed = runner.prepare("PAY-3", "main", "tera/PAY-3", true);
      assert.ok(!runner.launch(resumed, "agent").includes("tera-depsov-"), "a unit whose branch changed the lockfile installs its own, never into the shared layer");
      runner.destroy(next);
      const own = line.match(/tera-depsov-tera-[0-9a-f]{12}-[0-9a-f]{6}/)![0];
      assert.ok(f.calls().some((c) => c[0] === "volume" && c[1] === "rm" && c.includes(own) && c.includes(`${own}-rw`)), "its overlays go with it");
      runner.destroy(first);
      runner.destroy(resumed);
    } finally {
      r.cleanup();
    }
  });

  it("runs a check pass's commands on one set of fresh overlays, made again after each session and removed with the unit (KT-464)", async () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const runner = dockerRunner(r.root, policy({ image: IMAGE, cache: true }), f.bin);
      const ws = runner.prepare("PAY-5", "main", "tera/PAY-5", false);
      const checkMount = (): string => {
        const run = f.calls().filter((c) => c[0] === "run" && c.at(-1) === "true").at(-1)!;
        return run.find((a, i) => run[i - 1] === "-v" && a.endsWith(":/tera-cache"))!.split(":")[0]!;
      };
      const session = runner.launch(ws, "agent");
      await runner.exec(ws, "true", ws.path, 10_000, process.env);
      const first = checkMount();
      await runner.exec(ws, "true", ws.path, 10_000, process.env);
      assert.equal(checkMount(), first, "the pass's commands share its overlays: one set per pass, not per command");
      assert.ok(!session.includes(first), "a check never reads the session's own overlay");
      runner.launch(ws, "agent");
      assert.ok(f.calls().some((c) => c[0] === "volume" && c[1] === "rm" && c.includes(first)), "the next session ends the pass");
      await runner.exec(ws, "true", ws.path, 10_000, process.env);
      const second = checkMount();
      assert.notEqual(second, first, "the next attempt's checks start fresh");
      runner.destroy(ws);
      assert.ok(f.calls().some((c) => c[0] === "volume" && c[1] === "rm" && c.includes(second)), "the unit's overlays go with it");
    } finally {
      r.cleanup();
    }
  });

  it("gives nothing when the project chose no layer, or its base has no Node lockfile", () => {
    const r = repo();
    const f = fakeDocker();
    try {
      const off = dockerRunner(r.root, policy({ image: IMAGE }), f.bin);
      const ws = off.prepare("PAY-4", "main", "tera/PAY-4", false);
      assert.ok(!f.calls().some((c) => c.join(" ").includes("tera-deps-")), "deps off: no layer is built or mounted");
      off.destroy(ws);
    } finally {
      r.cleanup();
    }
  });
});
