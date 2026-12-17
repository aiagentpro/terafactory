import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { keepRunnerOutput } from "./keep-runner-output.ts";

function fakeStream() {
  const real: unknown[] = [];
  const stream = { write: ((chunk: unknown) => (real.push(chunk), true)) as (chunk: unknown, ...rest: unknown[]) => boolean };
  return { stream, real };
}

describe("a test that captures stdout", () => {
  it("sees the text the command prints, and not the runner's binary messages, which still reach the stream", () => {
    const { stream, real } = fakeStream();
    keepRunnerOutput(stream);
    const captured: unknown[] = [];
    stream.write = (chunk: unknown) => (captured.push(chunk), true);
    stream.write("printed by the command\n");
    const binary = Buffer.from([0xff, 0x00, 0x7d]);
    stream.write(binary);
    assert.deepEqual(captured, ["printed by the command\n"]);
    assert.deepEqual(real, [binary]);
  });

  it("goes back to the real stream when the test restores it", () => {
    const { stream, real } = fakeStream();
    keepRunnerOutput(stream);
    const before = stream.write;
    stream.write = () => true;
    stream.write = before;
    stream.write("after\n");
    assert.deepEqual(real, ["after\n"]);
  });
});
