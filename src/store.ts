// The unified harness-state store.
//
// Two persistence layers:
//  1. Session-scoped (the core): the full state is snapshotted via
//     pi.appendEntry("harness-state", ...) after every mutation and
//     reconstructed on session_start from the current branch. Because pi's
//     session tree branches at any entry, navigating /tree to before a
//     refinement and resuming gives rollback for free.
//  2. Durable (the composition seam): exportDurable() writes the active items
//     to a markdown file pi-reflect can read and refine offline, and pi-mem can
//     ingest. Best-effort; the package works without it.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { KIND_LABEL, KIND_ORDER, MS_PER_DAY } from "./types.js";
import { DEFAULT_AUDIENCE, audienceOf } from "./audience.js";
import { detectRecreate, recordRemoval } from "./tombstones.js";
import type {
  AppliedDelta,
  Audience,
  ComponentKind,
  Delta,
  HarnessItem,
  HarnessState,
  MutationAudit,
  MutationOp,
  Provenance,
  SupportInfo,
  TrialDecayPlan,
} from "./types.js";

/** Resolved durable-layer scope for a parsed item. */
export interface ScopeInfo {
  scope: "global" | "project";
  project?: string;
}

const STATE_ENTRY = "harness-state";
const REFINE_ENTRY = "harness-refinement";

/** The snapshot-persist callback every mutating store API takes: hands the
 *  post-mutation state + version to the session branch. The optional `audit`
 *  (issue #51) is the MutationAudit of the batch that produced the snapshot —
 *  passed by applyDeltas and the audience migration only; every bookkeeping
 *  path (keep/drop, prune, durable import, orphan adoption, trial decay)
 *  persists without one, so its entries stay plain `{ state, version }`. */
export type PersistFn = (snapshot: HarnessState, version: number, audit?: MutationAudit) => void;

/** Build the standard persist callback over a pi-like API: every snapshot
 *  lands on the session branch as a `harness-state` custom entry, which is
 *  what makes each mutation /tree-rollback-able. THE definition point of the
 *  entry-type literal for writers (readers use STATE_ENTRY directly) — the
 *  ~10 former inline `pi.appendEntry("harness-state", …)` copies each carried
 *  a silent-restore-break typo risk.
 *
 *  A batch that hands an audit adds it to the entry as `mutation` (actor +
 *  one op per touched item). The key is additive: a snapshot persisted
 *  without an audit is written byte-identically to before, so old branches
 *  and `/tree` rollback need no migration. */
export function makePersist(pi: { appendEntry(type: string, data: unknown): unknown }): PersistFn {
  return (snapshot, ver, audit) =>
    pi.appendEntry(
      STATE_ENTRY,
      audit
        ? { state: snapshot, version: ver, mutation: audit }
        : { state: snapshot, version: ver },
    );
}

export const DEFAULT_DURABLE_PATH = join(homedir(), ".pi", "agent", "harness-state.md");
/** Directory holding per-project durable files: <slug>.md (see projectSlug). */
export const PROJECT_DURABLE_DIR = join(homedir(), ".pi", "agent", "harness-state");

const IMPORTANCE_FLOOR = 0.3;

// Module-scoped state. Rebuilt on every session_start, so it tracks the active
// branch. Mutations are synchronous, so concurrent tool calls cannot interleave
// inside a single mutation.
let state: HarnessState = { items: [] };
let version = 0;

// ---- model binding -------------------------------------------------------
//
// Every item records the model that created it (ownerModel = "provider/id").
// Ownership decides INJECTION (a `model` item is injected only for its
// owner; a `shared` one under every model, see audience.ts) — never who may
// EDIT: since issue #51 any model can update, deactivate or delete any item,
// and the audited entry records actor and owner (applyDeltas). The strict
// owner check survives only as the `crossModel.enabled: false` opt-out
// (applyDeltas' strictOwnership).
//
// The model-facing tools (harness_list / harness_mutate) receive NO ctx, so
// they cannot read the active model at execute time. before_agent_start always
// fires first in a turn WITH ctx.model, so it caches the active key here; the
// tools then read the cache to stamp/filter. Undefined cache (no turn
// started) is treated as "model unknown" — tools fall back gracefully
// (create orphans, list all).
let activeModelKey: string | undefined;

// Same pattern for the session's project slug: the durable-layer stamp for
// scope:"project" deltas that arrive without an explicit slug (the
// model-facing tools have no ctx). Cached once per session_start from ctx.cwd
// so scope stamps are stable no matter where a delta originates.
let sessionProject: string | undefined;

/** Canonical owner key for a model: "provider/id". Accepts the structural
 *  shape of pi-ai's Model (provider + id) without importing the type. */
export function modelKey(m?: { provider: string; id: string }): string | undefined {
  return m ? `${m.provider}/${m.id}` : undefined;
}

/** Cache the active model key (called from before_agent_start). */
export function setActiveModelKey(key: string | undefined): void {
  activeModelKey = key;
}

/** Read the cached active model key (called from the model-facing tools). */
export function getActiveModelKey(): string | undefined {
  return activeModelKey;
}

/** Cache the session's project slug (called from session_start). */
export function setSessionProject(slug: string | undefined): void {
  sessionProject = slug;
}

/** Current store version — bumped by every persisted mutation, reset by
 *  reconstruct. The auto-export loop compares it to detect "store changed
 *  since the last durable export". */
export function getVersion(): number {
  return version;
}

export function getState(): HarnessState {
  return state;
}

/** A defensive deep-enough copy of current state. Use when handing state to
 *  untrusted/external code (e.g. a DeltaProposer) so it cannot mutate the
 *  live store outside applyDeltas. Items are flat EXCEPT the nested
 *  `support` counters — those are cloned too, or a proposer could fabricate
 *  citation/keep/drop evidence by mutating `items[0].support` in place
 *  (review r4341960948). */
export function snapshotState(): HarnessState {
  return {
    items: state.items.map((i) => (i.support ? { ...i, support: { ...i.support } } : { ...i })),
  };
}

export function listItems(kind?: ComponentKind): HarnessItem[] {
  return kind ? state.items.filter((i) => i.kind === kind) : state.items;
}

