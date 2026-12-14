// The stacks whose toolchain a ticket's sandbox copies from the stack's own
// official image: setup proves the project in that image, and
// the sandbox carries the same toolchain, so a check proven there runs
// where tickets run. Each image is pinned by its version (CLAUDE.md M.3)
// and is Debian bookworm, or links nothing newer, like the session image.

/** A stack whose toolchain is copied into the sandbox from its image. */
export type CopiedStack = "swift" | "dart" | "flutter" | "elixir" | "haskell" | "deno";

interface StackToolchain {
  /** Where setup proves the stack, and where the sandbox copies it from unless `from` says otherwise. */
  readonly image: string;
  /** The image the files are copied from, when it is not `image` (Deno's binary-only image). */
  readonly from?: string;
  /** Debian packages the toolchain needs beside the session image's. */
  readonly packages: readonly string[];
  /** The Dockerfile lines that copy it in, as root; `{from}` is the image. */
  readonly lines: readonly string[];
  /** The programs it puts on PATH, for which a check's tools are runnable. */
  readonly tools: readonly string[];
  readonly label: string;
}

const SWIFT_BIN = ["swift*", "clang*", "lld*", "ld.lld", "ld64.lld", "llvm-ar", "llvm-cov", "llvm-profdata", "docc", "plutil", "repl_swift", "sdk-module-lists", "sourcekit-lsp", "wasm-ld"];
const SWIFT_LIB = ["libIndexStore.so*", "libLTO.so*", "liblldb.so*", "libsourcekitdInProc.so", "libswiftDemangle.so"];
const SWIFT_DIRS = ["/usr/lib/swift", "/usr/lib/swift_static", "/usr/lib/clang", "/usr/libexec/swift", "/usr/include/swift", "/usr/share/swift", "/usr/share/icuswift"];
const ERLANG_BIN = ["ct_run", "dialyzer", "epmd", "erl", "erlc", "escript", "run_erl", "to_erl", "typer"];
const ELIXIR_BIN = ["elixir", "elixirc", "iex", "mix"];

export const STACK_TOOLCHAINS: Readonly<Record<CopiedStack, StackToolchain>> = {
  // The tarball's files spread through /usr (the image extracts it at /): copied by name, never the image's own Debian files.
  swift: {
    image: "swift:5.10.1-bookworm",
    packages: ["binutils", "gcc", "libc6-dev", "libcurl4-openssl-dev", "libedit2", "libgcc-12-dev", "libncurses-dev", "libpython3-dev", "libsqlite3-0", "libstdc++-12-dev", "libxml2-dev", "libz3-dev", "pkg-config", "tzdata", "uuid-dev", "zlib1g-dev"],
    lines: [
      `COPY --from={from} ${SWIFT_BIN.map((b) => `/usr/bin/${b}`).join(" ")} /usr/bin/`,
      `COPY --from={from} ${SWIFT_LIB.map((l) => `/usr/lib/${l}`).join(" ")} /usr/lib/`,
      ...SWIFT_DIRS.map((d) => `COPY --from={from} ${d} ${d}`),
    ],
    tools: ["swift", "swiftc"],
    label: "Swift 5.10",
  },
  dart: {
    image: "dart:3.5.4",
    packages: [],
    lines: ["COPY --from={from} /usr/lib/dart /usr/lib/dart", "ENV PATH=/usr/lib/dart/bin:$PATH"],
    tools: ["dart"],
    label: "Dart 3.5",
  },
  // Flutter runs git in its own folder, which the sandbox's user does not own, and writes its cache there.
  flutter: {
    image: "ghcr.io/cirruslabs/flutter:3.24.5",
    packages: ["unzip", "xz-utils", "zip", "libglu1-mesa"],
    lines: [
      "COPY --from={from} /sdks/flutter /sdks/flutter",
      "RUN chmod -R a+rwX /sdks/flutter && git config --system --add safe.directory /sdks/flutter",
      "ENV PATH=/sdks/flutter/bin:/sdks/flutter/bin/cache/dart-sdk/bin:$PATH FLUTTER_SUPPRESS_ANALYTICS=true",
    ],
    tools: ["flutter", "dart"],
    label: "Flutter 3.24",
  },
  elixir: {
    image: "elixir:1.16.3",
    packages: ["libssl3", "libncurses6", "libsctp1"],
    lines: [
      "COPY --from={from} /usr/local/lib/erlang /usr/local/lib/erlang",
      "COPY --from={from} /usr/local/lib/elixir /usr/local/lib/elixir",
      "COPY --from={from} /usr/local/bin/rebar3 /usr/local/bin/rebar3",
      `RUN for b in ${ERLANG_BIN.join(" ")}; do ln -sf ../lib/erlang/bin/$b /usr/local/bin/$b; done && for b in ${ELIXIR_BIN.join(" ")}; do ln -sf ../lib/elixir/bin/$b /usr/local/bin/$b; done`,
      "ENV LANG=C.UTF-8",
    ],
    tools: ["elixir", "mix", "erl", "rebar3"],
    label: "Elixir 1.16",
  },
  // Built on Debian bullseye, it links nothing bookworm lacks; GHC compiles with the system's C toolchain and libraries.
  haskell: {
    image: "haskell:9.6.7",
    packages: ["gcc", "libc6-dev", "libffi-dev", "libgmp-dev", "libnuma-dev", "libtinfo-dev", "zlib1g-dev", "xz-utils"],
    lines: ["COPY --from={from} /opt/ghc /opt/ghc", "COPY --from={from} /usr/local/bin/cabal /usr/local/bin/stack /usr/local/bin/", "ENV PATH=/opt/ghc/9.6.7/bin:$PATH"],
    tools: ["ghc", "cabal", "stack"],
    label: "GHC 9.6",
  },
  deno: {
    image: "denoland/deno:2.0.0",
    from: "denoland/deno:bin-2.0.0",
    packages: [],
    lines: ["COPY --from={from} /deno /usr/local/bin/deno"],
    tools: ["deno"],
    label: "Deno 2.0",
  },
};

/** The stacks a folder's build files show, by the same signs setup's proof reads (bootstrap/seed.ts). */
export function copiedStacksIn(names: readonly string[], read: (file: string) => string): CopiedStack[] {
  const has = (f: string): boolean => names.includes(f);
  const out: CopiedStack[] = [];
  if (has("Package.swift")) out.push("swift");
  if (has("pubspec.yaml")) out.push(/^\s*flutter\s*:/m.test(read("pubspec.yaml")) ? "flutter" : "dart");
  if (has("mix.exs")) out.push("elixir");
  if (has("stack.yaml") || names.some((n) => n.endsWith(".cabal"))) out.push("haskell");
  if (has("deno.json") || has("deno.jsonc")) out.push("deno");
  return out;
}

/** The Dockerfile lines that add `stacks` to the sandbox, as root. */
export function stackDockerfileLines(stacks: readonly CopiedStack[]): string[] {
  const packages = [...new Set(stacks.flatMap((s) => STACK_TOOLCHAINS[s].packages))].sort();
  return [
    ...(packages.length > 0 ? [`RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*`] : []),
    ...stacks.flatMap((s) => STACK_TOOLCHAINS[s].lines.map((l) => l.replaceAll("{from}", STACK_TOOLCHAINS[s].from ?? STACK_TOOLCHAINS[s].image))),
  ];
}
