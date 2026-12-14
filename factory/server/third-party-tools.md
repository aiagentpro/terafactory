# Third-party tools in the server image

The programs `factory/server/Dockerfile` installs beside terafactory, each
under its own licence, which applies to that program only (ADR-117). Each
runs as a separate program that terafactory starts and reads the output of;
terafactory's code never links, embeds or modifies one. Packages installed
with terafactory itself are listed in `THIRD_PARTY_NOTICES.md`.

No AGPL program is installed (ADR-117 D1). A program under the LGPL or the
GPL is unmodified, as its publisher released it; its source is at the
address given, at the version given, and a copy is available from the
Terafactory authors on request.

Gitleaks is built in the image from its unmodified source at the version
given, with a newer Go than its release binaries carry (CVE-2025-68121).

| Program | Version | Licence | Source | What it does here |
|---|---|---|---|---|
| Trivy | 0.74.0 | Apache-2.0 | https://github.com/aquasecurity/trivy | `security.deps`, `security.secrets` |
| Gitleaks | 8.30.1 | MIT | https://github.com/gitleaks/gitleaks | `security.secrets` |
| Snyk CLI | 1.1308.1 | Apache-2.0 | https://github.com/snyk/cli | `security.deps` and `security.sast` (`snyk`), on the project's Snyk account or the platform's |
| SonarQube Community Build | 26.11.0.134175 | LGPL-3.0 | https://github.com/SonarSource/sonarqube | the platform's own Sonar server, a separate service beside the stacks (`factory/platform/sonarqube.compose.yaml`), its own official image |
| SonarScanner | 8.2.0.6438 | LGPL-3.0 | https://github.com/SonarSource/sonar-scanner-cli | `security.sast` (`sonar`), on the project's Sonar server or the platform's; carries its own Java runtime |
| Opengrep | 1.33.1 | LGPL-2.1 | https://github.com/opengrep/opengrep | `security.sast` (`terafactory`), with terafactory's own rules only |
| Bandit | 1.9.4 | Apache-2.0 | https://github.com/PyCQA/bandit | `security.sast` (`terafactory`), Python |
| ESLint | 10.14.0 | MIT | https://github.com/eslint/eslint | `security.sast` (`terafactory`), JavaScript and TypeScript |
| eslint-plugin-security | 4.2.1 | Apache-2.0 | https://github.com/eslint-community/eslint-plugin-security | its rules for ESLint |
| @typescript-eslint/parser | 8.72.1 | MIT | https://github.com/typescript-eslint/typescript-eslint | reads TypeScript for ESLint |
| TypeScript | 6.0.3 | Apache-2.0 | https://github.com/microsoft/TypeScript | the parser's compiler |

Bandit's own dependencies (`factory/server/scanners/bandit-requirements.txt`)
are under MIT, BSD-2-Clause and Apache-2.0; ESLint's
(`factory/server/scanners/eslint/package-lock.json`) under MIT, Apache-2.0,
BSD, ISC and BlueOak-1.0.0.

## The rules static analysis runs

- terafactory's own rule pack, `factory/adapters/security/rules/`, written
  and owned by the Terafactory authors.
- Bandit's and eslint-plugin-security's rules, which ship with them under
  their licences above.
- The Opengrep community rules are not installed: they carry a Commons
  Clause (ADR-117).
