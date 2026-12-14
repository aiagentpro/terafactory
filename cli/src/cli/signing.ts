// `terafactory signing init | status` (FR-CERT-05, design.md §9.7):
// one command turns certificate signing on — key outside the repository,
// public key in the committed keyring, `signing.provider: ssh`, and the key
// path in the git-ignored .env the adapters already read.

import { ConfigLoadError, loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { initSigning, signingStatus, SigningSetupError } from "../certify/signing-setup.ts";
import { currentBranch, isPolicyBranch } from "../services/config-commit.ts";

const HELP = `terafactory signing — set up and check certificate signing

Usage:
  terafactory signing init [--key <path>] [--key-id <id>] [--commit]
      Create an ed25519 key outside the repository (default
      ~/.config/terafactory/keys/<project>-ed25519), add its public key to
      the keyring, set signing.provider: ssh and TERA_SIGNING_SSH_KEY in .env.
      --commit commits agentic.config.yaml and the keyring on a policy
      branch cut from the default branch (merged at once without a remote);
      the certifier reads both from the trusted branch once it is merged.
  terafactory signing status
      Whether new certificates will be signed, and why not.

Exit status: 0 ok, 1 not ready (status), 2 error, 64 usage.
`;

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

export async function runSigningCommand(args: readonly string[], cwd: string = process.cwd()): Promise<number> {
  const sub = args[0];
  if (sub === undefined || sub === "--help" || sub === "-h") {
    process.stdout.write(HELP);
    return sub === undefined ? 64 : 0;
  }
  let config;
  try {
    config = await loadConfig(cwd, terafactoryRoot());
  } catch (err) {
    if (!(err instanceof ConfigLoadError)) throw err;
    process.stderr.write(`terafactory signing: ${err.message}\n`);
    return 2;
  }
  if (sub === "status") {
    const s = signingStatus(cwd, config.signing.provider, config.signing.keyring);
    process.stdout.write(`provider: ${s.provider}\nkeyring: ${!s.keyring.present ? "missing" : !s.keyring.valid ? `invalid — ${s.keyring.problem ?? ""}` : `${config.signing.keyring} (current ${s.keyring.current ?? "none"}, ${s.keyring.keys} key(s), ${s.keyring.revoked} revoked)`}\nprivate key: ${s.key.exists ? "found" : s.key.configured ? "TERA_SIGNING_SSH_KEY points at a missing file" : "TERA_SIGNING_SSH_KEY not set"}\n${s.ready ? "New certificates will be signed.\n" : "New certificates will NOT be signed. Run `terafactory signing init --commit`.\n"}`);
    return s.ready ? 0 : 1;
  }
  if (sub !== "init") {
    process.stderr.write(`terafactory signing: unknown subcommand ${JSON.stringify(sub)}\n${HELP}`);
    return 64;
  }
  try {
    const keyPath = flag(args, "--key");
    const keyId = flag(args, "--key-id");
    const r = initSigning({
      repoRoot: cwd,
      projectName: config.project.name,
      keyringPath: config.signing.keyring,
      ...(keyPath ? { keyPath } : {}),
      ...(keyId ? { keyId } : {}),
      commit: args.includes("--commit"),
    });
    process.stdout.write(
      `${r.createdKey ? "Created" : "Using"} signing key ${r.keyPath} (private; stays outside the repository)\n` +
      `Keyring ${config.signing.keyring}: current key ${r.keyId}${r.addedToKeyring ? " (added)" : ""}\n` +
      `signing.provider: ssh in agentic.config.yaml; TERA_SIGNING_SSH_KEY set in .env (git-ignored)\n` +
      (r.committed ? committedText(cwd, config.project.default_base) : args.includes("--commit") ? "Nothing new to commit.\n" : `Commit agentic.config.yaml and ${config.signing.keyring} to ${config.project.default_base}: the certifier reads them from there.\n`),
    );
    return 0;
  } catch (err) {
    if (!(err instanceof SigningSetupError)) throw err;
    process.stderr.write(`terafactory signing: ${err.failure_mode}: ${err.message}\n`);
    return 2;
  }
}

/** Where the commit landed: merged into the default branch (no remote), or on a policy branch awaiting its pull request. */
function committedText(cwd: string, base: string): string {
  const branch = currentBranch(cwd);
  return isPolicyBranch(branch)
    ? `Committed the policy and keyring on ${branch}. Push it and open a pull request into ${base}: certification uses them once it is merged.\n`
    : `Committed the policy and keyring on ${base}.\n`;
}
