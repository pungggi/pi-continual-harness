import { describe, it, expect } from "vitest";
import type { HarnessItem, HarnessState } from "../src/types.js";
import type { HarnessConfig } from "../src/config.js";
import type { ClassifyFn } from "../src/classify.js";
import {
  DEDUPE_THRESHOLD,
  DEFAULT_DEDUPE,
  EVIDENCE_MERGE_CAP,
  buildSteeringPrompt,
  dedupeProposer,
  getProposer,
  listProposers,
  planDedupe,
  registerProposer,
  steeringProposer,
  tokenOverlap,
  tokenize,
  type SimilarityResult,
  type SteeringPromptOptions,
} from "../src/proposer.js";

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

const state = (items: HarnessItem[]): HarnessState => ({ items });

describe("tokenize + tokenOverlap", () => {
  it("is punctuation- and case-insensitive", () => {
    expect(tokenize("Hello, World!")).toEqual(["hello", "world"]);
    expect(tokenOverlap("Hello, World!", "hello world")).toBe(1);
  });

  it("is 1.0 for identical text, 0 for disjoint", () => {
    expect(tokenOverlap("the cat sat", "the cat sat")).toBe(1);
    expect(tokenOverlap("alpha beta", "gamma delta")).toBe(0);
  });

  it("returns the Jaccard index for partial overlap", () => {
    // {the,cat,sat} ∩ {the,cat,ran} = 2 ; union = 4 → 0.5
    expect(tokenOverlap("the cat sat", "the cat ran")).toBeCloseTo(0.5);
  });

  it("is 0 when either side has no tokens", () => {
    expect(tokenOverlap("", "something")).toBe(0);
  });
});

