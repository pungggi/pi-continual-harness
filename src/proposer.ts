// Pluggable delta proposers (Phase 4 of the roadmap).
//
// /refine is split into two stages:
//   1. PROPOSE — given trajectory evidence + current state, decide what deltas
//      to apply (or what to ask the agent to do).
//   2. APPLY   — either send a steering message (the agent reasons + calls
//      harness_mutate) or apply returned deltas directly.
//
// This file owns stage 1. The default `steeringProposer` preserves the
// original behavior exactly (delegates to the agent via a steering message,
// reusing the agent loop — model-agnostic, fully visible). Alternate proposers
// produce deltas directly:
//   - `dedupeProposer` (rule-based): merges near-duplicate active items by
//     token overlap (threshold configurable), unioning their evidence into the
//     higher-importance keeper; `merge: false` restores delete-only. Pure
//     function of state — deterministic, no model call, fully testable.
//     Compared within one dedupe POOL: `shared` items across owners, `model`
//     items per owner, or per GROUP when model groups are configured (issue
//     #51; DedupeOptions.crossModel / .modelGroups).
//
// The interface supports a dedicated-model proposer — one that makes its own
// hidden LLM call to produce deltas directly, instead of delegating to the
// agent via a steering message. This package does NOT ship one (hidden model
// spend is a tradeoff the roadmap keeps as a separate decision), but it DOES
// inject a one-shot `complete` into ProposeInput when a model is available, so a
// companion package can register one. The closure is built by runRefine from
// ctx.modelRegistry; telemetry a proposer returns is recorded in the refine
// audit entry, so the spend stays visible (audited, not hidden).
//
// Extension is open: call registerProposer() from your own extension to add a
// named proposer, then select it via /refine --proposer <name> or config.

import type { Delta, HarnessItem, HarnessState } from "./types.js";
import { DEFAULT_CROSS_MODEL, type HarnessConfig, type NormalizedCrossModel } from "./config.js";
import type { ClassifyFn } from "./classify.js";
import { duplicateKey, type ModelGroups } from "./audience.js";
import { refineIssueHint } from "./issues.js";
import { mergeSupport } from "./store.js";

/** Options for the one-shot model completion injected into ProposeInput. */
export interface CompleteOptions {
  /** Resolve and use this model id ("provider/id" or a bare id) instead of the
   *  active session model. Falls back to the active model if unresolvable. */
  modelId?: string;
  /** System prompt wrapping the user prompt. */
  systemPrompt?: string;
  /** Max output tokens for the completion (maps to the provider maxTokens). */
  maxOutputTokens?: number;
}

/** Result of a one-shot model completion. */
export interface CompleteResult {
  /** The assistant's text response. */
  text: string;
  /** The resolved model label ("provider/id"), for accurate audit telemetry. */
  model?: string;
  /** Token usage, when the provider reports it (for the audit trail). */
  usage?: { input: number; output: number };
}

/** Telemetry from a dedicated model call, surfaced in the refine audit entry so
 *  hidden model spend is visible (which model, tokens, latency, ok/error). */
export interface ModelCallTelemetry {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  ok: boolean;
  error?: string;
}

/** Inputs to a proposer. */
export interface ProposeInput {
  /** Recent trajectory evidence (the same string /refine gathers). */
  evidence: string;
  /** Current harness state as a defensive copy; mutations are ignored — use
   *  the returned deltas to change state. */
  state: HarnessState;
  /** Lookback window in turns. */
  lookback: number;
  /** Loaded harness config (harness.json), passed by runRefine so proposers
   *  can read tuned knobs (e.g. the dedupe threshold / merge policy) without
   *  file I/O. Optional — direct/legacy callers omit it and proposers fall
   *  back to their built-in defaults. */
  config?: HarnessConfig | undefined;
  /** One-shot model completion, injected by runRefine when a model is available.
   *  Dedicated-model proposers call this to make a hidden completion; rule-based
   *  and steering proposers ignore it. Undefined when no model is resolvable, so
   *  a model proposer can no-op (and record an audited failure) rather than throw. */
  complete?: ((prompt: string, opts?: CompleteOptions) => Promise<CompleteResult>) | undefined;
  /** Batched yes/no classification (pi ≥ 0.99 classifier models), injected by
   *  runRefine when `classifier.model` is configured and resolvable. The shipped
   *  `dedupe` proposer uses it as a precision filter on candidate merge pairs;
   *  other proposers may use it for cheap gating decisions. Undefined when no
   *  classifier is available — consumers must degrade gracefully. */
  classify?: ClassifyFn | undefined;
  /** Evidence-gated lessons from past refines (harnessing-level recursion,
   *  Harness² arXiv 2610.14224: the improvement process learns from what past
   *  improvement yielded). Built by runRefine from support counters + refine
   *  audit entries; "" when there is nothing supportable to say. Proposers
   *  SHOULD surface it to whoever reasons about deltas. */
  lessons?: string | undefined;
}