function genId(): string {
  return `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Clamp an importance to the store's [0,1] range (NaN-safe). Exported for the
 *  viewer, which renders importance read from hand-editable durable layer files
 *  and must apply the same bound as the live store. */
export function clamp(n: number): number {
  // NaN-safe: a non-numeric importance reaching the store (a sloppy direct
  // caller — the tool boundary validates, companion proposers do not go
  // through it) would otherwise compare below the prune floor on the next
  // decay and silently vanish the item; degrade to the create default.
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, n));
}

/** The largest time a JS `Date` can hold (±8,640,000,000,000,000 ms, about
 *  ±273,790 years). Exported so the viewer's id-prefix date and the store's
 *  snapshot timestamps share ONE bound (issue #71). */
export const MAX_DATE_MS = 8_640_000_000_000_000;

/** A timestamp read from disk (a snapshot entry or a durable `support:` line),
 *  kept only when it is a real time inside the `Date` range; anything else
 *  (NaN, negative, 1e300) degrades to `fallback`. A finite number beyond the
 *  range is NOT harmless: `new Date(ms).toISOString()` throws on it, which
 *  500ed `group=date-day` and broke the viewer page (issue #71). */
function saneTime(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_DATE_MS
    ? value
    : fallback;
}

/** Options of applyOne / applyDeltas. */
interface ApplyOptions {
  /** The WRITING SURFACE's trust class (see applyOne). */
  authoredBy?: Provenance;
  /** Audience stamped on a create whose delta omits it (the configured
   *  `crossModel.defaultAudience`); "model" when unset. */
  defaultAudience?: Audience;
  /** Restore the pre-0.26 owner check on update/delete (see assertOwnsItem).
   *  Off by default: any model may maintain any item. */
  strictOwnership?: boolean;
}

/** One applied delta paired with the audit op it contributes to the batch's
 *  MutationAudit (internal to applyDeltas — the public AppliedDelta type is
 *  unchanged). */
interface AppliedWithOp {
  applied: AppliedDelta;
  op: MutationOp;
  /** A delete's tombstone input, carried OUT of applyOne so the batch can
   *  record it only after `persist` succeeded. Recorded inside applyOne, a
   *  failed persist rolled the items back but left the tombstone in place:
   *  a later near-identical create was then treated as a recreate of an item
   *  that still exists (issue #68). */
  removal?: Parameters<typeof recordRemoval>[0];
}

/** Apply a single delta against the in-memory state. Does not persist.
 *  Returns the applied delta plus the audit op naming the touched item's
 *  owner and audience as the batch leaves it.
 *  `actorModel`, when set, is the model driving the turn: it stamps creates
 *  (items whose delta names no owner) and is recorded as the audit's actor.
 *  It restricts update/delete to that model's items ONLY when
 *  `opts.strictOwnership` is set (the `crossModel.enabled: false` opt-out) —
 *  by default any model can maintain any item.
 *  `opts.authoredBy`, when set, is the WRITING SURFACE's trust class: creates
 *  stamp it, and updates flip an item's provenance to it ONLY when the delta
 *  rewrites content (provenance = last content write). The flip only ever
 *  moves trusted → agent, so an agent edit can never upgrade trust; owner
 *  surfaces pass no opts and never stamp (absence = trusted). */
function applyOne(delta: Delta, actorModel?: string, opts?: ApplyOptions): AppliedWithOp {
  if (delta.op === "create") {
    const now = Date.now();
    const item: HarnessItem = {
      id: genId(),
      kind: delta.kind,
      content: delta.content,
      evidence: delta.evidence,
      importance: clamp(delta.importance ?? 0.5),
      active: true,
      // Owner: explicit delta wins; else the actor model; else orphan (""),
      // adopted by the active model on first contact.
      ownerModel: delta.ownerModel ?? actorModel ?? "",
      // Audience: explicit delta wins; else the caller's default
      // (crossModel.defaultAudience); else "model". Always stamped, so a
      // created item never relies on the absent-means-"model" legacy reading.
      audience: delta.audience ?? opts?.defaultAudience ?? DEFAULT_AUDIENCE,
      // Durable-layer scope: global unless the delta says project (which
      // requires a slug — explicit or the cached session slug).
      scope: "global",
      ...(delta.check ? { check: delta.check } : {}),
      createdAt: now,
      updatedAt: now,
    };
    applyDeltaScope(item, delta);
    if (opts?.authoredBy) item.provenance = opts.authoredBy;
    // Recreate detection (tombstones.ts): a create whose content matches a
    // recent removal of the SAME correction carries the lineage's recreate
    // count — server-side support, like every counter (never model-writable).
    const recreates = detectRecreate(delta.kind, delta.content);
    if (recreates !== undefined) item.support = { recreates };
    state.items.push(item);
    return {
      applied: { op: "create", item },
      op: { op: "create", id: item.id, owner: item.ownerModel, audience: audienceOf(item) },
    };
  }

  if (delta.op === "update") {
    const idx = state.items.findIndex((i) => i.id === delta.id);
    if (idx < 0) throw new Error(`update: no item with id ${delta.id}`);
    const before = state.items[idx]!;
    assertOwnsItem("update", delta.id, before, actorModel, opts?.strictOwnership);
    // `updatedAt` is the DECAY PROXY: decayAfterDays and the trial pass read it
    // as "when was this item last worth something", which is why
    // migrateAudience and applyTrialDecay leave it alone. An update that
    // switches ONLY the audience is not a content edit either — the item says
    // the same thing to one model or to all of them — so it keeps the
    // previous stamp. Without this, `/harness share --all` restarted the
    // decayAfterDays window of every item it shared (review L6). Any other
    // field on the delta (content, evidence, importance, active, scope,
    // support, check) still stamps now. ownerModel is deliberately absent
    // from that list: a reassignment is bookkeeping, like adoptOrphans, which
    // leaves updatedAt alone too.
    const audienceOnly =
      delta.audience !== undefined &&
      delta.content === undefined &&
      delta.evidence === undefined &&
      delta.importance === undefined &&
      delta.active === undefined &&
      delta.scope === undefined &&
      delta.support === undefined &&
      delta.check === undefined;
    const after: HarnessItem = {
      ...before,
      content: delta.content ?? before.content,
      evidence: delta.evidence ?? before.evidence,
      importance: clamp(delta.importance ?? before.importance),
      active: delta.active ?? before.active,
      ownerModel: delta.ownerModel ?? before.ownerModel,
      // Audience is set ONLY when the delta carries it: absent keeps whatever
      // the item has (shared stays shared, absent stays absent). A switch to
      // "model" keeps the item with its current owner.
      ...(delta.audience !== undefined ? { audience: delta.audience } : {}),
      // Support counters: replace semantics, like every other optional field.
      // Server-side only (dedupe carries absorbed support onto the keeper);
      // the model-facing tool schema does not expose it.
      support: delta.support ?? before.support,
      // Verification command: replace-or-clear ("" clears), like every
      // optional field.
      ...(delta.check !== undefined
        ? delta.check === ""
          ? { check: undefined }
          : { check: delta.check }
        : { check: before.check }),
      updatedAt: audienceOnly ? before.updatedAt : Date.now(),
    };
    applyDeltaScope(after, delta);
    // Provenance follows the last CONTENT write: an agent-authored rewrite
    // makes the current text agent-authored, so the item loses trust. Updates
    // without content (importance/active/scope/support) never flip it. A
    // `check` write flips it too (0.24.0): a check is EXECUTABLE content —
    // an agent-authored command must not ride a trusted item into the
    // auto-run path (checks.ts gates on provenance), so writing one from an
    // agent surface demotes the item exactly like a content rewrite.
    if (opts?.authoredBy && (delta.content !== undefined || delta.check !== undefined))
      after.provenance = opts.authoredBy;
    state.items[idx] = after;
    return {
      applied: { op: "update", before, after },
      op: { op: "update", id: after.id, owner: after.ownerModel, audience: audienceOf(after) },
    };
  }

  // delete
  const idx = state.items.findIndex((i) => i.id === delta.id);
  if (idx < 0) throw new Error(`delete: no item with id ${delta.id}`);
  assertOwnsItem("delete", delta.id, state.items[idx]!, actorModel, opts?.strictOwnership);
  // Collect the tombstone input (recreate detection): kind + content + whatever
  // recreate count the lineage already had, so a later near-identical create
  // carries the FULL history (see tombstones.ts). applyDeltas records it once
  // the batch has persisted (issue #68).
  const removed = state.items[idx]!;
  state.items.splice(idx, 1);
  return {
    applied: { op: "delete", id: delta.id, reason: delta.reason },
    // The removed item is gone from the snapshot, so its owner and audience
    // are captured HERE — the audit is the only place a deleted foreign item
    // stays attributable.
    op: { op: "delete", id: delta.id, owner: removed.ownerModel, audience: audienceOf(removed) },
    // Tombstone input; applyDeltas records it after persist (issue #68).
    removal: [
      {
        kind: removed.kind,
        content: removed.content,
        recreates: removed.support?.recreates,
      },
    ],
  };
}

/** Stamp a delta's scope onto an item. No-op when the delta is silent about
 *  scope. "project" needs a slug: explicit delta.project (set by
 *  /harness move) or the cached session slug (model-driven scope updates);
 *  throws otherwise so the surrounding applyDeltas rolls the batch back. */
function applyDeltaScope(
  item: HarnessItem,
  delta: { scope?: "global" | "project"; project?: string },
): void {
  if (delta.scope === undefined) return;
  if (delta.scope === "global") {
    item.scope = "global";
    delete item.project;
    return;
  }
  const slug = delta.project ?? sessionProject;
  if (!slug) {
    throw new Error('scope: "project" requires a project slug (no session cwd cached)');
  }
  item.scope = "project";
  item.project = slug;
}

/** Enforce that `actorModel` owns `item` — ONLY in strict-ownership mode
 *  (`crossModel.enabled: false`: the pre-0.26 isolation, restored whole).
 *  No-op otherwise and whenever the actor is unknown (owner surfaces, the
 *  dedupe proposer, a turn without a model). Throws an audited,
 *  rollback-triggering error so the whole batch is refused. */
function assertOwnsItem(
  op: "update" | "delete",
  id: string,
  item: HarnessItem,
  actorModel?: string,
  strict?: boolean,
): void {
  if (!strict || actorModel === undefined) return;
  if (item.ownerModel !== actorModel) {
    throw new Error(
      `${op}: item ${id} is owned by ${item.ownerModel || "(orphan)"}, not the active model ${actorModel}`,
    );
  }
}

/**
 * Apply a batch of deltas. All-or-nothing: if any delta throws, nothing is
 * applied and nothing is persisted. If the PERSIST itself throws (the session
 * cannot record the entry), memory and version are put back to their pre-batch
 * values before the error propagates, so nothing ever lives in the store
 * without its audited entry. Returns the applied deltas.
 *
 * One batch = one persist = one audited entry: the MutationAudit handed to
 * `persist` names the actor (only when `actorModel` is known) and, per applied
 * delta, the touched item's id, owner and audience as the batch left it. This
 * is what makes cross-model maintenance attributable — before issue #51 the
 * actor was recorded nowhere, and a deleted item's owner vanished with it.
 *
 * `opts.authoredBy` (see applyOne) is passed by agent surfaces — the
 * harness_mutate tool and /refine's direct-apply proposers — so their
 * creates/rewrites stamp `provenance: "agent"`; owner surfaces omit it.
 * `opts.defaultAudience` is the audience of creates whose delta omits it.
 * `opts.strictOwnership` restores the pre-0.26 owner check on update/delete.
 */
export function applyDeltas(
  deltas: Delta[],
  persist: PersistFn,
  actorModel?: string,
  opts?: ApplyOptions,
): AppliedDelta[] {
  const snapshotBefore = { items: state.items.map((i) => ({ ...i })) };
  const versionBefore = version;
  const results: AppliedWithOp[] = [];
  try {
    for (const d of deltas) results.push(applyOne(d, actorModel, opts));
  } catch (err) {
    // Roll back in-memory state on failure.
    state = snapshotBefore;
    throw err;
  }
  version += 1;
  // `actor` is omitted (not undefined) when unknown: the entry stays a clean
  // JSON object and readers can tell "no model drove this" from a key check.
  const audit: MutationAudit = {
    ...(actorModel !== undefined ? { actor: actorModel } : {}),
    ops: results.map((r) => r.op),
  };
  try {
    persist(state, version, audit);
  } catch (err) {
    // The snapshot never landed on the branch. Left as it was, the mutation
    // stayed live with NO audited entry and rode into the next unrelated
    // snapshot: a change /tree could never undo, because the tree holds no
    // entry of its own for it (review L3). Roll memory and version back to
    // what the branch last saw, then let the error surface to the caller —
    // the batch lands whole (entry included) or not at all.
    state = snapshotBefore;
    version = versionBefore;
    throw err;
  }
  // The batch landed on the branch: NOW the deletes become tombstones. Before
  // this, a failed persist left them recorded for items that were rolled back
  // into existence, and a later near-identical create inherited a recreate
  // count from a delete that never happened (issue #68).
  for (const r of results) if (r.removal) recordRemoval(r.removal);
  return results.map((r) => r.applied);
}

/** Coerce one salvaged snapshot item into a renderable HarnessItem, or drop
 *  it entirely when the essence (id/kind/content) is unsalvageable. Corrupt
 *  FIELD TYPES used to pass straight through and crash far-away renders —
 *  `importance: "high"` dies at toFixed(2), an unknown kind at per-kind
 *  tallies — so reconstruction normalizes types at the boundary instead. */
function normalizeItem(raw: unknown): HarnessItem | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const i = raw as Partial<HarnessItem> & { kind?: unknown };
  if (typeof i.id !== "string" || !i.id) return undefined;
  if (typeof i.kind !== "string" || !KIND_ORDER.includes(i.kind as ComponentKind)) return undefined;
  if (typeof i.content !== "string") return undefined;
  const now = Date.now();
  const item: HarnessItem = {
    ...i,
    id: i.id,
    kind: i.kind as ComponentKind,
    content: i.content,
    evidence: typeof i.evidence === "string" ? i.evidence : "",
    // Non-numeric importance degrades to the create default, not NaN (a NaN
    // would compare below the prune floor and vanish, or poison toFixed).
    importance: clamp(
      typeof i.importance === "number" && Number.isFinite(i.importance) ? i.importance : 0.5,
    ),
    active: typeof i.active === "boolean" ? i.active : true,
    ownerModel: typeof i.ownerModel === "string" ? i.ownerModel : "",
    createdAt: saneTime(i.createdAt, now),
    updatedAt: saneTime(i.updatedAt, now),
    scope: "global",
  };
  if (i.scope === "project" && i.project) {
    item.scope = "project";
    item.project = i.project;
  } else {
    delete item.project;
  }
  // Support must be a plain object if present; anything else (a corrupt
  // snapshot) drops the field rather than poisoning the digest/list.
  if (i.support === undefined || typeof i.support !== "object") delete item.support;
  // Provenance must be a known trust class; anything else (a corrupt or
  // future-unknown snapshot value) drops the field → trusted.
  if (i.provenance !== "agent" && i.provenance !== "owner") delete item.provenance;
  // Audience must be a known value; anything else (a corrupt or
  // future-unknown snapshot value) drops the field → "model" (an absent
  // audience reads as model-bound, so un-migrated state keeps today's
  // isolation with no special-casing at the call sites).
  if (i.audience !== "shared" && i.audience !== "model") delete item.audience;
  // A check must be a non-empty string (the runner executes it verbatim);
  // anything else drops the field rather than storing a corrupt command.
  if (typeof i.check !== "string" || !i.check) delete item.check;
  return item;
}

/** Reconstruct state from the current branch's last harness-state snapshot. */
export function reconstruct(entries: Iterable<unknown>): void {
  let last: HarnessState | undefined;
  for (const raw of entries) {
    const entry = raw as { type?: string; customType?: string; data?: { state?: HarnessState } };
    if (entry.type === "custom" && entry.customType === STATE_ENTRY && entry.data?.state) {
      last = entry.data.state;
    }
  }
  // Normalize legacy snapshots: missing ownerModel → orphan (""), adopted by
  // the active model on first contact (see adoptOrphans); missing/corrupt
  // scope → "global" (a project item without a slug cannot be placed in a
  // layer, so it falls back to the global durable file).
  state =
    last && Array.isArray(last.items)
      ? {
          // Guard both levels (review finding #5): one corrupt harness-state
          // entry (state without an items array, or non-object items) must not
          // crash the session_start handler — degrade to the salvageable part.
          items: last.items.map(normalizeItem).filter((i): i is HarnessItem => i !== undefined),
        }
      : { items: [] };
  version = 0;
}

/**
 * Age importance of stale items, then prune below the floor.
 *  - decayAfterDays: if set, items whose updatedAt is older than this get
 *    importance -= decayStep (default 0.1) before pruning. Time-since-update
 *    is a weak proxy for staleness; pair with /harness keep|drop for signal.
 *  - Items below IMPORTANCE_FLOOR after decay are removed.
 */
export function decayAndPrune(
  options: { decayAfterDays?: number; decayStep?: number } = {},
  persist: PersistFn,
): { pruned: number; decayed: number } {
  let decayed = 0;
  const step = options.decayStep ?? 0.1;
  const ms = options.decayAfterDays !== undefined ? options.decayAfterDays * MS_PER_DAY : undefined;
  const now = Date.now();
  if (ms !== undefined) {
    for (const i of state.items) {
      if (now - i.updatedAt > ms) {
        i.importance = clamp(i.importance - step);
        decayed += 1;
      }
    }
  }
  const before = state.items.length;
  const prunedItems = state.items.filter((i) => i.importance < IMPORTANCE_FLOOR);
  state.items = state.items.filter((i) => i.importance >= IMPORTANCE_FLOOR);
  const pruned = before - state.items.length;
  if (pruned > 0) {
    recordRemoval(
      prunedItems.map((i) => ({
        kind: i.kind,
        content: i.content,
        recreates: i.support?.recreates,
      })),
    );
  }
  // No-op idempotency (review finding #3): like mergeParsed and adoptOrphans,
  // a prune that changed nothing persists nothing — otherwise every no-op
  // /harness prune appends a harness-state entry of pure /tree noise.
  if (decayed > 0 || pruned > 0) {
    version += 1;
    persist(state, version);
  }
  return { pruned, decayed };
}

/** Apply one trial-decay pass (see decay.ts for the policy; the PLAN is pure,
 *  this is the store side). Like decayAndPrune: direct mutation, `updatedAt`
 *  deliberately NOT touched (a decaying item must not restart its own
 *  staleness window), persist ONCE and only when something changed (no-op
 *  idempotency — a quiet pass appends no /tree noise). Items that vanished
 *  between plan and apply are skipped, not errors. */
export function applyTrialDecay(
  plan: TrialDecayPlan,
  persist: PersistFn,
): { decayed: number; expired: number } {
  let decayed = 0;
  let expired = 0;
  for (const action of plan.actions) {
    const item = state.items.find((i) => i.id === action.id);
    if (!item) continue;
    if (action.op === "decay") {
      item.importance = clamp(action.to);
      decayed += 1;
    } else {
      // Expired trials are removals like any other: tombstone them so a
      // re-learn of the same correction counts as a recreate.
      recordRemoval([
        {
          kind: item.kind,
          content: item.content,
          recreates: item.support?.recreates,
        },
      ]);
      state.items = state.items.filter((i) => i.id !== action.id);
      expired += 1;
    }
  }
  if (decayed > 0 || expired > 0) {
    version += 1;
    persist(state, version);
  }
  return { decayed, expired };
}

/** Nudge an item's importance by delta (clamped to [0,1]) and touch updatedAt.
 *  `opts.support` records WHERE the nudge came from in the item's support
 *  counters (Harness²-style retention evidence): "citation" (the outcome loop
 *  saw the agent cite the item) increments citations + stamps lastCitedAt;
 *  "keep" / "drop" (the human ran /harness keep|drop) increment those. */
export function bumpImportance(
  id: string,
  delta: number,
  persist: PersistFn,
  opts?: { support?: "citation" | "keep" | "drop" },
): HarnessItem | undefined {
  const item = state.items.find((i) => i.id === id);
  if (!item) return undefined;
  item.importance = clamp(item.importance + delta);
  item.updatedAt = Date.now();
  if (opts?.support) {
    const s: SupportInfo = { ...(item.support ?? {}) };
    if (opts.support === "citation") {
      s.citations = (s.citations ?? 0) + 1;
      s.lastCitedAt = item.updatedAt;
    } else if (opts.support === "keep") {
      s.keeps = (s.keeps ?? 0) + 1;
    } else {
      s.drops = (s.drops ?? 0) + 1;
    }
    item.support = s;
  }
  version += 1;
  persist(state, version);
  return item;
}

/** Record deterministic-check outcomes (checks.ts): passes/fails counters,
 *  lastCheckAt + lastCheckOk. Pure support bookkeeping — no importance
 *  change (a pass EARNS retention via hasPositiveSupport; a fail never
 *  deletes, it flags). Persists ONCE per batch, only when anything changed. */
export function recordCheckResults(
  results: Array<{ id: string; ok: boolean }>,
  persist: PersistFn,
): number {
  let changed = 0;
  const now = Date.now();
  for (const r of results) {
    const item = state.items.find((i) => i.id === r.id);
    if (!item) continue;
    const s: SupportInfo = { ...(item.support ?? {}) };
    if (r.ok) s.passes = (s.passes ?? 0) + 1;
    else s.fails = (s.fails ?? 0) + 1;
    s.lastCheckAt = now;
    s.lastCheckOk = r.ok;
    item.support = s;
    changed += 1;
  }
  if (changed > 0) {
    version += 1;
    persist(state, version);
  }
  return changed;
}

/** Sum two support records (dedupe merge: the keeper inherits everything the
 *  absorbed duplicates accumulated). Counters add; lastCitedAt takes the max.
 *  Undefined when both sides are empty, so items stay support-less until the
 *  first real signal. */
export function mergeSupport(a?: SupportInfo, b?: SupportInfo): SupportInfo | undefined {
  if (!a && !b) return undefined;
  const out: SupportInfo = {};
  const citations = (a?.citations ?? 0) + (b?.citations ?? 0);
  const keeps = (a?.keeps ?? 0) + (b?.keeps ?? 0);
  const drops = (a?.drops ?? 0) + (b?.drops ?? 0);
  if (citations > 0) out.citations = citations;
  if (keeps > 0) out.keeps = keeps;
  if (drops > 0) out.drops = drops;
  const last = Math.max(a?.lastCitedAt ?? 0, b?.lastCitedAt ?? 0);
  if (last > 0) out.lastCitedAt = last;
  // Check outcomes: counters add (every verification event counts); the
  // LAST verdict rides its own timestamp (later side wins for lastCheckOk).
  const passes = (a?.passes ?? 0) + (b?.passes ?? 0);
  const fails = (a?.fails ?? 0) + (b?.fails ?? 0);
  if (passes > 0) out.passes = passes;
  if (fails > 0) out.fails = fails;
  const later =
    (a?.lastCheckAt ?? 0) >= (b?.lastCheckAt ?? 0)
      ? { at: a?.lastCheckAt, ok: a?.lastCheckOk }
      : { at: b?.lastCheckAt, ok: b?.lastCheckOk };
  if (later.at) {
    out.lastCheckAt = later.at;
    if (later.ok !== undefined) out.lastCheckOk = later.ok;
  }
  // Recreates measure the lineage ("times this correction came back"), not
  // an additive event count — the max of both sides, never a sum.
  const recreates = Math.max(a?.recreates ?? 0, b?.recreates ?? 0);
  if (recreates > 0) out.recreates = recreates;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Adopt every orphan item (ownerModel === "") to the given model key. This is
 *  the migration policy for legacy snapshots / durable imports / items created
 *  while the active model was unknown: they become owned by the first model to
 *  claim them. Idempotent: a no-op (no persist) when there are no orphans. */
export function adoptOrphans(key: string, persist: PersistFn): number {
  let adopted = 0;
  for (const i of state.items) {
    if (i.ownerModel === "") {
      i.ownerModel = key;
      adopted += 1;
    }
  }
  if (adopted > 0) {
    version += 1;
    persist(state, version);
  }
  return adopted;
}

/** The one-time audience migration (issue #51): stamp `audience: "model"` on
 *  every item whose audience is absent (every pre-0.26 snapshot) or invalid.
 *  Returns the number of stamped items.
 *
 *  Why "model": an absent audience already READS as "model" (audienceOf), so
 *  stamping it changes no behavior at all — it only makes the field explicit.
 *  A blanket "shared" would push stale notes and per-model copies into every
 *  prompt; sharing stays the deliberate, reviewable path (/harness share).
 *
 *  Touches nothing else: no `updatedAt` bump (a stamp is not an edit, and a
 *  bumped item would restart its own staleness window) and no provenance flip.
 *  Like decayAndPrune / adoptOrphans, a run with nothing to stamp persists
 *  nothing (no /tree noise) and does not bump the version. Otherwise ONE
 *  audited entry carries `{ migration: "audience", ops: [one stamp per item] }`
 *  and no actor — no model drove it — so `/tree` to the entry before it
 *  restores a state that behaves identically.
 *
 *  Runs from onSessionStart, right after reconstruct; see lifecycle.ts. */
export function migrateAudience(persist: PersistFn): number {
  const ops: MutationOp[] = [];
  for (const item of state.items) {
    if (item.audience === "shared" || item.audience === "model") continue;
    item.audience = "model";
    ops.push({ op: "stamp", id: item.id, owner: item.ownerModel, audience: "model" });
  }
  if (ops.length === 0) return 0;
  version += 1;
  persist(state, version, { migration: "audience", ops });
  return ops.length;
}

export { STATE_ENTRY, REFINE_ENTRY, IMPORTANCE_FLOOR };

// ---- Durable export (composition seam with pi-reflect / pi-mem) -------------
//
// Two write modes:
//  - exportDurable(path): a FULL single-file snapshot (every active item,
//    both scopes, project items tagged with a `scope:` sub-line so any copy of
//    the file round-trips). Used for explicit-path /harness export and
//    /refine --commit's legacy single-file output.
//  - exportDurableLayers(paths, currentSlug): the LAYERED mode — partitions
//    active items by their own scope: global-scoped → paths.globalPath,
//    project-scoped → paths.projectDir/<slug>.md (one file per slug).

/** Render the durable markdown for a set of items (empty → placeholder). */
function renderDurable(items: HarnessItem[]): string {
  const lines: string[] = ["# Continual Harness State", ""];
  for (const kind of KIND_ORDER) {
    const forKind = items.filter((i) => i.kind === kind);
    if (forKind.length === 0) continue;
    lines.push(`## ${KIND_LABEL[kind]}`, "");
    for (const i of forKind) {
      lines.push(`- **[${i.id}]** (importance ${i.importance.toFixed(2)}) ${i.content}`);
      lines.push(`  - evidence: ${i.evidence}`);
      // Verification command (only when set, so files for check-less stores
      // stay byte-identical to pre-check exports).
      if (i.check) lines.push(`  - check: ${i.check}`);
      if (i.ownerModel) lines.push(`  - model: ${i.ownerModel}`);
      // Audience: only `shared` items carry the sub-line, so files for stores
      // without shared items stay byte-identical to pre-0.26 exports. Safe
      // since issue #51's review fix: an absent line no longer un-shares on
      // import (the live audience stands), so omitting it for model-bound
      // items loses nothing — not even after `/harness share` and a session
      // that ends before its export.
      if (audienceOf(i) === "shared") lines.push("  - audience: shared");
      if (i.scope === "project") lines.push(`  - scope: project (${i.project ?? ""})`);
      // Trust marker: only agent-authored items carry the line, so files for
      // all-trusted stores stay byte-identical to pre-provenance exports.
      if (i.provenance === "agent") lines.push("  - provenance: agent");
      const sup = renderSupport(i.support);
      if (sup) lines.push(`  - support: ${sup}`);
    }
    lines.push("");
  }
  if (lines.length <= 2) lines.push("_(no active items)_", "");
  return lines.join("\n");
}