describe("planDedupe (merge-capable planner)", () => {
  const mergeOn = { threshold: 0.6, merge: true };
  const mergeOff = { threshold: 0.6, merge: false };

  it("merges a near-duplicate into the keeper: update(evidence union) + delete, updates first", () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      evidence: "seen in turn 3",
    });
    const dup = item({
      id: "h_dup",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      evidence: "seen in turn 9",
    });
    const deltas = planDedupe(state([dup, keep]), mergeOn);
    expect(deltas).toHaveLength(2);
    // The update touches EVIDENCE ONLY — content is never prose-merged (ACE).
    expect(deltas[0]!.delta).toEqual({
      op: "update",
      id: "h_keep",
      evidence: "seen in turn 3\nseen in turn 9",
    });
    expect(deltas[1]!.delta).toEqual({
      op: "delete",
      id: "h_dup",
      reason: expect.stringMatching(/merged into h_keep \(overlap 1\.00\)/),
    });
    expect(deltas[1]!.rationale).toContain("h_keep");
  });

  it("one keeper absorbing two duplicates → ONE update with the 3-way union + two deletes", () => {
    const a = item({
      id: "h_a",
      kind: "prompt",
      content: "use the foo pattern here",
      importance: 0.9,
      evidence: "ea",
    });
    const b = item({
      id: "h_b",
      kind: "prompt",
      content: "use the foo pattern here now",
      importance: 0.6,
      evidence: "eb",
    });
    const c = item({
      id: "h_c",
      kind: "prompt",
      content: "use the foo pattern here again",
      importance: 0.5,
      evidence: "ec",
    });
    const deltas = planDedupe(state([c, b, a]), mergeOn);
    expect(deltas).toHaveLength(3);
    // ONE update carrying the FINAL union (applyOne replaces evidence
    // wholesale — per-duplicate updates would clobber each other).
    expect(deltas[0]!.delta).toEqual({ op: "update", id: "h_a", evidence: "ea\neb\nec" });
    expect(deltas.slice(1).map((d) => d.delta)).toEqual([
      { op: "delete", id: "h_b", reason: expect.stringMatching(/merged into h_a/) },
      { op: "delete", id: "h_c", reason: expect.stringMatching(/merged into h_a/) },
    ]);
  });

  it("skips the update when the union equals the keeper's evidence (identical evidence)", () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      evidence: "same",
    });
    const dup = item({
      id: "h_dup",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      evidence: "same",
    });
    const deltas = planDedupe(state([dup, keep]), mergeOn);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.delta.op).toBe("delete");
  });

  it("unions evidence line-wise, dropping empty and exact-duplicate lines (keeper first)", () => {
    const keep = item({
      id: "h_k",
      kind: "memory",
      content: "alpha beta gamma",
      importance: 0.9,
      evidence: "l1\n\nl2",
    });
    const dup = item({
      id: "h_d",
      kind: "memory",
      content: "gamma beta alpha",
      importance: 0.4,
      evidence: "l2\nl3\n",
    });
    const deltas = planDedupe(state([dup, keep]), mergeOn);
    expect((deltas[0]!.delta as { evidence: string }).evidence).toBe("l1\nl2\nl3");
  });

  it("caps merged evidence at EVIDENCE_MERGE_CAP with a truncation marker", () => {
    const keep = item({
      id: "h_k",
      kind: "memory",
      content: "alpha beta gamma",
      importance: 0.9,
      evidence: "x".repeat(1500),
    });
    const dup = item({
      id: "h_d",
      kind: "memory",
      content: "alpha beta gamma delta",
      importance: 0.4,
      evidence: "y".repeat(1500),
    });
    const deltas = planDedupe(state([dup, keep]), mergeOn);
    const evidence = (deltas[0]!.delta as { evidence: string }).evidence;
    expect(evidence.endsWith("[…merged evidence truncated…]")).toBe(true);
    expect(evidence.length).toBeLessThanOrEqual(
      EVIDENCE_MERGE_CAP + "\n[…merged evidence truncated…]".length,
    );
  });

  it("respects the threshold: a 0.56-overlap pair merges at 0.5, not at 0.6", () => {
    // {a..g} vs {a..e,h,i}: intersection 5, union 9 → 0.556
    const keep = item({ id: "h_k", kind: "memory", content: "a b c d e f g", importance: 0.9 });
    const dup = item({ id: "h_d", kind: "memory", content: "a b c d e h i", importance: 0.4 });
    expect(planDedupe(state([dup, keep]), { threshold: 0.6, merge: true })).toHaveLength(0);
    expect(planDedupe(state([dup, keep]), { threshold: 0.5, merge: true }).length).toBeGreaterThan(
      0,
    );
  });

  it("threshold 1.0 merges only identical token sets", () => {
    const keep = item({ id: "h_k", kind: "memory", content: "hello world", importance: 0.9 });
    const reorder = item({ id: "h_r", kind: "memory", content: "world hello", importance: 0.4 });
    const extra = item({ id: "h_x", kind: "memory", content: "hello world foo", importance: 0.3 });
    const deltas = planDedupe(state([extra, reorder, keep]), { threshold: 1, merge: false });
    expect(deltas.map((d) => (d.delta as { id: string }).id)).toEqual(["h_r"]);
  });

  it("does not merge across durable layers (global vs project)", () => {
    const g = item({
      id: "h_g",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
    });
    const p = item({
      id: "h_p",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      scope: "project",
      project: "proj",
    });
    expect(planDedupe(state([p, g]), mergeOn)).toHaveLength(0);
  });

  it("does not merge project items with different slugs; same slug merges", () => {
    const a = item({
      id: "h_a",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      scope: "project",
      project: "one",
    });
    const b = item({
      id: "h_b",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      scope: "project",
      project: "two",
    });
    const c = item({
      id: "h_c",
      kind: "prompt",
      content: "use foo pattern always the",
      importance: 0.3,
      scope: "project",
      project: "one",
    });
    expect(planDedupe(state([b, a]), mergeOn)).toHaveLength(0);
    expect(planDedupe(state([c, a]), mergeOn).length).toBeGreaterThan(0);
  });

  it("merge:false is delete-only with the legacy reason and rationale", () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      evidence: "t1",
    });
    const dup = item({
      id: "h_dup",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      evidence: "t2",
    });
    const deltas = planDedupe(state([dup, keep]), mergeOff);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.delta).toEqual({
      op: "delete",
      id: "h_dup",
      reason: expect.stringMatching(/near-duplicate of h_keep \(overlap 1\.00\)/),
    });
    expect(deltas[0]!.rationale).toContain("kept higher-importance h_keep");
  });

  it("defaults to DEFAULT_DEDUPE (merge on, shipped threshold) when opts are omitted", () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      evidence: "t1",
    });
    const dup = item({
      id: "h_dup",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      evidence: "t2",
    });
    expect(planDedupe(state([dup, keep]))).toEqual(planDedupe(state([dup, keep]), DEFAULT_DEDUPE));
  });

  it("accepts an injected similarity function (the semantic seam)", () => {
    const exact = (a: string, b: string): number => (a === b ? 1 : 0);
    const keep = item({ id: "h_k", kind: "memory", content: "run tests", importance: 0.9 });
    const same = item({ id: "h_s", kind: "memory", content: "run tests", importance: 0.4 });
    const similar = item({
      id: "h_i",
      kind: "memory",
      content: "execute the tests",
      importance: 0.3,
    });
    const deltas = planDedupe(state([similar, same, keep]), {
      threshold: 0.99,
      merge: false,
      similarity: exact,
    });
    expect(deltas.map((d) => (d.delta as { id: string }).id)).toEqual(["h_s"]);
  });
});

