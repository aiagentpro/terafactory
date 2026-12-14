// File-touch conflict matrix builder. Pure logic.
//
// Given a set of stories with their declared file-touch sets, produce
// the pairwise conflict matrix and emit `file_touch_conflict` edges
// for the topological sort to serialize.

export interface StoryFileTouches {
  readonly storyKey: string;
  readonly files: readonly string[];
}

export interface FileTouchConflict {
  readonly a: string;
  readonly b: string;
  readonly sharedFiles: readonly string[];
}

/**
 * Build the pairwise file-touch conflict matrix for a story set.
 * A "conflict" is any non-empty intersection of touched files
 * between two stories. Caller decides whether to convert each
 * conflict to a `file_touch_conflict` edge or to a `depends_on`
 * edge.
 */
export function buildConflictMatrix(
  stories: readonly StoryFileTouches[],
): readonly FileTouchConflict[] {
  const conflicts: FileTouchConflict[] = [];
  const sets = stories.map((s) => ({ key: s.storyKey, set: new Set(s.files) }));

  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      const a = sets[i]!;
      const b = sets[j]!;
      const shared: string[] = [];
      for (const f of a.set) {
        if (b.set.has(f)) shared.push(f);
      }
      if (shared.length > 0) {
        const [first, second] = [a.key, b.key].sort();
        conflicts.push({ a: first!, b: second!, sharedFiles: shared.sort() });
      }
    }
  }
  return conflicts;
}
