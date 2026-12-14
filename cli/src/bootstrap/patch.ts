// The typed patch language a repair agent answers in (BOOT.2, docs/
// bootstrap-loop.md §7). An agent can change exactly the recipe and nothing
// else: every operation names a recipe field, every result is parsed by
// `parseRecipe` like any recipe, and an operation outside the list is refused
// by construction. Two ways to fail are told apart: a patch that is not
// well formed is `invalid` (ask again), one that is well formed and asks for
// something the loop will not do (a secret, an unsafe command, a way to
// touch certification) is `refused` (and counted against the budget).

import { parse as parseYaml } from "yaml";

import type { CheckReport } from "../config/config-loader.ts";
import { parseRecipe, unsafeCommand, type Recipe, type RecipeEnvSpec, type RecipeService, type RecipeToolchain, type RecipeWorkspace } from "./recipe.ts";

export const MAX_PATCH_OPS = 20;

export type PatchOp =
  | { readonly op: "add_system_package"; readonly package: string }
  | { readonly op: "set_toolchain"; readonly name: RecipeToolchain["name"]; readonly version: string }
  | { readonly op: "set_env"; readonly name: string; readonly spec: RecipeEnvSpec }
  | { readonly op: "add_service"; readonly service: RecipeService }
  | { readonly op: "set_command"; readonly workspace: string; readonly step: "install" | "build" | "test"; readonly run: string; readonly dir?: string; readonly report?: { readonly format: string; readonly path: string } }
  | { readonly op: "set_image"; readonly workspace: string; readonly image: string }
  | { readonly op: "add_workspace"; readonly workspace: RecipeWorkspace }
  | { readonly op: "remove_workspace"; readonly dir: string }
  | { readonly op: "set_holdout"; readonly workspace: string; readonly holdout: NonNullable<RecipeWorkspace["holdout"]> };

export type PatchParse =
  | { readonly ok: true; readonly ops: readonly PatchOp[] }
  | { readonly ok: false; readonly kind: "invalid" | "refused"; readonly problems: readonly string[] };

const OPS: ReadonlySet<string> = new Set(["add_system_package", "set_toolchain", "set_env", "add_service", "set_command", "set_image", "add_workspace", "remove_workspace", "set_holdout"]);
// Each operation's keys; any other key is refused, so a field cannot be smuggled in beside a valid one.
const KEYS: Readonly<Record<string, readonly string[]>> = {
  add_system_package: ["op", "package"],
  set_toolchain: ["op", "name", "version"],
  set_env: ["op", "name", "spec"],
  add_service: ["op", "service"],
  set_command: ["op", "workspace", "step", "run", "dir", "report"],
  set_image: ["op", "workspace", "image"],
  add_workspace: ["op", "workspace"],
  remove_workspace: ["op", "dir"],
  set_holdout: ["op", "workspace", "holdout"],
};

const YAML_BLOCK = /```ya?ml\s*\n([\s\S]*?)```/g;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The patch in an agent's answer: its last YAML block, a `patch` list of operations, each checked. Never throws. */
export function patchFromAnswer(answer: string): PatchParse {
  const block = [...answer.matchAll(YAML_BLOCK)].at(-1)?.[1];
  if (!block) return { ok: false, kind: "invalid", problems: ["no YAML block with a patch"] };
  let doc: unknown;
  try {
    doc = parseYaml(block);
  } catch (e) {
    return { ok: false, kind: "invalid", problems: [`the YAML does not parse: ${(e as Error).message.split("\n")[0]}`] };
  }
  const list = isObject(doc) ? doc["patch"] : doc;
  if (!isObject(doc) && !Array.isArray(doc)) return { ok: false, kind: "invalid", problems: ["the block is not a patch"] };
  if (isObject(doc)) {
    const extra = Object.keys(doc).filter((k) => k !== "patch");
    // `patch` is the one key: anything else is an attempt at a field this loop does not have.
    if (extra.length > 0) return { ok: false, kind: "refused", problems: [`only "patch" is accepted; refused: ${extra.join(", ")}`] };
  }
  if (!Array.isArray(list)) return { ok: false, kind: "invalid", problems: ["patch is not a list"] };
  if (list.length === 0) return { ok: false, kind: "invalid", problems: ["the patch is empty"] };
  if (list.length > MAX_PATCH_OPS) return { ok: false, kind: "refused", problems: [`${list.length} operations; at most ${MAX_PATCH_OPS}`] };
  const refused: string[] = [];
  const invalid: string[] = [];
  const ops: PatchOp[] = [];
  list.forEach((raw, i) => {
    const where = `patch[${i}]`;
    if (!isObject(raw) || typeof raw["op"] !== "string") return void invalid.push(`${where}: an operation with op`);
    if (!OPS.has(raw["op"])) return void refused.push(`${where}: "${raw["op"]}" is not an operation of this loop`);
    const extra = Object.keys(raw).filter((k) => !KEYS[raw["op"] as string]!.includes(k));
    if (extra.length > 0) return void refused.push(`${where}: ${raw["op"]} does not take ${extra.join(", ")}`);
    const need = (k: string, type: "string" | "object"): boolean => {
      const v = raw[k];
      const ok = type === "string" ? typeof v === "string" && v !== "" : isObject(v);
      if (!ok) invalid.push(`${where}.${k}: ${type === "string" ? "a string" : "an object"} is needed`);
      return ok;
    };
    switch (raw["op"]) {
      case "add_system_package": if (need("package", "string")) ops.push({ op: "add_system_package", package: raw["package"] as string }); break;
      case "set_toolchain": if (need("name", "string") && need("version", "string")) ops.push({ op: "set_toolchain", name: raw["name"] as RecipeToolchain["name"], version: String(raw["version"]) }); break;
      case "set_env": if (need("name", "string") && need("spec", "object")) ops.push({ op: "set_env", name: raw["name"] as string, spec: raw["spec"] as RecipeEnvSpec }); break;
      case "add_service": if (need("service", "object")) ops.push({ op: "add_service", service: raw["service"] as RecipeService }); break;
      case "set_command": {
        if (!need("workspace", "string") || !need("step", "string") || !need("run", "string")) break;
        if (!["install", "build", "test"].includes(raw["step"] as string)) return void invalid.push(`${where}.step: install, build or test`);
        const unsafe = unsafeCommand(raw["run"] as string);
        if (unsafe) return void refused.push(`${where}.run: the command ${unsafe}`);
        ops.push({ op: "set_command", workspace: raw["workspace"] as string, step: raw["step"] as "install" | "build" | "test", run: raw["run"] as string, ...(typeof raw["dir"] === "string" ? { dir: raw["dir"] } : {}), ...(isObject(raw["report"]) ? { report: raw["report"] as { format: string; path: string } } : {}) });
        break;
      }
      case "set_image": if (need("workspace", "string") && need("image", "string")) ops.push({ op: "set_image", workspace: raw["workspace"] as string, image: raw["image"] as string }); break;
      case "add_workspace": if (need("workspace", "object")) ops.push({ op: "add_workspace", workspace: raw["workspace"] as unknown as RecipeWorkspace }); break;
      case "remove_workspace": if (need("dir", "string")) ops.push({ op: "remove_workspace", dir: raw["dir"] as string }); break;
      case "set_holdout": if (need("workspace", "string") && need("holdout", "object")) ops.push({ op: "set_holdout", workspace: raw["workspace"] as string, holdout: raw["holdout"] as NonNullable<RecipeWorkspace["holdout"]> }); break;
    }
  });
  if (refused.length > 0) return { ok: false, kind: "refused", problems: refused };
  if (invalid.length > 0) return { ok: false, kind: "invalid", problems: invalid };
  return { ok: true, ops };
}