describe("dedupeProposer (wrapper)", () => {
  it("default (no config): merges — identical evidence degenerates to a single delete", async () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
    });
    const dup = item({
      id: "h_dup",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
    });
    const r = await dedupeProposer.propose({
      evidence: "",
      state: state([dup, keep]),
      lookback: 10,
    });
    expect(r.deltas).toHaveLength(1);
    const d = r.deltas![0]!;
    expect(d.delta).toEqual({
      op: "delete",
      id: "h_dup",
      reason: expect.stringMatching(/merged into h_keep/),
    });
    expect(d.rationale).toContain("h_keep");
  });

  it("threads config.dedupe through (merge:false → legacy delete-only)", async () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      evidence: "t1",
    });
    const dup = item({
      id: "h_dup",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      evidence: "t2",
    });
    const r = await dedupeProposer.propose({
      evidence: "",
      state: state([dup, keep]),
      lookback: 10,
      config: { dedupe: { threshold: 0.6, merge: false } },
    });
    expect(r.deltas).toHaveLength(1);
    expect((r.deltas![0]!.delta as { reason?: string }).reason).toMatch(/near-duplicate of h_keep/);
  });

  it("threads config.dedupe.threshold through", async () => {
    // 0.556-overlap pair: below the default, above 0.5
    const keep = item({ id: "h_k", kind: "memory", content: "a b c d e f g", importance: 0.9 });
    const dup = item({ id: "h_d", kind: "memory", content: "a b c d e h i", importance: 0.4 });
    const base = { evidence: "", state: state([dup, keep]), lookback: 10 } as const;
    const strict = await dedupeProposer.propose({
      ...base,
      config: { dedupe: { threshold: 0.6, merge: false } },
    });
    const loose = await dedupeProposer.propose({
      ...base,
      config: { dedupe: { threshold: 0.5, merge: false } },
    });
    expect(strict.deltas ?? []).toHaveLength(0);
    expect(loose.deltas ?? []).toHaveLength(1);
  });

  it("proposes nothing for distinct items", async () => {
    const a = item({
      id: "h_a",
      kind: "memory",
      content: "the api key lives in env",
      importance: 0.6,
    });
    const b = item({
      id: "h_b",
      kind: "memory",
      content: "deploy via the release workflow",
      importance: 0.5,
    });
    const r = await dedupeProposer.propose({ evidence: "", state: state([a, b]), lookback: 10 });
    expect(r.deltas ?? []).toHaveLength(0);
  });

  it("ignores near-duplicates of a different kind", async () => {
    const a = item({
      id: "h_a",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
    });
    const b = item({
      id: "h_b",
      kind: "memory",
      content: "always use the foo pattern",
      importance: 0.4,
    });
    const r = await dedupeProposer.propose({ evidence: "", state: state([a, b]), lookback: 10 });
    expect(r.deltas ?? []).toHaveLength(0);
  });

  it("does not dedupe near-duplicates bound to different owner models", async () => {
    // Same kind, near-identical text, but different ownerModel and no
    // `shared` audience → different dedupe POOLS: each model keeps its own
    // copy. (Shared items pool across owners — see the pool tests below.)
    const a = item({
      id: "h_a",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      ownerModel: "anthropic/sonnet",
    });
    const b = item({
      id: "h_b",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      ownerModel: "google/gemini",
    });
    const r = await dedupeProposer.propose({ evidence: "", state: state([a, b]), lookback: 10 });
    expect(r.deltas ?? []).toHaveLength(0);
  });

  it("ignores inactive items entirely", async () => {
    const keep = item({
      id: "h_keep",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
    });
    const inactive = item({
      id: "h_off",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      active: false,
    });
    const r = await dedupeProposer.propose({
      evidence: "",
      state: state([keep, inactive]),
      lookback: 10,
    });
    expect(r.deltas ?? []).toHaveLength(0);
  });

  it("is contradiction-free for a duplicate chain", async () => {
    // a≈b≈c but all compared against keepers only; a keeps, b & c both drop.
    const a = item({
      id: "h_a",
      kind: "prompt",
      content: "use the foo pattern here",
      importance: 0.9,
    });
    const b = item({
      id: "h_b",
      kind: "prompt",
      content: "use the foo pattern here now",
      importance: 0.6,
    });
    const c = item({
      id: "h_c",
      kind: "prompt",
      content: "use the foo pattern here again",
      importance: 0.5,
    });
    const r = await dedupeProposer.propose({ evidence: "", state: state([c, b, a]), lookback: 10 });
    const dropped = (r.deltas ?? [])
      .map((d) => d.delta)
      .filter((d) => d.op === "delete")
      .map((d) => (d as { id: string }).id)
      .sort();
    expect(dropped).toEqual(["h_b", "h_c"]);
  });
});

