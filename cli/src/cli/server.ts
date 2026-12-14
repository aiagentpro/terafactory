// `terafactory server` — the Team Server's process (design.md
// §11.10): prepares the data volume, checks out each project server.yaml
// lists, keeps each project's line running across container restarts, and
// serves one floor over all of them behind the proxy, with one sign-in. The
// container image (factory/server/Dockerfile) runs it as its only command.

import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { linePath, lineStopped } from "../loop/line.ts";
import { floorStatusPath, writeFloorStatus } from "../runtime/process-status.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { prepareVolume, ServerVolumeError, volumePaths } from "../server/volume.ts";
import { checkoutProject, checkoutsOn, projectName, ServerProjectError } from "../server/project.ts";
import { readServerConfig, ServerConfigError, withProject, writeServerConfig, type ServerConfig, type ServerProject } from "../server/server-config.ts";
import { createHub, type Handler, type HubProject } from "../server/hub.ts";
import type { FloorAuth, Identity, IdentityConfig } from "../floor/auth.ts";
import { createWatchdog, WATCHDOG_INTERVAL_MS } from "../server/watchdog.ts";
import { discoverIssuer, issueSetupCode, loadServerSecrets, setupCodeValid } from "../server/first-run.ts";
import { routeServerSetup } from "../server/setup-routes.ts";
import { CredentialStoreError } from "../secrets/credential-store.ts";
import { backupPolicy, backupServer, BackupError, restoreServer } from "../server/backup.ts";

export const DEFAULT_DATA_DIR = "/data";
// Every interface in the container; the proxy in front of it terminates TLS.
export const DEFAULT_SERVER_BIND = "0.0.0.0:7433";
// A local git config write.
const GIT_CONFIG_TIMEOUT_MS = 10_000;

export interface ServerArgs {
  readonly data: string;
  readonly repo?: string;
  readonly bind: string;
  readonly publicUrl?: string;
}

/** Flags win over the environment: `--data` TERA_SERVER_DATA, `--repo` TERA_SERVER_REPO, `--bind` TERA_SERVER_BIND, `--public-url` TERA_PUBLIC_URL. */
export function parseServerArgs(args: readonly string[], env: NodeJS.ProcessEnv): ServerArgs {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (!["--data", "--repo", "--bind", "--public-url"].includes(flag)) throw new Error(`unknown flag ${flag}`);
    const value = args[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    flags[flag] = value;
  }
  const repo = flags["--repo"] ?? env["TERA_SERVER_REPO"];
  const publicUrl = flags["--public-url"] ?? env["TERA_PUBLIC_URL"];
  return {
    data: flags["--data"] ?? env["TERA_SERVER_DATA"] ?? DEFAULT_DATA_DIR,
    bind: flags["--bind"] ?? env["TERA_SERVER_BIND"] ?? DEFAULT_SERVER_BIND,
    ...(repo ? { repo } : {}),
    ...(publicUrl ? { publicUrl } : {}),
  };
}

export interface ServerDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => Date;
  readonly startLine: (consumerRoot: string) => { readonly ok: boolean };
  readonly stopLine: (consumerRoot: string) => Promise<unknown>;
  readonly onStop: (stop: () => void) => void;
  /** Signs the server in to the git host as its App, when one is configured, before anything is cloned; a refusal's words. */
  readonly gitHostIdentity: (dataDir: string) => Promise<string | null>;
  /** Clones a repository into a folder; git by default. */
  readonly clone?: (repo: string, into: string) => { readonly ok: boolean; readonly detail: string };
  /** The sign-in every project shares: from server.yaml's identity, else the first set-up project's floor.identity. */
  readonly auth: (dataDir: string, server: ServerConfig, firstProject: string | undefined, publicUrl: string | undefined) => Promise<FloorAuth>;
  /** One project's floor over its repository, or why it has none yet (not set up, config unreadable). */
  readonly projectFloor: (root: string, ctx: ProjectFloorContext, name: string) => Promise<{ readonly handler: Handler } | { readonly detail: string }>;
  /** Listens on `bind` until stopped; returns the exit code. */
  readonly listen: (handler: Handler, bind: string, provider: IdentityConfig["provider"], setupCode: boolean) => Promise<number>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Mints a token with a GitHub App entered in the browser, to test it before it is kept; its account, or GitHub's reason thrown. */
  readonly testGithubApp?: (env: NodeJS.ProcessEnv) => Promise<{ readonly account?: string | null }>;
  /** Reads an OIDC issuer's discovery document before sign-in through it is kept; fetch by default. */
  readonly discoverOidc?: (issuer: string) => Promise<void>;
  /** Runs `fn` every `ms` until the returned stop is called: the watchdog's clock. */
  readonly every?: (ms: number, fn: () => Promise<unknown>) => () => void;
}

