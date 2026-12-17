// Many tests capture what a command prints by swapping `process.stdout.write`. The test runner sends its own
// results to its parent over that same stream, as binary chunks, so a swap that lands while one is in flight
// swallows it or reads it as text: "Unable to deserialize cloned data" and a JSON.parse of garbage, now and then.
// Loaded for every test file (`--import`): a replacement sees only text, and binary chunks reach the real stream.

type Write = (chunk: unknown, ...rest: unknown[]) => boolean;

export function keepRunnerOutput(stream: { write: Write }): void {
  const real = stream.write.bind(stream) as Write;
  let current: Write = real;
  Object.defineProperty(stream, "write", {
    configurable: true,
    get: () => current,
    set: (replacement: Write) => {
      current = replacement === real ? real : (chunk, ...rest) => (typeof chunk === "string" ? replacement(chunk, ...rest) : real(chunk, ...rest));
    },
  });
}

keepRunnerOutput(process.stdout as unknown as { write: Write });