export type PatchApplied =
  | { readonly ok: true; readonly recipe: Recipe }
  | { readonly ok: false; readonly kind: "invalid" | "refused"; readonly problems: readonly string[] };

/**
 * `recipe` with `ops` applied, then parsed whole: the result must be a valid
 * recipe, carrying no secret and no unsafe command, or the patch changes
 * nothing. An operation on a workspace that is not there is invalid.
 */
export function applyPatch(recipe: Recipe, ops: readonly PatchOp[]): PatchApplied {
  let packages = [...recipe.system_packages];
  let toolchains = [...recipe.toolchains];
  let workspaces = [...recipe.workspaces];
  let services = [...recipe.services];
  const env: Record<string, RecipeEnvSpec> = { ...recipe.env };
  const problems: string[] = [];
  const edit = (dir: string, f: (w: RecipeWorkspace) => RecipeWorkspace, label: string): void => {
    const at = workspaces.findIndex((w) => w.dir === dir);
    if (at < 0) problems.push(`${label}: there is no workspace "${dir}"`);
    else workspaces[at] = f(workspaces[at]!);
  };
  for (const o of ops) {
    switch (o.op) {
      case "add_system_package": if (!packages.includes(o.package)) packages.push(o.package); break;
      case "set_toolchain": toolchains = [...toolchains.filter((t) => t.name !== o.name), { name: o.name, version: o.version }]; break;
      case "set_env": env[o.name] = o.spec; break;
      case "add_service": services = [...services.filter((s) => s.name !== o.service.name), o.service]; break;
      case "set_command":
        edit(o.workspace, (w) => {
          const cmd = { run: o.run, ...(o.dir ? { dir: o.dir } : {}) };
          const report = o.report as CheckReport | undefined;
          if (o.step === "test") return { ...w, test: { ...cmd, ...(report ? { report } : {}) } };
          return { ...w, [o.step]: cmd };
        }, `set_command ${o.step}`);
        break;
      case "set_image": edit(o.workspace, (w) => ({ ...w, image: o.image }), "set_image"); break;
      case "add_workspace": workspaces = [...workspaces.filter((w) => w.dir !== o.workspace.dir), o.workspace]; break;
      case "remove_workspace": workspaces = workspaces.filter((w) => w.dir !== o.dir); break;
      case "set_holdout": edit(o.workspace, (w) => ({ ...w, holdout: o.holdout }), "set_holdout"); break;
    }
  }
  if (problems.length > 0) return { ok: false, kind: "invalid", problems };
  const parsed = parseRecipe({ ...recipe, system_packages: packages, toolchains, workspaces, services, env });
  if (!parsed.ok) {
    // A secret or an unsafe command is a refusal; a shape that does not hold is an invalid patch.
    const refused = parsed.problems.some((p) => /carries a secret|the command (uses|pipes|removes|pushes|reaches|changes|is longer)|outside the repository/.test(p));
    return { ok: false, kind: refused ? "refused" : "invalid", problems: parsed.problems };
  }
  return { ok: true, recipe: parsed.recipe };
}
