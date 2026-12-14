// A check or test that failed because the machine's toolchain is not the
// version the project pins says nothing about the change (ADR-095): the
// first line in its output that says so, as each ecosystem words it.

const TOOLCHAIN_MISMATCH: readonly RegExp[] = [
  /^go: [^\n]*requires go >= ?\S+[^\n]*$/m, // go.mod newer than the go here
  /^[^\n]*The engine "node" is incompatible with this module[^\n]*$/m, // yarn
  /^[^\n]*ERR_PNPM_UNSUPPORTED_ENGINE[^\n]*$/m,
  /^npm (?:ERR!|error) code EBADENGINE[^\n]*$/m, // engine-strict npm
  /^[^\n]*requires a different Python: [^\n]*$/m, // pip
  /^[^\n]*The currently activated Python version \S+ is not supported by the project[^\n]*$/m, // poetry
  /^[^\n]*(?:cannot be built because it requires rustc|is not supported by the following packages?)[^\n]*$/m, // cargo
  /^[^\n]*(?:UnsupportedClassVersionError|invalid target release: \S+|release version \S+ not supported)[^\n]*$/m, // java
  /^[^\n]*The current \.NET SDK does not support targeting[^\n]*$/m,
];

/** The line saying the toolchain here is not the version the project needs, or null. */
export function toolchainMismatch(output: string): string | null {
  for (const p of TOOLCHAIN_MISMATCH) {
    const m = p.exec(output);
    if (m) return m[0].trim();
  }
  return null;
}