/** Render an item's support counters as a durable sub-line payload.
 *  Only non-zero counters are written, so a fresh item adds no line at all
 *  (legacy files stay byte-identical until real feedback exists). */
export function renderSupport(s?: SupportInfo): string | undefined {
  if (!s) return undefined;
  const parts: string[] = [];
  if (s.citations) parts.push(`citations=${s.citations}`);
  if (s.keeps) parts.push(`keeps=${s.keeps}`);
  if (s.drops) parts.push(`drops=${s.drops}`);
  if (s.passes) parts.push(`passes=${s.passes}`);
  if (s.fails) parts.push(`fails=${s.fails}`);
  if (s.recreates) parts.push(`recreates=${s.recreates}`);
  if (s.lastCitedAt) parts.push(`last-cited=${new Date(s.lastCitedAt).toISOString()}`);
  if (s.lastCheckAt) parts.push(`last-check=${new Date(s.lastCheckAt).toISOString()}`);
  if (s.lastCheckOk !== undefined) parts.push(`last-check-ok=${s.lastCheckOk}`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

const RE_SUPPORT = /^\s+-\s+support:\s*(.*)$/i;

/** Parse a durable `support:` sub-line payload back into SupportInfo.
 *  Tolerant: unknown tokens are ignored; malformed numbers degrade to
 *  omission (a bad file must never crash an import). */
export function parseSupport(line: string): SupportInfo | undefined {
  const out: SupportInfo = {};
  for (const tok of line.split(/\s+/).filter(Boolean)) {
    const m = tok.match(/^(citations|keeps|drops|passes|fails|recreates)=(\d+)$/);
    if (m) {
      const n = Number(m[2]);
      if (n > 0)
        out[m[1] as "citations" | "keeps" | "drops" | "passes" | "fails" | "recreates"] = n;
      continue;
    }
    const lc = tok.match(/^last-cited=(.+)$/);
    if (lc) {
      const t = Date.parse(lc[1]!);
      if (saneTime(t, 0) > 0) out.lastCitedAt = t;
      continue;
    }
    const ck = tok.match(/^last-check=(.+)$/);
    if (ck) {
      const t = Date.parse(ck[1]!);
      if (saneTime(t, 0) > 0) out.lastCheckAt = t;
      continue;
    }
    const ok = tok.match(/^last-check-ok=(true|false)$/);
    if (ok) out.lastCheckOk = ok[1] === "true";
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function writeFileDur(path: string, body: string): Promise<void> {
  // mkdir errors propagate (not swallowed): an EPERM here is the real cause
  // of the failed export and far more diagnosable than the writeFile error
  // it would defer it to.
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, "utf8");
}

export async function exportDurable(path = DEFAULT_DURABLE_PATH): Promise<string> {
  await writeFileDur(path, renderDurable(state.items.filter((i) => i.active)));
  return path;
}

/** Where the layered export writes each project's items. */
export interface LayerPaths {
  globalPath: string;
  projectDir: string;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Layered export: global file always; one file per project slug that has
 * active items; the CURRENT session's project file is also rewritten when it
 * already exists on disk (so deleting the last project item empties that
 * layer instead of leaving a stale file that auto-import would resurrect).
 * Project files the store has no items for are never created.
 */
export async function exportDurableLayers(
  paths: LayerPaths,
  currentSlug?: string,
): Promise<string[]> {
  const active = state.items.filter((i) => i.active);
  const globalItems = active.filter((i) => !(i.scope === "project" && i.project));
  const bySlug = new Map<string, HarnessItem[]>();
  for (const i of active) {
    if (i.scope === "project" && i.project) {
      const arr = bySlug.get(i.project) ?? [];
      arr.push(i);
      bySlug.set(i.project, arr);
    }
  }
  const written: string[] = [];
  await writeFileDur(paths.globalPath, renderDurable(globalItems));
  written.push(paths.globalPath);
  const slugs = new Set(bySlug.keys());
  if (currentSlug) slugs.add(currentSlug);
  for (const slug of slugs) {
    const file = join(paths.projectDir, `${slug}.md`);
    const items = bySlug.get(slug) ?? [];
    // Don't create empty per-project files as a side effect of visiting.
    if (items.length === 0 && !(await fileExists(file))) continue;
    await writeFileDur(file, renderDurable(items));
    written.push(file);
  }
  return written;
}

// ---- Durable import (round-trip seam with pi-reflect) ---------------------
//
// exportDurable() is write-only by design. reconstructFromDurable() closes the
// loop: it parses the markdown back into items and merges them into the live
// store, so offline edits pi-reflect makes to harness-state.md flow back in.
//
// Merge semantics (predictable, loss-free by default):
//   - parsed item whose id matches an existing item → UPDATE in place
//     (durable wins on content/evidence/importance/owner/scope; on the
//     audience ONLY when the file carries an explicit `audience:` line — an
//     item without the line keeps its live audience, see applyImportUpdate;
//     reactivated; createdAt kept). When nothing actually differs the update
//     is a NO-OP — no version bump, no persist — so repeated imports (and the
//     opt-in session_start auto-import) stay idempotent and don't spam the tree.
//   - parsed item with a new/foreign id → CREATE, stamped with the audience
//     its line names, else "model".
//   - items in the store but absent from the file → KEPT by default.
//     Pass { prune: true } to also drop active items whose id is not in the
//     file (inactive items are always preserved — the durable export never
//     contains them, so they cannot have been "deleted" by pi-reflect).

export interface DurableImportResult {
  /** Distinct items successfully parsed from the file(s): an id present in
   *  several layers counts once (global + project copies are ONE item). */
  imported: number;
  created: number;
  updated: number;
  /** Only non-zero when { prune: true }. */
  pruned: number;
  /** True if the file did not exist (no-op). */
  missingFile: boolean;
  /** Ids of the items this import CREATED (may be brand-new h_… ids). */
  createdIds: string[];
  /** Ids of the items this import UPDATED in place (durable won). */
  updatedIds: string[];
  /** Layers that could not be READ (EACCES, EISDIR, …) when the caller passed
   *  { skipReadErrors: true }; the healthy layers still imported. Absent in
   *  the default throw-on-error mode and when every layer was readable. */
  readErrors?: Array<{ path: string; error: string }>;
}

export interface ParsedItem {
  id?: string;
  kind: ComponentKind;
  importance: number;
  content: string;
  evidence: string;
  ownerModel?: string;
  /** Parsed from an `audience: shared|model` sub-line. Absent when the file
   *  carries no known line (legacy files, a hand-edited file, a typo): on
   *  import that means "the file says nothing" — a live item keeps its
   *  audience, a created one is model-bound. */
  audience?: Audience;
  /** Only set when the file carries an explicit `scope:` sub-line. */
  scope?: "global" | "project";
  project?: string;
  /** Parsed from a `support:` sub-line (post-adoption feedback counters). */
  support?: SupportInfo | undefined;
  /** Parsed from a `provenance: agent|owner` sub-line. Absent = trusted
   *  (legacy files, or a hand-edited file that removed the line). */
  provenance?: Provenance | undefined;
  /** Parsed from a `check:` sub-line. Absent = no check (durable import
   *  CLEARS a live check when the line is gone — hand-deleting the line is
   *  the documented way to drop a check, same as provenance). */
  check?: string | undefined;
}

// Section title → kind. Exact export titles first, then tolerant keyword
// fallbacks so pi-reflect's edits to headings still parse.
const TITLE_TO_KIND: Array<[RegExp, ComponentKind]> = [
  [/supplemental prompt notes/i, "prompt"],
  [/memory facts/i, "memory"],
  [/skill descriptions/i, "skill"],
  [/sub-?agent specs/i, "subagent"],
  [/\bprompt\b/i, "prompt"],
  [/\bmemory\b/i, "memory"],
  [/\bskills?\b/i, "skill"],
  [/\bsub-?agents?\b/i, "subagent"],
];

function titleToKind(title: string): ComponentKind | undefined {
  for (const [re, kind] of TITLE_TO_KIND) if (re.test(title)) return kind;
  return undefined;
}

const RE_H2 = /^##\s+(.*)$/;
const RE_ID_BULLET = /^-\s+\*\*\[([^\]]+)\]\*\*\s*\(importance\s+([\d.]+)\)\s*(.*)$/;
const RE_PLAIN_BULLET = /^-\s+(.+)$/;
const RE_EVIDENCE = /^\s+-\s+evidence:\s*(.*)$/i;
const RE_CHECK = /^\s+-\s+check:\s+(.+)$/i;
const RE_MODEL = /^\s+-\s+model:\s*(.*)$/i;
const RE_AUDIENCE = /^\s+-\s+audience:\s*(.*)$/i;
const RE_SCOPE = /^\s+-\s+scope:\s*(global|project)\b\s*(?:\(([^)]*)\))?/i;
const RE_PROVENANCE = /^\s+-\s+provenance:\s*(agent|owner)\s*$/i;

/** Parse a durable markdown export into items. Tolerant of pi-reflect's edits. */
export function parseDurable(text: string): ParsedItem[] {
  const out: ParsedItem[] = [];
  let kind: ComponentKind | undefined;
  let pending: ParsedItem | null = null;
  const flush = (): void => {
    if (pending?.content) out.push(pending);
    pending = null;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    const h2 = line.match(RE_H2);
    if (h2) {
      flush();
      kind = titleToKind(h2[1]!.trim());
      continue;
    }
    if (/^#/.test(line)) {
      flush(); // any other header (h1, h3, …)
      continue;
    }
    if (!kind) continue; // ignore bullets outside a known section

    const ev = line.match(RE_EVIDENCE);
    if (ev) {
      if (pending) pending.evidence = ev[1]!.trim();
      continue;
    }

    const chk = line.match(RE_CHECK);
    if (chk) {
      if (pending) pending.check = chk[1]!.trim();
      continue;
    }

    const mdl = line.match(RE_MODEL);
    if (mdl) {
      if (pending) pending.ownerModel = mdl[1]!.trim();
      continue;
    }

    const aud = line.match(RE_AUDIENCE);
    if (aud) {
      // Case-insensitive like the other sub-lines; anything but the two
      // known values is IGNORED, i.e. counts as no line at all: the item
      // keeps its live audience (see applyImportUpdate). A hand-edited typo
      // can therefore never widen an item's audience, and never crashes an
      // import.
      const value = aud[1]!.trim().toLowerCase();
      if (pending && (value === "shared" || value === "model")) pending.audience = value;
      continue;
    }

    const scp = line.match(RE_SCOPE);
    if (scp) {
      if (pending) {
        if (scp[1]!.toLowerCase() === "project") {
          pending.scope = "project";
          const slug = (scp[2] ?? "").trim();
          if (slug) pending.project = slug;
        } else {
          pending.scope = "global";
        }
      }
      continue;
    }

    const sup = line.match(RE_SUPPORT);
    if (sup) {
      if (pending) pending.support = parseSupport(sup[1]!);
      continue;
    }

    const prov = line.match(RE_PROVENANCE);
    if (prov) {
      if (pending) pending.provenance = prov[1]!.toLowerCase() as Provenance;
      continue;
    }

    const idm = line.match(RE_ID_BULLET);
    if (idm) {
      flush();
      const imp = Number(idm[2]!);
      pending = {
        id: idm[1]!.trim(),
        kind,
        importance: Number.isNaN(imp) ? 0.5 : imp,
        content: idm[3]!.trim(),
        evidence: "",
      };
      continue;
    }

    const pm = line.match(RE_PLAIN_BULLET);
    if (pm) {
      flush();
      const body = pm[1]!.trim();
      const idInBody = body.match(/^\*\*\[([^\]]+)\]\*\*/);
      pending = {
        kind,
        importance: 0.5,
        content: body.replace(/^\*\*\[([^\]]+)\]\*\*\s*/, "").trim(),
        evidence: "",
      };
      if (idInBody) pending.id = idInBody[1]!.trim();
    }
  }
  flush();
  return out.filter((p) => p.content && !/^\(?no active items\)?$/i.test(p.content));
}

