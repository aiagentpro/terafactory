// A project's dependencies installed once per lockfile, not once per ticket
// (ADR-092 point 5). The base branch's lockfiles are installed in a
// sandbox like any ticket's, into a volume per dependency folder (the lower
// layer); each ticket then mounts every folder through an overlay of its own
// (the upper layer), so it starts with its dependencies, may change them, and
// never changes another ticket's or the shared layer. A ticket whose
// lockfiles differ from the base's when it starts installs its own, as before.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";

// Node's package managers, each by the lockfile it reads, with the install that reproduces it exactly.
const NODE_INSTALLS: readonly (readonly [lockfile: string, install: string])[] = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["package-lock.json", "npm ci --no-audit --no-fund"],
  ["bun.lockb", "bun install --frozen-lockfile"],
];
// A manifest that declares Playwright.
const PLAYWRIGHT_DEP = /"(@playwright\/test|playwright)"\s*:/;
// The browser Playwright's tests run headless; what install-deps prepared the toolchain for.
const PLAYWRIGHT_BROWSER = "chromium";
// The folder each install writes, beside its lockfile.
const NODE_DEPS = "node_modules";
// A volume's name is short and readable; 48 bits of its key keep two layers apart in practice.
const KEY_HEX = 12;
// Docker CLI calls that only create, inspect or remove objects; a minute covers a cold daemon.
const DOCKER_TIMEOUT_MS = 60_000;
// git reads a base revision's tree and files at once.
const GIT_TIMEOUT_MS = 30_000;

/** One dependency folder of a project: where its lockfile is, which it is, and how it is installed. */
export interface DepsFolder {
  /** The folder holding the lockfile, relative to the checkout ("." for its root). */
  readonly dir: string;
  readonly lockfile: string;
  readonly install: string;
  /** The folder's tests drive Playwright: its browser is downloaded into the project's cache by the base's build. */
  readonly browsers?: boolean;
}

/** A project's dependency layer at a base revision: its folders and the key that names its volumes. */
export interface DepsLayer {
  readonly key: string;
  readonly folders: readonly DepsFolder[];
}

const git = (repoRoot: string, args: readonly string[]): { ok: boolean; out: string } => {
  const r = spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0 && !r.error, out: r.stdout ?? "" };
};

/** The dependency folders at `rev`: one per folder holding a Node lockfile, the first manager in NODE_INSTALLS winning, none inside a dependency folder. */
export function depsFoldersAt(repoRoot: string, rev: string): DepsFolder[] {
  const listed = git(repoRoot, ["ls-tree", "-r", "--name-only", rev]);
  if (!listed.ok) return [];
  const byDir = new Map<string, DepsFolder>();
  const paths = listed.out.split("\n").filter((p) => p !== "" && !p.split("/").includes(NODE_DEPS));
  for (const [lockfile, install] of NODE_INSTALLS) {
    for (const p of paths.filter((x) => basename(x) === lockfile)) {
      const dir = posix.dirname(p);
      if (byDir.has(dir)) continue;
      const manifest = git(repoRoot, ["show", `${rev}:${dir === "." ? "" : `${dir}/`}package.json`]);
      byDir.set(dir, { dir, lockfile, install, ...(manifest.ok && PLAYWRIGHT_DEP.test(manifest.out) ? { browsers: true } : {}) });
    }
  }
  return [...byDir.values()].sort((a, b) => a.dir.localeCompare(b.dir));
}

// The files an install reads in a folder: its lockfile and manifest decide what it writes.
const inputsOf = (f: DepsFolder): string[] => [f.lockfile, "package.json"].map((n) => (f.dir === "." ? n : `${f.dir}/${n}`));

const keyOf = (repoRoot: string, image: string, folders: readonly DepsFolder[], read: (path: string) => string | null): string | null => {
  // The checkout's full path keeps two organizations' layers apart even when their lockfiles match (ISO2).
  const h = createHash("sha256").update(resolve(repoRoot)).update("\0").update(image);
  for (const f of folders) {
    h.update("\0").update(f.dir).update("\0").update(f.install);
    for (const p of inputsOf(f)) {
      const text = read(p);
      if (text === null && p.endsWith(f.lockfile)) return null;
      h.update("\0").update(p).update("\0").update(text ?? "");
    }
  }
  return h.digest("hex").slice(0, KEY_HEX);
};

/** The layer `rev`'s lockfiles make for `image`, or null when the base has no Node lockfile. */
export function depsLayerAt(repoRoot: string, rev: string, image: string): DepsLayer | null {
  const folders = depsFoldersAt(repoRoot, rev);
  if (folders.length === 0) return null;
  const key = keyOf(repoRoot, image, folders, (p) => {
    const r = git(repoRoot, ["show", `${rev}:${p}`]);
    return r.ok ? r.out : null;
  });
  return key === null ? null : { key, folders };
}

