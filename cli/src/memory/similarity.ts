// Lightweight similarity for memory deduplication.
//
// agents/learn.md spec calls for cosine similarity ≥ 0.92 with embeddings.
// v1 ships with Jaccard similarity over tokenized word sets — fast, pure
// logic, no embedding dependency. Threshold tuned to 0.7 (more permissive
// than 0.92 cosine to compensate for the simpler representation).
//
// v2 may swap to embeddings via an LLM provider for tighter dedupe.

const WORD_TOKENIZER = /[A-Za-z0-9]{3,}/g;

export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const m of text.toLowerCase().matchAll(WORD_TOKENIZER)) {
    tokens.add(m[0]);
  }
  return tokens;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export interface SimilarityOptions {
  /** Default 0.7 — entries with this similarity or higher are near-duplicates. */
  readonly threshold?: number;
}

export function similar(a: string, b: string, opts?: SimilarityOptions): boolean {
  const threshold = opts?.threshold ?? 0.7;
  return jaccard(tokenize(a), tokenize(b)) >= threshold;
}
