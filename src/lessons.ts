// lessons.ts — harnessing-level recursion (Harness², arXiv 2610.14224 §2.3).
//
// Harness² separates two loops: task-level recursion improves the harness for
// the CURRENT task, while harnessing-level recursion lets the IMPROVEMENT
// PROCESS ITSELF learn from what past refinements revealed. Its library rule:
// "lessons are retained only when supported by execution contrasts" — never
// from the mere fact that an edit was proposed.
//
// This module is our online-sized take on that rule, built entirely from
// signals we already persist:
//  - item support counters (citations from the outcome loop, keeps/drops from
//    /harness keep|drop) — the "execution contrast" proxy: adoption followed
//    by observed use (or by the human explicitly rejecting it);
//  - harness-refinement audit entries on the branch — which refine runs
//    produced durable deltas vs. no-ops.
//
// Two consumers:
//  - buildLessonsDigest() → injected into the /refine steering prompt (and any
//    other proposer via ProposeInput.lessons), so the improver starts from
//    what past improvement actually yielded.
//  - recentIneffectiveRuns() → the history gate for auto-refine (skip a
//    cadenced refine when the last N runs were all no-ops).
//
// Everything here is PURE over (state, branch entries): no I/O, no config,
// fully unit-testable, and silent when there is nothing supportable to say.

import { isVisibleTo, type ModelGroups, type VisibilityOptions } from "./audience.js";
import type { HarnessItem, HarnessState } from "./types.js";
import { preview } from "./list.js";
import { REFINE_ENTRY, STATE_ENTRY } from "./store.js";

/** Char cap on one item line inside the digest (bounded prompt block). */
const DIGEST_PREVIEW_CHARS = 90;

/** Recreate count at which the digest names an item as a recurring
 *  correction (graduation nudge): twice re-learned is a pattern, once is
 *  noise. */
const RECREATE_NUDGE_THRESHOLD = 2;

/** One-line, whitespace-flattened preview (shared style with list rows). */
function flat(text: string, max: number): string {
  return preview(text, max);
}

/** What a harness-refinement entry records (subset we consume). */
export interface RefineRun {
  /** Manual /refine vs. cadenced auto-refine. */
  source?: string | undefined;
  /** Which proposer ran. */
  proposer?: string | undefined;
  /** Deltas applied DIRECTLY by the proposer (0 for the steering path at
   *  entry-creation time — effectiveness is then inferred from a following
   *  harness-state entry, see classifyRuns). */
  applied?: number | undefined;
  /** ms epoch (entry data startedAt). */
  at?: number | undefined;
  /** True when a harness-state mutation landed AFTER this refine entry and
   *  before the next one — the steering agent actually mutated. */
  followedByStateChange?: boolean | undefined;
}

/** True for a `harness-state` entry the audience migration wrote (its
 *  optional `mutation` record carries `migration`, see types.ts). */
function isMigrationEntry(data: Record<string, unknown> | undefined): boolean {
  const mutation = data?.mutation;
  return (
    typeof mutation === "object" &&
    mutation !== null &&
    (mutation as { migration?: unknown }).migration === "audience"
  );
}

/** Annotate runs with followedByStateChange by co-walking state entries.
 *
 *  Attribution subtlety (review r4341960980): runRefine writes a direct-apply
 *  run's harness-state snapshot BEFORE that run's own audit entry, so a state
 *  entry sitting between run k and run k+1 may belong to EITHER. Disambiguate
 *  by ownership: if run k+1 direct-applied (applied > 0), exactly one of those
 *  state entries is its own snapshot and must NOT be credited to run k.
 *  Leftover entries credit run k (its steering mutation — or a human keep/drop
 *  in between, an acceptable false credit: it only ever LIFTS the gate, never
 *  makes it skip). */
export function classifyRuns(entries: Iterable<unknown>): RefineRun[] {
  const runs: RefineRun[] = [];
  let pending: RefineRun | undefined;
  // harness-state entries seen since `pending`'s audit entry.
  let stateAfter = 0;
  const flush = (nextApplied?: number): void => {
    if (pending) {
      const ownedByNext = (nextApplied ?? 0) > 0 ? 1 : 0;
      pending.followedByStateChange = stateAfter - ownedByNext > 0;
      runs.push(pending);
    }
    pending = undefined;
    stateAfter = 0;
  };
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as { type?: string; customType?: string; data?: Record<string, unknown> };
    if (e.type === "custom" && e.customType === STATE_ENTRY) {
      // The one-time audience migration (issue #51) is bookkeeping, not a
      // change the pending run caused: a resumed pre-0.26 branch would
      // otherwise hand its last (possibly no-op) run one false "effective"
      // credit. Its entry is recognizable by `mutation.migration`.
      if (pending && !isMigrationEntry(e.data)) stateAfter += 1;
      continue;
    }
    if (e.type === "custom" && e.customType === REFINE_ENTRY) {
      const next: RefineRun = {
        source: e.data?.source as string | undefined,
        proposer: e.data?.proposer as string | undefined,
        applied: e.data?.applied as number | undefined,
        at: e.data?.startedAt as number | undefined,
      };
      // Flush the previous run knowing whether the new one direct-applied.
      flush(next.applied);
      pending = next;
    }
  }
  flush(); // last run: any state entry after its audit is attributable to it
  return runs;
}

