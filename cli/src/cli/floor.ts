// `terafactory floor` — serve the factory floor.
// Localhost with the labelled local provider by default; any other bind
// needs OIDC and TLS or a declared reverse proxy, and is refused otherwise.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { ConfigLoadError, loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { FloorAuth, FloorAuthError, assertBindAllowed, parseIdentityConfig, type FloorSignIn } from "../floor/auth.ts";
import { createFloorHandler, DEFAULT_PORT, type FloorConnections, type FloorControls, type FloorServerOptions } from "../floor/server.ts";
import type { LineReport } from "../floor/floor-api.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LoadedConfig } from "../config/config-loader.ts";
import { folderEmpty, setupStatus } from "../services/setup.ts";
import { floorConnections, floorContext, floorControls, floorSettings, startLine, stopLineProcess } from "../services/control-context.ts";
import { liveMembership } from "../services/people.ts";
import { recordSessionEvent } from "../floor/session-audit.ts";
import { resolveProjects } from "../floor/portfolio.ts";
import { lineStopped, readLine } from "../loop/line.ts";
import { configuredHarness, NO_AGENT_LINE } from "./next-steps.ts";
import { assertSameBuild, BuildMismatchError, writeFloorStatus } from "../runtime/process-status.ts";


export interface FloorArgs {
  readonly bind?: string;
  readonly tls?: { readonly cert: string; readonly key: string };
  readonly behindProxy: boolean;
  readonly publicUrl?: string;
  /** Do not open the browser. */
  readonly noOpen?: boolean;
}

