// The container runner's egress allowlist (FR-RUNNER-02, design.md
// §11.7). Runs in its own container, on both the internal network the unit's
// container is confined to (no route out) and a network that reaches the
// internet. It is the only way out: an HTTP CONNECT tunnel, or a plain HTTP
// request, to a host on the allowlist is forwarded; anything else is 403.
// With deny-private (the hosted platform's sandboxes) a host that
// resolves to a private, loopback or link-local address is refused too, and
// the connection goes to the address checked, never a second lookup: no
// allowlisted name can lead to the platform's database, its object storage
// or another sandbox.
//
// With relay=<dir> it also relays the agent's own API calls: the
// agent is pointed at a port here holding only a placeholder key, and the
// request goes on to the vendor's API with the real key, read from <dir>,
// which is mounted into this container alone. The key never enters the
// sandbox, so nothing the agent runs can read it.
//
//   node egress-proxy.mjs <port> <host>[,<host>...] [deny-private] [relay=<dir>]    (*.example.com matches subdomains; * any host, ADR-092)

import { createServer, request } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, isIP } from "node:net";
import { lookup } from "node:dns/promises";

const [portArg, listArg = "", ...flags] = process.argv.slice(2);
const denyPrivate = flags.includes("deny-private");
const relayDir = flags.find((f) => f.startsWith("relay="))?.slice("relay=".length) ?? null;
// Each relay: the port the agent is pointed at, the vendor's API (or a gateway in front of it, TERA_RELAY_UPSTREAM), and how the
// key read from relayDir/<key> is sent. Ports match the runner's (docker.ts RELAYS).
const RELAYS = [{ port: Number(process.env.TERA_RELAY_PORT || 3129), upstream: new URL(process.env.TERA_RELAY_UPSTREAM || "https://api.anthropic.com"), key: "ANTHROPIC_API_KEY", header: "x-api-key" }];
// Headers the agent may not set on a relayed request: its placeholder key, and the proxy's own.
const DROPPED = new Set(["host", "x-api-key", "authorization", "proxy-authorization", "proxy-connection", "connection"]);
const port = Number(portArg);
const allow = listArg.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

function allowed(host) {
  const h = String(host).toLowerCase().replace(/\.$/, "");
  return allow.some((a) => a === "*" || (a.startsWith("*.") ? h.endsWith(a.slice(1)) : h === a));
}

// Addresses no sandbox may reach on the platform: private, shared, loopback, link-local and unspecified ranges.
function privateAddress(ip) {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const h = ip.toLowerCase();
  return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
}

/** The address to connect to for an allowed host, or null when deny-private refuses where it leads. */
async function destination(host) {
  if (!denyPrivate) return host;
  try {
    const all = await lookup(host, { all: true });
    if (all.length === 0 || all.some((a) => privateAddress(a.address))) return null;
    return all[0].address;
  } catch {
    return null;
  }
}

const log = (event, fields) => process.stdout.write(JSON.stringify({ event, ...fields }) + "\n");
// A refused tunnel says why in its status line and body, so the agent reads the reason instead of retrying blindly (ADR-092).
const refusal = (why) => `HTTP/1.1 403 Forbidden by terafactory: ${why}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(why) + 1}\r\n\r\n${why}\n`;

const server = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!allowed(url.hostname)) {
    log("egress.refused", { host: url.hostname });
    res.writeHead(403).end(`egress to ${url.hostname} is not on the allowlist\n`);
    return;
  }
  // Only plain HTTP is forwarded as a request; HTTPS goes through a CONNECT tunnel.
  if (url.protocol !== "http:") {
    res.writeHead(400).end(`${url.protocol} is tunnelled with CONNECT, not sent as a proxy request\n`);
    return;
  }
  void destination(url.hostname).then((address) => {
    if (address === null) {
      log("egress.refused", { host: url.hostname, why: "private_address" });
      res.writeHead(403).end(`egress to ${url.hostname} leads to a private address\n`);
      return;
    }
    // The address checked, never a second lookup; in the form the caller asked for.
    const pinned = address === url.hostname ? {} : { lookup: (_h, o, cb) => (o && o.all ? cb(null, [{ address, family: isIP(address) }]) : cb(null, address, isIP(address))) };
    const upstream = request(url, { method: req.method, headers: req.headers, ...pinned }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.on("error", () => upstream.destroy());
    res.on("error", () => upstream.destroy());
    req.pipe(upstream);
  });
});

server.on("connect", (req, client, head) => {
  // The agent may reset a tunnel at any point, a refused one included: that ends the tunnel, never the proxy.
  client.on("error", () => client.destroy());
  const [host, portText = "443"] = String(req.url).split(":");
  if (!allowed(host)) {
    log("egress.refused", { host });
    client.end(refusal(`egress to ${host} is not on this project's allowlist`));
    return;
  }
  void destination(host).then((address) => {
    if (address === null) {
      log("egress.refused", { host, why: "private_address" });
      client.end(refusal(`egress to ${host} leads to a private address, which no sandbox may reach`));
      return;
    }
    const upstream = connect(Number(portText), address, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });
});

// A malformed request or a reset before one is parsed closes that connection alone.
server.on("clientError", (_err, socket) => socket.destroy());

server.listen(port, "0.0.0.0", () => log("egress.listening", { port, allow, deny_private: denyPrivate, relays: relayDir ? RELAYS.map((r) => r.upstream.host) : [] }));

for (const relay of relayDir ? RELAYS : []) {
  createServer((req, res) => {
    let key;
    try {
      key = readFileSync(join(relayDir, relay.key), "utf8").trim();
    } catch {
      // The runner writes the key when the session starts; none means no session of this unit runs on one.
      log("relay.refused", { upstream: relay.upstream.host, why: "no_key" });
      res.writeHead(503).end(`no key is relayed to ${relay.upstream.host} for this unit\n`);
      return;
    }
    const host = relay.upstream.hostname;
    void destination(host).then((address) => {
      if (address === null) {
        log("relay.refused", { upstream: host, why: "private_address" });
        res.writeHead(502).end();
        return;
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([h]) => !DROPPED.has(h.toLowerCase())));
      const pinned = address === host ? {} : { lookup: (_h, o, cb) => (o && o.all ? cb(null, [{ address, family: isIP(address) }]) : cb(null, address, isIP(address))) };
      const secure = relay.upstream.protocol === "https:";
      const send = secure ? httpsRequest : request;
      const upstream = send({ host, ...(secure ? { servername: host } : {}), port: Number(relay.upstream.port || (secure ? 443 : 80)), path: req.url, method: req.method, headers: { ...headers, host: relay.upstream.host, [relay.header]: key }, ...pinned }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      // A connection the agent drops mid-request ends the vendor's too, never the proxy.
      req.on("error", () => upstream.destroy());
      res.on("error", () => upstream.destroy());
      req.pipe(upstream);
    });
  }).listen(relay.port, "0.0.0.0", () => log("relay.listening", { port: relay.port, upstream: relay.upstream.host }));
}