describe("steeringProposer", () => {
  it("returns a steering message (no deltas)", async () => {
    const r = await steeringProposer.propose({
      evidence: "some evidence",
      state: { items: [] },
      lookback: 25,
    });
    expect(r.deltas).toBeUndefined();
    expect(r.steeringMessage).toContain("/refine");
    expect(r.steeringMessage).toContain("some evidence");
  });

  it("scopes every proposal invariant→global vs domain→project (Harness² §2.2)", async () => {
    const r = await steeringProposer.propose({ evidence: "e", state: { items: [] }, lookback: 25 });
    const msg = r.steeringMessage!;
    expect(msg).toContain("INVARIANT");
    expect(msg).toContain('scope "global"');
    expect(msg).toContain("DOMAIN-SPECIFIC");
    expect(msg).toContain('scope "project"');
  });

  // 0.26 (issue #51): ONE audience rule for creates, after the scope block.
  it("carries exactly one audience rule for creates: shared for every model, else leave it out", async () => {
    const r = await steeringProposer.propose({ evidence: "e", state: { items: [] }, lookback: 25 });
    const lines = r.steeringMessage!.split("\n");
    const audience = lines.filter((l) => l.startsWith("Audience:"));
    expect(audience).toHaveLength(1);
    expect(audience[0]).toContain('set "audience": "shared"');
    expect(audience[0]).toContain("holds for every model");
    expect(audience[0]).toContain("Leave it out");
    // Placed right after the scope block, before the constraints.
    const scopeEnd = lines.indexOf(
      "A trajectory may justify either, both, or neither — never force a domain fact into a global note.",
    );
    expect(lines.indexOf(audience[0]!)).toBe(scopeEnd + 2);
    expect(lines.filter((l) => l.includes('"audience"'))).toHaveLength(1);
  });

  // Review M2 (issue #51): with `crossModel.enabled: false` the tool boundary
  // strips `audience`, so the prompt must not ask for it. The default keeps
  // the line, so existing callers and the pinned prompt are unchanged.
  it("drops the audience rule when crossModel is off (opts, or the config the steering proposer reads)", async () => {
    const withRule = await steeringProposer.propose({
      evidence: "e",
      state: { items: [] },
      lookback: 25,
    });
    const off = await steeringProposer.propose({
      evidence: "e",
      state: { items: [] },
      lookback: 25,
      config: { crossModel: { enabled: false, defaultAudience: "model" } },
    });
    expect(off.steeringMessage).not.toMatch(/^Audience:/m);
    expect(off.steeringMessage).not.toContain('"audience"');
    // Nothing else moved: taking the rule's own line out of the default
    // prompt gives the disabled one, byte for byte (the blank line before
    // the rule is the pre-0.26 separator between the scope block and the
    // constraints, so it stays).
    const audienceLine = withRule
      .steeringMessage!.split("\n")
      .find((l) => l.startsWith("Audience:"))!;
    expect(withRule.steeringMessage!.replace(`\n${audienceLine}\n`, "\n")).toBe(
      off.steeringMessage,
    );
    // An enabled block (explicitly, or absent) keeps the rule.
    const configs: HarnessConfig[] = [
      { crossModel: { enabled: true, defaultAudience: "model" } },
      {},
    ];
    for (const config of configs) {
      const on = await steeringProposer.propose({
        evidence: "e",
        state: { items: [] },
        lookback: 25,
        config,
      });
      expect(on.steeringMessage).toBe(withRule.steeringMessage);
    }
    // The builder takes the switch directly, for callers without a config
    // (no hint here, so the bytes are fully determined by the switch).
    const plain = (opts?: SteeringPromptOptions): string =>
      buildSteeringPrompt("e", 25, undefined, undefined, opts);
    expect(plain({ crossModel: false })).toBe(plain().replace(`\n${audienceLine}\n`, "\n"));
    expect(plain({ crossModel: true })).toBe(plain());
    expect(plain({})).toBe(plain());
  });

  it("appends the lessons digest only when provided (harnessing-level recursion)", async () => {
    const withLessons = await steeringProposer.propose({
      evidence: "e",
      state: { items: [] },
      lookback: 25,
      lessons: "## Lessons from past refines\n- [h_a] (cited 2×): fact",
    });
    expect(withLessons.steeringMessage).toContain("## Lessons from past refines");
    expect(withLessons.steeringMessage).toContain("[h_a] (cited 2×)");
    const without = await steeringProposer.propose({
      evidence: "e",
      state: { items: [] },
      lookback: 25,
    });
    expect(without.steeringMessage).not.toContain("Lessons from past refines");
    const empty = await steeringProposer.propose({
      evidence: "e",
      state: { items: [] },
      lookback: 25,
      lessons: "",
    });
    expect(empty.steeringMessage).not.toContain("Lessons from past refines");
  });
});

