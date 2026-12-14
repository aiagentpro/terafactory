// doctor probes the services the required checks declare, so
// "Repair environment" (which needs doctor to pass) is refused while a
// database a check needs is still down.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";

import { runDoctor } from "../../cli/src/cli/doctor.ts";
import { combineSteps } from "../../cli/src/loop/verify.ts";

const config = (port: number) => `project:
  name: t
  languages: [python]
  default_base: main
  tracker: none
  git_host: none
  commands:
    backend:
      run: "make test-unit"
      needs: [{ name: postgres, host: 127.0.0.1, port: ${port} }]
    lint: "make lint"
certify:
  required_gates: [command.backend, command.lint]
`;

describe("doctor and the services checks need (KT-199)", () => {
  it("passes a listening need and fails a closed one with what to do", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const port = (server.address() as AddressInfo).port;
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-needs-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), config(port));
      const name = `command.backend needs postgres at 127.0.0.1:${port}`;
      assert.equal((await runDoctor(root)).checks.find((c) => c.name === name)?.ok, true);
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      const down = (await runDoctor(root)).checks.find((c) => c.name === name);
      assert.equal(down?.ok, false);
      assert.match(down?.detail ?? "", /not reachable: start postgres/);
    } finally {
      if (server.listening) server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("doctor and a need terafactory starts (KT-200 AC2)", () => {
  it("passes a need with its CI image when Docker answers, and names what to do when it does not", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-image-"));
    const bin = mkdtempSync(join(tmpdir(), "tera-doctor-bin-"));
    const path = process.env["PATH"];
    try {
      writeFileSync(join(root, "agentic.config.yaml"), config(port).replace(`port: ${port} }]`, `port: ${port}, image: "postgres:16", container_port: 5432 }]`));
      const name = `command.backend needs postgres at 127.0.0.1:${port}`;
      // A docker whose daemon answers, first; then one whose daemon does not, since a host's own docker may sit on /usr/bin.
      writeFileSync(join(bin, "docker"), "#!/bin/sh\necho 29.0.0\n");
      chmodSync(join(bin, "docker"), 0o755);
      process.env["PATH"] = `${bin}:/usr/bin:/bin`;
      const startable = (await runDoctor(root)).checks.find((c) => c.name === name);
      assert.deepEqual([startable?.ok, startable?.detail], [true, "not running now; terafactory starts postgres:16 for the check"]);
      writeFileSync(join(bin, "docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2\nexit 1\n");
      const stuck = (await runDoctor(root)).checks.find((c) => c.name === name);
      assert.equal(stuck?.ok, false);
      assert.match(stuck?.detail ?? "", /no Docker daemon answers to start postgres:16/);
    } finally {
      process.env["PATH"] = path;
      rmSync(root, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("doctor and the programs a check runs (KT-200 AC3)", () => {
  it("names a program a required check runs that is not installed, and nothing when all are", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-tools-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend: \"tera-no-such-tool-7 install && sh -c true\"\n    lint: \"ls\"\ncertify:\n  required_gates: [command.backend, command.lint]\n");
      const checks = (await runDoctor(root)).checks;
      const missing = checks.find((c) => c.name === "command.backend runs tera-no-such-tool-7");
      assert.equal(missing?.ok, false);
      assert.match(missing?.detail ?? "", /^not installed on this machine: install tera-no-such-tool-7/);
      assert.equal(checks.some((c) => c.name.startsWith("command.lint runs")), false, "ls is installed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("doctor and checks in a container (KT-200 R2)", () => {
  it("asks for Docker instead of the tools, and names a check needing a service it cannot reach", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-doctor-container-"));
    const bin = mkdtempSync(join(tmpdir(), "tera-doctor-container-bin-"));
    const path = process.env["PATH"];
    try {
      const image = `python:3.12-slim@sha256:${"a".repeat(64)}`;
      writeFileSync(join(root, "agentic.config.yaml"), `project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    backend:\n      run: "tera-no-such-tool-7 test"\n      needs: [{ name: db, port: 5432 }]\ncertify:\n  required_gates: [command.backend]\nrunner:\n  checks_container:\n    image: "${image}"\n    proxy_image: "node@sha256:${"b".repeat(64)}"\n`);
      writeFileSync(join(bin, "docker"), "#!/bin/sh\necho 29.0.0\n");
      chmodSync(join(bin, "docker"), 0o755);
      process.env["PATH"] = `${bin}:/usr/bin:/bin`;
      const checks = (await runDoctor(root)).checks;
      assert.equal(checks.find((c) => c.name === "checks run in python:3.12-slim")?.ok, true);
      assert.equal(checks.some((c) => c.name.startsWith("command.backend runs")), false, "the image provides the tools");
      assert.match(checks.find((c) => c.name === "services for checks in a container")?.detail ?? "", /command\.backend needs services, which a checks container cannot reach/);
    } finally {
      process.env["PATH"] = path;
      rmSync(root, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("verification steps together (KT-199)", () => {
  it("an environment that is down decides the pass over a failure beside it", async () => {
    const step = combineSteps([
      async () => ({ kind: "failed", feedback: "lint failed", gates: ["command.lint"] }),
      async () => ({ kind: "environment", detail: "command.backend: postgres down", gates: ["command.backend"] }),
    ])!;
    assert.deepEqual(await step(1), { kind: "environment", detail: "command.backend: postgres down", gates: ["command.backend"] });
  });
});
