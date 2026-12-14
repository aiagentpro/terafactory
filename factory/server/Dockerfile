# The Team Server image (design.md §11.10): the floor, the line, the
# harness and pinned agent CLIs in one container, with all state on the
# /data volume. It is built in stages from one compose file, the same one
# locally and in CI:
#
#   base  the OS, agent CLIs, scanners and the graph engine, each pinned and verified
#   app   base with the packed terafactory: the image QA runs and prod is promoted from
#   dev   app with the repository's tests and dev dependencies, where integration tests run
#
#   scripts/image-context.sh <ctx>                                # the packed release, scanners, the graph engine and source
#   TERA_IMAGE_CONTEXT=<ctx> docker compose -f factory/server/build.compose.yaml build app
#
# Add the runtimes your project's checks need (Python, Go, a database
# client) in a derived image: FROM terafactory-server:<version>.
ARG BASE=node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
# Gitleaks (MIT) from its v8.30.1 source, unmodified and checked against the tag's commit, built as its Makefile
# builds it but with a Go whose crypto/tls is fixed: the release's own binaries carry Go 1.24.11 (CVE-2025-68121).
# Cross-compiled for the target on the build machine, so no Go program runs under emulation.
ARG GO_IMAGE=golang:1.27.3-bookworm@sha256:dc0963f32053e4bc451d24d87e3892d42d01021b61f093e98eb95c0352bb84b0
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS gitleaks
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_COMMIT=83d9cd684c87d95d656c1458ef04895a7f1cbd8e
ARG TARGETARCH
RUN set -eu; \
    git clone -q --depth 1 --branch "v${GITLEAKS_VERSION}" https://github.com/gitleaks/gitleaks /src; \
    test "$(git -C /src rev-parse HEAD)" = "${GITLEAKS_COMMIT}"; \
    cd /src; \
    CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" GOTOOLCHAIN=local GOFLAGS=-mod=readonly \
      go build -trimpath -buildvcs=false -ldflags "-X=github.com/zricethezav/gitleaks/v8/version.Version=${GITLEAKS_VERSION}" -o /out/gitleaks .

FROM ${BASE} AS base

# The agent CLIs at the versions terafactory's harness clients are proven against (design.md §3.4).
ARG CLAUDE_CODE_VERSION=2.1.295
ARG CLAUDE_AGENT_ACP_VERSION=0.88.0
ARG CODEX_VERSION=0.162.0
ARG OPENCODE_VERSION=1.18.35
ARG BUN_VERSION=1.4.3
ARG GH_VERSION=2.103.3
ARG DOCKER_CLI_VERSION=29.8.2
# The security scanner for dependency and secret scans (Apache-2.0, ADR-076): the EU AI Act pack's Art. 15 cybersecurity control (ADR-099).
ARG TRIVY_VERSION=0.74.0
ARG TARGETARCH

