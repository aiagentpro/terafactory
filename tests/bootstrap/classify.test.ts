// BOOT.1: a red base is recorded; a broken environment is repaired. The
// difference is "tests actually ran", read from the runner's own output.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { classifyStep, failureSignature, looksLikeEnvironment, needsCredential } from "../../cli/src/bootstrap/classify.ts";
import { missingPrograms, missingPythonPackages, packagesFor } from "../../cli/src/bootstrap/programs.ts";

const test = (exit_code: number | null, output: string, extra: Partial<Parameters<typeof classifyStep>[0]> = {}) =>
  classifyStep({ step: "test", exit_code, timed_out: false, output, ...extra });

describe("how a step ended is read from the project's own output (BOOT.1)", () => {
  it("a test run that failed after counting tests is a red base, whichever runner it is", () => {
    for (const out of [
      "=== 2 failed, 40 passed in 3.1s ===",
      "Tests:       1 failed, 12 passed, 13 total",
      "--- FAIL: TestLogin (0.00s)\nFAIL\nexit status 1\nFAIL\tgithub.com/x/y\t0.01s",
      "test result: FAILED. 3 passed; 1 failed; 0 ignored",
      "Tests run: 10, Failures: 1, Errors: 0, Skipped: 0",
      "5 examples, 2 failures",
      "# pass 4\n# fail 1",
      "Failed!  - Failed:     1, Passed:    10, Skipped:     0, Total:    11",
    ]) assert.equal(test(1, out), "tests_failed", out);
  });

  it("a command that could not run is the environment's, even though it exited non-zero", () => {
    for (const out of [
      "sh: 1: pytest: not found",
      "ModuleNotFoundError: No module named 'psycopg2'",
      "npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree",
      "error: linker `cc` not found",
      "Error: Cannot find module 'left-pad'",
      "psycopg2.OperationalError: connection to server at \"127.0.0.1\", port 5432 failed: Connection refused",
      "E: Unable to locate package libfoo-dev",
    ]) {
      assert.equal(test(1, out), "environment", out);
      assert.equal(looksLikeEnvironment(out), true, out);
    }
  });

  it("an install or build that exits non-zero is the environment's; zero is a pass", () => {
    assert.equal(classifyStep({ step: "install", exit_code: 1, timed_out: false, output: "anything" }), "environment");
    assert.equal(classifyStep({ step: "build", exit_code: 0, timed_out: false, output: "" }), "pass");
  });

  it("a test command that found no tests is not a pass of tests and not a failure", () => {
    assert.equal(test(0, "collected 0 items\n\n============ no tests ran in 0.01s ============"), "no_tests");
    assert.equal(test(0, "Ran 0 tests in 0.000s\n\nOK"), "no_tests");
    assert.equal(test(0, "ok 4 passed"), "pass");
    assert.equal(test(5, "pytest exited 5: collected 0 items"), "no_tests");
  });

  it("a timeout is its own class; a report that counted tests settles it", () => {
    assert.equal(classifyStep({ step: "test", exit_code: null, timed_out: true, output: "" }), "timeout");
    assert.equal(test(1, "weird custom output", { report: { total: 8, failed: 2 } }), "tests_failed");
    assert.equal(test(0, "", { report: { total: 8, failed: 0 } }), "pass");
    // Exit non-zero, no summary, no report: nothing shows tests ran, so it is the environment's.
    assert.equal(test(2, "weird custom output"), "environment");
  });

  it("signatures are equal for the same failure and differ for another", () => {
    const a = failureSignature("npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/foo-9f3a2b1c - Not found");
    const b = failureSignature("npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/foo-1a2b3c4d - Not found");
    assert.equal(a, b);
    assert.notEqual(a, failureSignature("ModuleNotFoundError: No module named 'x'"));
    assert.equal(failureSignature(""), null);
    const maven = (goal: string) => `[ERROR] BUILD FAILURE\n[ERROR] Failed to execute goal ${goal} on project app: boom -> [Help 1]\n[ERROR] \n[ERROR] To see the full stack trace of the errors, re-run Maven with the -e switch.\n[ERROR] Re-run Maven using the -X switch to enable full debug logging.\n[ERROR] \n[ERROR] For more information about the errors and possible solutions, please read the following articles:\n[ERROR] [Help 1] http://cwiki.apache.org/confluence/display/MAVEN/MojoExecutionException\n[ERROR] \n[ERROR] After correcting the problems, you can resume the build with the command\n[ERROR]   mvn <args> -rf :app\n`;
    assert.match(failureSignature(maven("org.apache.maven.plugins:maven-compiler-plugin:3.11.0:compile (default-compile)"))!, /^\[ERROR\] Failed to execute goal org\.apache\.maven\.plugins:maven-compiler-plugin/, "a Maven failure is named by its goal, not by the advice that closes every Maven failure");
    assert.notEqual(failureSignature(maven("a:b:1:compile")), failureSignature(maven("a:b:1:test")), "two Maven failures that differ are not the same failure");
  });

  it("a Ruby failure is named by its message, with the gem, not by the backtrace under it or the file it came from", () => {
    const bundler = [
      "/System/Library/Frameworks/Ruby.framework/Versions/2.6/usr/lib/ruby/2.6.0/bundler/resolver.rb:287:in `block in verify_gemfile_dependencies_are_found!': Could not find gem 'colorize-nonexistent (~> 0.8)' in any of the gem sources listed in your Gemfile. (Bundler::GemNotFound)",
      "\tfrom /System/Library/Frameworks/Ruby.framework/Versions/2.6/usr/lib/ruby/2.6.0/bundler/resolver.rb:255:in `each'",
      "\tfrom /System/Library/Frameworks/Ruby.framework/Versions/2.6/usr/lib/ruby/2.6.0/rubygems/core_ext/kernel_require.rb:54:in `require'",
      "\tfrom -e:1:in `<main>'",
    ].join("\n");
    assert.match(failureSignature(bundler)!, /^Could not find gem 'colorize-nonexistent \(~> N\)' in any of the gem sources/);
    const load = "/usr/lib/ruby/2.6.0/rubygems/core_ext/kernel_require.rb:54:in `require': cannot load such file -- colorize (LoadError)\n\tfrom -e:1:in `<main>'";
    assert.match(failureSignature(load)!, /cannot load such file -- colorize \(LoadError\)/);
    assert.notEqual(failureSignature(bundler), failureSignature(bundler.replace("colorize-nonexistent", "other-gem")));
  });

  it("a Java or Node stack frame is not the reason a step failed", () => {
    assert.match(failureSignature("Error: boom happened\n    at Object.<anonymous> (/work/a.js:1:7)\n    at Module._compile (node:internal/modules/cjs/loader:1:1)")!, /^Error: boom happened/);
  });

  it("recognizes a dependency that wants a credential only a person has", () => {
    assert.equal(needsCredential("npm ERR! code E401\nnpm ERR! Unable to authenticate"), true);
    assert.equal(needsCredential("fatal: could not read Username for 'https://github.com'"), true);
    assert.equal(needsCredential("ModuleNotFoundError: No module named 'x'"), false);
  });
});

