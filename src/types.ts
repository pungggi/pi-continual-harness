// Continual Harness — core types.
//
// Design notes (see README for the full rationale):
//  - Four components per Continual Harness (arXiv 2605.09998): prompt, memory,
//    skill, sub-agent spec. Each item carries `evidence` grounding it in the
//    trajectory and an `importance` fitness signal (ACE-style).
//  - Mutations are expressed as structured CRUD deltas, never as prose prompt
//    rewrites. This follows ACE (arXiv 2510.04618): itemized, deterministic
//    merges prevent context collapse and brevity bias.
//  - The store is session-scoped (reset-free, online). A durable markdown
//    export is the composition seam with pi-reflect / pi-mem (see store.ts).

/** The four Continual Harness components, as the schema enum order. The one
 *  list every module derives from (schemas.ts's enum, select.ts's KIND_ORDER,
 *  the durable renderer's section order) — import, never re-enumerate. */
export const KIND_VALUES = ["prompt", "memory", "skill", "subagent"] as const;

/** The four Continual Harness components. */
export type ComponentKind = (typeof KIND_VALUES)[number];

/** Canonical kind iteration order (durable sections, injection sections,
 *  per-kind tallies). Same members as KIND_VALUES; named separately because
 *  it is an ORDER, not an enum. */
export const KIND_ORDER: ComponentKind[] = [...KIND_VALUES];

/** Milliseconds in one day — shared by age/staleness conversions in store,
 *  decay, and tombstones. */
export const MS_PER_DAY = 86_400_000;

/** `/harness keep|drop` importance nudge magnitude. The lifecycle classifier
 *  (corpus.ts) reads ±this value from snapshot diffs, so the bump and the
 *  classification must come from the same constant (review of the former
 *  harness.ts/corpus.ts hand-synced pair). */
export const KEEP_DROP_BUMP = 0.1;

/**
 * Injection audience of an item (issue #51, Option C). "shared": a
 * model-agnostic lesson, injected under EVERY model and maintainable from
 * every model (one correction, one item). "model" (the default): injected
 * only for its owner's effective key (its `ownerModel`, or that model's
 * group under `crossModel.modelGroups`), so one model's quirks never leak
 * into another's context — but still maintainable from every model. The one list the tool
 * schemas derive their enum from (schemas.ts). Read an item's audience through
 * audienceOf() (src/audience.ts), never by comparing the raw field: an absent
 * value (legacy snapshots, durable files without the sub-line) IS "model".
 */
export const AUDIENCE_VALUES = ["shared", "model"] as const;

export type Audience = (typeof AUDIENCE_VALUES)[number];

/**
 * Provenance trust classes for harness items (Protect-Context pattern: the
 * agent's own notes are DATA, not owner instructions). "agent" marks an item
 * whose content was last written by the model itself (harness_mutate or a
 * /refine proposer); absence means trusted — owner-authored content, legacy
 * snapshots, and durable files without the marker all stay trusted with no
 * migration. The field is stamped SERVER-SIDE only: the model-facing tool
 * schema never exposes it, and agent writes can only ever flip trusted →
 * agent (never back), so provenance can lose trust but never gain it.
 */
export type Provenance = "owner" | "agent";

/** The shipped provenance policy gates (harness.json `provenance`). Stamping
 *  always runs; these knobs gate only the PRESENTATION: `label` renders the
 *  unverified marker + intro line and list chips, `priority` makes trusted
 *  items win injection-budget contention (see select.ts). Both default on. */
export interface NormalizedProvenance {
  label: boolean;
  priority: boolean;
}

export const DEFAULT_PROVENANCE: NormalizedProvenance = { label: true, priority: true };

/** Resolve a (possibly partial / absent / malformed) provenance config against
 *  the defaults. Defensive, like normalizeInjection: only an explicit boolean
 *  `false` disables a gate; anything else keeps the default-on behavior. */
export function normalizeProvenance(raw?: unknown): NormalizedProvenance {
  const v = (raw ?? {}) as { label?: unknown; priority?: unknown };
  return {
    label: v.label !== false,
    priority: v.priority !== false,
  };
}

/** Minimal loose shape of a pi session entry, shared by every branch walker
 *  (refine evidence, outcome scanning, status/corpus audit walks). Kept
 *  structural on purpose: pi's real entry types are richer and versioned;
 *  walkers only read these fields. Message content is a plain string OR a
 *  block array depending on the message source — never assume either. */