// Issue #51: items are compared within a dedupe POOL (DedupeOptions.crossModel).
// By default the pool is audience.ts's duplicateKey — `shared` items form ONE
// pool across owners (every model is injected all of them, so a duplicate
// would repeat in every model's block), `model` items pool per owner.
describe("dedupe pools (shared items, issue #51)", () => {
  const mergeOn = { threshold: 0.6, merge: true };
  const GLM = "zai/glm-5.3";
  const FLASH = "zai/glm-5.3-flash";
  const sharedA = (): HarnessItem =>
    item({
      id: "h_a",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.9,
      evidence: "t1",
      ownerModel: GLM,
      audience: "shared",
    });
  const sharedB = (): HarnessItem =>
    item({
      id: "h_b",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      evidence: "t2",
      ownerModel: FLASH,
      audience: "shared",
    });

  it("two near-identical shared items with different owners merge: update + delete pair", () => {
    const deltas = planDedupe(state([sharedB(), sharedA()]), mergeOn);
    expect(deltas).toHaveLength(2);
    // The keeper keeps its content and its owner; only evidence is unioned.
    expect(deltas[0]!.delta).toEqual({ op: "update", id: "h_a", evidence: "t1\nt2" });
    expect(deltas[1]!.delta).toEqual({
      op: "delete",
      id: "h_b",
      reason: expect.stringMatching(/merged into h_a \(overlap 1\.00\)/),
    });
    // Default options (crossModel absent) pool exactly like an explicit true.
    expect(planDedupe(state([sharedB(), sharedA()]))).toEqual(
      planDedupe(state([sharedB(), sharedA()]), { ...mergeOn, crossModel: true }),
    );
  });

  it("a shared item and a model-bound one of the SAME owner do not pool", () => {
    // A merge keeps the higher-importance item's audience, which would
    // silently change what every OTHER model is injected. Both directions:
    const boundLow = item({
      id: "h_bound",
      kind: "prompt",
      content: "use the foo pattern always",
      importance: 0.4,
      ownerModel: GLM,
    });
    expect(planDedupe(state([boundLow, sharedA()]), mergeOn)).toHaveLength(0);
    const boundHigh = item({
      id: "h_boundhi",
      kind: "prompt",
      content: "always use the foo pattern",
      importance: 0.95,
      ownerModel: GLM,
    });
    const sharedLow = item({ ...sharedB(), ownerModel: GLM });
    expect(planDedupe(state([sharedLow, boundHigh]), mergeOn)).toHaveLength(0);
  });

  it("crossModel: false pools strictly per owner — the shared pair stays two keepers", () => {
    const off = { ...mergeOn, crossModel: false };
    expect(planDedupe(state([sharedB(), sharedA()]), off)).toHaveLength(0);
    // Same owner + switch off: still one pool, still a merge.
    const sameOwner = { ...sharedB(), ownerModel: GLM };
    expect(planDedupe(state([sameOwner, sharedA()]), off)).toHaveLength(2);
  });

  it("the shared pool still stops at the durable layer", () => {
    const inProject = item({ ...sharedB(), scope: "project", project: "proj" });
    expect(planDedupe(state([inProject, sharedA()]), mergeOn)).toHaveLength(0);
  });

  it("a shared duplicate joins its best-overlap keeper across owners", () => {
    const k1 = item({
      id: "h_k1",
      kind: "skill",
      content: "alpha beta gamma delta",
      importance: 0.9,
      evidence: "e1",
      ownerModel: GLM,
      audience: "shared",
    });
    const k2 = item({
      id: "h_k2",
      kind: "skill",
      content: "alpha beta epsilon zeta",
      importance: 0.8,
      evidence: "e2",
      ownerModel: FLASH,
      audience: "shared",
    });
    const dup = item({
      id: "h_d",
      kind: "skill",
      content: "alpha beta gamma delta zeta",
      importance: 0.5,
      evidence: "e3",
      ownerModel: "cheapestinference/deepseek-v4.1-flash",
      audience: "shared",
    });
    // overlap(dup, k1) = 4/5 = 0.80 beats overlap(dup, k2) = 3/6 = 0.50;
    // overlap(k1, k2) = 2/6 stays below the threshold, so k2 remains a keeper.
    const deltas = planDedupe(state([dup, k2, k1]), mergeOn);
    expect(deltas).toHaveLength(2);
    expect(deltas[0]!.delta).toMatchObject({ op: "update", id: "h_k1" });
    expect(deltas[1]!.delta).toEqual({
      op: "delete",
      id: "h_d",
      reason: expect.stringMatching(/merged into h_k1 \(overlap 0\.80\)/),
    });
  });

  it("dedupeProposer reads the pool from config.crossModel.enabled (default on)", async () => {
    const s = state([sharedB(), sharedA()]);
    const dedupe = { threshold: 0.6, merge: true };
    const run = (config?: HarnessConfig): ReturnType<typeof dedupeProposer.propose> =>
      dedupeProposer.propose({ evidence: "", state: s, lookback: 10, config });
    // No config block → the default pool (shared across owners) → a merge.
    expect((await run()).deltas).toHaveLength(2);
    expect((await run({ dedupe })).deltas).toHaveLength(2);
    expect(
      (await run({ dedupe, crossModel: { enabled: true, defaultAudience: "model" } })).deltas,
    ).toHaveLength(2);
    // Switch off → per-owner pools → nothing to propose.
    expect(
      (await run({ dedupe, crossModel: { enabled: false, defaultAudience: "model" } })).deltas,
    ).toBeUndefined();
  });

  it("the classifier path keeps the pool: a cross-owner shared pair is asked about and merged when confirmed", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const classify: ClassifyFn = async (req) => {
      asked.push(req.state);
      return { ok: true, answers: { p0: { value: true } }, model: "test/classifier" };
    };
    const base = {
      evidence: "",
      state: state([sharedB(), sharedA()]),
      lookback: 10,
      config: { dedupe: { threshold: 0.6, merge: true } },
      classify,
    };
    const on = await dedupeProposer.propose(base);
    expect(asked).toEqual([
      {
        pairs: [
          {
            index: 0,
            keeper: "always use the foo pattern",
            duplicate: "use the foo pattern always",
          },
        ],
      },
    ]);
    expect(on.deltas).toHaveLength(2);
    // Switch off → no candidate pair → the classifier is never called.
    const off = await dedupeProposer.propose({
      ...base,
      config: { ...base.config, crossModel: { enabled: false, defaultAudience: "model" } },
    });
    expect(off).toEqual({});
    expect(asked).toHaveLength(1);
  });
});