/** A run is EFFECTIVE when the proposer applied deltas directly, or the
 *  steering agent mutated state right after. No-ops are everything else. */
export function isEffectiveRun(r: RefineRun): boolean {
  return (r.applied ?? 0) > 0 || r.followedByStateChange === true;
}

/**
 * History gate (auto-refine): true when the LAST `n` refine runs (fewer if
 * the branch holds fewer) were ALL ineffective — a cadenced refine over the
 * same quiet trajectory would most likely be another no-op. n <= 0 always
 * returns false (gate off).
 */
export function recentIneffectiveRuns(entries: Iterable<unknown>, n: number): boolean {
  if (n <= 0) return false;
  const runs = classifyRuns(entries);
  if (runs.length === 0) return false;
  const last = runs.slice(-n);
  return last.length === n && last.every((r) => !isEffectiveRun(r));
}

// ---- the digest -----------------------------------------------------------

/** Positive support score: citations weigh double keeps (organic use is a
 *  stronger contrast than a human nudge), a passing check counts like a
 *  keep (deterministic, repeatable), and drops / failing checks are negative
 *  (a failing check is the strongest negative there is: the correction is
 *  provably not holding). */
function supportScore(i: HarnessItem): number {
  const s = i.support;
  if (!s) return 0;
  return (
    2 * (s.citations ?? 0) +
    (s.keeps ?? 0) +
    (s.passes ?? 0) -
    2 * (s.drops ?? 0) -
    2 * (s.fails ?? 0)
  );
}

export interface DigestOptions {
  /** Max supported items listed (default 5). */
  maxSupported?: number;
  /** Max struggling items listed (default 3). */
  maxStruggling?: number;
  /** Max recurring items listed (default 3). */
  maxRecurring?: number;
  /** Refine runs summarized (default 6). */
  runsWindow?: number;
  /** Hard character cap on the whole digest (default 1200). */
  maxChars?: number;
  /** Model-binding key (see vmodel.resolveBindingKey): with a DEFINED key the
   *  digest names only what that model is INJECTED — the same audience rule as
   *  selection (src/audience.ts), so the improver is never fed a note it
   *  cannot even see (review r4341960955). That is the `shared` items plus
   *  this model's own; a model-bound item of another model is hidden. `""`
   *  (the "unknown model" convention of runRefine) therefore names the shared
   *  items only. Undefined = no owner filter at all (callers that do not know
   *  the actor — /harness lessons — see every item). */
  ownerKey?: string | undefined;
  /** The `crossModel.enabled` config switch (default true). `false` treats
   *  `shared` items as model-bound, so a defined ownerKey names that owner's
   *  items ONLY — the pre-0.26 owner-only digest. */
  crossModel?: boolean | undefined;
  /** The resolved `crossModel.modelGroups` (issue #51, part 2). With a defined
   *  ownerKey the digest names what that model is INJECTED, so under groups
   *  that includes the `model` items of every member of its group: the
   *  improver is told about every note the next request carries. */
  modelGroups?: ModelGroups | undefined;
}

/** Cap an assembled digest: drop trailing sections until it fits. */
function cap(sections: string[], maxChars: number): string {
  const out: string[] = [];
  let total = 0;
  for (const s of sections) {
    if (total + s.length > maxChars && out.length > 0) break;
    out.push(s);
    total += s.length;
  }
  return out.join("\n");
}

/**
 * Build the lessons digest injected into the refine steering prompt. Every
 * line is evidence-gated (Harness²'s retention rule): supported items must
 * have organic citations or keeps, struggling items must show explicit
 * negative signal (drops) — never-cited-but-never-dropped items are NOT
 * named (no signal is not a negative signal). Returns "" when there is
 * nothing supportable to say, so the prompt stays unchanged for fresh stores.
 * Pure.
 */