export interface ProjectFloorContext {
  readonly auth: FloorAuth;
  readonly dataDir: string;
  readonly server: () => ServerConfig;
  /** Every project's checkout and team, for the portfolio across projects. */
  readonly all: () => readonly { readonly name: string; readonly root: string; readonly team?: string }[];
  /** A project set up from its setup screen: the server serves its floor and starts its line. */
  readonly setUp: (name: string) => void;
}

/** The projects to serve: server.yaml's, with TERA_SERVER_REPO added once, else the checkouts a server before server.yaml left. */
export function serverProjects(dataDir: string, reposDir: string, repo: string | undefined): ServerConfig {
  let config = readServerConfig(dataDir);
  if (repo && !config.projects.some((p) => p.repo === repo)) {
    config = withProject(config, { name: projectName(repo), repo });
    writeServerConfig(dataDir, config);
  }
  if (config.projects.length === 0) {
    const found = checkoutsOn(reposDir);
    if (found.length > 0) {
      config = { ...config, projects: found.map((name) => ({ name, repo: join(reposDir, name) })) };
      writeServerConfig(dataDir, config);
    }
  }
  return config;
}

/**
 * Runs the Team Server: volume, projects, a line per project, then one floor
 * over all of them in the foreground. Exit codes: 0 stopped, 2 no usable
 * project, 3 volume refused, 4 the git host refused the server's App,
 * 5 server.yaml invalid, 64 bad flags, else the listener's own.
 */