/** Lookups + bookkeeping shared by the merge phases (built by prepareMerge). */
interface MergeLookups {
  /** Ids the file(s) name explicitly (prune's "present in file" set). */
  fileIds: Set<string>;
  existingById: Map<string, HarnessItem>;
  // Content fallback (review finding #4): id-less bullets and foreign
  // (non-h_) ids never hit the id map, so import→import of the same file
  // without an export in between used to duplicate the item every time.
  // Matching kind+content folds the re-import into the item the first import
  // created. Keyed with the kind prefix so content cannot collide across kinds.
  existingByContent: Map<string, HarnessItem>;
  /** Store ids any parsed line resolved to (id match, content match, or
   *  create): with --prune these count as "present in the file" even when the
   *  file never named the id (an id-less bullet carries no fileIds entry). */
  touchedIds: Set<string>;
  /** Active ids before the import (prune never touches items created mid-import). */
  preActiveIds: Set<string>;
  /** Distinct parsed items: an explicit id folding across layers (the normal
   *  global-then-project collision) is ONE item, not one per copy; bullets
   *  without an id are always separate items (create assigns fresh ids). */
  distinct: number;
}

function prepareMerge(parsed: Array<ParsedItem & ScopeInfo>): MergeLookups {
  const lookups: MergeLookups = {
    fileIds: new Set(parsed.map((p) => p.id).filter((id): id is string => Boolean(id))),
    existingById: new Map(state.items.map((i) => [i.id, i] as const)),
    existingByContent: new Map(state.items.map((i) => [`${i.kind}${i.content}`, i] as const)),
    touchedIds: new Set<string>(),
    preActiveIds: new Set(state.items.filter((i) => i.active).map((i) => i.id)),
    distinct: 0,
  };
  const seenIds = new Set<string>();
  for (const p of parsed) {
    if (p.id) {
      if (!seenIds.has(p.id)) {
        seenIds.add(p.id);
        lookups.distinct += 1;
      }
    } else lookups.distinct += 1;
  }
  return lookups;
}