/** A single delta plus a human-readable reason for the audit trail. */
export interface ProposedDelta {
  delta: Delta;
  rationale: string;
}

export interface ProposeResult {
  /** Deltas the proposer produced directly (rule-based / model proposers). */
  deltas?: ProposedDelta[];
  /**
   * A steering message for the agent, when the proposer delegates reasoning to
   * the agent loop (the default). runRefine sends this via sendUserMessage.
   * A proposer MAY return both — deltas are applied first, then steering sent.
   */
  steeringMessage?: string;
  /** Telemetry from a dedicated model call, recorded in the refine audit entry so
   *  hidden model spend is visible. Set by dedicated-model proposers; ignored by
   *  rule-based/steering ones. */
  modelCall?: ModelCallTelemetry;
}

/** A strategy for turning evidence + state into (or toward) harness deltas. */
export interface DeltaProposer {
  readonly name: string;
  propose(input: ProposeInput): Promise<ProposeResult>;
}

// ---- default: steering (delegates reasoning to the agent) ------------------

/** Options of buildSteeringPrompt (issue #51). */
export interface SteeringPromptOptions {
  /** The `crossModel.enabled` config switch (default true). `false` omits the
   *  audience rule: with the feature off `harness_mutate` strips `audience` at
   *  the boundary, so the line would ask the agent for a field that is then
   *  silently ignored (review M2). Absent keeps the line. */
  crossModel?: boolean;
}

/** Scoped-proposal guidance (Harness², arXiv 2610.14224 §2.2: its editors
 *  propose one INVARIANT candidate — agentic deficiencies that recur across
 *  domains — and one DOMAIN-SPECIFIC candidate per task; the ablation shows
 *  scoping is load-bearing). Our translation: every create must declare which
 *  kind it is, and the durable layer follows from it — invariant → global,
 *  domain → project. Exported for tests. Since 0.26 (issue #51) it also
 *  carries ONE audience rule for creates (`audience` below), unless
 *  `opts.crossModel` is `false`.
 *
 *  @param lessons - the evidence-gated lessons digest (""/undefined = none).
 *  @param issueHint - the cross-package section (refineIssueHint, issues.ts);
 *  ""/undefined appends nothing: the prompt is then the pre-0.25.0 text plus
 *  exactly that audience line.
 *  @param opts - `crossModel: false` drops the audience line; the default (no
 *  opts) keeps it, so the prompt is unchanged for existing callers. */