export async function runServer(argv: readonly string[], deps: ServerDeps): Promise<number> {
  let args: ServerArgs;
  try {
    args = parseServerArgs(argv, deps.env);
  } catch (e) {
    deps.err(`terafactory server: ${(e as Error).message}\n`);
    return 64;
  }
  const paths = volumePaths(args.data);
  let config: ServerConfig;
  try {
    prepareVolume(args.data, terafactoryVersion(), deps.now());
    const refused = await deps.gitHostIdentity(args.data);
    if (refused) {
      deps.err(`terafactory server: ${refused}\n`);
      return 4;
    }
    config = serverProjects(args.data, paths.repos, args.repo);
    // Secrets saved from the browser (the sign-in app's, the GitHub App's) before anything reads them.
    const applied = loadServerSecrets(args.data, deps.env);
    if (applied.length > 0) deps.out(`Using the ${applied.join(", ")} saved on this server\n`);
  } catch (e) {
    if (e instanceof ServerVolumeError) {
      deps.err(`terafactory server: ${e.message} (${e.failure_mode})\n`);
      return 3;
    }
    if (e instanceof ServerProjectError) {
      deps.err(`terafactory server: ${e.message} (${e.failure_mode})\n`);
      return 2;
    }
    if (e instanceof ServerConfigError) {
      deps.err(`terafactory server: ${e.message} (${e.failure_mode})\n`);
      return 5;
    }
    if (e instanceof CredentialStoreError) {
      deps.err(`terafactory server: ${e.message} (${e.failure_mode})\n`);
      return 3;
    }
    throw e;
  }
  if (config.projects.length === 0) deps.out("No project yet: add a repository from the floor once signed in\n");
  const home = deps.env["HOME"] ?? homedir();
  if (relative(args.data, home).startsWith("..")) deps.err(`terafactory server: HOME (${home}) is not on the data volume, so the agents' and git host's sign-ins are lost when the container is replaced; set HOME=${paths.home}\n`);
  // Every line the server starts holds the server's own limit too.
  if (config.max_concurrent !== undefined) deps.env["TERA_SERVER_MAX_CONCURRENT"] = String(config.max_concurrent);
  // Sessions a project would run on the server itself run in the server's sandbox.
  if (config.sandbox) deps.env["TERA_SERVER_SANDBOX"] = JSON.stringify(config.sandbox);
  else deps.err(`terafactory server: no sandbox in server.yaml, so projects whose runner is local run their agents inside the server; set sandbox.image to the session image\n`);

  const checkouts: { name: string; root: string; team?: string }[] = [];
  const hubProjects: HubProject[] = [];
  const startProject = (p: ServerProject): string | undefined => {
    let root: string;
    try {
      root = checkoutProject(paths.repos, p.name, p.repo, deps.clone);
    } catch (e) {
      if (!(e instanceof ServerProjectError)) throw e;
      deps.err(`terafactory server: ${p.name}: ${e.message} (${e.failure_mode})\n`);
      hubProjects.push({ name: p.name, ...(p.team ? { team: p.team } : {}), detail: e.message });
      return undefined;
    }
    checkouts.push({ name: p.name, root, ...(p.team ? { team: p.team } : {}) });
    // This process starts first in its container, so a line or floor recorded on the volume belongs to the container it replaced; its pid may now be anyone's.
    for (const stale of [linePath(root), floorStatusPath(root)]) rmSync(stale, { force: true });
    // Each project's line keeps running across restarts unless a person stopped it; units left mid-station halt `stalled` and are recovered as usual (ADR-042).
    if (existsSync(join(root, "agentic.config.yaml")) && !lineStopped(root) && deps.startLine(root).ok) deps.out(`Line started for ${p.name}\n`);
    return root;
  };
  for (const p of config.projects) startProject(p);
  const firstSetUp = checkouts.find((c) => existsSync(join(c.root, "agentic.config.yaml")))?.root;
  const auth = await deps.auth(args.data, config, firstSetUp, args.publicUrl);
  // Nobody has set up sign-in yet: the first person signs in with the code printed here, as the first Admin.
  if (auth.provider === "local") {
    const code = issueSetupCode(args.data, deps.now());
    auth.requireSetupCode((c) => setupCodeValid(args.data, c, deps.now()));
    deps.out(`First sign-in: open ${args.publicUrl ?? "the floor"}/auth/login and enter the setup code ${code}\n`);
  }
  const ctx: ProjectFloorContext = {
    auth, dataDir: args.data, server: () => readServerConfig(args.data), all: () => checkouts,
    setUp: (name) => {
      const c = checkouts.find((x) => x.name === name);
      if (!c) return;
      void floorOf(c.name, c.root, c.team).then((floor) => {
        const at = hubProjects.findIndex((h) => h.name === name);
        if (at >= 0) hubProjects[at] = floor;
        if (!lineStopped(c.root) && deps.startLine(c.root).ok) deps.out(`Line started for ${name}\n`);
      });
    },
  };
  const floorOf = async (name: string, root: string, team?: string): Promise<HubProject> => {
    const floor = await deps.projectFloor(root, ctx, name);
    return { name, ...(team ? { team } : {}), ...("handler" in floor ? { handler: floor.handler } : { detail: floor.detail }) };
  };
  for (const c of checkouts) hubProjects.push(await floorOf(c.name, c.root, c.team));
  const forgets = checkouts.map((c) => writeFloorStatus(c.root, deps.now()));

  const hub = createHub({
    auth,
    projects: () => hubProjects,
    serverRoutes: (req, res, url, who) => routeServerSetup(req, res, url, who, {
      dataDir: args.data, auth, env: deps.env, now: deps.now, projects: () => checkouts,
      testGithubApp: deps.testGithubApp ?? (async () => { throw new Error("this server cannot test a GitHub App"); }),
      discoverOidc: deps.discoverOidc ?? discoverIssuer,
    }),
    addProject: async (input: { readonly repo: string; readonly name?: string; readonly team?: string }, _who: Identity) => {
      const project: ServerProject = { name: input.name ?? projectName(input.repo), repo: input.repo, ...(input.team ? { team: input.team } : {}) };
      const next = withProject(readServerConfig(args.data), project);
      const root = startProject(project);
      if (!root) throw new ServerProjectError("server.clone_failed", hubProjects.find((h) => h.name === project.name)?.detail ?? `could not check out ${project.repo}`);
      writeServerConfig(args.data, next);
      forgets.push(writeFloorStatus(root, deps.now()));
      const added = await floorOf(project.name, root, project.team);
      hubProjects.push(added);
      return added;
    },
  });
  // Lines restarted, trouble told and backups made while the server runs.
  const watchdog = createWatchdog({
    dataDir: args.data, projects: () => checkouts, backup: () => backupPolicy(readServerConfig(args.data).backup, deps.env), startLine: deps.startLine, now: deps.now,
    log: (line) => deps.out(`${line}\n`), ...(args.publicUrl ? { floorUrl: args.publicUrl } : {}),
  });
  const stopWatching = deps.every?.(WATCHDOG_INTERVAL_MS, () => watchdog.tick()) ?? (() => undefined);
  let stopping: Promise<unknown> = Promise.resolve();
  deps.onStop(() => {
    stopWatching();
    stopping = Promise.all(checkouts.map((c) => deps.stopLine(c.root)));
  });
  try {
    return await deps.listen(hub, args.bind, auth.provider, auth.setupCodeRequired);
  } finally {
    await stopping;
    for (const forget of forgets) forget();
  }
}