/** Find the live item a parsed line matches: by explicit id, else by
 *  kind+content (the re-import fold — see MergeLookups.existingByContent). */
function matchExisting(p: ParsedItem & ScopeInfo, lookups: MergeLookups): HarnessItem | undefined {
  return (
    (p.id ? lookups.existingById.get(p.id) : undefined) ??
    lookups.existingByContent.get(`${p.kind}${p.content}`)
  );
}

/** Durable-wins update of an existing item in place. Returns true when the
 *  live item actually differed (a no-op changes nothing and persists nothing). */
function applyImportUpdate(existing: HarnessItem, p: ParsedItem & ScopeInfo, now: number): boolean {
  const importance = clamp(p.importance);
  const ownerModel = p.ownerModel ?? "";
  // Audience: THE FILE WINS ONLY WHEN IT CARRIES AN EXPLICIT LINE. The export
  // writes the line for shared items only, so an absent line is not a vote for
  // "model" — it means "this writer does not know the sub-line". Reading it
  // as "model" used to un-share silently: with autoImport on, a session that
  // ended before its turn_end export left a file without the new lines and
  // the next session_start sync reverted every fresh share; a pi-reflect
  // rewrite or a 0.25.1 install re-exporting the file did the same (review
  // M1). So an item without the line keeps its LIVE audience, and only
  // `audience: shared` / `audience: model` in the file switches it.
  const fileAudience = p.audience ?? audienceOf(existing);
  // Durable wins; reactivate; keep createdAt. Idempotent imports skip the
  // write (and the persist) when the live item already matches the file.
  const unchanged =
    existing.content === p.content &&
    existing.evidence === p.evidence &&
    existing.importance === importance &&
    existing.active &&
    existing.ownerModel === ownerModel &&
    audienceOf(existing) === fileAudience &&
    (existing.scope ?? "global") === p.scope &&
    (existing.scope === "project" ? existing.project : undefined) === p.project &&
    supportEqual(existing.support, p.support) &&
    // Provenance compares by exact value (absent on BOTH sides = trusted).
    existing.provenance === p.provenance &&
    // Check compares the same way (absent on both sides = no check).
    (existing.check ?? undefined) === (p.check || undefined);
  if (unchanged) return false;
  existing.content = p.content;
  existing.evidence = p.evidence;
  existing.importance = importance;
  existing.active = true;
  // Durable wins on owner too: a present tag sets the owner; an absent tag
  // (e.g. pi-reflect stripped it) orphans the item so it's adopted by the
  // active model on first contact — matching the documented round-trip.
  existing.ownerModel = ownerModel;
  // Written only from an explicit line, and then explicitly ("shared" or
  // "model"): the field is never deleted here. Un-sharing from the file is
  // therefore `audience: model`, never a missing line.
  if (p.audience !== undefined) existing.audience = p.audience;
  existing.scope = p.scope;
  if (p.scope === "project" && p.project) existing.project = p.project;
  else delete existing.project;
  // Durable wins on support too (offline edits / cross-session sync).
  if (p.support) existing.support = p.support;
  else delete existing.support;
  // Durable wins on provenance as well: a present sub-line stamps the class;
  // an absent line clears to trusted. Hand-deleting the `- provenance: agent`
  // line is therefore the documented way for an owner to trust an item.
  if (p.provenance) existing.provenance = p.provenance;
  else delete existing.provenance;
  // Durable wins on the check too: a present line sets the command (a
  // hand-written line is the owner approving it — trusted surface); an
  // absent line clears it, like every other optional sub-line.
  if (p.check) existing.check = p.check;
  else delete existing.check;
  existing.updatedAt = now;
  return true;
}

