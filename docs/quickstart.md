# Quickstart

From sign-in to a first certified change, in the browser. terafactory is a hosted service (ADR-096): nothing is installed on your machines, in your CI or in your cloud. The organization's home and each project's board also carry a setup checklist.

## Before you start

- Access to terafactory at [www.terafactory.io](https://www.terafactory.io), granted under a written agreement.
- A repository on GitHub with CI that runs its tests.
- An API key for the coding agent you want: Anthropic (Claude Code) or OpenAI (Codex). The agents run on your keys; terafactory resells no model usage.

## 1. Sign in and create your organization

Sign in. The first person creates the organization and invites colleagues with their roles.

## 2. Connect your systems

Under Connections:

1. **Git host:** install the Terafactory GitHub App on the repositories you choose.
2. **Tracker:** connect Jira or Linear; GitHub Issues comes with the app. See [connect-a-tracker.md](connect-a-tracker.md).
3. **AI provider:** add your Anthropic or OpenAI key.

What each connection may do, and the least it needs: [credentials.md](credentials.md).

## 3. Create a project

Pick a repository. Setup reads your CI, your stack, your merge rules and your guidance files, and shows each decision with its reason. Approve the policy: it is kept on the platform as the project's settings, and setup writes nothing to your repository.

## 4. Send a ticket

Open the Backlog, review a ticket's acceptance criteria and send it to the factory. It runs in a sandbox terafactory operates; the floor shows the agent's activity live and the ticket moves in your tracker.

## 5. See the proof

The ticket reaches Certified and a pull request opens with the end-of-run report: each criterion, the test that proved it, the inspector's independent tests and the signed certificate. The certificate and provenance record are kept in your repository, and anyone can verify them offline against the published certificate protocol without asking terafactory.

Something wrong? [troubleshooting.md](troubleshooting.md). A word you do not know? [concepts.md](concepts.md).