/** Listens on `bind` behind the proxy until SIGTERM or SIGINT; refuses a bind the floor's rules refuse (design.md §13.1). */
async function listenBehindProxy(handler: Handler, bind: string, provider: IdentityConfig["provider"], setupCode: boolean, err: (t: string) => void, out: (t: string) => void): Promise<number> {
  const { assertBindAllowed, FloorAuthError } = await import("../floor/auth.ts");
  const { splitBind } = await import("./floor.ts");
  const { host, port } = splitBind(bind);
  const bare = host.replace(/^\[|\]$/g, "");
  try {
    assertBindAllowed({ host: bare, provider, tls: false, behindProxy: true, setupCode });
  } catch (e) {
    if (e instanceof FloorAuthError) {
      err(`terafactory server: ${e.message} (${e.failure_mode})\n`);
      return 78;
    }
    throw e;
  }
  const server: Server = createServer(handler);
  const stopped = new Promise<void>((resolve) => {
    const stop = (): void => {
      server.closeAllConnections();
      server.close(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bare, () => resolve());
  });
  out(`Floor running at http://${host}:${port}\n`);
  await stopped;
  return 0;
}

/**
 * `terafactory server backup [--data <dir>]` backs the volume up now, as the
 * schedule does; `terafactory server restore <archive> --data <empty dir>`
 * restores one and verifies every project's chains. Exit codes: 0 done,
 * 1 refused or not verified (the reason on stderr), 64 bad arguments.
 */
export async function runBackupCommand(argv: readonly string[], env: NodeJS.ProcessEnv, now: Date, out: (t: string) => void, err: (t: string) => void): Promise<number> {
  const [verb, ...rest] = argv;
  const archive = verb === "restore" && rest[0] !== undefined && !rest[0].startsWith("--") ? rest.shift() : undefined;
  let data: string;
  try {
    data = parseServerArgs(rest, env).data;
  } catch (e) {
    err(`terafactory server ${verb}: ${(e as Error).message}\n`);
    return 64;
  }
  if (verb === "restore" && !archive) {
    err("terafactory server restore: name the archive to restore, then --data <an empty folder>\n");
    return 64;
  }
  try {
    if (verb === "backup") {
      const made = await backupServer(data, backupPolicy(readServerConfig(data).backup, env), now);
      out(`Backed up ${made.projects} project(s) to ${made.archive} (${made.bytes} bytes); a restore of it verified every chain\n`);
    } else {
      const projects = await restoreServer(archive!, data);
      out(`Restored ${projects} project(s) into ${data}; every chain verifies. Start the server on it.\n`);
    }
    return 0;
  } catch (e) {
    if (e instanceof BackupError || e instanceof ServerConfigError) {
      err(`terafactory server ${verb}: ${e.message} (${e.failure_mode})\n`);
      return 1;
    }
    throw e;
  }
}

export async function runServerCommand(argv: readonly string[]): Promise<number> {
  if (argv[0] === "backup" || argv[0] === "restore") return runBackupCommand(argv, process.env, new Date(), (t) => void process.stdout.write(t), (t) => void process.stderr.write(t));
  const { projectFloorHandler } = await import("./floor.ts");
  const { startLine, stopLineProcess, floorSettings } = await import("../services/control-context.ts");
  const { loadConfig, ConfigLoadError } = await import("../config/config-loader.ts");
  const { terafactoryRoot } = await import("../adapters/loader.ts");
  const { FloorAuth, parseIdentityConfig } = await import("../floor/auth.ts");
  const { liveMembership } = await import("../services/people.ts");
  const { recordSessionEvent } = await import("../floor/session-audit.ts");
  const { liveServerMembership } = await import("../server/server-config.ts");
  const { serverPeople } = await import("../server/server-people.ts");
  const { OPEN_TEAM } = await import("../floor/portfolio.ts");
  const out = (t: string): void => void process.stdout.write(t);
  const err = (t: string): void => void process.stderr.write(t);
  // Containers a crashed server or line left are removed before anything new starts.
  if (process.env["TERA_DOCKER_VOLUME"]) {
    const { reapOrphans } = await import("../runtime/runner/docker.ts");
    reapOrphans();
  }
  return runServer(argv, {
    env: process.env,
    now: () => new Date(),
    startLine,
    stopLine: stopLineProcess,
    onStop: (stop) => {
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    },
    out,
    err,
    auth: async (dataDir, server, first, publicUrl) => {
      const fromServer = server.identity;
      const identity = fromServer ?? (first ? parseIdentityConfig((await loadConfig(first, terafactoryRoot())).floor.identity) : parseIdentityConfig({ provider: "local" }));
      return new FloorAuth({
        identity, publicUrl: () => publicUrl ?? "http://localhost", secure: true,
        membership: fromServer ? liveServerMembership(dataDir) : first ? liveMembership(first) : () => null,
        audit: (e) => recordSessionEvent(first ?? dataDir, e),
      });
    },
    projectFloor: async (root, ctx, name) => {
      const hosts = [...new Set([process.env["TERA_PUBLIC_URL"] ? new URL(process.env["TERA_PUBLIC_URL"]).hostname : "localhost", "127.0.0.1", "localhost"])];
      // Not set up yet: its floor is the setup screen, which reads its CI, proposes checks and policy and opens the policy's pull request.
      if (!existsSync(join(root, "agentic.config.yaml"))) {
        const { createFloorHandler } = await import("../floor/server.ts");
        return { handler: createFloorHandler({ consumerRoot: root, auth: ctx.auth, allowedHosts: hosts, project: name, setup: { onDone: () => ctx.setUp(name) } }) };
      }
      try {
        const config = await loadConfig(root, terafactoryRoot());
        const people = ctx.server().identity ? serverPeople(ctx.dataDir, () => [...config.certify.required_gates, "*"]) : undefined;
        const portfolio = ctx.all().map((p) => ({ id: p.name, team: p.team ?? OPEN_TEAM, path: p.root }));
        return { handler: projectFloorHandler(root, config, { auth: ctx.auth, allowedHosts: hosts, projects: portfolio, project: name, ...(people ? { settings: { ...floorSettings(root), people } } : {}) }) };
      } catch (e) {
        if (e instanceof ConfigLoadError) return { detail: e.message };
        throw e;
      }
    },
    listen: (handler, bind, provider, setupCode) => listenBehindProxy(handler, bind, provider, setupCode, err, out),
    testGithubApp: async (env) => {
      const { AdapterError, githubAppToken } = await import("../adapters/loader.ts");
      try {
        const t = await githubAppToken({ repoRoot: process.cwd(), category: "git", impl: "github", fn: "server" }, env);
        // git asks gh for GitHub credentials from now on, as at a start with the App configured.
        spawnSync("git", ["config", "--global", "credential.https://github.com.helper", "!gh auth git-credential"], { timeout: GIT_CONFIG_TIMEOUT_MS });
        return { account: t.account ?? null };
      } catch (e) {
        if (e instanceof AdapterError) throw new Error(e.message);
        throw e;
      }
    },
    every: (ms, fn) => {
      let busy = false;
      const timer = setInterval(() => {
        // A slow tick (a large backup) is never overlapped by the next.
        if (busy) return;
        busy = true;
        fn().catch((e: unknown) => err(`${JSON.stringify({ event: "server.watchdog_failed", failure_mode: "server.watchdog_failed", detail: e instanceof Error ? e.message : String(e) })}\n`)).finally(() => { busy = false; });
      }, ms);
      return () => clearInterval(timer);
    },
    gitHostIdentity: async (dataDir) => {
      const { githubAppConfigured } = await import("../adapters/github-app.ts");
      if (!githubAppConfigured(process.env)) return null;
      const { AdapterError, githubAppToken } = await import("../adapters/loader.ts");
      // git asks gh for GitHub credentials, and gh answers with the App's token in GH_TOKEN.
      spawnSync("git", ["config", "--global", "credential.https://github.com.helper", "!gh auth git-credential"], { timeout: GIT_CONFIG_TIMEOUT_MS });
      try {
        const t = await githubAppToken({ repoRoot: dataDir, category: "git", impl: "github", fn: "server" }, process.env);
        process.stdout.write(`Signed in to GitHub as the App ${t.app ?? "(unknown)"} installed on ${t.account ?? "(unknown)"}\n`);
        return null;
      } catch (e) {
        if (e instanceof AdapterError) return e.message;
        throw e;
      }
    },
  });
}