describe("registry", () => {
  it("resolves built-in proposers and falls back to steering", () => {
    expect(getProposer("steering")).toBe(steeringProposer);
    expect(getProposer("dedupe")).toBe(dedupeProposer);
    expect(getProposer(undefined)).toBe(steeringProposer);
    expect(getProposer("does-not-exist")).toBe(steeringProposer); // safe fallback
  });

  it("lists the built-in proposers", () => {
    expect(listProposers().sort()).toEqual(["dedupe", "steering"]);
  });

  it("registerProposer adds/replaces a named proposer", async () => {
    const custom = {
      name: "noop",
      async propose() {
        return {};
      },
    };
    registerProposer(custom);
    expect(getProposer("noop")).toBe(custom);
    expect(listProposers()).toContain("noop");
  });

  // 0.17.0: pi's extension loader isolates module instances between
  // extensions, so the registry is backed by a process-wide global
  // (Symbol.for("pi-continual-harness.proposers")). These tests simulate a
  // companion extension in ANOTHER module copy by writing the global directly.
  const key = Symbol.for("pi-continual-harness.proposers");
  const shared = (): Map<string, unknown> => {
    const g = globalThis as Record<symbol, Map<string, unknown> | undefined>;
    let shared = g[key];
    if (!shared) {
      shared = new Map();
      g[key] = shared;
    }
    return shared;
  };

  it("sees foreign registrations pushed straight into the shared global", () => {
    const foreign = {
      name: "foreign",
      async propose() {
        return {};
      },
    };
    shared().set("foreign", foreign);
    try {
      expect(getProposer("foreign")).toBe(foreign);
      expect(listProposers()).toContain("foreign");
    } finally {
      shared().delete("foreign");
    }
  });

  it("registerProposer writes to the shared global registry", () => {
    const custom = {
      name: "shared",
      async propose() {
        return {};
      },
    };
    registerProposer(custom);
    expect(shared().get("shared")).toBe(custom);
  });

  it("ignores malformed foreign entries and falls back to steering", () => {
    shared().set("bogus", { name: "bogus" }); // no propose()
    try {
      expect(getProposer("bogus")).toBe(steeringProposer);
    } finally {
      shared().delete("bogus");
    }
  });

  it("lets a registration override a built-in by name", () => {
    const override = {
      name: "steering",
      async propose() {
        return {};
      },
    };
    registerProposer(override);
    try {
      expect(getProposer("steering")).toBe(override);
    } finally {
      shared().delete("steering");
    }
  });
});

