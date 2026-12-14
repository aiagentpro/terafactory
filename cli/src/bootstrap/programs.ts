// Programs a project's commands and tests call that a clean sandbox image does
// not carry, and the Debian package that provides each (found by running
// a consumer project in a container: its CI-guard tests call `jq`, which a dev machine
// has and node:22-bookworm does not). A missing program is the environment's
// fault, never a red base, and for the common ones the fix needs no agent: it
// is one more system package in the recipe, proven by the next run.

// Output lines that say a program is absent: `jq: command not found`, `sh: 1: jq: not found`, `spawn jq ENOENT`, `env: jq: No such file or directory`.
const MISSING: readonly RegExp[] = [
  /(?:^|[\s:])([A-Za-z0-9_.+-]+): (?:command )?not found\b/g,
  /\bspawn(?:Sync)? ([A-Za-z0-9_.+-]+) ENOENT\b/g,
  /\benv: [`'"]?([A-Za-z0-9_.+-]+)['"]?: No such file or directory/g,
  /\bexec: "?([A-Za-z0-9_.+-]+)"?: executable file not found in \$PATH/g,
];

// Words that precede ": not found" in output that is not about a program.
const NOT_PROGRAMS: ReadonlySet<string> = new Set(["file", "module", "package", "page", "route", "key", "entry", "record", "user", "resource", "found", "error", "warning", "path", "directory", "version", "tag", "image", "branch", "commit", "id", "token", "item", "result", "data", "value", "config", "setting"]);

/** The programs the output says were not found, in the order they first appear. */
export function missingPrograms(output: string): string[] {
  const found: string[] = [];
  for (const re of MISSING) {
    for (const m of output.matchAll(new RegExp(re.source, re.flags))) {
      const name = m[1]!;
      if (name.length < 2 || NOT_PROGRAMS.has(name.toLowerCase()) || /^\d+$/.test(name) || name.startsWith("-")) continue;
      if (!found.includes(name)) found.push(name);
    }
  }
  // `python3 -m pip` on a Debian python, whose pip is a package of its own.
  if (/\bNo module named pip\b/.test(output) && !found.includes("pip")) found.push("pip");
  return found;
}

// program -> the Debian package that provides it (the same name on Alpine and RPM for these, where it is not noted).
const PACKAGE_OF: Readonly<Record<string, string>> = {
  jq: "jq", curl: "curl", wget: "wget", git: "git", make: "make", gcc: "build-essential", "g++": "build-essential", cc: "build-essential", "c++": "build-essential",
  unzip: "unzip", zip: "zip", rsync: "rsync", openssl: "openssl", ssh: "openssh-client", scp: "openssh-client", "ssh-keygen": "openssh-client",
  python: "python3", python3: "python3", pip: "python3-pip", pip3: "python3-pip", perl: "perl", ruby: "ruby", sqlite3: "sqlite3",
  psql: "postgresql-client", pg_dump: "postgresql-client", mysql: "default-mysql-client", "redis-cli": "redis-tools",
  xmllint: "libxml2-utils", xsltproc: "xsltproc", convert: "imagemagick", identify: "imagemagick", ffmpeg: "ffmpeg", pdftotext: "poppler-utils",
  shellcheck: "shellcheck", tree: "tree", file: "file", patch: "patch", diff: "diffutils", xxd: "xxd", bc: "bc", nc: "netcat-openbsd", ping: "iputils-ping",
  gpg: "gnupg", gzip: "gzip", tar: "tar", bzip2: "bzip2", xz: "xz-utils", "envsubst": "gettext-base", cmake: "cmake", ninja: "ninja-build", pkgconf: "pkgconf", "pkg-config": "pkgconf",
  java: "default-jre-headless", javac: "default-jdk-headless", zstd: "zstd", lsof: "lsof", ps: "procps", pgrep: "procps", pkill: "procps", watch: "procps",
};

/** The system packages that would provide `programs`, for those this knows; the rest are left for the agent or a person. */
export function packagesFor(programs: readonly string[]): { readonly packages: string[]; readonly unknown: string[] } {
  const packages: string[] = [];
  const unknown: string[] = [];
  for (const p of programs) {
    const pkg = PACKAGE_OF[p];
    if (!pkg) unknown.push(p);
    else if (!packages.includes(pkg)) packages.push(pkg);
  }
  return { packages, unknown };
}

// A Python module's import name is not always its pip package's name.
const MODULE_PIP: Readonly<Record<string, string>> = {
  yaml: "pyyaml", PIL: "pillow", cv2: "opencv-python-headless", bs4: "beautifulsoup4", sklearn: "scikit-learn", dateutil: "python-dateutil", OpenSSL: "pyopenssl",
  jwt: "pyjwt", dotenv: "python-dotenv", magic: "python-magic", serial: "pyserial", zmq: "pyzmq", MySQLdb: "mysqlclient", psycopg2: "psycopg2-binary",
  Crypto: "pycryptodome", attr: "attrs", skimage: "scikit-image", lxml: "lxml", requests: "requests", numpy: "numpy", pandas: "pandas", pytest: "pytest",
};
const PIP_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\[[A-Za-z0-9_,.-]+\])?(?:(?:==|>=|<=|~=|!=|<|>)[A-Za-z0-9_.*+-]+)?$/;

/**
 * The pip packages a failing run says are missing: the module a traceback
 * could not import, where the name is a known one, and any `pip install X`
 * the output itself tells the reader to run (a project's own guard says it).
 */
export function missingPythonPackages(output: string): string[] {
  const out: string[] = [];
  const add = (p: string): void => {
    if (PIP_NAME.test(p) && !out.includes(p)) out.push(p);
  };
  for (const m of output.matchAll(/\bNo module named ['"]?([A-Za-z0-9_]+)(?:\.[\w.]+)?['"]?/g)) {
    const pkg = MODULE_PIP[m[1]!];
    if (pkg) add(pkg);
  }
  for (const m of output.matchAll(/\bpip3?\s+install\s+((?:--?[A-Za-z-]+(?:=\S+)?\s+)*)([^\s)"'`]+)/g)) {
    // Never `-r requirements.txt` or an editable path: only a package named by the output itself.
    if (/(^|\s)-(r|e|-requirement|-editable)\b/.test(m[1] ?? "") || m[2]!.startsWith("-") || m[2]!.includes("/") || m[2]!.endsWith(".txt")) continue;
    add(m[2]!);
  }
  return out;
}
