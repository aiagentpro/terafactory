// ESLint flat config for terafactory.
// Strict by default; warnings are treated as errors in CI per principle E.

import tseslint from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";

export default [
  {
    ignores: ["node_modules/**", "dist/**", ".terafactory/**", "bmad-bridge/vendor/**", "examples/**", "cli/src/types/generated/**", "factory/floor/**"],
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        project: "./tsconfig.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "@typescript-eslint": tseslint,
    },
    rules: {
      // Prevents principle I.2 (commented-out code).
      "no-warning-comments": ["error", { terms: ["FIXME", "XXX"], location: "anywhere" }],
      // Prevents principle E.2 (silent error swallowing).
      "no-empty": ["error", { allowEmptyCatch: false }],
      // Prevents principle I.3 (unused imports / dead code).
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      // Principle C — no unsafe any.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
      // Principle E — explicit error context.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    // node:test's describe/it intentionally return promises that callers don't
    // await. The runner manages them. Relaxing here is correct for tests only.
    files: ["tests/**/*.ts", "tests/**/*.tsx"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
    },
  },
];
