import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import {
  buildConflictMatrix,
  type StoryFileTouches,
} from "../../cli/src/branching/file-touch-matrix.ts";

describe("buildConflictMatrix", () => {
  it("returns empty when no overlap exists", () => {
    const stories: StoryFileTouches[] = [
      { storyKey: "A", files: ["src/x.ts"] },
      { storyKey: "B", files: ["src/y.ts"] },
    ];
    assert.deepEqual([...buildConflictMatrix(stories)], []);
  });

  it("flags shared files as a conflict, lexicographic key order", () => {
    const stories: StoryFileTouches[] = [
      { storyKey: "B", files: ["src/x.ts", "src/z.ts"] },
      { storyKey: "A", files: ["src/x.ts"] },
    ];
    const result = buildConflictMatrix(stories);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.a, "A");
    assert.equal(result[0]!.b, "B");
    assert.deepEqual([...result[0]!.sharedFiles], ["src/x.ts"]);
  });

  it("handles multiple stories, multiple files", () => {
    const stories: StoryFileTouches[] = [
      { storyKey: "A", files: ["a.ts", "shared.ts"] },
      { storyKey: "B", files: ["b.ts", "shared.ts"] },
      { storyKey: "C", files: ["c.ts", "shared.ts", "a.ts"] },
    ];
    const conflicts = buildConflictMatrix(stories);
    assert.equal(conflicts.length, 3);
    // (A,B), (A,C), (B,C)
    const keys = conflicts.map((c) => `${c.a}-${c.b}`).sort();
    assert.deepEqual(keys, ["A-B", "A-C", "B-C"]);
  });
});