export function buildSteeringPrompt(
  evidence: string,
  lookback: number,
  lessons?: string,
  issueHint?: string,
  opts?: SteeringPromptOptions,
): string {
  const scoped = [
    "Classify every proposal by scope before creating it:",
    '- INVARIANT (cross-domain agentic behavior — planning, tool use, context management, delegation): create with scope "global".',
    '- DOMAIN-SPECIFIC (knowledge, procedures, constraints of THIS project): create with scope "project" (it is stamped to this session\'s project).',
    "A trajectory may justify either, both, or neither — never force a domain fact into a global note.",
  ].join("\n");
  // Audience (issue #51): creates default to "model", so a lesson that holds
  // for every model stays local unless the improver says so. One line is the
  // whole rule — this prompt rides on every /refine, so it must not grow
  // beyond that. With `crossModel.enabled: false` the rule is omitted, not
  // reworded: the tool boundary drops the field then, so a prompt that still
  // asks for it would teach the agent a call that does nothing.
  const audience =
    opts?.crossModel === false
      ? undefined
      : 'Audience: set "audience": "shared" on a create that holds for every model (toolchain, workflow, owner preferences). Leave it out for a note about this model\'s own quirks.';
  return [
    `/refine (online self-improvement, last ${lookback} turns as evidence)`,
    "",
    "Review the trajectory evidence below. Identify DURABLE, REUSABLE corrections — things that will help in future turns, not one-off fixes. Then update the Continual Harness state.",
    "",
    "Steps:",
    "1. Call harness_list to see the current state.",
    "2. Call harness_mutate with small, surgical CRUD deltas. Every create MUST include concrete evidence from the trajectory. Prefer updating existing items over creating duplicates; delete items that are wrong, stale, or contradicted.",
    "3. Keep prompt notes terse and behavioral. Memory facts should be specific. Skill/sub-agent entries should describe reusable patterns, not one task.",
    "",
    scoped,
    "",
    ...(audience ? [audience] : []),
    "Constraints: never rewrite the whole store; ground every change in evidence; if nothing durable is worth recording, say so and do nothing.",
    'Evidence must point at the trajectory itself — a command, a path, a verbatim line, an error — never self-reported success ("worked perfectly" with nothing quoted is not evidence).',
    ...(lessons ? ["", lessons] : []),
    ...(issueHint ? ["", issueHint] : []),
    "",
    "## Trajectory evidence",
    evidence,
  ].join("\n");
}

/** Default proposer: delegates reasoning to the agent via a steering message.
 *  The cross-package section rides along when `issueProposer.refineHint` is
 *  on (the default) and the config was passed in — a direct call without a
 *  config appends it too, since "on unless explicitly off" is the default.
 *  The audience rule follows `crossModel.enabled` the same way: the passed
 *  config decides, and no config means the shipped default (on). */
export const steeringProposer: DeltaProposer = {
  name: "steering",
  async propose({ evidence, lookback, lessons, config }): Promise<ProposeResult> {
    return {
      steeringMessage: buildSteeringPrompt(
        evidence,
        lookback,
        lessons,
        refineIssueHint(config),
        // The block is optional on the type (direct/legacy callers build a
        // HarnessConfig by hand), so an absent one reads as the default.
        { crossModel: config?.crossModel?.enabled ?? DEFAULT_CROSS_MODEL.enabled },
      ),
    };
  },
};

// ---- rule-based alternate: dedupe (merge-capable) -------------------------

// The similarity seam lives in similarity.ts (shared with tombstones.ts,
// 0.24.0 — no store → proposer cycle); re-exported here so the public API
// (dedupe threshold, tokenize/tokenOverlap for companions) is unchanged.
export { DEDUPE_THRESHOLD, tokenize, tokenOverlap } from "./similarity.js";
import { DEDUPE_THRESHOLD, memoizedTokenOverlap } from "./similarity.js";

/** Enriched similarity return: a score plus an explicit per-pair abstain.
 *  The shape pinned by the pi-jev consumer contract (a conformal decision
 *  engine abstains when its prediction set is not a singleton). */
export interface SimilarityResult {
  /** Similarity in [0,1], compared against DedupeOptions.threshold. */
  score: number;
  /** True = the engine abstains on this pair (uncertain). An abstaining
   *  pair is conservatively treated as NOT duplicates: both items are kept. */
  abstain?: boolean;
}

