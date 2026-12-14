// `npx @terafactory/terafactory` (or `npx --package <tarball> terafactory`)
// hands the program it runs the settings of that one npx call. Inherited by
// the processes terafactory starts, they change them: the agent's own
// `npx -y <adapter>` runs terafactory's package instead of the adapter, and a
// check's `npm install` resolves the project from the folder npx started in.
// They describe the launch, not the project, so they are dropped at start.

/** Set by `npm exec` / npx for the command it runs, and meaningless to anything that command starts. */
const NPX_CALL_VARS = ["npm_config_package", "npm_config_call", "npm_config_local_prefix", "npm_command", "npm_lifecycle_event", "npm_lifecycle_script", "npm_package_json", "npm_execpath", "npm_node_execpath"] as const;

/** Removes the npx call's own variables from `env` when npx started this process; returns the names removed. */
export function dropLauncherEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env["npm_command"] !== "exec") return [];
  const names = [...NPX_CALL_VARS.filter((k) => k in env), ...Object.keys(env).filter((k) => k.startsWith("npm_package_"))];
  for (const k of names) delete env[k];
  return [...new Set(names)];
}
