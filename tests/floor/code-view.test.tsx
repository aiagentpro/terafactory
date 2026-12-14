// ADR-114: the Git page shows the whole code at any branch or commit, read
// from git's objects, and the code can be downloaded as a zip or, with the
// default branch's history, as a git bundle. Code follows the diff_and_files
// grant; each download is recorded before anything is sent. Real git, a real
// floor server, and the page clicked through in jsdom against it.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FILE_VIEW_MAX_BYTES, validCodePath, type CodeFile, type CodeTree } from "../../cli/src/floor/code-view.ts";
import { codeReadsPath } from "../../cli/src/floor/audit.ts";
import { codeFromUrl, codeUrl } from "../../floor-client/src/components/GitPage.tsx";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { gitFloorRepo, type Repo } from "./sample-git.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const members: { id: string; roles: Persona[] }[] = [
  { id: "op", roles: ["admin", "engineering_lead"] }, { id: "priya", roles: ["stakeholder"] }, { id: "mgr", roles: ["executive"] },
];

/** The sample repository, with a nested folder, a binary file and one too large to show on main. */
function codeRepo(): Repo {
  const r = gitFloorRepo();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: r.root, encoding: "utf8" }).trim();
  mkdirSync(join(r.root, "src", "app"), { recursive: true });
  writeFileSync(join(r.root, "src", "app", "x.ts"), "export const x = 1;\nexport const y = 2;\n");
  writeFileSync(join(r.root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  writeFileSync(join(r.root, "big.txt"), "a".repeat(FILE_VIEW_MAX_BYTES + 1));
  git("add", "src", "logo.png", "big.txt");
  git("-c", "user.email=x@y", "-c", "user.name=x", "commit", "-qm", "Add the app");
  return r;
}

/** A download as bytes, signed in as whoever holds `cookie`. */
function download(port: number, path: string, cookie: string): Promise<{ status: number; body: Buffer; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers: { cookie } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
      res.on("error", reject);
    }).on("error", reject).end();
  });
}