/** Options for the dedupe planner. */
export interface DedupeOptions {
  /** Token-overlap threshold in (0,1]: pairs at/above it are duplicates.
   *  1 means "identical token sets only". */
  threshold: number;
  /** Merge duplicates into their keeper (one evidence-union update + deletes)
   *  instead of delete-only. */
  merge: boolean;
  /** Similarity in [0,1]; defaults to tokenOverlap, with each content
   *  tokenized once per plan (similarity.memoizedTokenOverlap). The seam for
   *  the semantic
   *  upgrade path (see docs/PLAN-dedupe-merge.md, Research grounding): a
   *  companion package injects cosine similarity over embeddings without
   *  forking planDedupe. May return a SimilarityResult to ABSTAIN per pair
   *  (e.g. a conformal engine below confidence): an abstaining pair is never
   *  treated as duplicates, whatever the score. */
  similarity?: (a: string, b: string) => number | SimilarityResult;
  /** The `crossModel.enabled` config switch (issue #51). Two items must share
   *  a POOL to be duplicates. Default (absent / true): the pool is
   *  `duplicateKey(item)` — `shared` items form ONE pool across owners,
   *  because every model is injected all of them, so two near-identical shared
   *  notes (e.g. old `/harness adopt` copies marked shared) would repeat in
   *  every model's block — while `model` items pool per owner as before.
   *  `false` pools strictly per owner again (the pre-0.26 planner, matching
   *  the ownership check that returns with the switch off). */
  crossModel?: boolean | undefined;
  /** The resolved `crossModel.modelGroups` (issue #51, part 2). With the
   *  switch on, the pool of a `model` item is its EFFECTIVE key
   *  (audience.effectiveKey): the owner alone, or the whole group when the
   *  owner is a member. Every member is injected all of them, so two members'
   *  copies of one lesson are a duplicate until they merge — a group holds
   *  each lesson once. Absent (no groups configured) pools per owner, exactly
   *  as before; ignored together with the groups when `crossModel` is `false`. */
  modelGroups?: ModelGroups | undefined;
}

/** Shipped defaults: merge ON at the historical 0.6 threshold. */
export const DEFAULT_DEDUPE: DedupeOptions = { threshold: DEDUPE_THRESHOLD, merge: true };

/** Attach a resolved `crossModel` block to dedupe options. `undefined` (no
 *  config block — a direct proposer call) leaves the base options untouched:
 *  an absent option IS the default-on pool. A block always sets the switch,
 *  and passes its model groups only when it has any. */
function withCrossModel(
  base: DedupeOptions,
  block: NormalizedCrossModel | undefined,
): DedupeOptions {
  if (block === undefined) return base;
  return {
    ...base,
    crossModel: block.enabled,
    ...(block.modelGroups ? { modelGroups: block.modelGroups } : {}),
  };
}

// tokenize/tokenOverlap moved to similarity.ts (re-exported above).

/** Cap (chars) on a merged item's evidence so durable layers stay lean. */
export const EVIDENCE_MERGE_CAP = 2000;

function truncate(s: string, n = 48): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Durable placement of an item: "global" or "project:<slug>". Only items in
 *  the SAME layer merge — a merge must never silently move an item between
 *  durable files or projects. Exported: the corpus builder filters dedupe
 *  pair candidates by the same layer key (review simplification #2 — the two
 *  copies had to stay in sync by hand). */
export function durableLayer(i: HarnessItem): string {
  return i.scope === "project" ? `project:${i.project ?? ""}` : "global";
}

/** Normalize a similarity return: plain number or { score, abstain }. */
function asSimilarity(r: number | SimilarityResult): SimilarityResult {
  return typeof r === "number" ? { score: r } : r;
}

/** Union evidence strings line-wise: trim, drop empty and exact-duplicate
 *  lines (first occurrence wins, keeper's lines first), cap the total. */
