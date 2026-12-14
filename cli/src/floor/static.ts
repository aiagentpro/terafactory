// Serves the prebuilt floor client (design.md §13.1, §13.6): the page for
// every app route, and its assets. The client ships inside the package
// and loads nothing from a CDN, so the Content-Security-Policy allows only
// this origin.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { extensions } from "../extension/registry.ts";
import { factoryDir } from "../adapters/loader.ts";

/** Where `npm run build:floor` writes the client; shipped under factory/ in the package. */
export function defaultClientDir(): string {
  return join(factoryDir(), "floor");
}

/** App routes the client renders itself; a signed-out request to one is sent to sign in. */
export const APP_ROUTES = [/^\/$/, /^\/floor\/(backlog|andon|dag|timeline|cost|throughput|policy)$/, /^\/git$/, /^\/agents$/, /^\/history$/, /^\/portfolio$/, /^\/team$/, /^\/connections$/, /^\/settings$/, /^\/environment$/, /^\/compliance$/, /^\/people$/, /^\/profile$/, /^\/server-setup$/, /^\/admin$/, /^\/views\/(requests|requester|engineer|reviewer|qa|executive|manager|auditor)$/, /^\/units\/[^/]+$/, /^\/records\/[^/]+$/, /^\/tickets\/[^/]+$/, /^\/epics\/[^/]+$/];

/** Whether the client renders `path` itself: the core's routes, and those a registered extension adds. */
export function isAppRoute(path: string): boolean {
  return APP_ROUTES.some((r) => r.test(path)) || extensions.appRoutes().some((r) => r.test(path));
}

const TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

/** Applied to every response the floor sends. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  // same-origin, not no-referrer: under no-referrer browsers send "Origin: null" on the sign-in form's POST, and the origin check (rightly) refuses it.
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  // A year, this host only: a browser that has seen the site once never asks it over plain HTTP.
  "strict-transport-security": "max-age=31536000",
};

function send(res: ServerResponse, status: number, type: string, body: Buffer | string, cache: string): void {
  res.writeHead(status, { "content-type": type, "cache-control": cache });
  res.end(body);
}

/** Types worth compressing; fonts and images already are. */
const COMPRESSIBLE = new Set([".js", ".css", ".svg", ".txt", ".md"]);

/** An asset as served: its bytes, gzipped when that helps, and a validator; kept until the file changes. */
interface Served { readonly mtimeMs: number; readonly size: number; readonly body: Buffer; readonly gzip: Buffer | null; readonly etag: string }
const served = new Map<string, Served>();

function servedFile(file: string, ext: string): Served {
  const st = statSync(file);
  const kept = served.get(file);
  if (kept && kept.mtimeMs === st.mtimeMs && kept.size === st.size) return kept;
  const body = readFileSync(file);
  const fresh: Served = { mtimeMs: st.mtimeMs, size: st.size, body, gzip: COMPRESSIBLE.has(ext) ? gzipSync(body) : null, etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"` };
  served.set(file, fresh);
  return fresh;
}

/** Whether the request accepts gzip. */
function acceptsGzip(req: IncomingMessage | undefined): boolean {
  const accepted = req?.headers["accept-encoding"];
  return typeof accepted === "string" && /\bgzip\b/.test(accepted);
}

/**
 * Serves `/assets/<file>`; false when `path` is not an asset path. Paths outside the assets folder are 404, never read.
 * Assets keep their names across releases, so a browser revalidates each time and gets 304 while the file is the same.
 */
export function serveAsset(res: ServerResponse, path: string, clientDir: string, req?: IncomingMessage): boolean {
  if (!path.startsWith("/assets/")) return false;
  const root = join(clientDir, "assets");
  const file = normalize(join(root, decodeURIComponent(path.slice("/assets/".length))));
  const ext = file.slice(file.lastIndexOf("."));
  if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile() || TYPES[ext] === undefined) {
    send(res, 404, "text/plain; charset=utf-8", "not found", "no-store");
    return true;
  }
  const asset = servedFile(file, ext);
  const headers = { "content-type": TYPES[ext]!, "cache-control": "no-cache", etag: asset.etag, vary: "Accept-Encoding" };
  if (req?.headers["if-none-match"] === asset.etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  const gzip = asset.gzip && acceptsGzip(req) ? asset.gzip : null;
  res.writeHead(200, { ...headers, ...(gzip ? { "content-encoding": "gzip" } : {}), "content-length": String((gzip ?? asset.body).length) });
  res.end(gzip ?? asset.body);
  return true;
}

/** The client's page, or a plain explanation when the client has not been built. */
export function servePage(res: ServerResponse, clientDir: string): void {
  const page = join(clientDir, "index.html");
  if (!existsSync(page)) {
    send(res, 503, "text/plain; charset=utf-8", "The floor client is not built. Run `npm run build:floor` in the terafactory checkout.", "no-store");
    return;
  }
  send(res, 200, "text/html; charset=utf-8", readFileSync(page), "no-cache");
}
