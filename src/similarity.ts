// Shared text-similarity seam — the ONE token-overlap implementation behind
// both the dedupe proposer (pair detection) and the recreate detector
// (tombstones matching, tombstones.ts). Extracted from proposer.ts (0.24.0)
// so store-adjacent modules can match near-duplicate content without a
// store → proposer import cycle (proposer imports the store's mergeSupport).
// proposer.ts re-exports these for API stability; companions and tests keep
// importing from either side.

/** Default token-overlap threshold in (0,1]: pairs at/above it count as the
 *  same correction. The historical dedupe value; the recreate detector
 *  shares it so "same item" means the same thing everywhere a correction is
 *  compared against stored text. */
export const DEDUPE_THRESHOLD = 0.6;

/** Tokenize for overlap comparison: lowercase alnum tokens. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** The token SET of `text`: what the overlap compares. Build it once per
 *  text when that text takes part in many comparisons (memoizedTokenOverlap). */
export function tokenSet(text: string): ReadonlySet<string> {
  return new Set(tokenize(text));
}

/** Jaccard overlap in [0,1] of two token sets: tokenOverlap's score, without
 *  tokenizing again. 0 if either side has no tokens. */
export function tokenOverlapSets(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Jaccard token overlap in [0,1]. 0 if either side has no tokens. */
export function tokenOverlap(a: string, b: string): number {
  return tokenOverlapSets(tokenSet(a), tokenSet(b));
}

/** A token-overlap comparator that tokenizes each DISTINCT text once and
 *  reuses its set for every later comparison. Same scores as tokenOverlap.
 *
 *  Why: the dedupe planner and the calibration corpus compare every pair of a
 *  pool (quadratic in the items), and tokenizing both sides per pair made
 *  that quadratic in the tokenization as well. `/harness status` runs the
 *  planner for its `group-duplicates` hint (issue #51, part 2), so a large
 *  grouped store would have paid seconds inside a manual command. With each
 *  content tokenized once the pass is linear in tokenizations.
 *
 *  The cache lives in the returned closure: one planner or corpus pass builds
 *  one comparator, so a cache never outlives the state it was built for. */
export function memoizedTokenOverlap(): (a: string, b: string) => number {
  const cache = new Map<string, ReadonlySet<string>>();
  const setOf = (text: string): ReadonlySet<string> => {
    let set = cache.get(text);
    if (set === undefined) {
      set = tokenSet(text);
      cache.set(text, set);
    }
    return set;
  };
  return (a, b) => tokenOverlapSets(setOf(a), setOf(b));
}