describe("the code on the Git page (ADR-114)", () => {
  let r: Repo;
  let floor: TestFloor;
  before(async () => {
    r = codeRepo();
    floor = await startFloor(r.root, { provider: "local", membership: { source: "static", static: members } }, {
      context: { project: { name: "demo", defaultBranch: "main", trackers: ["jira"] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }) },
    });
  });
  after(async () => {
    await floor.close();
    rmSync(r.root, { recursive: true, force: true });
  });

  it("lists a folder, folders first, and reads a file at the default branch from git's objects", async () => {
    await floor.signIn("op");
    const root = JSON.parse((await floor.call("/api/git/tree")).body) as CodeTree;
    assert.equal(root.ref, "main");
    assert.deepEqual(root.entries.map((e) => [e.name, e.kind]), [["src", "dir"], ["README.md", "file"], ["a.ts", "file"], ["b.ts", "file"], ["big.txt", "file"], ["c.ts", "file"], ["logo.png", "file"]]);
    assert.ok(!root.entries.some((e) => e.name === ".terafactory"), "the runtime folder is not committed, so it is not shown");
    const nested = JSON.parse((await floor.call("/api/git/tree?ref=main&path=src%2Fapp")).body) as CodeTree;
    assert.deepEqual(nested.entries.map((e) => [e.path, e.size]), [["src/app/x.ts", 40]]);
    const file = JSON.parse((await floor.call("/api/git/file?ref=main&path=src%2Fapp%2Fx.ts")).body) as CodeFile;
    assert.deepEqual([file.withheld, file.text, file.size], [null, "export const x = 1;\nexport const y = 2;\n", 40]);
    writeFileSync(join(r.root, "README.md"), "edited in the worktree, never committed\n");
    assert.equal((JSON.parse((await floor.call("/api/git/file?path=README.md")).body) as CodeFile).text, "hello\n", "what was committed, never the worktree");
  });

  it("reads a unit's branch and any commit, and a file only where it exists", async () => {
    await floor.signIn("op");
    const unit = JSON.parse((await floor.call("/api/git/tree?ref=tera%2FKT-1")).body) as CodeTree;
    assert.ok(unit.entries.some((e) => e.name === "d.ts"), "the unit's work in progress");
    assert.equal((await floor.call("/api/git/file?ref=main&path=d.ts")).status, 404, "not merged to main");
    const old = JSON.parse((await floor.call(`/api/git/tree?ref=${r.base}`)).body) as CodeTree;
    assert.deepEqual(old.entries.map((e) => e.name), ["README.md"], "the first commit had one file");
  });

  it("describes a binary file or one too large to show instead of sending it", async () => {
    await floor.signIn("op");
    const png = JSON.parse((await floor.call("/api/git/file?path=logo.png")).body) as CodeFile;
    assert.deepEqual([png.withheld, png.text, png.size], ["binary", null, 7]);
    const big = JSON.parse((await floor.call("/api/git/file?path=big.txt")).body) as CodeFile;
    assert.deepEqual([big.withheld, big.text, big.size], ["too_large", null, FILE_VIEW_MAX_BYTES + 1]);
  });

  it("refuses a path that leaves the tree and a ref that is neither a branch nor a commit", async () => {
    await floor.signIn("op");
    for (const path of ["..%2Fx", "src%2F..%2FREADME.md", "%2Fetc%2Fpasswd", "src%2F%2Fapp", ".", "src%2F.%2Fapp"]) {
      assert.equal((await floor.call(`/api/git/tree?path=${path}`)).status, 404, path);
    }
    for (const ref of ["HEAD~1", "--output%3Dx", "main%3AREADME.md", "nope", "refs%2Fheads%2Fmain"]) {
      assert.equal((await floor.call(`/api/git/tree?ref=${ref}`)).status, 404, ref);
    }
    assert.deepEqual(["", "src", "src/app/x.ts"].map(validCodePath), [true, true, true]);
    assert.deepEqual(["..", "a/../b", "/a", "a/", "a\0b"].map(validCodePath), [false, false, false, false, false]);
  });

  it("keeps the code and its download from a role that may not read diffs, and records nothing", async () => {
    for (const who of ["priya", "mgr"]) {
      await floor.signIn(who);
      assert.equal((await floor.call("/api/git/tree")).status, 403, `${who} tree`);
      assert.equal((await floor.call("/api/git/file?path=README.md")).status, 403, `${who} file`);
      assert.equal((await floor.call("/api/git/archive?format=zip")).status, 403, `${who} zip`);
      assert.equal((await floor.call("/api/git/archive?format=bundle")).status, 403, `${who} bundle`);
    }
    assert.equal(existsSync(codeReadsPath(r.root)), false, "a refused download is not a read");
  });

  it("downloads a zip of the code and a bundle git clone reads, each recorded before it is sent", async () => {
    await floor.signIn("op");
    const zip = await download(floor.port, "/api/git/archive?ref=main&format=zip", floor.cookie);
    const head = execFileSync("git", ["rev-parse", "main"], { cwd: r.root, encoding: "utf8" }).trim();
    assert.equal(zip.status, 200);
    assert.equal(zip.body.subarray(0, 2).toString(), "PK");
    assert.match(String(zip.headers["content-disposition"]), new RegExp(`attachment; filename="[^"]+-${head.slice(0, 7)}\\.zip"`));
    assert.equal(zip.headers["x-terafactory-commit"], head);
    const bundle = await download(floor.port, "/api/git/archive?ref=tera%2FKT-1&format=bundle", floor.cookie);
    assert.equal(bundle.status, 200);
    const dir = mkdtempSync(join(tmpdir(), "tera-bundle-"));
    try {
      writeFileSync(join(dir, "code.bundle"), bundle.body);
      execFileSync("git", ["clone", "-q", "-b", "main", join(dir, "code.bundle"), join(dir, "clone")]);
      assert.equal(readFileSync(join(dir, "clone", "src", "app", "x.ts"), "utf8"), "export const x = 1;\nexport const y = 2;\n");
      assert.equal(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: join(dir, "clone"), encoding: "utf8" }).trim(), execFileSync("git", ["rev-list", "--count", "main"], { cwd: r.root, encoding: "utf8" }).trim(), "the whole history of the default branch");
      assert.equal(existsSync(join(dir, "clone", "d.ts")), false, "a bundle is of the default branch only");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const reads = readFileSync(codeReadsPath(r.root), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { actor: { id: string }; payload: { field_class: string; roles: string[]; target: string } });
    assert.deepEqual(reads.map((e) => [e.actor.id, e.payload.field_class, e.payload.target]), [["op", "code", `zip:main@${head.slice(0, 12)}`], ["op", "code", `bundle:main@${head.slice(0, 12)}`]]);
    assert.deepEqual(reads[0]!.payload.roles, ["admin", "engineering_lead"]);
    assert.equal((await floor.call("/api/git/archive?format=tar")).status, 400);
  });

  it("keeps Files' place in the address, so a link or a reload opens the same file", () => {
    const at = { ref: "main", dir: "src/app", file: "src/app/x.ts" };
    assert.equal(codeUrl(at), "/git?view=files&ref=main&dir=src%2Fapp&file=src%2Fapp%2Fx.ts");
    assert.deepEqual(codeFromUrl(codeUrl(at).slice(4)), at);
    assert.deepEqual(codeFromUrl("?view=files"), { ref: "", dir: "", file: null }, "an empty ref is the default branch");
    assert.equal(codeFromUrl("?commit=abc"), null);
  });

  // Every button clicked against the real floor, its answers arriving late, as the platform's do.
  it("is clicked through: Files, a folder, a file, back up, a commit's whole file, and the downloads", async () => {
    await floor.signIn("op");
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM(`<!doctype html><html lang="en"><body><div id="app"></div></body></html>`, { pretendToBeVisual: true, url: "http://127.0.0.1/git" });
    const g = globalThis as Record<string, unknown>;
    const saved = Object.fromEntries(["window", "document", "fetch", "HTMLElement", "Event"].map((k) => [k, g[k]]));
    Object.assign(g, {
      window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
      fetch: async (url: string) => {
        await new Promise((res) => setTimeout(res, 120));
        const reply = await floor.call(url);
        return { ok: reply.status < 400, status: reply.status, json: async () => JSON.parse(reply.body) };
      },
    });
    const { render, h } = await import("preact");
    const { GitPage } = await import("../../floor-client/src/components/GitPage.tsx");
    const app = dom.window.document.getElementById("app")!;
    const text = (): string => app.textContent ?? "";
    const until = async (what: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 8000;
      while (!what() && Date.now() < deadline) await new Promise((res) => setTimeout(res, 10));
      assert.ok(what(), label);
    };
    const click = (label: RegExp): void => {
      const b = [...app.querySelectorAll("button")].find((x) => label.test(x.textContent ?? ""));
      assert.ok(b, `a button ${label}`);
      b!.click();
    };
    try {
      render(h(GitPage, { now: Date.now() }), app);
      await until(() => /Commits on main/.test(text()), "the Git page loads on Commits");
      click(/^Files$/);
      await until(() => app.querySelector(".code__tree") !== null, "Files opens at once");
      await until(() => /README\.md/.test(text()) && /hello/.test(app.querySelector(".code__lines")?.textContent ?? ""), "the root folder, with its README open");
      assert.equal(dom.window.location.search, "?view=files&ref=main");
      const links = [...app.querySelectorAll("a.btn")].map((a) => [a.textContent, a.getAttribute("href")]);
      assert.deepEqual(links, [["Download zip", "/api/git/archive?ref=main&format=zip"], ["Download main with history", "/api/git/archive?ref=main&format=bundle"]]);
      click(/^src\/$/);
      await until(() => /^app\/$/.test([...app.querySelectorAll(".file-tree__file")].map((b) => b.textContent).find((t) => t === "app/") ?? ""), "the src folder");
      click(/^app\/$/);
      await until(() => [...app.querySelectorAll(".file-tree__file")].some((b) => /x\.ts/.test(b.textContent ?? "")), "the app folder");
      click(/x\.ts/);
      await until(() => /export const y = 2;/.test(app.querySelector(".code__lines")?.textContent ?? ""), "the file's text");
      assert.equal(app.querySelector(".code__gutter")?.textContent, "1\n2\n", "numbered lines");
      assert.match(text(), /2 lines, 40 B/);
      click(/^\.\.$/);
      await until(() => [...app.querySelectorAll(".file-tree__file")].some((b) => b.textContent === "app/"), "back up to src");
      click(/^Commits$/);
      await until(() => app.querySelector(".commit-list") !== null, "back on Commits");
      await until(() => [...app.querySelectorAll("button")].some((b) => b.textContent === "Whole file"), "the newest commit's diff");
      click(/^Whole file$/);
      // The newest commit's first changed file is big.txt: opened whole, at that commit, and described as too large.
      await until(() => /Too large to show here/.test(app.querySelector(".code__file")?.textContent ?? "") && /^commit [0-9a-f]{7}$/.test(app.querySelector<HTMLSelectElement>(".code__ref select")?.selectedOptions[0]?.textContent ?? ""), "Files at that commit");
      assert.match(dom.window.location.search, /^\?view=files&ref=[0-9a-f]{40}&file=big\.txt$/);
      render(null, app);
    } finally {
      dom.window.close();
      Object.assign(g, saved);
    }
  });
});