/** Create a new item for a parsed line, registering it in both lookups so a
 *  later copy of the same item (another layer's id collision, or a repeated
 *  id-less bullet) UPDATES the item we just created instead of duplicating it.
 *  Returns the created id. */
function applyImportCreate(p: ParsedItem & ScopeInfo, now: number, lookups: MergeLookups): string {
  const id = p.id && /^h_/.test(p.id) ? p.id : genId();
  state.items.push({
    id,
    kind: p.kind,
    content: p.content,
    evidence: p.evidence,
    importance: clamp(p.importance),
    active: true,
    ownerModel: p.ownerModel ?? "",
    // Stamped explicitly (the line's value, else "model"): an imported item
    // must never lack the field, or the next session start would write a
    // migration entry for it — the one-time migration stays one-time only
    // while every path that adds items stamps the audience.
    audience: p.audience ?? DEFAULT_AUDIENCE,
    ...(p.scope === "project" && p.project
      ? { scope: "project" as const, project: p.project }
      : { scope: "global" as const }),
    ...(p.support ? { support: p.support } : {}),
    ...(p.provenance ? { provenance: p.provenance } : {}),
    ...(p.check ? { check: p.check } : {}),
    createdAt: now,
    updatedAt: now,
  });
  const created = state.items[state.items.length - 1]!;
  if (p.id) lookups.existingById.set(p.id, created);
  lookups.existingByContent.set(`${p.kind}${p.content}`, created);
  return id;
}

