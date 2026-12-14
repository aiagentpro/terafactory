// AC1/AC5: the Team Server image and its compose file keep their
// promises on disk: pinned base images and agent CLIs, an unprivileged
// user, all state on /data, a health check, a fixed hostname, TLS at the
// proxy, and no bypass-all permission mode anywhere (ADR-037).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const DIR = join(import.meta.dirname, "..", "..", "factory", "server");
const dockerfile = readFileSync(join(DIR, "Dockerfile"), "utf8");
const compose = parse(readFileSync(join(DIR, "compose.yaml"), "utf8")) as { services: Record<string, { image: string; hostname?: string; volumes?: string[]; ports?: string[]; expose?: string[]; stop_grace_period?: string; restart?: string; environment?: Record<string, string>; logging?: { driver: string; options?: Record<string, string> } }> };

describe("Team Server image", () => {
  it("pins the base image by digest and every agent CLI by version", () => {
    assert.match(dockerfile, /^ARG BASE=node:22-[a-z-]+@sha256:[0-9a-f]{64}$/m);
    for (const arg of ["CLAUDE_CODE_VERSION", "CLAUDE_AGENT_ACP_VERSION", "CODEX_VERSION", "OPENCODE_VERSION", "GH_VERSION", "DOCKER_CLI_VERSION"]) {
      assert.match(dockerfile, new RegExp(`^ARG ${arg}=\\d+\\.\\d+\\.\\d+$`, "m"), arg);
    }
    assert.doesNotMatch(dockerfile, /@latest|:latest/);
  });

  it("pins the ACP adapter the harness launches", async () => {
    const { CLAUDE_CODE_ACP_COMMAND } = await import("../../cli/src/harness/acp-client.ts");
    const pinned = /@(\d+\.\d+\.\d+)$/.exec(CLAUDE_CODE_ACP_COMMAND)![1];
    assert.match(dockerfile, new RegExp(`^ARG CLAUDE_AGENT_ACP_VERSION=${pinned!.replace(/\./g, "\\.")}$`, "m"));
  });

  it("runs unprivileged, keeps everything on /data, checks its health and runs the server", () => {
    assert.match(dockerfile, /^USER node$/m);
    assert.match(dockerfile, /HOME=\/data\/home/);
    assert.match(dockerfile, /^VOLUME \["\/data"\]$/m);
    assert.match(dockerfile, /^HEALTHCHECK .*\n.*\/healthz/m);
    assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/bin\/tini", "--"\]$/m);
    assert.match(dockerfile, /^CMD \["terafactory", "server"\]$/m);
  });

  it("restarts on failure, rotates its JSON logs and backs up off the data volume (KT-314)", () => {
    const server = compose.services["terafactory"]!;
    assert.equal(server.restart, "unless-stopped");
    assert.equal(server.logging?.driver, "json-file");
    assert.ok(server.logging?.options?.["max-size"]);
    assert.equal(server.environment?.["TERA_BACKUP_DIR"], "/backups");
    assert.ok(server.volumes?.some((v) => v.endsWith(":/backups")), "backups on a host folder, not the data volume");
  });

  it("never passes a bypass-all permission mode", () => {
    for (const text of [dockerfile, readFileSync(join(DIR, "compose.yaml"), "utf8")]) {
      assert.doesNotMatch(text, /--permission-mode auto|dangerously|--auto-approve-all|--yolo/);
    }
  });

  it("composes the server behind a TLS proxy with a fixed hostname and its data volume", () => {
    const server = compose.services["terafactory"]!;
    assert.equal(server.hostname, "terafactory");
    assert.deepEqual(server.volumes, ["terafactory-data:/data", "${TERA_BACKUP_HOST_DIR:-./backups}:/backups", "/var/run/docker.sock:/var/run/docker.sock"], "the data volume, a host folder for backups (KT-314), and the host's Docker for sandboxes per ticket (KT-313)");
    assert.equal(server.ports, undefined, "only the proxy is published");
    assert.ok(server.stop_grace_period);
    const proxy = compose.services["proxy"]!;
    assert.match(proxy.image, /^caddy:[\d.]+-alpine@sha256:[0-9a-f]{64}$/);
    assert.deepEqual(proxy.ports, ["80:80", "443:443"]);
    assert.match(readFileSync(join(DIR, "Caddyfile"), "utf8"), /reverse_proxy terafactory:7433/);
  });
});
