import { describe, it, expect } from "vitest";
import type { HarnessItem, HarnessState } from "../src/types.js";
import { buildCorpus, NOT_DUP_FLOOR, parseDedupeDelete } from "../src/corpus.js";

function item(
  over: Partial<HarnessItem> & Pick<HarnessItem, "id" | "kind" | "content">,
): HarnessItem {
  const now = 10_000;
  return {
    evidence: "e",
    importance: 0.5,
    active: true,
    ownerModel: "",
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

const stateEntry = (items: HarnessItem[]) => ({
  type: "custom",
  customType: "harness-state",
  data: { state: { items } satisfies HarnessState, version: items.length },
});

const refineEntry = (appliedDeltas: unknown[], proposer = "dedupe") => ({
  type: "custom",
  customType: "harness-refinement",
  // Production shape (0.11.0+): count + full delta list incl. delete reasons.
  data: { proposer, applied: appliedDeltas.length, appliedDeltas, source: "manual" },
});

/** Pre-0.11.0 legacy shape: `applied` is a bare count, no delta details. */
const legacyRefineEntry = (applied: number, proposer = "dedupe") => ({
  type: "custom",
  customType: "harness-refinement",
  data: { proposer, applied, source: "manual" },
});

describe("parseDedupeDelete", () => {
  it("parses merge and delete-only reasons", () => {
    expect(parseDedupeDelete("merged into h_k (overlap 0.71)")).toEqual({
      keeperId: "h_k",
      overlap: 0.71,
    });
    expect(parseDedupeDelete("near-duplicate of h_ab12_cd (overlap 1.00)")).toEqual({
      keeperId: "h_ab12_cd",
      overlap: 1,
    });
  });

  it("rejects foreign reasons", () => {
    expect(parseDedupeDelete("stale after import")).toBeUndefined();
    expect(parseDedupeDelete("merged into h_k (overlap 2.5)")).toBeUndefined();
  });
});

describe("buildCorpus — lifecycle", () => {
  it("the branch's FIRST snapshot diffs against an implicit empty baseline (review finding #1)", () => {
    const a = item({
      id: "h_a",
      kind: "memory",
      content: "born in the first snapshot",
      importance: 0.5,
    });
    const { lifecycle } = buildCorpus([stateEntry([a])]);
    // A fresh session persists no empty harness-state entry, so the first
    // create batch IS the first snapshot — its created events were silently
    // dropped from lifecycle.jsonl until the status.ts fix (review #27) was
    // ported here.
    expect(lifecycle.map((r) => r.event)).toEqual(["created"]);
  });

  it("classifies created/kept/cited/dropped/pruned from snapshot diffs", () => {
    const a = (imp: number) =>
      item({ id: "h_a", kind: "prompt", content: "note a", importance: imp });
    const b = (imp: number) =>
      item({ id: "h_b", kind: "memory", content: "fact b", importance: imp });
    const entries = [
      stateEntry([a(0.5)]), // baseline
      stateEntry([a(0.5), b(0.4)]), // created b
      stateEntry([a(0.6), b(0.4)]), // kept a (+0.1)
      stateEntry([a(0.63), b(0.4)]), // cited a (+0.03)
      stateEntry([a(0.53), b(0.25)]), // dropped a (−0.1); b's −0.15 is an explicit set → unclassified
      stateEntry([a(0.53)]), // b removed below the floor → pruned
    ];
    const { lifecycle, pairs } = buildCorpus(entries);
    expect(pairs).toHaveLength(0);
    const events = lifecycle.map((r) => `${r.event}:${r.item_kind}`);
    // The first snapshot's own created event leads (implicit empty baseline).
    expect(events).toEqual([
      "created:prompt",
      "created:memory",
      "kept:prompt",
      "cited:prompt",
      "dropped:prompt",
      "pruned:memory",
    ]);
    // hashes, not contents, in lifecycle records
    expect(lifecycle[0]!.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(lifecycle[3]!.importance).toBeCloseTo(0.63);
  });

  it("removal above the floor is 'deleted', not 'pruned'", () => {
    const x = (imp: number) => item({ id: "h_x", kind: "skill", content: "s", importance: imp });
    const { lifecycle } = buildCorpus([stateEntry([x(0.8)]), stateEntry([])]);
    expect(lifecycle.map((r) => r.event)).toEqual(["created", "deleted"]);
  });
});

describe("buildCorpus — review fixes (PR #14)", () => {
  it("legacy count-only audit entries do not crash and skip dup reconstruction", () => {
    const k = item({ id: "h_k", kind: "memory", content: "a b c d e f", importance: 0.9 });
    const o = item({ id: "h_o", kind: "memory", content: "a b c d g h", importance: 0.5 });
    // Pre-0.11.0 shape: `applied` is a bare number — must not reach .filter.
    const { pairs, lifecycle } = buildCorpus([stateEntry([k, o]), legacyRefineEntry(1)]);
    expect(pairs).toHaveLength(1); // no dup (reasons unavailable), candidates still emit
    expect(pairs[0]).toMatchObject({ label: "not_dup", needs_review: true, similarity: 0.5 });
    // Only the first-snapshot created events — no diff noise from the audit entry.
    expect(lifecycle.map((r) => r.event)).toEqual(["created", "created"]);
  });

  it("a no-merge run writes no snapshot: candidates come from the current state", () => {
    const x = item({ id: "h_x", kind: "skill", content: "p q r s t u", importance: 0.9 });
    const y = item({ id: "h_y", kind: "skill", content: "p q r s v w", importance: 0.4 });
    // ONE snapshot, then the audit entry — at(-2) does not exist.
    const { pairs } = buildCorpus([stateEntry([x, y]), refineEntry([])]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ label: "not_dup", similarity: 0.5, needs_review: true });
  });

  it("classifies citations with the CONFIGURED bump; keep/drop win collisions", () => {
    const a = (imp: number) => item({ id: "h_a", kind: "prompt", content: "n", importance: imp });
    const run = (from: number, to: number, citeBump?: number) =>
      buildCorpus(
        [stateEntry([a(from)]), stateEntry([a(to)])],
        citeBump !== undefined ? { citeBump } : {},
      );
    expect(run(0.5, 0.55, 0.05).lifecycle.map((r) => r.event)).toEqual(["created", "cited"]); // configured bump
    expect(run(0.5, 0.6, 0.1).lifecycle.map((r) => r.event)).toEqual(["created", "kept"]); // collision: keep wins
    expect(run(0.5, 0.53).lifecycle.map((r) => r.event)).toEqual(["created", "cited"]); // default 0.03
    expect(run(0.5, 0.58, 0.03).lifecycle.map((r) => r.event)).toEqual(["created"]); // unclassified explicit set
  });

  it("reconstructs dup pairs from the enriched audit entry (appliedDeltas with reasons)", () => {
    const k = item({
      id: "h_k",
      kind: "prompt",
      content: "same fact text",
      importance: 0.9,
      evidence: "e1",
    });
    const d = item({
      id: "h_d",
      kind: "prompt",
      content: "same fact text",
      importance: 0.4,
      evidence: "e2",
    });
    const merged = { ...k, evidence: "e1\ne2" };
    const { pairs } = buildCorpus([
      stateEntry([k, d]),
      stateEntry([merged]),
      refineEntry([{ op: "delete", id: "h_d", reason: "merged into h_k (overlap 1.00)" }]),
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ label: "dup", similarity: 1, a: k.content, b: d.content });
  });
});

describe("buildCorpus — dedupe pairs", () => {
  const keeper = item({
    id: "h_k",
    kind: "prompt",
    content: "always use the foo pattern",
    importance: 0.9,
    evidence: "e1",
  });
  const dup = item({
    id: "h_d",
    kind: "prompt",
    content: "use the foo pattern always",
    importance: 0.4,
    evidence: "e2",
  });
  const mergedKeeper = { ...keeper, evidence: "e1\ne2" };

  it("emits a dup pair from a merged dedupe run (pre snapshot supplies dup content)", () => {
    const entries = [
      stateEntry([keeper, dup]),
      stateEntry([mergedKeeper]),
      refineEntry([{ op: "delete", id: "h_d", reason: "merged into h_k (overlap 0.90)" }]),
    ];
    const { pairs, lifecycle } = buildCorpus(entries);
    expect(pairs).toHaveLength(1);
    const p = pairs[0]!;
    expect(p).toMatchObject({
      v: 1,
      kind: "dedupe_pair",
      label: "dup",
      similarity: 0.9,
      a: keeper.content,
      b: dup.content,
      source: "tokenOverlap",
    });
    expect(p.meta).toEqual({ kinds: ["prompt"], owners: ["", ""] });
    expect(p.needs_review).toBeUndefined();
    // the delete also shows up as a lifecycle event (honest, by design);
    // the leading created pair is the first snapshot's implicit-empty diff.
    expect(lifecycle.map((r) => r.event)).toEqual(["created", "created", "deleted"]);
  });

  it("emits not_dup candidates from a no-merge run, needs_review set, deduped across runs", () => {
    const x = item({ id: "h_x", kind: "memory", content: "a b c d e f", importance: 0.9 });
    const y = item({ id: "h_y", kind: "memory", content: "a b c d g h", importance: 0.5 }); // overlap 0.5
    const z = item({ id: "h_z", kind: "memory", content: "q r s t u v", importance: 0.3 }); // disjoint → skipped
    const noMerge = [stateEntry([x, y, z]), stateEntry([x, y, z]), refineEntry([])];
    const { pairs } = buildCorpus([...noMerge, ...noMerge]); // same run twice → one record
    expect(pairs).toHaveLength(1);
    const p = pairs[0]!;
    expect(p).toMatchObject({ label: "not_dup", needs_review: true, similarity: 0.5 });
    expect(p.a).toBe(x.content);
    expect(p.b).toBe(y.content);
    expect(p.meta).toEqual({ kinds: ["memory"], owners: [""] }); // same owner → one entry
    expect(NOT_DUP_FLOOR).toBeGreaterThan(0);
  });

  it("ignores non-dedupe refinement runs and cross-key-field pairs", () => {
    const a1 = item({ id: "h_1", kind: "prompt", content: "a b c d e f", importance: 0.9 });
    const a2 = item({ id: "h_2", kind: "memory", content: "a b c d e f", importance: 0.5 }); // different kind
    const a3 = item({
      id: "h_3",
      kind: "prompt",
      content: "a b c d g h",
      importance: 0.4,
      ownerModel: "other/model",
    });
    const { pairs } = buildCorpus([
      stateEntry([a1, a2, a3]),
      stateEntry([a1, a2, a3]),
      refineEntry([], "steering"), // steering runs are not dedupe evidence
    ]);
    expect(pairs).toHaveLength(0);
  });
});

// Issue #51: not_dup candidates follow the planner's dedupe POOL
// (audience.ts duplicateKey) instead of a strict owner equality — `shared`
// items are compared across owners, and such a record carries both owners.
describe("buildCorpus — dedupe pools (shared items, issue #51)", () => {
  const GLM = "zai/glm-5.3";
  const FLASH = "zai/glm-5.3-flash";
  const a = (): HarnessItem =>
    item({
      id: "h_a",
      kind: "memory",
      content: "a b c d e f",
      importance: 0.9,
      ownerModel: GLM,
      audience: "shared",
    });
  // overlap(a, b) = 4/8 = 0.5 → informative, below the merge threshold.
  const b = (): HarnessItem =>
    item({
      id: "h_b",
      kind: "memory",
      content: "a b c d g h",
      importance: 0.5,
      ownerModel: FLASH,
      audience: "shared",
    });

  it("a cross-owner shared pair with informative overlap becomes a not_dup candidate carrying both owners", () => {
    const { pairs } = buildCorpus([
      stateEntry([a(), b()]),
      stateEntry([a(), b()]),
      refineEntry([]),
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      label: "not_dup",
      needs_review: true,
      similarity: 0.5,
      a: "a b c d e f",
      b: "a b c d g h",
    });
    expect(pairs[0]!.meta).toEqual({ kinds: ["memory"], owners: [GLM, FLASH] });
  });

  it("follows store order for the owners of a shared pair", () => {
    const { pairs } = buildCorpus([stateEntry([b(), a()]), refineEntry([])]);
    expect(pairs[0]!.meta.owners).toEqual([FLASH, GLM]);
  });

  it("a shared item and a model-bound one never form a pair, even for the same owner", () => {
    const bound = item({
      id: "h_bound",
      kind: "memory",
      content: "a b c d g h",
      importance: 0.5,
      ownerModel: GLM,
    });
    const { pairs } = buildCorpus([stateEntry([a(), bound]), refineEntry([])]);
    expect(pairs).toHaveLength(0);
  });

  it("a merged cross-owner shared pair emits a dup record with both owners (shape unchanged)", () => {
    const keeper = { ...a(), evidence: "e1\ne2" };
    const dup = { ...b(), evidence: "e2" };
    const { pairs } = buildCorpus([
      stateEntry([a(), dup]),
      stateEntry([keeper]),
      refineEntry([{ op: "delete", id: "h_b", reason: "merged into h_a (overlap 0.50)" }]),
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      label: "dup",
      similarity: 0.5,
      meta: { kinds: ["memory"], owners: [GLM, FLASH] },
    });
    expect(pairs[0]!.needs_review).toBeUndefined();
  });
});
