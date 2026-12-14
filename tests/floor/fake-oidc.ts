// A minimal OpenID Provider for tests: discovery, JWKS, an authorization
// endpoint that redirects straight back with a code, and a token endpoint
// that checks client auth and PKCE and returns an RS256 ID token.

import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeOidc {
  readonly issuer: string;
  /** Claims merged into the next ID token (email, email_verified, name…). */
  claims: Record<string, unknown>;
  /** Overrides the nonce in the next ID token, to prove the relying party checks it. */
  forceNonce: string | undefined;
  /** Refresh tokens are refused (the person was disabled or removed at the provider). */
  revoked: boolean;
  /** Refresh grants answered so far. */
  refreshes: number;
  close(): Promise<void>;
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

function jwt(payload: Record<string, unknown>, key: KeyObject): string {
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }));
  const body = b64u(JSON.stringify(payload));
  return `${head}.${body}.${b64u(sign("sha256", Buffer.from(`${head}.${body}`), key))}`;
}

export async function startFakeOidc(clientId: string, clientSecret: string): Promise<FakeOidc> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const codes = new Map<string, { challenge: string; nonce: string; redirect: string }>();
  let issuer = "";
  const state: FakeOidc = { issuer: "", claims: {}, forceNonce: undefined, revoked: false, refreshes: 0, close: async () => {} };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" }] });
    if (url.pathname === "/authorize") {
      const code = `code-${codes.size + 1}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", nonce: url.searchParams.get("nonce") ?? "", redirect: url.searchParams.get("redirect_uri") ?? "" });
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        // client_secret_basic or client_secret_post, whichever the client used.
        const basic = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
        const [bId, bSecret] = basic.includes(":") ? basic.split(":").map(decodeURIComponent) : [];
        const id = bId ?? form.get("client_id");
        const secret = bSecret ?? form.get("client_secret");
        if (id !== clientId || secret !== clientSecret) return json(401, { error: "invalid_client" });
        const now = Math.floor(Date.now() / 1000);
        if (form.get("grant_type") === "refresh_token") {
          if (state.revoked || !(form.get("refresh_token") ?? "").startsWith("rt-")) return json(400, { error: "invalid_grant" });
          state.refreshes += 1;
          const refreshed = jwt({ iss: issuer, aud: clientId, sub: "user-123", iat: now, exp: now + 300, ...state.claims }, privateKey);
          return json(200, { access_token: `at-${state.refreshes}`, token_type: "Bearer", expires_in: 300, id_token: refreshed, refresh_token: `rt-${state.refreshes}` });
        }
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (!grant || createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) return json(400, { error: "invalid_grant" });
        const idToken = jwt({ iss: issuer, aud: clientId, sub: "user-123", iat: now, exp: now + 300, nonce: state.forceNonce ?? grant.nonce, ...state.claims }, privateKey);
        return json(200, { access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken, refresh_token: "rt-0" });
      });
      return;
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(state, {
    issuer,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  });
}