/** True when the checkout at `root` has the same lockfiles and manifests as the layer was built from. */
export function matchesLayer(root: string, repoRoot: string, image: string, layer: DepsLayer): boolean {
  return keyOf(repoRoot, image, layer.folders, (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : null)) === layer.key;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
const folderId = (dir: string): string => createHash("sha256").update(dir).digest("hex").slice(0, 6);

/** The shared (lower) volume of one folder of a layer. */
export const lowerVolume = (repoRoot: string, layer: DepsLayer, f: DepsFolder): string => `tera-deps-${slug(basename(repoRoot))}-${layer.key}-${folderId(f.dir)}`;

/** Where a built layer is noted, so a worker knows it is whole without opening its volumes. */
export const readyNote = (repoRoot: string, layer: DepsLayer): string => join(repoRoot, ".terafactory", "runtime", "deps", `${layer.key}.json`);

export interface DepsDocker {
  /** Runs a Docker CLI command; ok when it exits 0. */
  run(args: readonly string[]): { readonly ok: boolean; readonly out: string };
}

/** The Docker CLI with the runner's timeout. */
export const dockerCli = (docker: string, env: NodeJS.ProcessEnv): DepsDocker => ({
  run(args) {
    const r = spawnSync(docker, args, { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, env });
    return { ok: r.status === 0 && !r.error, out: `${r.stdout ?? ""}`.trim() };
  },
});

/** True when the layer was built whole and its volumes are still there. */
export function layerReady(d: DepsDocker, repoRoot: string, layer: DepsLayer): boolean {
  return existsSync(readyNote(repoRoot, layer)) && layer.folders.every((f) => d.run(["volume", "inspect", "--format", "{{.Name}}", lowerVolume(repoRoot, layer, f)]).ok);
}

/** Notes a layer as built whole (after every folder's install passed). */
export function noteReady(repoRoot: string, layer: DepsLayer, at: Date = new Date()): void {
  mkdirSync(dirname(readyNote(repoRoot, layer)), { recursive: true });
  writeFileSync(readyNote(repoRoot, layer), `${JSON.stringify({ schema_version: 1, key: layer.key, folders: layer.folders, built_at: at.toISOString() })}\n`);
}

const labels = (root: string, extra: readonly string[] = []): string[] => ["--label", `tera.root=${resolve(root)}`, "--label", `tera.host=${hostname()}`, ...extra.flatMap((l) => ["--label", l])];

/** One shared volume a checkout reads through an overlay of its own, mounted at `target`; `id` keeps a checkout's overlays apart. */
export interface OverlaySpec {
  readonly lower: string;
  readonly target: string;
  readonly id: string;
}

/**
 * Makes `root`'s overlay of each shared volume: a volume for its writes
 * (owned by the sandbox's user) and an overlay volume Docker mounts from it,
 * the shared volume its lower, read and never written. Returns the mounts,
 * or null when any part could not be made (the caller then mounts none).
 */
export function overlaysFor(d: DepsDocker, o: { readonly root: string; readonly rootId: string; readonly specs: readonly OverlaySpec[]; readonly image: string; readonly user?: string }): string[] | null {
  const mounts: string[] = [];
  for (const s of o.specs) {
    const upper = `tera-depsov-${o.rootId}-${s.id}-rw`;
    const overlay = `tera-depsov-${o.rootId}-${s.id}`;
    const lowerDir = d.run(["volume", "inspect", "--format", "{{.Mountpoint}}", s.lower]);
    if (!lowerDir.ok || lowerDir.out === "") return null;
    if (!d.run(["volume", "create", ...labels(o.root), upper]).ok) return null;
    // The overlay's own folders live in its writes' volume; the sandbox's user owns what it writes.
    if (!d.run(["run", "--rm", "--network", "none", "--user", "0", "-v", `${upper}:/v`, o.image, "install", "-d", ...(o.user ? ["-o", o.user.split(":")[0]!, "-g", o.user.split(":")[1] ?? o.user.split(":")[0]!] : []), "/v/u", "/v/w"]).ok) return null;
    const upperDir = d.run(["volume", "inspect", "--format", "{{.Mountpoint}}", upper]);
    if (!upperDir.ok || upperDir.out === "") return null;
    const made = d.run(["volume", "create", ...labels(o.root, [`tera.deps-lower=${s.lower}`]), "--driver", "local", "--opt", "type=overlay", "--opt", `o=lowerdir=${lowerDir.out},upperdir=${upperDir.out}/u,workdir=${upperDir.out}/w`, "--opt", "device=overlay", overlay]);
    if (!made.ok) return null;
    mounts.push("-v", `${overlay}:${s.target}`);
  }
  return mounts;
}

/** The overlay specs of a layer's folders for the checkout at `root`. */
export const layerSpecs = (repoRoot: string, root: string, layer: DepsLayer): OverlaySpec[] => layer.folders.map((f) => ({ lower: lowerVolume(repoRoot, layer, f), target: f.dir === "." ? join(root, NODE_DEPS) : join(root, f.dir, NODE_DEPS), id: folderId(f.dir) }));

/** Makes `root`'s overlay of each folder over the built layer. */
export function overlayMounts(d: DepsDocker, o: { readonly repoRoot: string; readonly root: string; readonly rootId: string; readonly layer: DepsLayer; readonly image: string; readonly user?: string }): string[] | null {
  return overlaysFor(d, { root: o.root, rootId: o.rootId, specs: layerSpecs(o.repoRoot, o.root, o.layer), image: o.image, ...(o.user ? { user: o.user } : {}) });
}

/** The overlay and write volumes a set of mounts made by overlaysFor uses, overlays first, so they can be removed. */
export const volumesOf = (mounts: readonly string[]): string[] => {
  const overlays = mounts.filter((_, i) => mounts[i - 1] === "-v").map((m) => m.split(":")[0]!).filter((n) => n.startsWith("tera-depsov-"));
  return [...overlays, ...overlays.map((n) => `${n}-rw`)];
};

/** Removes the volumes of `mounts` (a check's fresh overlays, once it ran). */
export function removeMounts(d: DepsDocker, mounts: readonly string[]): void {
  const names = volumesOf(mounts);
  if (names.length > 0) d.run(["volume", "rm", "-f", ...names]);
}

/**
 * Removes the project's shared layers other than `keep`'s that no checkout's
 * overlay still uses (AC4): built for lockfiles the base has moved on
 * from. Returns how many volumes went.
 */
export function pruneLayers(d: DepsDocker, repoRoot: string, keep: DepsLayer): number {
  const prefix = `tera-deps-${slug(basename(repoRoot))}-`;
  const listed = d.run(["volume", "ls", "--filter", `label=tera.root=${resolve(repoRoot)}`, "--format", "{{.Name}}"]).out.split("\n");
  const stale = listed.filter((n) => n.startsWith(prefix) && !n.startsWith(`${prefix}${keep.key}-`));
  let removed = 0;
  for (const v of stale) {
    if (d.run(["volume", "ls", "-q", "--filter", `label=tera.deps-lower=${v}`]).out !== "") continue;
    if (d.run(["volume", "rm", v]).ok) removed += 1;
  }
  return removed;
}

/** The shell command that installs every folder of `layer` in a checkout of the base, each into its mounted folder, stopping at the first that fails. */
export function installScript(layer: DepsLayer): string {
  return `set -e\n${layer.folders.map((f) => `(cd ${shellQuote(f.dir)} && ${f.install}${f.browsers ? ` && npx playwright install ${PLAYWRIGHT_BROWSER}` : ""})`).join("\n")}`;
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The shared volumes for a layer's build, owned by the sandbox's user: made fresh, so a failed build leaves nothing half-installed for a ticket. */
export function lowerMounts(d: DepsDocker, o: { readonly repoRoot: string; readonly checkout: string; readonly layer: DepsLayer; readonly image: string; readonly user?: string }): string[] | null {
  const mounts: string[] = [];
  for (const f of o.layer.folders) {
    const lower = lowerVolume(o.repoRoot, o.layer, f);
    d.run(["volume", "rm", "-f", lower]);
    if (!d.run(["volume", "create", ...labels(o.repoRoot, ["tera.deps=1"]), lower]).ok) return null;
    if (o.user && !d.run(["run", "--rm", "--network", "none", "--user", "0", "-v", `${lower}:/v`, o.image, "chown", o.user, "/v"]).ok) return null;
    mounts.push("-v", `${lower}:${f.dir === "." ? join(o.checkout, NODE_DEPS) : join(o.checkout, f.dir, NODE_DEPS)}`);
  }
  return mounts;
}

/** Removes a layer's shared volumes (its build failed). */
export function removeLayer(d: DepsDocker, repoRoot: string, layer: DepsLayer): void {
  const names = layer.folders.map((f) => lowerVolume(repoRoot, layer, f));
  d.run(["volume", "rm", "-f", ...names]);
}