export type AnyEntry = {
  type?: string;
  customType?: string;
  message?: {
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  };
  data?: {
    state?: HarnessState;
    source?: string;
    proposer?: string;
    applied?: unknown;
    appliedDeltas?: unknown[];
    startedAt?: number;
  };
};

/**
 * Post-adoption support signals (Harness², arXiv 2610.14224: a lesson should
 * be retained when supported by execution evidence, not by the mere fact of
 * creation). Counters accumulate over the item's life and feed the refine
 * digest (lessons.ts) and `/harness list -f`. Optional everywhere: legacy
 * snapshots and durable files simply have no support yet.
 */
export type SupportInfo = {
  /** Completed turns in which the agent cited this item's [h_xxxx] tag. */
  citations?: number;
  /** Times a human ran `/harness keep` on the item. */
  keeps?: number;
  /** Times a human ran `/harness drop` on the item. */
  drops?: number;
  /** Last citation time (ms epoch). */
  lastCitedAt?: number;
  /** Times the item's `check` command exited 0 (deterministic verification,
   *    checks.ts). A pass is EARNED support: it exempts the item from trial
   *  decay exactly like a citation or keep. */
  passes?: number;
  /** Times the item's `check` command exited non-zero. A fail never deletes
   *  anything by itself — it flags the item in the digest and /harness status
   *  (the correction is provably not holding; rewrite or encode it better). */
  fails?: number;
  /** Last check time (ms epoch). */
  lastCheckAt?: number;
  /** Whether the LAST check passed — the freshest verification verdict. */
  lastCheckOk?: boolean;
  /** Times this correction was REMOVED and later re-created with
   *  near-identical content (tombstones.ts). >= 2 is the graduation signal:
   *  prose that keeps coming back wants to become a `check` command. */
  recreates?: number;
};

/** A single item in the unified harness store. */
export interface HarnessItem {
  id: string;
  kind: ComponentKind;
  /** Payload: a prompt note, a memory fact, a skill description, or a sub-agent spec. */
  content: string;
  /** Why this item exists, grounded in trajectory evidence. Required for every create. */
  evidence: string;
  /** Fitness signal in [0,1]. Items below a threshold can be pruned/deactivated. */
  importance: number;
  /** Whether the item is injected into the system prompt each turn. */
  active: boolean;
  /**
   * The model this item belongs to, as "provider/id". Empty string = orphan
   * (not yet adopted by any model). Ownership decides INJECTION (a `model`
   * item is injected only for its owner's effective key: this model, or its
   * model group; a `shared` one under every model),
   * who created the item, and the per-owner tallies — never who may edit it:
   * any model can maintain any item (issue #51). Orphans are adopted by the
   * active model on first contact (see store.ts).
   */
  ownerModel: string;
  /**
   * Injection audience (see Audience). Stamped server-side on every create
   * (the delta's value, else the configured default) and switchable through
   * update deltas; absent = "model" (legacy snapshots, durable files without
   * the `audience:` sub-line). Read it through audienceOf() / isVisibleTo().
   */
  audience?: Audience | undefined;
  /**
   * Durable-layer scope: "global" (default) → the shared durable file
   * (~/.pi/agent/harness-state.md); "project" → the per-project file
   * (~/.pi/agent/harness-state/<slug>.md). Scope decides WHERE an item is
   * exported / imported from — it does NOT affect per-turn injection.
   * Undefined is treated as "global" (legacy snapshots / durable files).
   */
  scope?: "global" | "project";
  /** Project slug (see projectSlug in config.ts); set iff scope === "project". */
  project?: string;
  /** Post-adoption support signals (see SupportInfo). Absent = no feedback yet. */
  support?: SupportInfo | undefined;
  /** Trust class of the item's CURRENT content (see Provenance). Absent =
   *  trusted: owner-authored, or legacy. Stamped server-side only — the
   *  model can never set it. */
  provenance?: Provenance | undefined;
  /** Optional shell command whose exit code DETERMINISTICALLY verifies this
   *  item's claim (exit 0 = the correction holds; any other exit = it does
   *  not). The graduation path: recurring prose corrections should become
   *  checks. Proposed through deltas like content, but a check WRITTEN by an
   *  agent surface flips provenance to "agent" (see applyOne) — so an
   *  agent-authored command is never auto-executed; it runs only via the
   *  explicit `/harness check`, or automatically once the item is trusted
   *  (durable hand-edit is the documented trust path). */
  check?: string | undefined;
  createdAt: number;
  updatedAt: number;
}

/** One trial-decay decision for a stale on-trial item (see decay.ts: active,
 *  agent-authored, no positive support, older than the staleness gate).
 *  "decay" steps importance down; "expire" deletes the item — the next step
 *  would have landed below the prune floor, so the trial failed. */