/** Opens `url` in the person's browser; a machine with none just does not open it. */
function openInBrowser(url: string): void {
  const [cmd, ...rest] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
  const child = spawn(cmd!, [...rest, url], { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

/** Parses `--bind host:port --tls cert,key --behind-proxy --public-url url --no-open`; throws on anything else. */
export function parseFloorArgs(args: readonly string[]): FloorArgs {
  const out: { bind?: string; tls?: { cert: string; key: string }; behindProxy: boolean; publicUrl?: string; noOpen?: boolean } = { behindProxy: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--bind") out.bind = value();
    else if (flag === "--tls") {
      const [cert, key] = value().split(",");
      if (!cert || !key) throw new Error("--tls takes cert.pem,key.pem");
      out.tls = { cert, key };
    } else if (flag === "--behind-proxy") out.behindProxy = true;
    else if (flag === "--public-url") out.publicUrl = value();
    else if (flag === "--no-open") out.noOpen = true;
    else throw new Error(`unknown flag ${flag}`);
  }
  return out;
}

/** Splits `host:port`, `[v6]:port` or a bare host into its parts. */
export function splitBind(bind: string): { host: string; port: number } {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(bind);
  if (!m) throw new Error(`--bind ${bind} is not host:port`);
  return { host: m[1]!, port: m[2] ? Number(m[2]) : 7433 };
}

export interface FloorRunOptions {
  /** Also start the line once the floor is up, and end it when the floor stops: `terafactory run` in a terminal. */
  readonly withLine?: boolean;
}

export async function runFloorCommand(argv: readonly string[], options: FloorRunOptions = {}): Promise<number> {
  let args: FloorArgs;
  try {
    args = parseFloorArgs(argv);
  } catch (e) {
    process.stderr.write(`terafactory floor: ${(e as Error).message}\n`);
    return 64;
  }
  const consumerRoot = process.cwd();
  // A repository not set up yet opens on the setup screen; once set up, the same process serves the floor.
  let setupAuth: FloorAuth | undefined;
  let setupBind: string | undefined;
  if (!existsSync(join(consumerRoot, "agentic.config.yaml"))) {
    // An empty folder can start with the example project; any other folder must be a repository first.
    if (!setupStatus(consumerRoot).git && !folderEmpty(consumerRoot)) {
      process.stderr.write(`terafactory floor: ${consumerRoot} is not a git repository.\nRun terafactory inside the repository you want to set up, or in a new empty folder to start with the example project.\n`);
      return 2;
    }
    const setup = await serveSetup(consumerRoot, args);
    if (setup.kind === "stopped") return 0;
    if (setup.kind === "refused") return setup.code;
    setupAuth = setup.auth;
    setupBind = setup.bind;
  }
  let config;
  try {
    config = await loadConfig(consumerRoot, terafactoryRoot());
  } catch (err) {
    if (!(err instanceof ConfigLoadError)) throw err;
    process.stderr.write(`terafactory floor: ${err.message}\n`);
    return 2;
  }
  try {
    assertSameBuild("line", readLine(consumerRoot));
  } catch (err) {
    if (!(err instanceof BuildMismatchError)) throw err;
    process.stderr.write(`terafactory floor: ${err.message} (${err.failure_mode})\n`);
    return 1;
  }
  // After setup the floor stays where the browser already is.
  const { host, port } = splitBind(setupBind ?? args.bind ?? config.floor.bind);
  try {
    const identity = parseIdentityConfig(config.floor.identity);
    assertBindAllowed({ host: host.replace(/^\[|\]$/g, ""), provider: identity.provider, tls: args.tls !== undefined, behindProxy: args.behindProxy });
    const scheme = args.tls ? "https" : "http";
    let listening = port;
    const publicUrl = args.publicUrl ?? config.floor.public_url;
    // Right after setup, the person who set it up stays signed in: the same local sign-in, the same sessions.
    const auth = setupAuth && identity.provider === "local" ? setupAuth : new FloorAuth({ identity, publicUrl: () => publicUrl ?? `${scheme}://${host}:${listening}`, secure: args.tls !== undefined || args.behindProxy, membership: liveMembership(consumerRoot), audit: (e) => recordSessionEvent(consumerRoot, e) });
    const handler = projectFloorHandler(consumerRoot, config, { auth, allowedHosts: [host.replace(/^\[|\]$/g, ""), ...(publicUrl ? [new URL(publicUrl).hostname] : []), "127.0.0.1", "localhost"] });
    const server = args.tls
      ? createHttpsServer({ cert: readFileSync(args.tls.cert), key: readFileSync(args.tls.key) }, handler)
      : createHttpServer(handler);
    // Stop handlers go in before the floor announces itself, so a stop right after "running" still closes cleanly.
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
      server.listen(port, host.replace(/^\[|\]$/g, ""), () => resolve());
    });
    const address = server.address();
    if (address && typeof address === "object") listening = address.port;
    // A loop from another install refuses to start while this floor runs.
    const forget = writeFloorStatus(consumerRoot, new Date());
    try {
      const address = `${scheme}://${host}:${listening}`;
      process.stdout.write(`Floor running at ${address}\n`);
      if (identity.provider === "local") process.stdout.write("Open it and choose a person to sign in as; a repository not set up yet opens on its setup screen.\n");
      if (!args.noOpen && process.stdout.isTTY && !process.env["CI"]) openInBrowser(address);
      if (identity.provider === "local") process.stdout.write("Trial sign-in, with no password: anyone who can open the floor can sign in as any listed person. Turn on single sign-on (floor.identity) before sharing it.\n");
      const ownLine = options.withLine === true && startOwnLine(consumerRoot);
      await stopped;
      if (ownLine) {
        process.stdout.write("Stopping the line.\n");
        await stopLineProcess(consumerRoot);
      }
    } finally {
      forget();
    }
    return 0;
  } catch (e) {
    if (e instanceof FloorAuthError) {
      process.stderr.write(`terafactory floor: ${e.message} (${e.failure_mode})\n`);
      return 78;
    }
    throw e;
  }
}

/** Starts the line beside the floor unless no agent is chosen or a person stopped it; true when this call started it. */
function startOwnLine(consumerRoot: string): boolean {
  if (configuredHarness(consumerRoot) === "none") {
    process.stdout.write(`The line is not started: ${NO_AGENT_LINE}\n`);
    return false;
  }
  if (lineStopped(consumerRoot)) {
    process.stdout.write("The line was stopped from the floor; press Start the line there to run it.\n");
    return false;
  }
  const started = startLine(consumerRoot);
  process.stdout.write(started.ok ? `The line is running (pid ${started.pid}). Ctrl-C stops it and the floor.\n` : `The line was not started: ${started.detail}\n`);
  return started.ok;
}

/**
 * One set-up project's floor: its controls, context, connections and
 * settings over its own repository, with the sign-in and portfolio the
 * caller gives (a Team Server shares one sign-in across projects).
 */
export function projectFloorHandler(consumerRoot: string, config: LoadedConfig, opts: {
  readonly auth: FloorSignIn;
  readonly allowedHosts: readonly string[];
  readonly projects?: FloorServerOptions["projects"];
  readonly settings?: FloorServerOptions["settings"];
  readonly project?: string;
  /** Where its events are read; the run logs on disk by default. */
  readonly events?: FloorServerOptions["events"];
  /** The platform's worker fleet as this project's line: the floor reports it and never starts or ends a loop of its own. */
  readonly fleet?: FloorFleet;
}): (req: IncomingMessage, res: ServerResponse) => void {
  const own = floorControls(consumerRoot, config);
  const controls = own && opts.fleet ? forFleet(own, opts.fleet) : own;
  const context = opts.fleet ? { ...floorContext(consumerRoot, config), line: opts.fleet.line } : floorContext(consumerRoot, config);
  return createFloorHandler({
    consumerRoot, auth: opts.auth, wipLimits: config.factory.wip_limits.per_station, context,
    projects: opts.projects ?? resolveProjects(consumerRoot, config.floor.projects), ...(controls ? { controls } : {}), connections: keepFleet(floorConnections(consumerRoot, opts.fleet?.agentSpend), opts.fleet),
    settings: opts.settings ?? floorSettings(consumerRoot), allowedHosts: opts.allowedHosts, ...(opts.project ? { project: opts.project } : {}), ...(opts.events ? { events: opts.events } : {}),
  });
}

/**
 * The connections' reload hooks, for a floor whose line is the platform's
 * fleet: a save of settings or connections rebuilds the floor's context and
 * controls, and the rebuilt ones must still read the fleet as the line and
 * still hold no control that starts a loop here. Without this a save turned
 * the line "stopped" and its Start button spawned a loop in the app's own
 * container, which died at once (ACQA-16).
 */
export function keepFleet(connections: FloorConnections, fleet: FloorFleet | undefined): FloorConnections {
  if (!fleet) return connections;
  return {
    ...connections,
    reloadControls: async () => {
      const reloaded = await connections.reloadControls();
      return reloaded ? forFleet(reloaded, fleet) : reloaded;
    },
    reloadContext: async () => ({ ...(await connections.reloadContext()), line: fleet.line }),
  };
}

/** The controls that start, end or restart a loop on this machine; none apply where the fleet is the line. */
const LINE_PROCESS_CONTROLS: ReadonlySet<keyof FloorControls> = new Set(["startLine", "endLine", "restartLine"]);

/** The platform's worker fleet as a project's line, and the drafter whose sessions run on its draft slots. */
export interface FloorFleet {
  readonly line: () => Promise<LineReport | null>;
  /** Drafts a ticket's criteria as a job for a worker's draft slot, never in this process. */
  readonly draftCriteria?: NonNullable<FloorControls["draftCriteria"]>;
  /** Answers a conversation's turn as a job for a worker's draft slot, never in this process (ADR-111). */
  readonly askAgent?: NonNullable<FloorControls["askAgent"]>;
  /** Each agent's spend this month on the organization's keys, from its projects' event chains; the checkout's own runs are not all of it. */
  readonly agentSpend?: () => Promise<ReadonlyMap<string, number>>;
}

/** The controls where the fleet is the line: none that starts a loop here, and a ticket's criteria drafted by the fleet when an agent is chosen to draft them. */
function forFleet(controls: FloorControls, fleet: FloorFleet): FloorControls {
  const kept = Object.fromEntries(Object.entries(controls).filter(([k]) => !LINE_PROCESS_CONTROLS.has(k as keyof FloorControls))) as unknown as FloorControls;
  // On the platform an agent runs only in the organization's sandbox: a conversation is answered by the fleet, or not at all.
  const withoutAsk = Object.fromEntries(Object.entries(kept).filter(([k]) => k !== "askAgent")) as unknown as FloorControls;
  const asking = fleet.askAgent ? { ...withoutAsk, askAgent: fleet.askAgent } : withoutAsk;
  return controls.draftCriteria && fleet.draftCriteria ? { ...asking, draftCriteria: fleet.draftCriteria } : asking;
}

type SetupOutcome = { readonly kind: "done"; readonly auth: FloorAuth; /** The address setup was served on, which the floor keeps. */ readonly bind: string } | { readonly kind: "stopped" } | { readonly kind: "refused"; readonly code: number };

/**
 * Serves only the setup screen (local sign-in, localhost), until someone sets
 * the repository up or the process is stopped. The floor that follows reuses
 * the port and the sign-in.
 */
async function serveSetup(consumerRoot: string, args: FloorArgs): Promise<SetupOutcome> {
  const { host, port } = splitBind(args.bind ?? `127.0.0.1:${DEFAULT_PORT}`);
  const bare = host.replace(/^\[|\]$/g, "");
  const identity = parseIdentityConfig({ provider: "local" });
  try {
    assertBindAllowed({ host: bare, provider: identity.provider, tls: args.tls !== undefined, behindProxy: args.behindProxy });
  } catch (e) {
    if (!(e instanceof FloorAuthError)) throw e;
    process.stderr.write(`terafactory floor: set the repository up on this machine first (${e.message})\n`);
    return { kind: "refused", code: 78 };
  }
  let listening = port;
  // Sample sign-ins setup adds can sign in as soon as it commits.
  const auth = new FloorAuth({ identity, publicUrl: () => `http://${host}:${listening}`, secure: false, membership: liveMembership(consumerRoot), audit: (e) => recordSessionEvent(consumerRoot, e) });
  let finish: (o: SetupOutcome) => void = () => undefined;
  const outcome = new Promise<SetupOutcome>((resolve) => (finish = resolve));
  const server = createHttpServer(createFloorHandler({ consumerRoot, auth, allowedHosts: [bare, "127.0.0.1", "localhost"], setup: { onDone: () => finish({ kind: "done", auth, bind: `${host}:${listening}` }) } }));
  const stop = (): void => finish({ kind: "stopped" });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bare, () => resolve());
  });
  const address = server.address();
  if (address && typeof address === "object") listening = address.port;
  process.stdout.write(`This repository is not set up yet. Open http://${host}:${listening} to set it up.\n`);
  const result = await outcome;
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return result;
}