export function buildLessonsDigest(
  state: HarnessState,
  entries: Iterable<unknown>,
  opts: DigestOptions = {},
): string {
  const sections: string[] = [];
  // The same visibility rule as injection (audience.ts). An absent option is
  // "not passed" — left out of the object rather than sent as undefined, so
  // isVisibleTo applies its own defaults (cross-model ON, no groups).
  const visibility: VisibilityOptions = {
    ...(opts.crossModel === undefined ? {} : { crossModel: opts.crossModel }),
    ...(opts.modelGroups ? { modelGroups: opts.modelGroups } : {}),
  };
  const active = state.items.filter(
    (i) => i.active && (opts.ownerKey === undefined || isVisibleTo(i, opts.ownerKey, visibility)),
  );

  // 1. Supported — proven useful since adoption.
  const supported = active
    .filter((i) => supportScore(i) > 0)
    .sort((a, b) => supportScore(b) - supportScore(a))
    .slice(0, opts.maxSupported ?? 5);
  if (supported.length > 0) {
    sections.push(
      [
        `Proven useful (do not duplicate; strengthen only with new evidence):`,
        ...supported.map((i) => {
          const s = i.support!;
          const bits = [
            s.citations ? `cited ${s.citations}×` : "",
            s.keeps ? `kept ${s.keeps}×` : "",
            s.passes ? `check ok ${s.passes}×` : "",
          ].filter(Boolean);
          return `- [${i.id}] (${bits.join(", ")}): ${flat(i.content, DIGEST_PREVIEW_CHARS)}`;
        }),
      ].join("\n"),
    );
  }

  // 2. Struggling — explicit NEGATIVE net signal only: drops, or a check
  //    that FAILS (deterministic proof the correction is not holding —
  //    outweighed by nothing). An item dropped/failed once and then cited
  //    again (score >= 0) is contested, not rejected — later execution
  //    evidence outranks the negative. Net-neutral items are never named
  //    (no signal ≠ negative).
  const struggling = active
    .filter(
      (i) => ((i.support?.drops ?? 0) > 0 || (i.support?.fails ?? 0) > 0) && supportScore(i) < 0,
    )
    .sort(
      (a, b) =>
        (b.support!.drops ?? 0) +
        2 * (b.support!.fails ?? 0) -
        ((a.support!.drops ?? 0) + 2 * (a.support!.fails ?? 0)),
    )
    .slice(0, opts.maxStruggling ?? 3);
  if (struggling.length > 0) {
    sections.push(
      [
        `Rejected signals (candidates to delete or rewrite — dropped, or their check fails, with no use since):`,
        ...struggling.map((i) => {
          const s = i.support!;
          const bits = [
            s.drops ? `dropped ${s.drops}×` : "",
            s.fails ? `check failed ${s.fails}×` : "",
          ].filter(Boolean);
          return `- [${i.id}] (${bits.join(", ")}): ${flat(i.content, DIGEST_PREVIEW_CHARS)}`;
        }),
      ].join("\n"),
    );
  }

  // 2b. Recurring corrections — the graduation nudge (tombstones.ts): a
  //     correction deleted before and re-learned is prose trying to become
  //     code. Tell the improver to attach a `check` command instead of
  //     storing the same prose a third time.
  const recurring = active
    .filter((i) => (i.support?.recreates ?? 0) >= RECREATE_NUDGE_THRESHOLD)
    .sort((a, b) => (b.support!.recreates ?? 0) - (a.support!.recreates ?? 0))
    .slice(0, opts.maxRecurring ?? 3);
  if (recurring.length > 0) {
    sections.push(
      [
        `Recurring corrections (deleted before and re-learned — encode as a deterministic \`check\` command instead of more prose):`,
        ...recurring.map(
          (i) =>
            `- [${i.id}] (re-learned ${i.support!.recreates}×): ${flat(i.content, DIGEST_PREVIEW_CHARS)}`,
        ),
      ].join("\n"),
    );
  }

  // 3. Refine-run history — how productive past improvement was.
  const runs = classifyRuns(entries);
  const window = opts.runsWindow ?? 6;
  const recent = runs.slice(-window);
  if (recent.length > 0) {
    const effective = recent.filter(isEffectiveRun).length;
    const noOps = recent.length - effective;
    const line =
      noOps === 0
        ? `Refine history: all ${recent.length} recent run(s) produced durable deltas — keep proposing surgical, evidence-backed edits.`
        : `Refine history: ${noOps} of the last ${recent.length} run(s) proposed nothing durable — only record a correction when the trajectory clearly supports it; say so and do nothing otherwise.`;
    sections.push(line);
  }

  if (sections.length === 0) return "";
  const header = "## Lessons from past refines (evidence-gated — apply when relevant)";
  return cap([header, ...sections], opts.maxChars ?? 1200);
}