/** --prune semantics: drop items that were active before the import and are
 *  absent from EVERY layer (union over the file's explicit ids and every line
 *  that resolved to a live item). Inactive items are never touched. Removals
 *  are tombstoned like every removal path (the item went away — usually
 *  deleted in ANOTHER session, which recorded its own tombstone; the fold's
 *  max-semantics keep the count honest either way). */
function pruneAbsent(lookups: MergeLookups): number {
  const keep = (i: HarnessItem): boolean => {
    if (!i.active) return true; // inactive items are never touched by durable I/O
    if (!lookups.preActiveIds.has(i.id)) return true; // created during this import
    if (lookups.fileIds.has(i.id)) return true; // present in the file
    if (lookups.touchedIds.has(i.id)) return true; // matched by content (id-less / foreign id)
    return false; // was active before, absent from the file → drop
  };
  const before = state.items.length;
  const removedItems = state.items.filter((i) => !keep(i));
  state.items = state.items.filter(keep);
  if (removedItems.length > 0) {
    recordRemoval(
      removedItems.map((i) => ({
        kind: i.kind,
        content: i.content,
        recreates: i.support?.recreates,
      })),
    );
  }
  return before - state.items.length;
}

/** Merge parsed items (with fully-resolved scope) into the live store.
 *  Shared by the single-file and layered import paths. */
