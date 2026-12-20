// Item audience (issue #51, Option C) — the ONE place that answers "is this
// item injected for this model?" and "do these two items count as duplicates?".
//
// Per-model isolation bound every item to the exact model id that created it:
// the same user's lessons lived in separate harnesses per model, a new model
// id started blank, and the active model could not fix or delete another
// model's stale notes. An item now carries an audience instead:
//
//   "shared"  a model-agnostic lesson: injected under EVERY model, no matter
//             which one is active (an unknown one included).
//   "model"   the default: injected only for its owner's binding key, so one
//             model's quirks never leak into another's context.
//
// Maintenance is open for both (any model can update, deactivate or delete any
// item; see store.applyDeltas) — the audience decides visibility only.
//
// Kept pure and dependency-free on purpose (the select.ts / vmodel.ts
// factoring): every surface that used to compare `item.ownerModel === key`
// (injection selection, harness_list, the lessons digest, the outcome loop,
// status) calls isVisibleTo instead, so the rule cannot drift between them.
// Callers must NOT read the raw `audience` field to decide anything: an absent
// value IS "model" (legacy snapshots, durable files without the sub-line).

import type { Audience, HarnessItem } from "./types.js";

/** The audience of items that carry none (legacy) or an unknown value. */
export const DEFAULT_AUDIENCE: Audience = "model";

/** An item's audience. Absent, or anything but the two known values (a corrupt
 *  snapshot, a value a newer version wrote), reads as "model": un-migrated
 *  state keeps today's per-model isolation with no special-casing at the call
 *  sites. */
export function audienceOf(item: Pick<HarnessItem, "audience">): Audience {
  return item.audience === "shared" ? "shared" : DEFAULT_AUDIENCE;
}

/** Options of isVisibleTo. */
export interface VisibilityOptions {
  /** The `crossModel.enabled` config switch (default true). `false` treats
   *  every item as model-bound: the pre-0.26 isolation, restored completely
   *  by one config key. */
  crossModel?: boolean;
}

/**
 * Whether `item` is INJECTED for the model `key` ("provider/id"; undefined =
 * no model known). Pure.
 *
 * A `shared` item reaches every model — an unknown key included, because
 * "no matter which model is active" is its definition (this also ends the
 * blank first request of a router session under `virtualBinding: "physical"`).
 * A `model` item reaches exactly its owner's binding key, and nothing when no
 * model is known. Orphans (owner "") match only the key "" (the lessons
 * digest's "unknown model" convention), never a real model.
 *
 * The item's `active` flag is deliberately NOT consulted: injection requires
 * active, but `harness_list` and the status tallies also cover inactive items.
 */
export function isVisibleTo(
  item: Pick<HarnessItem, "audience" | "ownerModel">,
  key: string | undefined,
  opts?: VisibilityOptions,
): boolean {
  if (audienceOf(item) === "shared" && opts?.crossModel !== false) return true;
  return key !== undefined && item.ownerModel === key;
}

/**
 * The pool two items must share to count as DUPLICATES in a model's view (the
 * dedupe proposer and the calibration corpus). `shared` items form ONE pool
 * whatever model created them: every model sees them all, so two near-identical
 * shared items are a duplicate everywhere (old `/harness adopt` copies marked
 * shared would otherwise repeat in every injected block). `model` items pool
 * per owner, as before. A shared item and a model-bound one never pool, even
 * for the same owner: merging them would silently change what OTHER models see.
 */
export function duplicateKey(item: Pick<HarnessItem, "audience" | "ownerModel">): string {
  return audienceOf(item) === "shared" ? "shared" : item.ownerModel;
}