# tini reaps the line the floor starts and forwards stop signals; bash because the clients start agents with `bash -lc`.
# python3-pip and jq: this image is the platform's sandbox, and the two programs a repository's own install and CI
# guards most often find missing (a Debian python's pip is a package of its own; programs.ts).
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git openssh-client tini python3 python3-pip python3-venv make jq \
 && rm -rf /var/lib/apt/lists/*

# gh (verified against its release checksums) and the Docker client, for the git host adapter and container sandboxes.
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in amd64) gharch=amd64; dockarch=x86_64 ;; arm64) gharch=arm64; dockarch=aarch64 ;; *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; esac; \
    cd /tmp; \
    curl -fsSLO "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${gharch}.tar.gz"; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_checksums.txt" | grep " gh_${GH_VERSION}_linux_${gharch}.tar.gz$" | sha256sum -c -; \
    tar -xzf "gh_${GH_VERSION}_linux_${gharch}.tar.gz"; \
    install -m 0755 "gh_${GH_VERSION}_linux_${gharch}/bin/gh" /usr/local/bin/gh; \
    curl -fsSL "https://download.docker.com/linux/static/stable/${dockarch}/docker-${DOCKER_CLI_VERSION}.tgz" | tar -xz -C /tmp; \
    install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
    rm -rf /tmp/gh_* /tmp/docker

# trivy, verified against its release checksums, for security.deps and security.secrets.
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in amd64) trivyarch=64bit ;; arm64) trivyarch=ARM64 ;; *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; esac; \
    cd /tmp; \
    curl -fsSLO "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-${trivyarch}.tar.gz"; \
    curl -fsSL "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_checksums.txt" | grep " trivy_${TRIVY_VERSION}_Linux-${trivyarch}.tar.gz$" | sha256sum -c -; \
    tar -xzf "trivy_${TRIVY_VERSION}_Linux-${trivyarch}.tar.gz" trivy; \
    install -m 0755 trivy /usr/local/bin/trivy; \
    rm -f /tmp/trivy*

# The scanners security.sast and security.secrets run (ADR-117), each pinned and verified; licences in
# factory/server/third-party-tools.md. Gitleaks from the stage above; Opengrep (LGPL-2.1, run as a separate,
# unmodified program) by the checksums of its signed release, pinned here.
COPY --from=gitleaks /out/gitleaks /usr/local/bin/gitleaks
ARG OPENGREP_VERSION=1.33.1
ARG OPENGREP_SHA256_AMD64=46e8133cc490f9f50518061590ce2f6be5a08afaeda034471c0ceda4b3899808
ARG OPENGREP_SHA256_ARM64=d1433f63a90b8bc0b6ad4b498a13b372b856ce9a754a43484ba4920fe2d76dcf
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in amd64) ogarch=x86; ogsha="${OPENGREP_SHA256_AMD64}" ;; arm64) ogarch=aarch64; ogsha="${OPENGREP_SHA256_ARM64}" ;; *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; esac; \
    cd /tmp; \
    curl -fsSL -o opengrep "https://github.com/opengrep/opengrep/releases/download/v${OPENGREP_VERSION}/opengrep_manylinux_${ogarch}"; \
    echo "${ogsha}  opengrep" | sha256sum -c -; \
    install -m 0755 opengrep /usr/local/bin/opengrep; \
    rm -f /tmp/opengrep; \
    gitleaks version; opengrep --version

# The Snyk CLI (Apache-2.0) and the SonarScanner (LGPL-3.0, a separate, unmodified program with the Java runtime
# it ships), for scanners a project runs on its own account or server or else the platform's (ADR-117 D4); each by the checksum its publisher gives for that release, pinned here.
ARG SNYK_VERSION=1.1308.1
ARG SNYK_SHA256_AMD64=a8b2e420af6d8e61bf1d367c064475ccf699d767fc8763efb0072b9cac250f9a
ARG SNYK_SHA256_ARM64=bc80903433d94036698ac695d67e3fbbf49cae318adda970c3db23e95cd22d56
ARG SONAR_SCANNER_VERSION=8.2.0.6438
ARG SONAR_SCANNER_SHA256_AMD64=83257bf97a475d626b8ba2b214aeeb37334ca84db1b3e3be5105783e4facb053
ARG SONAR_SCANNER_SHA256_ARM64=3add94b481f1d541897b8d667f4c0e86bc7855bd3eaeb1a7c9ee5f162b909e6e
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in amd64) snykbin=snyk-linux; snyksha="${SNYK_SHA256_AMD64}"; ssarch=linux-x64; sssha="${SONAR_SCANNER_SHA256_AMD64}" ;; arm64) snykbin=snyk-linux-arm64; snyksha="${SNYK_SHA256_ARM64}"; ssarch=linux-aarch64; sssha="${SONAR_SCANNER_SHA256_ARM64}" ;; *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; esac; \
    cd /tmp; \
    curl -fsSL -o snyk "https://github.com/snyk/cli/releases/download/v${SNYK_VERSION}/${snykbin}"; \
    echo "${snyksha}  snyk" | sha256sum -c -; \
    install -m 0755 snyk /usr/local/bin/snyk; \
    curl -fsSL -o sonar-scanner.zip "https://binaries.sonarsource.com/Distribution/sonar-scanner-cli/sonar-scanner-cli-${SONAR_SCANNER_VERSION}-${ssarch}.zip"; \
    echo "${sssha}  sonar-scanner.zip" | sha256sum -c -; \
    # Extracted with each file's own mode: the JRE's lib/jspawnhelper must be executable, or Java starts no process.
    python3 -c 'import os, sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); z.extractall(sys.argv[2]); [os.chmod(os.path.join(sys.argv[2], i.filename), (i.external_attr >> 16) & 0o777) for i in z.infolist() if (i.external_attr >> 16) & 0o777]' sonar-scanner.zip /opt; \
    mv "/opt/sonar-scanner-${SONAR_SCANNER_VERSION}-${ssarch}" /opt/sonar-scanner; \
    test -x /opt/sonar-scanner/jre/lib/jspawnhelper; \
    ln -s /opt/sonar-scanner/bin/sonar-scanner /usr/local/bin/sonar-scanner; \
    rm -f /tmp/snyk /tmp/sonar-scanner.zip; \
    snyk --version; sonar-scanner --version

# Bandit (Apache-2.0) in its own environment, every package by hash; ESLint with eslint-plugin-security and the
# TypeScript parser from their lockfile, where the terafactory static analysis reads them (TERA_ESLINT_HOME).
COPY scanners/ /tmp/scanners/
RUN set -eu; \
    python3 -m venv /opt/bandit; \
    /opt/bandit/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes -r /tmp/scanners/bandit-requirements.txt; \
    ln -s /opt/bandit/bin/bandit /usr/local/bin/bandit; \
    mkdir -p /opt/tera-eslint && cp /tmp/scanners/eslint/package.json /tmp/scanners/eslint/package-lock.json /opt/tera-eslint/; \
    cd /opt/tera-eslint && npm ci --no-audit --no-fund --omit=dev && npm cache clean --force; \
    bandit --version; /opt/tera-eslint/node_modules/.bin/eslint --version; \
    rm -rf /tmp/scanners
ENV TERA_ESLINT_HOME=/opt/tera-eslint

RUN npm install -g --no-audit --no-fund \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
      "opencode-ai@${OPENCODE_VERSION}" \
      "bun@${BUN_VERSION}" \
 && npm cache clean --force

FROM base AS app
COPY terafactory-*.tgz /tmp/
RUN npm install -g --no-audit --no-fund /tmp/terafactory-*.tgz && rm /tmp/terafactory-*.tgz && npm cache clean --force

# Everything the server keeps is on /data: home/ (agent and git host sign-ins, caches) and repos/ (each project, its runtime and .env).
ENV TERA_SERVER_DATA=/data \
    HOME=/data/home \
    TERA_SERVER_BIND=0.0.0.0:7433
RUN mkdir -p /data/home /data/repos && chown -R node:node /data
VOLUME ["/data"]
USER node
WORKDIR /data
EXPOSE 7433
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7433/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["terafactory", "server"]

# The app with the repository's tests and dev dependencies, so the integration tests run against the
# scanners and agent CLIs the app carries, locally and in CI. Never deployed.
FROM app AS dev
COPY --chown=node:node src/ /src/
WORKDIR /src
RUN npm ci --no-audit --no-fund --ignore-scripts && npm cache clean --force
HEALTHCHECK NONE
CMD ["npm", "test"]
