# Changelog

All notable changes to terafactory are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-alpha] - 2026-12-15

First release of the open edition. It is pre-v1: interfaces may change
between alpha versions.

### Added

- The loop: tracker poll (GitHub, Jira, Linear), a workspace per ticket,
  Codex app-server and ACP coding agents under permission tiers, publish
  through a git adapter, CI and review feedback, a merge queue, and typed
  stops with typed recovery.
- Proof: an evidence store, four-outcome gates (`PASS`, `FAIL`,
  `INCONCLUSIVE`, `NOT_RUN`), a trusted-policy resolver, a deterministic
  certifier that fails closed, in-toto certificates with signing, a
  hash-chained audit trail, and a provenance record for every attempt.
  Certificates can be verified offline.
- Certificate extensions: an optional `extensions` object on the
  certificate, sealed with the verdict. A verifier that does not know a
  section's extension refuses the certificate as not verified.
- The floor: an event log, a deterministic read model, a browser view per
  role with server-side authorization, and sign-in with OIDC, GitHub or
  local accounts.
- Adapters for trackers, git hosts, scanners, tests, notifications and
  secrets; local, Docker and Kubernetes runners; the Team Server image.
- The pack format and its loader, and `examples/demo-spec`, an account-free
  reference project.