export function unionEvidence(sources: string[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const src of sources) {
    for (const raw of src.split("\n")) {
      const line = raw.trim();
      if (!line || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
  }
  const joined = lines.join("\n");
  return joined.length > EVIDENCE_MERGE_CAP
    ? `${joined.slice(0, EVIDENCE_MERGE_CAP)}\n[…merged evidence truncated…]`
    : joined;
}

/**
 * Pure dedupe grouping: the keeper/absorbed structure behind planDedupe.
 * Exported (0.12.0) so the classifier-confirmed path can filter PAIRS before
 * deltas are built — an async confirm cannot go through the sync `similarity`
 * seam. See planDedupe for the matching semantics.
 */
export interface DedupeGroup {
  keeper: HarnessItem;
  absorbed: Array<{ dup: HarnessItem; overlap: number }>;
}

export function planDedupePairs(
  state: HarnessState,
  opts: DedupeOptions = DEFAULT_DEDUPE,
): DedupeGroup[] {
  // The default comparator tokenizes each distinct content once: every
  // candidate below is compared with every keeper of its pool.
  const similarity = opts.similarity ?? memoizedTokenOverlap();
  // The pool two items must share to be compared (see DedupeOptions.crossModel):
  // shared-across-owners by default, strictly per owner with the switch off,
  // and per effective key under model groups (a group is ONE pool).
  // A `shared` item and a model-bound one never pool, not even for the same
  // owner: a merge keeps the higher-importance item's audience, which would
  // silently change what every OTHER model is injected.
  const pool = (i: HarnessItem): string =>
    opts.crossModel === false ? i.ownerModel : duplicateKey(i, opts.modelGroups);
  const ordered = state.items.filter((i) => i.active).sort((a, b) => b.importance - a.importance);
  const keepers: DedupeGroup[] = [];
  for (const cand of ordered) {
    let target: DedupeGroup | undefined;
    let best = 0;
    for (const k of keepers) {
      if (k.keeper.kind !== cand.kind) continue;
      if (pool(k.keeper) !== pool(cand)) continue;
      // Same durable layer only (see durableLayer).
      if (durableLayer(k.keeper) !== durableLayer(cand)) continue;
      const { score: sim, abstain } = asSimilarity(similarity(k.keeper.content, cand.content));
      // Abstain = keep both: an uncertain engine must never cause a merge.
      if (!abstain && sim >= opts.threshold && sim > best) {
        best = sim;
        target = k;
      }
    }
    if (target) target.absorbed.push({ dup: cand, overlap: best });
    else keepers.push({ keeper: cand, absorbed: [] });
  }
  return keepers;
}

/** Build the update/delete deltas from keeper groups (see planDedupe). */
export function deltasFromGroups(
  groups: DedupeGroup[],
  opts: DedupeOptions = DEFAULT_DEDUPE,
): ProposedDelta[] {
  const updates: ProposedDelta[] = [];
  const deletes: ProposedDelta[] = [];
  for (const k of groups) {
    if (k.absorbed.length === 0) continue;
    if (opts.merge) {
      const merged = unionEvidence([k.keeper.evidence, ...k.absorbed.map((a) => a.dup.evidence)]);
      // The keeper inherits the absorbed duplicates' support counters
      // (Harness²: retention evidence must not vanish in a merge).
      const support = k.absorbed.reduce(
        (acc, a) => mergeSupport(acc, a.dup.support),
        k.keeper.support,
      );
      // Skip the no-op: identical evidence AND nothing to carry → the merge
      // degenerates to a plain delete for this pair (no update delta).
      if (merged !== k.keeper.evidence || support !== k.keeper.support) {
        updates.push({
          delta: {
            op: "update",
            id: k.keeper.id,
            evidence: merged,
            ...(support !== k.keeper.support ? { support } : {}),
          },
          rationale: `dedupe: merged ${k.absorbed.length} duplicate(s) (${k.absorbed.map((a) => a.dup.id).join(", ")}) into ${k.keeper.id}; evidence unioned (${k.absorbed.length + 1} sources).`,
        });
      }
    }
    for (const { dup, overlap } of k.absorbed) {
      deletes.push({
        delta: {
          op: "delete",
          id: dup.id,
          reason: opts.merge
            ? `merged into ${k.keeper.id} (overlap ${overlap.toFixed(2)})`
            : `near-duplicate of ${k.keeper.id} (overlap ${overlap.toFixed(2)})`,
        },
        rationale: `dedupe: "${truncate(dup.content)}" ≈ keeper "${truncate(k.keeper.content)}" (Jaccard ${overlap.toFixed(2)}); ${opts.merge ? `merged into ${k.keeper.id}.` : `kept higher-importance ${k.keeper.id}.`}`,
      });
    }
  }
  return [...updates, ...deletes];
}

/**
 * Pure dedupe planner: merges (or, with merge:false, drops) near-duplicate
 * ACTIVE items. Two items are duplicates iff they share the key fields —
 * kind, dedupe pool, durable layer (scope+project) — and their content
 * similarity is >= opts.threshold. The pool is audience.ts's `duplicateKey`
 * (issue #51): `shared` items pool across owners, since every model is
 * injected all of them; `model` items pool per owner, or per GROUP when
 * `opts.modelGroups` is set (issue #51, part 2: a group holds one copy of a
 * lesson, so two members' copies merge like same-owner duplicates);
 * `crossModel: false` pools strictly per owner (see DedupeOptions.crossModel).
 * A similarity engine MAY abstain per pair (see SimilarityResult): an
 * abstaining pair is treated as NOT duplicates.
 *
 * Merge semantics (ACE-style deterministic merge, never a prose rewrite):
 * the higher-importance item is the KEEPER and keeps its content verbatim;
 * each keeper that absorbed duplicates gets ONE update whose evidence is the
 * line-wise union of its own and every absorbed duplicate's evidence (one
 * final union — applyOne replaces evidence wholesale, so per-duplicate
 * updates would clobber each other); each absorbed duplicate is deleted with
 * a reason naming its keeper. Updates are emitted before deletes.
 *
 * Greedy and contradiction-free: items are considered in importance-descending
 * order (ties keep store order); the first item is always a keeper, and each
 * later item is compared only against keepers, so a keeper is never
 * subsequently dropped. A duplicate matching several keepers joins the
 * best-overlap one.
 */
export function planDedupe(
  state: HarnessState,
  opts: DedupeOptions = DEFAULT_DEDUPE,
): ProposedDelta[] {
  return deltasFromGroups(planDedupePairs(state, opts), opts);
}

// ---- classifier confirmation (pi ≥ 0.99, opt-in via classifier.model) ------

/** Recall widening for the classifier pass: candidates are gathered at
 *  threshold - CLASSIFIER_RECALL_DROP (floored) so the cheap yes/no filter,
 *  not the token overlap, is the precision gate. */
export const CLASSIFIER_RECALL_DROP = 0.15;
export const CLASSIFIER_RECALL_FLOOR = 0.35;
/** Bound on pairs per classify call (question count), keeping the call cheap. */
export const CLASSIFIER_MAX_PAIRS = 20;

/** Build the batched pair-confirmation request. Pure — unit-testable. */
export function buildPairQuestions(pairs: Array<{ keeper: HarnessItem; dup: HarnessItem }>): {
  state: Record<string, unknown>;
  questions: Record<string, { instructions: string; trueCriteria: string; falseCriteria: string }>;
} {
  const questions: Record<
    string,
    { instructions: string; trueCriteria: string; falseCriteria: string }
  > = {};
  const state = {
    pairs: pairs.map((p, i) => ({ index: i, keeper: p.keeper.content, duplicate: p.dup.content })),
  };
  for (let i = 0; i < pairs.length; i++) {
    questions[`p${i}`] = {
      instructions:
        "You are confirming dedupe candidates for a coding agent's self-improvement store. Each pair holds two items (a keeper and a candidate duplicate). Do the two items state the SAME durable lesson, fact, or instruction — such that keeping both is redundant?",
      trueCriteria:
        "The two items express the same reusable information; one merged copy loses nothing.",
      falseCriteria:
        "The items differ in scope, condition, or meaning — both must be kept, or the token overlap is only superficial.",
    };
  }
  return { state, questions };
}

/** Filter keeper groups down to classifier-confirmed pairs. Pairs beyond the
 *  question cap and pairs with missing answers stay OUT (conservative: an
 *  unanswered pair is never merged). Answers are keyed p0..pN in the same
 *  groups.flatMap(absorbed) order buildPairQuestions enumerated. */
export function confirmGroups(
  groups: DedupeGroup[],
  answers: Record<string, { value: boolean; confidence?: number }>,
  cap: number = CLASSIFIER_MAX_PAIRS,
): DedupeGroup[] {
  let i = 0;
  return groups
    .map((g) => ({
      keeper: g.keeper,
      absorbed: g.absorbed.filter(() => i < cap && answers[`p${i++}`]?.value === true),
    }))
    .filter((g) => g.absorbed.length > 0);
}

/** Rule-based proposer wrapping planDedupe with the configured (or default)
 *  options — merges near-duplicates; `merge: false` restores delete-only.
 *  When a classifier is injected (harness.json `classifier.model` resolved),
 *  candidate pairs are recall-widened and then confirmed by ONE batched
 *  yes/no classify call: only confirmed pairs merge. A classifier error falls
 *  back to the pure rule-based plan — the classifier can narrow, never block. */
export const dedupeProposer: DeltaProposer = {
  name: "dedupe",
  async propose({ state, config, classify }): Promise<ProposeResult> {
    // The dedupe pool follows the `crossModel` block (default on): shared
    // items merge across owners, and `model` items of one model group merge
    // with each other, only while any model may maintain any item.
    const opts = withCrossModel(config?.dedupe ?? DEFAULT_DEDUPE, config?.crossModel);
    if (!classify) {
      const deltas = planDedupe(state, opts);
      return deltas.length ? { deltas } : {};
    }
    const started = Date.now();
    const recall: DedupeOptions = {
      ...opts,
      threshold: Math.max(CLASSIFIER_RECALL_FLOOR, opts.threshold - CLASSIFIER_RECALL_DROP),
    };
    const groups = planDedupePairs(state, recall);
    const pairs = groups.flatMap((g) => g.absorbed.map((a) => ({ keeper: g.keeper, dup: a.dup })));
    if (pairs.length === 0) return {};
    const capped = pairs.slice(0, CLASSIFIER_MAX_PAIRS);
    const res = await classify(buildPairQuestions(capped));
    if (!res.ok) {
      // Classifier failed → plain rule-based pass at the configured threshold.
      const deltas = planDedupe(state, opts);
      return {
        ...(deltas.length ? { deltas } : {}),
        modelCall: {
          ok: false,
          latencyMs: Date.now() - started,
          ...(res.error ? { error: res.error } : {}),
          ...(res.model ? { model: res.model } : {}),
        },
      };
    }
    const confirmed = confirmGroups(groups, res.answers);
    const deltas = deltasFromGroups(confirmed, opts);
    return {
      ...(deltas.length ? { deltas } : {}),
      modelCall: {
        ok: true,
        latencyMs: Date.now() - started,
        ...(res.model ? { model: res.model } : {}),
        ...(res.usage ? { inputTokens: res.usage.input, outputTokens: res.usage.output } : {}),
      },
    };
  },
};

// ---- registry -------------------------------------------------------------

// Cross-instance registry key (0.17.0). pi's extension loader isolates module
// instances between extensions (a fresh jiti per extension load, module cache
// off), so a companion package's `import { registerProposer } from
// "pi-continual-harness"` resolves to a DIFFERENT copy of this module than the
// one whose /refine reads the registry — a module-level Map made companion
// registrations silently invisible. Backing the registry with a process-wide
// global makes registration work no matter which copy each side holds.
//
// The string is the public contract: companions that avoid importing this
// package at all (thin startup entries) can push a DeltaProposer straight into
// `globalThis[Symbol.for("pi-continual-harness.proposers")]`.
const REGISTRY_KEY = Symbol.for("pi-continual-harness.proposers");
type ProposerRegistry = Map<string, DeltaProposer>;

function globalRegistry(): ProposerRegistry {
  const g = globalThis as Record<symbol, unknown>;
  let r = g[REGISTRY_KEY] as ProposerRegistry | undefined;
  if (!(r instanceof Map)) {
    r = new Map<string, DeltaProposer>();
    g[REGISTRY_KEY] = r;
  }
  return r;
}

// Built-ins stay module-local: they are pure functions of their input, and
// keeping them off the shared map means two isolated harness copies never hand
// each other's closures to /refine. External registrations live ONLY in the
// shared map, so every copy can see them.
const builtins = new Map<string, DeltaProposer>([
  ["steering", steeringProposer],
  ["dedupe", dedupeProposer],
]);

/** Register (or replace) a named proposer. For external extensions. Writes to
 *  the process-wide registry (Symbol.for("pi-continual-harness.proposers")),
 *  so it takes effect across pi's per-extension module isolation. */
export function registerProposer(p: DeltaProposer): void {
  globalRegistry().set(p.name, p);
}

/** Look up a proposer by name; falls back to the steering default. */
export function getProposer(name: string | undefined): DeltaProposer {
  const key = name ?? "steering";
  const custom = globalRegistry().get(key);
  // Defensive: the shared map can be written by anyone in the process.
  if (custom && typeof custom.propose === "function") return custom;
  return builtins.get(key) ?? steeringProposer;
}

export function listProposers(): string[] {
  return [...new Set([...builtins.keys(), ...globalRegistry().keys()])];
}
