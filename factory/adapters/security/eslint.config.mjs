// The ESLint configuration the terafactory static analysis runs (ADR-117):
// eslint-plugin-security's recommended rules on JavaScript and TypeScript,
// with ESLint, the plugin and the TypeScript parser from TERA_ESLINT_HOME,
// never from the project under scan.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const home = process.env.TERA_ESLINT_HOME ?? "/opt/tera-eslint";
const load = async (pkg) => (await import(pathToFileURL(join(home, "node_modules", pkg, "dist", "index.js")).href).catch(() => import(pathToFileURL(join(home, "node_modules", pkg, "index.js")).href))).default;
const security = await load("eslint-plugin-security");
const tsParser = await load("@typescript-eslint/parser");

export default [
  { ignores: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**", "**/.terafactory/**"] },
  { files: ["**/*.{js,mjs,cjs,jsx}"], ...security.configs.recommended },
  { files: ["**/*.{ts,tsx,mts,cts}"], ...security.configs.recommended, languageOptions: { parser: tsParser } },
];