describe("a program the sandbox lacks is the environment's fault, though tests ran (found by a consumer project in a container)", () => {
  it("is not a red base: tests ran and failed, and a program they call was not found", () => {
    const out = "scripts/check.sh: line 4: jq: command not found\n Tests  3 failed | 40 passed (43)";
    assert.equal(classifyStep({ step: "test", exit_code: 1, timed_out: false, output: out }), "environment");
    assert.equal(classifyStep({ step: "test", exit_code: 1, timed_out: false, output: "Tests  3 failed | 40 passed (43)" }), "tests_failed");
    assert.equal(classifyStep({ step: "test", exit_code: 1, timed_out: false, output: out, report: { total: 43, failed: 3 } }), "environment");
  });

  it("names the programs, and the package that provides each, and leaves the ones it does not know", () => {
    assert.deepEqual(missingPrograms("sh: 1: jq: not found\nError: spawn rsync ENOENT\nenv: yq: No such file or directory\nfile: not found"), ["jq", "rsync", "yq"]);
    assert.deepEqual(packagesFor(["jq", "rsync", "gcc", "g++", "yq"]), { packages: ["jq", "rsync", "build-essential"], unknown: ["yq"] });
    assert.deepEqual(missingPrograms("Module not found: Can't resolve 'x'\nnpm ERR! 404 Not Found"), []);
    assert.deepEqual(packagesFor(missingPrograms("/usr/bin/python3: No module named pip")).packages, ["python3-pip"], "a Debian python has no pip");
  });
});

describe("a Python package that is not installed is the environment's too, whether or not the console said so (found by a consumer project)", () => {
  it("takes a module a traceback could not import, and what the output itself says to pip install", () => {
    assert.deepEqual(missingPythonPackages("ModuleNotFoundError: No module named 'yaml'\nNo module named \"PIL.Image\""), ["pyyaml", "pillow"]);
    assert.deepEqual(missingPythonPackages("ERROR: PyYAML is not installed. Install it (python3 -m pip install pyyaml) rather than reaching for a grep window"), ["pyyaml"]);
    assert.deepEqual(missingPythonPackages("run pip install -r requirements.txt first; No module named 'myapp'; pip install ./local"), [], "a requirements file, a local module and a path are not package names");
  });

  it("makes a failing test run the environment's", () => {
    assert.equal(classifyStep({ step: "test", exit_code: 1, timed_out: false, output: "ERROR: PyYAML is not installed (python3 -m pip install pyyaml)\nTests  5 failed | 40 passed (45)" }), "environment");
  });
});