describe("DEDUPE_THRESHOLD", () => {
  it("is a sane default in (0,1)", () => {
    expect(DEDUPE_THRESHOLD).toBeGreaterThan(0);
    expect(DEDUPE_THRESHOLD).toBeLessThan(1);
  });
});

describe("similarity seam (SimilarityResult)", () => {
  const mergeOn = { threshold: 0.6, merge: true };

  it("accepts { score } objects exactly like plain numbers", () => {
    const keep = item({ id: "h_k", kind: "memory", content: "a b c d e", importance: 0.9 });
    const dup = item({ id: "h_d", kind: "memory", content: "a b c d e", importance: 0.4 });
    const deltas = planDedupe(state([dup, keep]), {
      ...mergeOn,
      similarity: () => ({ score: 0.9 }),
    });
    // Identical default evidence "e" → merge degenerates to a plain delete.
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.delta).toMatchObject({ op: "delete", id: "h_d" });
  });

  it("an abstaining pair is never merged, even with score ≥ threshold", () => {
    const keep = item({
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
    const deltas = planDedupe(state([dup, keep]), {
      ...mergeOn,
      similarity: () => ({ score: 0.99, abstain: true }),
    });
    expect(deltas).toHaveLength(0); // keep both — uncertainty never deletes state
  });

  it("abstain on the best keeper still allows merging into a lower-overlap keeper", () => {
    const a = item({
      id: "h_a",
      kind: "skill",
      content: "alpha beta gamma",
      importance: 0.9,
      evidence: "ea",
    });
    const b = item({
      id: "h_b",
      kind: "skill",
      content: "alpha beta delta",
      importance: 0.7,
      evidence: "eb",
    });
    const c = item({
      id: "h_c",
      kind: "skill",
      content: "alpha beta epsilon",
      importance: 0.4,
      evidence: "ec",
    });
    const similarity = (x: string, y: string): number | SimilarityResult => {
      const pair = [x, y].sort().join("|");
      if (pair === "alpha beta delta|alpha beta gamma") return { score: 0.95, abstain: true }; // A~B
      if (pair === "alpha beta epsilon|alpha beta gamma") return { score: 0.95, abstain: true }; // A~C
      return { score: 0.8 }; // B~C merges
    };
    const deltas = planDedupe(state([c, b, a]), { ...mergeOn, similarity });
    // A and B both stay keepers (A abstains against everyone); C joins B.
    expect(deltas).toHaveLength(2);
    expect(deltas[0]!.delta).toMatchObject({ op: "update", id: "h_b" });
    expect(deltas[1]!.delta).toMatchObject({
      op: "delete",
      id: "h_c",
      reason: expect.stringMatching(/merged into h_b/),
    });
  });
});