function mergeParsed(
  parsed: Array<ParsedItem & ScopeInfo>,
  options: { prune?: boolean },
  persist: PersistFn,
): DurableImportResult {
  const lookups = prepareMerge(parsed);
  let created = 0;
  let updated = 0;
  let dirty = false;
  const createdIds: string[] = [];
  const updatedIds: string[] = [];
  const now = Date.now();
  for (const p of parsed) {
    const existing = matchExisting(p, lookups);
    if (existing) {
      lookups.touchedIds.add(existing.id);
      if (applyImportUpdate(existing, p, now)) {
        updated += 1;
        updatedIds.push(existing.id);
        dirty = true;
      }
      // A content-matched line that named a foreign id: register it so a
      // second copy of that id later in the same import id-matches instead
      // of content-matching again (same dedupe as the create branch below).
      if (p.id) lookups.existingById.set(p.id, existing);
    } else {
      createdIds.push(applyImportCreate(p, now, lookups));
      created += 1;
      dirty = true;
    }
  }

  let pruned = 0;
  if (options.prune) {
    pruned = pruneAbsent(lookups);
    if (pruned > 0) dirty = true;
  }

  if (!dirty)
    return {
      imported: lookups.distinct,
      created,
      updated,
      pruned,
      missingFile: false,
      createdIds,
      updatedIds,
    };
  version += 1;
  persist(state, version);
  return {
    imported: lookups.distinct,
    created,
    updated,
    pruned,
    missingFile: false,
    createdIds,
    updatedIds,
  };
}

/** Structurally compare two optional support records (field-wise, so a
 *  missing key equals an explicitly-zero key — renders never emit zeros). */
function supportEqual(a: SupportInfo | undefined, b: SupportInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    (a.citations ?? 0) === (b.citations ?? 0) &&
    (a.keeps ?? 0) === (b.keeps ?? 0) &&
    (a.drops ?? 0) === (b.drops ?? 0) &&
    (a.lastCitedAt ?? 0) === (b.lastCitedAt ?? 0) &&
    (a.passes ?? 0) === (b.passes ?? 0) &&
    (a.fails ?? 0) === (b.fails ?? 0) &&
    (a.lastCheckAt ?? 0) === (b.lastCheckAt ?? 0) &&
    (a.lastCheckOk ?? undefined) === (b.lastCheckOk ?? undefined) &&
    (a.recreates ?? 0) === (b.recreates ?? 0)
  );
}

/** Resolve a parsed item's scope against the layer default (for items without
 *  an explicit `scope:` sub-line: the layer they were read from decides).
 *  A `scope: project` tag without any resolvable slug degrades to global —
 *  the invariant is scope==="project" ⟹ project (a slugless project item
 *  could not be placed in any layer file). */
function withDefaultScope(p: ParsedItem, def: ScopeInfo): ParsedItem & ScopeInfo {
  if (p.scope === "project") {
    const project = p.project ?? def.project;
    return project ? { ...p, scope: "project", project } : { ...p, scope: "global" };
  }
  if (p.scope === "global") return { ...p, scope: "global" };
  return { ...p, ...def };
}

/** Read a durable layer file. Returns null for a genuinely missing file
 *  (ENOENT — the expected fresh-install state); any other read error
 *  (EACCES, EISDIR, …) propagates so the caller reports the real cause
 *  instead of misdiagnosing it as "no durable files yet". */
async function readDurableFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Parse the durable file and merge it into the live store, then persist a
 * snapshot. Untagged items adopt `options.defaultScope` — the layer the path
 * represents (see config.ts defaultScopeForPath: the global file → global, a
 * project-dir file → that project); it defaults to global (single-file
 * semantics). See the file-level comment above for merge semantics.
 */
export async function reconstructFromDurable(
  path: string,
  options: { prune?: boolean; defaultScope?: ScopeInfo },
  persist: PersistFn,
): Promise<DurableImportResult> {
  const text = await readDurableFile(path);
  if (text === null) {
    return {
      imported: 0,
      created: 0,
      updated: 0,
      pruned: 0,
      missingFile: true,
      createdIds: [],
      updatedIds: [],
    };
  }
  return mergeParsed(
    parseDurable(text).map((p) => withDefaultScope(p, options.defaultScope ?? { scope: "global" })),
    options,
    persist,
  );
}

/** One layer of a layered import: items without an explicit `scope:` sub-line
 *  adopt this layer's scope (the global file → global; a project file → that
 *  project's slug). */
export interface LayerFile {
  path: string;
  defaultScope: ScopeInfo;
}

/**
 * Layered import (issue #7): read every layer file that exists, then merge
 * ALL of them in one pass — so { prune: true } drops only items absent from
 * EVERY layer (union semantics), not from each file in turn. Earlier layers
 * lose id collisions to later ones; callers pass the global file first so the
 * project layer wins on conflicts.
 *
 * Read errors: by default a non-ENOENT read error propagates (the manual
 * import path must surface the real cause). Pass { skipReadErrors: true }
 * for the auto-sync path: unreadable layers are recorded in `readErrors`
 * and skipped, so one bad layer neither blocks the healthy ones nor crashes
 * the session_start handler — the caller decides how to surface it.
 */
export async function importDurableLayers(
  files: LayerFile[],
  options: { prune?: boolean },
  persist: PersistFn,
  opts?: { skipReadErrors?: boolean },
): Promise<DurableImportResult> {
  const all: Array<ParsedItem & ScopeInfo> = [];
  const readErrors: Array<{ path: string; error: string }> = [];
  let foundAny = false;
  for (const f of files) {
    let text: string | null;
    try {
      // A layer file that does not exist is skipped (fresh installs); a real
      // read error is handled per `opts` (see the function comment).
      text = await readDurableFile(f.path);
    } catch (err) {
      if (!opts?.skipReadErrors) throw err;
      readErrors.push({ path: f.path, error: (err as Error).message });
      continue;
    }
    if (text === null) continue;
    foundAny = true;
    for (const p of parseDurable(text)) all.push(withDefaultScope(p, f.defaultScope));
  }
  if (!foundAny && readErrors.length === 0)
    return {
      imported: 0,
      created: 0,
      updated: 0,
      pruned: 0,
      missingFile: true,
      createdIds: [],
      updatedIds: [],
    };
  const res = mergeParsed(all, options, persist);
  return readErrors.length > 0 ? { ...res, readErrors } : res;
}