export type TrialAction =
  | { op: "decay"; id: string; from: number; to: number }
  | { op: "expire"; id: string; from: number };

/** A full trial-decay pass plan: pure input → pure output (planTrialDecay in
 *  decay.ts); the store applies it via applyTrialDecay. */
export interface TrialDecayPlan {
  actions: TrialAction[];
  /** Stale on-trial items found (== actions.length; kept for readable copy). */
  stale: number;
}

export interface HarnessState {
  items: HarnessItem[];
}

/** Structured CRUD delta. The unit of self-improvement. */
export type Delta =
  | {
      op: "create";
      kind: ComponentKind;
      content: string;
      evidence: string;
      importance?: number;
      /** Owner "provider/id". Stamped server-side from the active model when the
       *  agent omits it; set explicitly by direct-apply proposers. Absent → orphan. */
      ownerModel?: string;
      /** Durable-layer scope (default "global"). "project" requires a slug:
       *  taken from the session cwd (stamped at session_start) when omitted. */
      scope?: "global" | "project";
      /** Explicit project slug for scope:"project" (server-side use). */
      project?: string;
      /** Optional verification command (see HarnessItem.check). Agent surfaces
       *  may propose it; executing it is gated by trust (checks.ts). */
      check?: string;
      /** Audience of the new item. Absent → the configured default
       *  (`crossModel.defaultAudience`, "model" unless set), passed by the
       *  caller through applyDeltas' opts. */
      audience?: Audience;
    }
  | {
      op: "update";
      id: string;
      content?: string;
      evidence?: string;
      importance?: number;
      active?: boolean;
      /** Reassign ownership (rare; used by migration/import). Absent → keep current. */
      ownerModel?: string;
      /** Move the item between durable layers. Absent → keep current scope.
       *  "project" requires `project` (set by /harness move) or a cached
       *  session slug; "global" clears the project binding. */
      scope?: "global" | "project";
      /** Explicit project slug for scope:"project" (server-side use). */
      project?: string;
      /** Replace the support counters (server-side use — NOT exposed on the
       *  model-facing tool). The dedupe proposer uses this to carry the
       *  absorbed duplicates' support onto the keeper (see mergeSupport). */
      support?: SupportInfo | undefined;
      /** Verification command (see HarnessItem.check). Replace semantics like
       *  every optional field; an empty string CLEARS it. Writing it from an
       *  agent surface flips provenance to "agent" (a check is executable
       *  content — trust follows the writer). */
      check?: string;
      /** Switch the item's audience ("shared" ↔ "model"). Absent → keep the
       *  current one. A `model` audience keeps the item with its current owner. */
      audience?: Audience;
    }
  | { op: "delete"; id: string; reason: string };

/** Result of applying a single delta; returned to the model for confirmation. */
export type AppliedDelta =
  | { op: "create"; item: HarnessItem }
  | { op: "update"; before: HarnessItem; after: HarnessItem }
  | { op: "delete"; id: string; reason: string };

/** One touched item, as a mutation batch left it (see MutationAudit). */
export interface MutationOp {
  /** The delta's op, or "stamp" for the one-time audience migration. */
  op: Delta["op"] | "stamp";
  id: string;
  /** Owner model ("provider/id"; "" = orphan). For a delete: as it was. */
  owner: string;
  /** Audience as the batch left it (for a delete: as it was). */
  audience: Audience;
}

/** What one mutation batch records on the `harness-state` entry it persists
 *  (issue #51). The entry always held the post-batch state, but the ACTOR (the
 *  model driving the turn) was recorded nowhere, and a deleted item's owner
 *  vanished with the item — so a cross-model maintenance was not auditable.
 *  `ops` names owner + audience of every touched item. Written by applyDeltas
 *  batches and by the audience migration only; bookkeeping paths (keep/drop,
 *  prune, durable import, orphan adoption, trial decay) keep writing plain
 *  `{ state, version }` snapshots, byte-identical to before. */
export interface MutationAudit {
  /** The model that drove the turn ("provider/id"). Absent for owner surfaces
   *  (commands, proposers without a model) and when no model is known. */
  actor?: string;
  /** Marks the one-time audience migration entry (store.migrateAudience). */
  migration?: "audience";
  ops: MutationOp[];
}

export const KIND_LABEL: Record<ComponentKind, string> = {
  prompt: "Supplemental prompt notes",
  memory: "Memory facts",
  skill: "Skill descriptions",
  subagent: "Sub-agent specs",
};
