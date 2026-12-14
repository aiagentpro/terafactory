// finding: AcpClient.resume() started a new agent process and
// prompted the old session id without loading it — a real agent (and now
// the fake, which like a real one only knows sessions it created or
// loaded) answers "Session not found". Resume must `session/load` the
// session, in the unit's worktree, before prompting. Own file: a
// run-then-resume pair of real subprocesses (see jsonrpc-stdio.ts note).

import { it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { AcpClient } from "../../cli/src/harness/acp-client.ts";

const FIXTURE = resolve(import.meta.dirname, "fake-acp-agent.mjs");

it("resume() loads the session in the unit's worktree, then prompts it", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tera-acp-resume-")));
  const log = join(cwd, "acp.log");
  const previous = process.env["FAKE_ACP_LOG"];
  process.env["FAKE_ACP_LOG"] = log;
  try {
    writeFileSync(join(cwd, "p1.md"), "start");
    writeFileSync(join(cwd, "p2.md"), "continue");
    const client = new AcpClient({ command: `${process.execPath} ${FIXTURE}`, agent: "claude-code", policy: { autonomy: "high", allowedCommands: [] }, consumerRoot: cwd });
    const first = await client.run("U1", cwd, join(cwd, "p1.md"), "sha256:0");
    const second = await client.resume(first.session_id, join(cwd, "p2.md"));

    assert.equal(second.exit_code, 0, JSON.stringify(second));
    assert.equal(second.session_id, first.session_id);
    assert.equal(readFileSync(log, "utf8"), `load ${first.session_id} cwd=${cwd} param-cwd=${cwd}\n`);
  } finally {
    if (previous === undefined) delete process.env["FAKE_ACP_LOG"];
    else process.env["FAKE_ACP_LOG"] = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});
