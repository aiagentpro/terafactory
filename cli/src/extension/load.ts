// Extensions arrive by module name at start-up, so the open core never names a closed module (ADR-121 D5).

import { ExtensionError, extensions, type ExtensionRegistry } from "./registry.ts";
import type { Extension } from "./extension.ts";

export const EXTENSIONS_ENV = "TERA_EXTENSIONS";

/** Imports each comma-separated module in `TERA_EXTENSIONS`; its default export is an Extension or a list of them. */
export async function loadExtensions(env: NodeJS.ProcessEnv = process.env, into: ExtensionRegistry = extensions, load: (specifier: string) => Promise<unknown> = (s) => import(s)): Promise<readonly string[]> {
  const specifiers = (env[EXTENSIONS_ENV] ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  for (const specifier of specifiers) {
    const mod = (await load(specifier).catch((e: unknown) => {
      throw new ExtensionError(`extension module ${specifier} did not load: ${e instanceof Error ? e.message : String(e)}`);
    })) as { default?: Extension | readonly Extension[] };
    const given = mod.default;
    if (!given) throw new ExtensionError(`extension module ${specifier} has no default export`);
    for (const extension of Array.isArray(given) ? given : [given as Extension]) if (!into.ids.includes(extension.id)) into.register(extension);
  }
  return into.ids;
}
