// Starts a floor server on a random loopback port for tests, signed in
// through the local provider, and returns a cookie-carrying client.

import { request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createFloorServer, type FloorServerOptions } from "../../cli/src/floor/server.ts";
import { FloorAuth, parseIdentityConfig, type FloorAuthOptions, type IdentityConfig } from "../../cli/src/floor/auth.ts";

export interface Reply {
  status: number;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface TestFloor {
  readonly port: number;
  readonly server: Server;
  readonly auth: FloorAuth;
  cookie: string;
  call(path: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signedIn?: boolean }): Promise<Reply>;
  signIn(user: string): Promise<string>;
  close(): Promise<void>;
}

export function raw(port: number, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: init.headers ?? {} }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export async function startFloor(
  consumerRoot: string,
  identity: IdentityConfig = { provider: "local" },
  extra: Partial<Omit<FloorServerOptions, "consumerRoot" | "auth">> & { authNow?: () => number; env?: NodeJS.ProcessEnv; membership?: FloorAuthOptions["membership"]; audit?: FloorAuthOptions["audit"] } = {},
): Promise<TestFloor> {
  let port = 0;
  const { membership, audit, ...options } = extra;
  const auth = new FloorAuth({
    identity: parseIdentityConfig(identity), publicUrl: () => `http://127.0.0.1:${port}`, secure: false,
    ...(extra.env ? { env: extra.env } : {}), ...(extra.authNow ? { now: extra.authNow } : {}), ...(membership ? { membership } : {}), ...(audit ? { audit } : {}),
  });
  const server = createFloorServer({ consumerRoot, auth, ...options });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  const floor: TestFloor = {
    port, server, auth, cookie: "",
    call: (path, init = {}) => raw(port, path, { ...init, headers: { ...(init.signedIn === false ? {} : { cookie: floor.cookie }), ...(init.headers ?? {}) } }),
    async signIn(user) {
      const r = await raw(port, "/auth/local", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `user=${encodeURIComponent(user)}` });
      const set = String(r.headers["set-cookie"] ?? "");
      floor.cookie = set.split(";")[0] ?? "";
      return floor.cookie;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  return floor;
}
