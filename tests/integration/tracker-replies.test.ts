// (ADR-093): against real Jira, a reply by another account after
// the factory's question comment is the one the loop takes as the answer.
// The factory's account posts the question, a second account replies, and
// `tera_tracker_list_comments` (read as the factory) validates against the
// contract with the reply's text flattened from ADF; replyAfterQuestion
// picks the reply and never the factory's own comment. Gated by
// TERA_INTEGRATION=1 plus both accounts' credentials and a scratch ticket
// (principle D.6); it adds two comments to that ticket and changes nothing
// else. Skipped, never faked, when a credential is absent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { replyAfterQuestion } from "../../cli/src/services/ticket-answers.ts";
import type { PayloadIntakeAsked } from "../../cli/src/types/generated/events/intake-asked.ts";
import type { TrackerComments } from "../../cli/src/types/generated/tracker-comments.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const validate = compileContract(buildAjv(), "tracker-comments.schema.yaml");
const NEEDED = ["JIRA_BASE_URL", "JIRA_USER_EMAIL", "JIRA_API_TOKEN", "TERA_IT_JIRA_ANSWER_ISSUE", "TERA_IT_JIRA_REPLY_EMAIL", "TERA_IT_JIRA_REPLY_TOKEN"];
const skip = process.env["TERA_INTEGRATION"] !== "1" ? "set TERA_INTEGRATION=1 (npm run test:integration)"
  : NEEDED.filter((v) => !process.env[v]).map((v) => `credentials not supplied: ${v}`)[0] ?? false;

describe("a reply on a real Jira ticket is read as the answer (credentialed, KT-482)", () => {
  it("jira: lists the reply after the question as text, by the replying account, and picks it over the factory's own comment", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-it-replies-"));
    try {
      writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: it\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
      const issue = process.env["TERA_IT_JIRA_ANSWER_ISSUE"]!;
      const run = `${Date.now()}`;
      const jira = (fn: string, args: string[], env: NodeJS.ProcessEnv = process.env) => callAdapter({ category: "tracker", impl: "jira", fn, args, repoRoot: dir, env }).then((r) => r.parsed as Record<string, unknown>);

      const posted = await jira("tera_tracker_add_comment", [issue, `Needs an answer: terafactory integration test ${run} (KT-482)\n1. Is this a question?`]);
      assert.equal(posted["ok"], true, JSON.stringify(posted));
      const asked: PayloadIntakeAsked = { ticket: issue, comment_id: String(posted["comment_id"]), created_at: String(posted["created_at"]), author: String(posted["author"]) };
      await jira("tera_tracker_add_comment", [issue, `terafactory status for ${run}: the factory's own comment is never an answer`]);
      const replied = await jira("tera_tracker_add_comment", [issue, `Yes, reply ${run}.`], { ...process.env, JIRA_USER_EMAIL: process.env["TERA_IT_JIRA_REPLY_EMAIL"]!, JIRA_API_TOKEN: process.env["TERA_IT_JIRA_REPLY_TOKEN"]! });
      assert.equal(replied["ok"], true, JSON.stringify(replied));
      assert.notEqual(replied["author"], asked.author, "the reply must come from a second account");

      const listed = await jira("tera_tracker_list_comments", [issue]);
      assert.ok(validate(listed), `${JSON.stringify(listed)}\n${JSON.stringify(validate.errors)}`);
      const { comments } = listed as unknown as TrackerComments;
      const reply = replyAfterQuestion(comments, { asked, haltedAt: asked.created_at! }, new Set([asked.author!]), new Set());
      assert.equal(reply?.id, String(replied["comment_id"]));
      assert.equal(reply?.body, `Yes, reply ${run}.`);
      assert.equal(reply?.author, replied["author"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
