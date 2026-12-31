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
// Model groups (issue #51, Option B, the second PR) widen the `model` rule
// from ONE key to a SET of keys. `crossModel.modelGroups` names groups of
// binding keys; the EFFECTIVE key of a model is its group when it is a member
// and its own key otherwise. A `model` item is injected for every model whose
// effective key equals its owner's, so the group is the isolation boundary
// and holds one copy of a lesson. The data does not change: `ownerModel`
// keeps naming the exact creator, and removing the group from the config
// restores the exact isolation.
//
// Kept pure and dependency-free on purpose (the select.ts / vmodel.ts
// factoring): every surface that used to compare `item.ownerModel === key`
// (injection selection, harness_list, the lessons digest, the outcome loop,
// status) calls isVisibleTo instead, so the rule cannot drift between them.
// Callers must NOT read the raw `audience` field to decide anything: an absent
// value IS "model" (legacy snapshots, durable files without the sub-line).
// config.ts resolves the config into the ModelGroups shape used here (it
// cannot live in this file: config.ts has the defensive normalizers, and this
// module must stay free of its import graph).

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

/** The one sentence every surface shows while cross-model items are switched
 *  off (`crossModel.enabled: false`): `/harness share` prefixes it with its
 *  name, the store viewer's `move` action answers 409 with it verbatim. */
export const CROSS_MODEL_DISABLED_MESSAGE =
  "cross-model items are disabled (crossModel.enabled: false in harness.json) — nothing is shared until it is enabled.";

// ---- model groups (issue #51, part 2) ----------------------------------------

/** One resolved model group: a set of binding keys that share ONE harness of
 *  `model` items. Built by config.normalizeModelGroups; read-only everywhere. */
export interface ModelGroup {
  /** Member binding keys ("provider/id"), in the order the config lists
   *  them, deduplicated. At least two (a smaller group is dropped). */
  members: string[];
  /** Ids of the groups merged into this one because they shared a model
   *  (one group per model). Empty when the group stands alone. */
  merged: string[];
}

/** Resolved `crossModel.modelGroups`: the two views of the same groups, so a
 *  lookup never has to scan. Both maps are built together by
 *  config.normalizeModelGroups and never mutated afterwards. */
export interface ModelGroups {
  /** Group id → the group, in config order. A merged group sits at the
   *  position of its earliest declared id. */
  groups: ReadonlyMap<string, ModelGroup>;
  /** Binding key → group id: the O(1) lookup every visibility check does. */
  byModel: ReadonlyMap<string, string>;
}

/** The group `key` belongs to, or undefined when it is in none. */
export function groupOf(key: string, groups?: ModelGroups | undefined): string | undefined {
  return groups?.byModel.get(key);
}

/** Prefix of a grouped model's effective key. No binding key ("provider/id")
 *  and no pool label ("shared") starts with it, so an effective key can never
 *  collide with a real owner. */
const GROUP_KEY_PREFIX = "group:";

/**
 * The key a model's `model` items are bound by: `group:<id>` for a member of
 * a configured group, the model's own key otherwise. Two models share one
 * harness of `model` items exactly when their effective keys are equal —
 * the definition isVisibleTo and duplicateKey both reduce to. Pure.
 */
export function effectiveKey(key: string, groups?: ModelGroups | undefined): string {
  const id = groupOf(key, groups);
  return id === undefined ? key : `${GROUP_KEY_PREFIX}${id}`;
}

/** Options of isVisibleTo. */
export interface VisibilityOptions {
  /** The `crossModel.enabled` config switch (default true). `false` treats
   *  every item as model-bound: the pre-0.26 isolation, restored completely
   *  by one config key. Model groups are ignored then too. */
  crossModel?: boolean;
  /** The resolved `crossModel.modelGroups` (config.normalizeModelGroups).
   *  Absent, or a block without groups, is the exact pre-groups rule. */
  modelGroups?: ModelGroups | undefined;
}

/** The slice of a resolved `crossModel` block the visibility rule reads
 *  (NormalizedCrossModel is structurally compatible). */
export interface CrossModelBlock {
  enabled?: boolean;
  modelGroups?: ModelGroups | undefined;
}

/**
 * The visibility options of a resolved `crossModel` block — the ONE place
 * that turns the config into what isVisibleTo takes, so injection,
 * harness_list, the lessons digest, the outcome loop and status cannot each
 * read the block a little differently. An absent block is the shipped
 * default (on, no groups); `modelGroups` is passed only when groups exist
 * AND the switch is on, so a config without groups yields exactly
 * `{ crossModel: <enabled> }`, the option set every surface passed before
 * groups existed, and the kill switch yields `{ crossModel: false }` alone —
 * no surface is ever handed groups while it is off. (The loader already drops
 * the groups there; this also keeps a hand-built block honest.)
 */
export function visibilityOf(block: CrossModelBlock | undefined): VisibilityOptions {
  if (block?.enabled === false) return { crossModel: false };
  return {
    crossModel: true,
    ...(block?.modelGroups ? { modelGroups: block.modelGroups } : {}),
  };
}

/**
 * Whether `item` is INJECTED for the model `key` ("provider/id"; undefined =
 * no model known). Pure.
 *
 * A `shared` item reaches every model — an unknown key included, because
 * "no matter which model is active" is its definition (this also ends the
 * blank first request of a router session under `virtualBinding: "physical"`).
 * A `model` item reaches exactly the models whose EFFECTIVE key equals its
 * owner's (effectiveKey): its owner alone, or — when the owner is a member of
 * a configured group (`opts.modelGroups`) — every member of that group. The
 * owner alone, too, when no model is known. Orphans (owner "") match only the
 * key "" (the lessons digest's "unknown model" convention), never a real
 * model: a blank key is never a group member.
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
  if (key === undefined) return false;
  // The kill switch comes first: with the feature off NO item crosses a
  // model boundary, so the groups are not even consulted.
  if (opts?.crossModel === false) return item.ownerModel === key;
  const group = groupOf(key, opts?.modelGroups);
  return group === undefined
    ? item.ownerModel === key
    : groupOf(item.ownerModel, opts?.modelGroups) === group;
}

/**
 * The pool two items must share to count as DUPLICATES in a model's view (the
 * dedupe proposer and the calibration corpus). `shared` items form ONE pool
 * whatever model created them: every model sees them all, so two near-identical
 * shared items are a duplicate everywhere (old `/harness adopt` copies marked
 * shared would otherwise repeat in every injected block). `model` items pool
 * per EFFECTIVE key: per owner as before, and across the members of a group
 * when `groups` is passed — every member is injected all of them, so a lesson
 * the group holds twice repeats in every member's block until dedupe merges
 * it. A shared item and a model-bound one never pool, even for the same
 * owner: merging them would silently change what OTHER models see.
 */
export function duplicateKey(
  item: Pick<HarnessItem, "audience" | "ownerModel">,
  groups?: ModelGroups | undefined,
): string {
  return audienceOf(item) === "shared" ? "shared" : effectiveKey(item.ownerModel, groups);
}
