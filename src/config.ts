// User configuration for continual-harness: ~/.pi/agent/harness.json
//
// This file (optional; missing → defaults) configures:
//  - autoImport: opt-in durable sync (issue #7). `true` bundles BOTH
//    directions: session_start layered auto-import (global file always + the
//    current project's file) and turn_end layered auto-export whenever the
//    live store changed since the last export. Off by default — importing is
//    normally an explicit, reviewable /harness import.
//  - remindRefine: the /refine activation nudge (issue #19), ON by default
//    (notify-only, never mutates; `enabled: false` opts back
//    out). autoRefine / outcomeImportance / injection / proposer: unchanged
//    (see below).
//  - crossModel (issue #51): items marked `shared` inject under every model and
//    any model can maintain any item. ON by default; `enabled: false` restores
//    the pre-0.26 strict per-model isolation. `defaultAudience` picks the
//    audience of creates that omit it ("model" unless set). `modelGroups`
//    (the second PR on #51) groups binding keys that share one harness of
//    `model` items; ignored while the switch is off.
//
// Robust by design: missing or malformed file → DEFAULT_CONFIG, never throws.
// Unknown keys are ignored (e.g. the removed pre-0.9.0 `durableScope`).

import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  DEFAULT_DURABLE_PATH,
  PROJECT_DURABLE_DIR,
  type LayerFile,
  type ScopeInfo,
} from "./store.js";
import { DEFAULT_INJECTION, normalizeInjection, type NormalizedInjection } from "./select.js";
import { DEDUPE_THRESHOLD } from "./similarity.js";
import type { ModelGroup, ModelGroups } from "./audience.js";
import {
  DEFAULT_PROVENANCE,
  normalizeProvenance,
  type Audience,
  type NormalizedProvenance,
} from "./types.js";

export const DEFAULT_EVERY_TURNS = 25;
export const DEFAULT_AUTO_EVERY_TURNS = 100;
/** Default per-reference importance bump for the opt-in outcome loop. */
export const DEFAULT_REF_BUMP = 0.03;
/** Default cadence (completed turns) between trial-decay passes (decay.ts). */
export const DEFAULT_TRIAL_EVERY_TURNS = 20;
/** Default staleness gate (days) before an on-trial item starts decaying. */
export const DEFAULT_TRIAL_AFTER_DAYS = 14;
/** Default importance lost per trial-decay pass. */
export const DEFAULT_TRIAL_STEP = 0.05;
/** History-gate default: a cadenced auto-refine is skipped when the last N
 *  refine runs (any source) were ALL ineffective — no deltas applied and no
 *  state mutation followed. 0 disables the gate (autoRefine.refineNoOpSkip). */
export const DEFAULT_REFINE_NOOP_SKIP = 3;
/** Default cadence (turns) for the auto-import awareness reminder. */
export const DEFAULT_IMPORT_REMIND_TURNS = 25;
/** Default escalation cadence for the /refine reminder: every Nth fired
 *  reminder is the detailed guide instead of the one-line nudge. */
export const DEFAULT_DETAIL_EVERY = 4;
/** Default per-check subprocess timeout (ms) for the checks runner (checks.ts). */
export const DEFAULT_CHECK_TIMEOUT_MS = 20_000;
/** Default max check commands one refine run executes (checks.ts). */
export const DEFAULT_CHECK_MAX_PER_RUN = 10;

/** How the binding key treats virtual (router) models. "virtual" (default):
 * key = the selected model's own provider/id. "physical": when the selection
 * is virtual, key = the physical model behind the latest successful response
 * on the branch (see src/vmodel.ts). */
export type VirtualBinding = "virtual" | "physical";

/** Resolved dedupe policy (merge-capable, 0.10.0). Populated by loadConfig. */
export interface NormalizedDedupe {
  /** Token-overlap threshold in (0,1]; pairs at/above it merge. Default 0.6. */
  threshold: number;
  /** Merge duplicates into the keeper (evidence union) instead of delete-only.
   *  Default true; `false` restores the pre-0.10 delete-only behavior. */
  merge: boolean;
}

/** Resolved trial-decay policy (opt-in autonomous pass, see decay.ts).
 *  Populated by loadConfig, so the value here is always fully-populated. */
export interface NormalizedTrialDecay {
  /** Master switch. Default false (autonomous mutation is opt-in). */
  enabled: boolean;
  /** Cadence in completed turns between passes. Default 20. */
  everyTurns: number;
  /** Staleness gate in days before an on-trial item starts decaying. Default 14. */
  afterDays: number;
  /** Importance lost per pass. Default 0.05. */
  step: number;
}

/** Resolved deterministic-checks policy (see checks.ts). Populated by
 *  loadConfig, so the value here is always fully-populated. */
export interface NormalizedChecks {
  /** Master switch. Default false: the runner executes shell commands, so
   *  it is opt-in like every autonomous-effect path. Trusted-only. */
  enabled: boolean;
  /** Per-check subprocess timeout in ms. Default 20000. */
  timeoutMs: number;
  /** Max checks one refine run executes (oldest-checked first). Default 10. */
  maxPerRun: number;
}

/** Resolved cross-package issue proposer policy (see issues.ts). Populated by
 *  loadConfig, so the value here is always fully-populated. Asking before
 *  anything is filed is NOT part of this block: it is the invariant. */
export interface NormalizedIssueProposer {
  /** KNOWN TARGETS: package name → GitHub `owner/repo` (a full repository
   *  URL works too — `gh --repo` accepts both). Injected into the
   *  `/harness propose-issue` steering prompt. Empty → the steered agent
   *  resolves repositories itself. */
  repos: Record<string, string>;
  /** Append the cross-package section to the /refine steering prompt.
   *  Default true; `false` restores the pre-0.25.0 prompt byte for byte. */
  refineHint: boolean;
}

/** Resolved cross-model policy (issue #51). Populated by loadConfig, so the
 *  value here is always fully-populated. */
export interface NormalizedCrossModel {
  /** Master switch, default true. `false` restores the pre-0.26 strict
   *  per-model isolation COMPLETELY: only a model's own items are injected and
   *  listed by default, only the owner model may update or delete an item (the
   *  two-model ownership error returns), `audience` is ignored at the tool
   *  boundary, and the audience migration is skipped. */
  enabled: boolean;
  /** Audience of a create whose delta omits `audience`. Default "model":
   *  nothing reaches other models until it is declared general. */
  defaultAudience: Audience;
  /** Resolved `crossModel.modelGroups` (issue #51, part 2; see
   *  normalizeModelGroups). Present exactly when the file configures at least
   *  one group of two or more models: absent means no model is grouped, which
   *  is the exact pre-groups rule. Never present with `enabled: false` — the
   *  loader drops the groups there, because the kill switch restores the
   *  pre-0.26 isolation whole. Optional on the type: direct callers build a
   *  HarnessConfig by hand. */
  modelGroups?: ModelGroups | undefined;
}

export interface HarnessConfig {
  /** Opt-in durable sync (issue #7): session_start layered auto-import +
   *  turn_end layered auto-export when the store changed. Default false. */
  autoImport?: boolean;
  /** Awareness reminders for durable imports (only effective when `autoImport`
   *  is on): the session-start import notifies WHAT arrived, and a bounded
   *  cadence reminder re-surfaces those items so silently-imported instructions
   *  never go unnoticed. `enabled` defaults true; `everyTurns` defaults 25. */
  importRemind?: {
    enabled?: boolean;
    everyTurns?: number;
  };
  /** /refine cadence nudge (ON by default, issue #19 — activation nudge, notify-only):
   *  every `everyTurns` completed turns a one-line reminder fires; every
   *  `detailEvery`-th reminder escalates to a rotating educational guide
   *  (see src/remind.ts). Never mutates state; `enabled: false` restores the
   *  old silence. */
  remindRefine?: {
    enabled?: boolean;
    everyTurns?: number;
    /** Every Nth fired reminder is the detailed guide (1 = every reminder). */
    detailEvery?: number;
  };
  autoRefine?: {
    enabled?: boolean;
    everyTurns?: number;
    commit?: boolean;
    /** Opt-in classifier gate (pi ≥ 0.99, needs `classifier.model`): when the
     *  cadence elapses, ask a cheap yes/no classifier whether the recent
     *  trajectory contains a durable correction; skip the refine when it says
     *  no. Soft-fails to the plain cadence on classifier errors. Default false. */
    gate?: boolean;
    /** Boundary-delivery hygiene (pi ≥ 0.87 context edits, default true): omit
     *  prior auto-refine request drafts from future provider context so at most
     *  one (the newest) is ever model-visible. Raw history and /tree rollback
     *  are untouched; set false to keep every draft in context. */
    omitStaleDrafts?: boolean;
    /** History gate (harnessing-level recursion): skip a cadenced refine when
     *  the last N refine runs (any source) were ALL ineffective — no deltas
     *  applied and no state mutation followed. Refines over an unchanged quiet
     *  trajectory would most likely be no-ops again; the classifier gate (if
     *  enabled) then never even runs. Manual /refine bypasses this. Default
     *  DEFAULT_REFINE_NOOP_SKIP (3); 0 disables the history gate. */
    refineNoOpSkip?: number;
  };
  /** Classifier for the cheap gated paths (pi ≥ 0.99): "provider/id" or
   *  a bare id of a classifier catalog entry (e.g. "typesafe/jev-latest" or a
   *  local llama.cpp classifier). When `model` is unset or unresolvable,
   *  `auto` (default true) falls back to a hosted zero-setup classifier when
   *  the registry lists one — pi ≥ 1.5.1 ships
   *  "github-copilot/microsoft-decision-1" with GitHub Copilot auth. When
   *  nothing resolves, every classifier feature degrades to its no-classifier
   *  behavior. */
  classifier?: {
    model?: string | undefined;
    /** Default true (opt-out). Set false to require an explicit `model`. */
    auto?: boolean;
  };
  /** Virtual-model binding policy (pi ≥ 0.99). Default "virtual". */
  virtualBinding?: VirtualBinding;
  /** Delta proposer name (see proposer.ts registry). Defaults to "steering". */
  proposer?: string;
  /** Opt-in turn_end outcome loop: promote importance of items the agent
   *  references by their [h_xxxx] tag. Off by default (autonomous mutation). */
  outcomeImportance?: {
    enabled?: boolean;
    bump?: number;
  };
  /** Injection selection policy (on by default). Resolved by loadConfig, so the
   *  value here is always fully-populated. See src/select.ts. */
  injection?: NormalizedInjection;
  /** Provenance trust-boundary policy (label + selection priority, both on by
   *  default). Gates only PRESENTATION — stamping always happens server-side.
   *  Resolved by loadConfig. See src/select.ts / src/inject.ts. */
  provenance?: NormalizedProvenance;
  /** Dedupe proposer policy (merge-capable). Resolved by loadConfig, so the
   *  value here is always fully-populated. See src/proposer.ts. */
  dedupe?: NormalizedDedupe;
  /** Trial decay for unverified items (opt-in). Resolved by loadConfig, so
   *  the value here is always fully-populated. See src/decay.ts. */
  trialDecay?: NormalizedTrialDecay;
  /** Deterministic checks (graduation path, opt-in): at refine time, run the
   *  `check:` commands of TRUSTED items and record pass/fail as support.
   *  Agent-authored checks never auto-run (`/harness check` runs any item
   *  explicitly). Resolved by loadConfig. See src/checks.ts. */
  checks?: NormalizedChecks;
  /** Cross-package issue proposer (0.25.0, see issues.ts): `repos` = KNOWN
   *  TARGETS for the `/harness propose-issue` steering prompt; `refineHint`
   *  appends the cross-package section to the /refine steering prompt (default
   *  true). Filing always asks first — there is no config for that. Resolved by
   *  loadConfig. */
  issueProposer?: NormalizedIssueProposer;
  /** Cross-model items (issue #51): the master switch and the audience of
   *  creates that omit it. Resolved by loadConfig, so the value here is always
   *  fully-populated. See src/audience.ts and docs/PLAN-cross-model.md. */
  crossModel?: NormalizedCrossModel;
}

export const DEFAULT_ISSUE_PROPOSER: NormalizedIssueProposer = { repos: {}, refineHint: true };

export const DEFAULT_CROSS_MODEL: NormalizedCrossModel = {
  enabled: true,
  defaultAudience: "model",
};

export const DEFAULT_CONFIG: HarnessConfig = {
  autoImport: false,
  importRemind: { enabled: true, everyTurns: DEFAULT_IMPORT_REMIND_TURNS },
  remindRefine: {
    enabled: true,
    everyTurns: DEFAULT_EVERY_TURNS,
    detailEvery: DEFAULT_DETAIL_EVERY,
  },
  autoRefine: {
    enabled: false,
    everyTurns: DEFAULT_AUTO_EVERY_TURNS,
    commit: false,
    gate: false,
    omitStaleDrafts: true,
    refineNoOpSkip: DEFAULT_REFINE_NOOP_SKIP,
  },
  classifier: { model: undefined, auto: true },
  virtualBinding: "virtual",
  proposer: "steering",
  outcomeImportance: { enabled: false, bump: DEFAULT_REF_BUMP },
  // Dedupe (merge-capable): merge ON at the historical 0.6 threshold — a
  // near-duplicate merges into its keeper (evidence unioned) instead of being
  // deleted cold. `merge: false` restores delete-only.
  dedupe: { threshold: DEDUPE_THRESHOLD, merge: true },
  // OFF by default: unverified agent items stay until the owner prunes. When
  // enabled, stale unsupported agent items decay per cadence and expire below
  // the importance floor (see src/decay.ts).
  trialDecay: {
    enabled: false,
    everyTurns: DEFAULT_TRIAL_EVERY_TURNS,
    afterDays: DEFAULT_TRIAL_AFTER_DAYS,
    step: DEFAULT_TRIAL_STEP,
  },
  // OFF by default: the runner spawns subprocesses, so like every
  // autonomous-effect path it is opt-in. When enabled, /refine (manual or
  // gated auto) runs TRUSTED items' checks first and feeds pass/fail into
  // the support counters (see src/checks.ts).
  checks: {
    enabled: false,
    timeoutMs: DEFAULT_CHECK_TIMEOUT_MS,
    maxPerRun: DEFAULT_CHECK_MAX_PER_RUN,
  },
  // Cross-package issue proposer: the refine hint is ON by default (a prompt
  // line mutates nothing), and no repository is known until the user maps
  // one — the steered agent resolves the target itself otherwise.
  issueProposer: DEFAULT_ISSUE_PROPOSER,
  // Cross-model items (issue #51) ON: model-agnostic lessons marked `shared`
  // inject under every model and any model can maintain any item, with the
  // actor and owner recorded on the audited entry. New creates default to
  // `model`, so nothing crosses models until it is declared general.
  // `crossModel.enabled: false` restores the pre-0.26 isolation completely.
  crossModel: DEFAULT_CROSS_MODEL,
  // ON by default: importance-ordered, maxPerKind 10, maxTokens 1500. A no-op
  // for small stores; protective as the harness accumulates. Opt out with
  // `injection.enabled: false`. See src/select.ts.
  injection: DEFAULT_INJECTION,
  // Provenance gates ON: agent-authored items are marked unverified and lose
  // budget contention to trusted items. Stamping is unconditional; set
  // `provenance: { label: false }` / `{ priority: false }` to disable either
  // presentation effect.
  provenance: DEFAULT_PROVENANCE,
};

export const CONFIG_PATH = join(homedir(), ".pi", "agent", "harness.json");

// Single process-lifetime cache (config is read once per session; tests warm
// it with an injected path and every later caller shares it — by contract).
let cached: HarnessConfig | undefined;
// Single-flight: concurrent cold callers share one read instead of racing
// duplicate I/O (and duplicate malformed-path writes).
let inFlight: Promise<HarnessConfig> | undefined;
// Cache generation. resetConfigCache bumps it, so a read that was already in
// flight when the cache was reset can resolve afterwards WITHOUT repopulating
// the cache with its (now stale) result — without the guard, an unawaited
// pre-reset load could overwrite whatever the next explicit load cached.
let epoch = 0;
// Path whose JSON existed but failed to parse on the last load — the
// effective config silently fell back to defaults there (review finding #6).
let malformedPath: string | undefined;

/** Merge a (possibly partial) parsed file over the defaults. */
function mergeConfig(over: Partial<HarnessConfig>): HarnessConfig {
  return {
    autoImport: over.autoImport === true,
    importRemind: {
      enabled: over.importRemind?.enabled !== false,
      everyTurns: coerceMinTurns(over.importRemind?.everyTurns, DEFAULT_IMPORT_REMIND_TURNS),
    },
    remindRefine: {
      // Default-on (issue #19): a notify-only nudge mutates nothing, so the
      // activation lever is pulled unless explicitly declined.
      enabled: over.remindRefine?.enabled !== false,
      everyTurns: coerceMinTurns(over.remindRefine?.everyTurns, DEFAULT_EVERY_TURNS),
      detailEvery: coerceMinTurns(over.remindRefine?.detailEvery, DEFAULT_DETAIL_EVERY),
    },
    autoRefine: {
      enabled: over.autoRefine?.enabled ?? false,
      everyTurns: over.autoRefine?.everyTurns ?? DEFAULT_AUTO_EVERY_TURNS,
      commit: over.autoRefine?.commit ?? false,
      gate: over.autoRefine?.gate === true,
      omitStaleDrafts: over.autoRefine?.omitStaleDrafts !== false,
      refineNoOpSkip:
        typeof over.autoRefine?.refineNoOpSkip === "number" &&
        Number.isFinite(over.autoRefine.refineNoOpSkip)
          ? Math.max(0, Math.floor(over.autoRefine.refineNoOpSkip))
          : DEFAULT_REFINE_NOOP_SKIP,
    },
    classifier: {
      model:
        typeof over.classifier?.model === "string" && over.classifier.model
          ? over.classifier.model
          : undefined,
      auto: over.classifier?.auto !== false,
    },
    virtualBinding: over.virtualBinding === "physical" ? "physical" : "virtual",
    proposer: over.proposer ?? "steering",
    outcomeImportance: {
      enabled: over.outcomeImportance?.enabled ?? false,
      bump: coerceBump(over.outcomeImportance?.bump),
    },
    // normalizeInjection is defensive (bad types → defaults), so a partial or
    // malformed `injection` object degrades to the shipped defaults rather than
    // corrupting the block sizing arithmetic.
    injection: normalizeInjection(
      over.injection as
        | Partial<{
            enabled: boolean;
            maxTokens: number;
            maxPerKind: number;
            charsPerToken: number;
          }>
        | undefined,
    ),
    // normalizeProvenance is defensive (bad types → defaults-on), so a partial
    // or malformed `provenance` object degrades to the shipped gates rather
    // than silently disabling the trust boundary.
    provenance: normalizeProvenance(over.provenance),
    dedupe: {
      threshold: coerceThreshold(over.dedupe?.threshold),
      merge: over.dedupe?.merge !== false,
    },
    // Defensive like every resolved block: bad types fall back to the
    // defaults, never throw — a malformed trialDecay object must not take the
    // whole config (or the session) down with it.
    trialDecay: {
      enabled: over.trialDecay?.enabled === true,
      everyTurns: coerceMinTurns(over.trialDecay?.everyTurns, DEFAULT_TRIAL_EVERY_TURNS),
      afterDays: coercePositive(over.trialDecay?.afterDays, DEFAULT_TRIAL_AFTER_DAYS),
      step: coerceUnitInterval(over.trialDecay?.step, DEFAULT_TRIAL_STEP),
    },
    checks: {
      enabled: over.checks?.enabled === true,
      timeoutMs: coercePositive(over.checks?.timeoutMs, DEFAULT_CHECK_TIMEOUT_MS),
      maxPerRun: coerceMinTurns(over.checks?.maxPerRun, DEFAULT_CHECK_MAX_PER_RUN),
    },
    issueProposer: normalizeIssueProposer(over.issueProposer),
    // Defensive like every resolved block: a non-object or malformed
    // `crossModel` degrades to the defaults (the feature stays on, the
    // default audience stays "model") rather than throwing.
    crossModel: normalizeCrossModel(over.crossModel),
  };
}

/** Resolve a (possibly partial / malformed) `crossModel` block (issue #51).
 *  Only an explicit boolean `false` disables the feature and only the exact
 *  string "shared" changes the default audience; anything else (a non-object
 *  block, "yes", 1, a future enum value) keeps the shipped defaults. The
 *  model groups (second PR) resolve through normalizeModelGroups, and only
 *  while the feature is on: with `enabled: false` every model sees its own
 *  items again, so a group would have nothing to widen. */
export function normalizeCrossModel(raw: unknown): NormalizedCrossModel {
  if (!isPlainObject(raw)) return DEFAULT_CROSS_MODEL;
  const enabled = raw.enabled !== false;
  const modelGroups = enabled ? normalizeModelGroups(raw.modelGroups) : undefined;
  return {
    enabled,
    defaultAudience: raw.defaultAudience === "shared" ? "shared" : "model",
    ...(modelGroups ? { modelGroups } : {}),
  };
}

/** The smallest group that means anything: ONE harness shared by at least
 *  two models. A "group" of fewer members changes nothing (each member
 *  already saw exactly its own items), so it is dropped instead of being
 *  listed as a group on the read surfaces. */
export const MIN_MODEL_GROUP_SIZE = 2;

/** Whether `raw` is an already RESOLVED ModelGroups: the two Maps. The guard
 *  that makes normalizeModelGroups idempotent, and the shape check a
 *  companion can use before handing a block on. */
export function isModelGroups(raw: unknown): raw is ModelGroups {
  return isPlainObject(raw) && raw.groups instanceof Map && raw.byModel instanceof Map;
}

/** Resolve `crossModel.modelGroups` (issue #51, part 2) into the ModelGroups
 *  shape the visibility rule reads (audience.ts). Defensive like every block:
 *  nothing here throws and nothing malformed survives.
 *
 *  - Only well-formed groups count: a non-blank id, and an array of at least
 *    MIN_MODEL_GROUP_SIZE DISTINCT non-blank string keys (trimmed). Blank ids,
 *    non-array members, non-string and blank entries are dropped; a group
 *    left with too few members is dropped as a whole. Two ids that are equal
 *    after trimming name one group (their members are pooled).
 *  - One group per model: a key listed in two groups joins them, and so on
 *    transitively (a-b, b-c merges all three). The group declared first names
 *    the merged group and the others are remembered in `merged`, so the read
 *    surfaces can say what happened (session start says it once too). Why
 *    merge rather than let the first group win: every pairing the owner wrote
 *    then holds. First-wins, or dropping the block, would silently ignore a
 *    line of the config.
 *  - "Declared first" is JavaScript property order, the only order a parsed
 *    object has: an id that is a plain integer ("2") enumerates BEFORE every
 *    other id, wherever it stands in the file. Such ids are still accepted
 *    (refusing them would silently un-group the models); only the NAME of a
 *    merged group follows that order. onSessionStart reports every merge.
 *  - A non-object, or nothing well-formed left, is `undefined`: no groups.
 *  - Idempotent: handed an already resolved ModelGroups, it returns it as is,
 *    so a companion may normalize a config it did not build.
 *
 *  The maps are built here and never mutated afterwards (config is read once
 *  per session and shared by every caller). */
export function normalizeModelGroups(raw: unknown): ModelGroups | undefined {
  if (isModelGroups(raw)) return raw;
  if (!isPlainObject(raw)) return undefined;
  // 1. Clean every declared group: id → distinct, non-blank member keys.
  const declared = new Map<string, string[]>();
  for (const [rawId, rawMembers] of Object.entries(raw)) {
    const id = rawId.trim();
    if (!id || !Array.isArray(rawMembers)) continue;
    const members = (declared.get(id) ?? []).concat(
      rawMembers.flatMap((m) => (typeof m === "string" && m.trim() ? [m.trim()] : [])),
    );
    declared.set(id, [...new Set(members)]);
  }
  for (const [id, members] of declared) {
    if (members.length < MIN_MODEL_GROUP_SIZE) declared.delete(id);
  }
  if (declared.size === 0) return undefined;

  // 2. One group per model: union the declared groups over shared members.
  //    `parent` is a tiny union-find over the group ids; its invariant is that
  //    a component's root is its EARLIEST DECLARED id (a later root is always
  //    attached under the earlier one), which is what names the merged group.
  const order = [...declared.keys()];
  const rank = new Map(order.map((id, n) => [id, n] as const));
  const parent = new Map(order.map((id) => [id, id] as const));
  const rootOf = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  // The first declared group each member was seen in.
  const firstGroupOf = new Map<string, string>();
  for (const id of order) {
    for (const member of declared.get(id)!) {
      const seen = firstGroupOf.get(member);
      if (seen === undefined) {
        firstGroupOf.set(member, id);
        continue;
      }
      const a = rootOf(seen);
      const b = rootOf(id);
      if (a === b) continue;
      if (rank.get(a)! <= rank.get(b)!) parent.set(b, a);
      else parent.set(a, b);
    }
  }

  // 3. Collect: each declared group folds into its root's component.
  const groups = new Map<string, ModelGroup>();
  const byModel = new Map<string, string>();
  for (const id of order) {
    const root = rootOf(id);
    const group = groups.get(root) ?? { members: [], merged: [] };
    if (root !== id) group.merged.push(id);
    for (const member of declared.get(id)!) {
      if (!group.members.includes(member)) group.members.push(member);
    }
    groups.set(root, group);
  }
  for (const [id, group] of groups) {
    for (const member of group.members) byModel.set(member, id);
  }
  return { groups, byModel };
}

/** Resolve a (possibly partial / malformed) `issueProposer` block. Defensive
 *  like every resolved block: a non-object degrades to the defaults, only
 *  well-formed `repos` entries survive (non-string or blank values are
 *  dropped — the map is injected verbatim into the steering prompt as KNOWN
 *  TARGETS, so a bad entry would misdirect a filing), and only an explicit
 *  boolean `false` turns the refine hint off. */
export function normalizeIssueProposer(raw: unknown): NormalizedIssueProposer {
  if (!isPlainObject(raw)) return { repos: {}, refineHint: true };
  const repos: Record<string, string> = {};
  if (isPlainObject(raw.repos)) {
    for (const [name, repo] of Object.entries(raw.repos)) {
      const pkg = name.trim();
      const target = typeof repo === "string" ? repo.trim() : "";
      if (pkg && target) repos[pkg] = target;
    }
  }
  return { repos, refineHint: raw.refineHint !== false };
}

/** Coerce a user-provided turn count to a finite integer ≥ 1, else the
 *  default. Cadence arithmetic divides/compares against it; 0 or a fraction
 *  would fire every turn (spam) and NaN never fires. */
function coerceMinTurns(raw: unknown, def: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw) && raw >= 1)
    return raw;
  return def;
}

/** Coerce a user-provided bump to a finite number, else the default. The bump
 *  is an ARITHMETIC operand (importance + bump), so a non-numeric value must not
 *  leak through: importance + "0.03" === "0.50.03" → NaN, which would then be
 *  pruned as below-floor on the next decay. */
function coerceBump(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_REF_BUMP;
}

/** Coerce a user-provided dedupe threshold to a finite number in (0,1], else
 *  the default. The threshold is a COMPARISON operand (similarity >= threshold);
 *  out-of-range or non-numeric values must degrade to the default rather than
 *  silently matching everything (0/-1) or nothing (>1). */
function coerceThreshold(raw: unknown): number {
  return coerceUnitInterval(raw, DEDUPE_THRESHOLD);
}

/** Coerce to a finite number in (0,1] against an explicit default (shared by
 *  the dedupe threshold and the trial-decay step — both comparison/arithmetic
 *  operands where 0 would match/do everything and >1 nothing). */
function coerceUnitInterval(raw: unknown, def: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : def;
}

/** Coerce a user-provided positive number (days), else the default. Days feed
 *  a subtraction against `now` — 0 or negative would mark everything stale at
 *  once, NaN never fires; both degrade to the default instead. */
function coercePositive(raw: unknown, def: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : def;
}

/** Result of a reviewed config write (see saveConfig). */
export interface SaveConfigResult {
  /** The file that was written (== `path`). */
  written: string;
  /** Backup of the previous file (`harness.json.bak-<timestamp>`), when one existed. */
  backup: string | undefined;
  /** The exact object serialized to disk (existing raw file ∪ `next`). */
  merged: Record<string, unknown>;
  /** Effective config re-read through loadConfig — what pi will actually load. */
  effective: HarnessConfig;
}

/** True for a non-array plain object (a deep-merge candidate). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Two-level deep merge (the config shape is two levels deep at most):
 *  plain-object keys merge key-by-key so sibling settings survive; everything
 *  else is replaced by `next`. Unknown existing keys ride along untouched. */
export function deepMergeConfig(
  existing: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing };
  for (const [k, v] of Object.entries(next)) {
    const cur = out[k];
    out[k] = isPlainObject(cur) && isPlainObject(v) ? { ...cur, ...v } : v;
  }
  return out;
}

/** Parse the raw file when it is a JSON object; undefined for missing,
 *  malformed, or non-object content. Unknown keys are preserved verbatim
 *  (the loader ignores them, a rewrite must not drop them). */
export async function readConfigRaw(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Filesystem-safe, sortable backup timestamp (colons/dots → dashes). */
function backupStamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, "-");
}

/** rename with a bounded retry. On Windows, replacing a file that was itself
 *  JUST replaced (a concurrent save racing to the same target) can transiently
 *  fail with EPERM/EACCES/ENOTEMPTY while the previous replacement settles
 *  into the delete-pending state. A short backoff clears it; every other
 *  error (and errors that persist) propagates. */
async function renameRetry(tmp: string, path: string, tries = 3): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < tries && (code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY")) {
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

/** The ONE reviewed write path for harness.json (used by /harness setup):
 *  merge `next` over the existing RAW file (two levels deep, unknown keys
 *  preserved), back the previous file up as `harness.json.bak-<timestamp>`,
 *  atomically write (same-dir tmp + rename), then drop the config cache and
 *  reload — the returned `effective` round-trips through the same
 *  loader/coercion path pi uses, so what the wizard displayed is what pi
 *  reads. Throws BEFORE any write when the backup cannot be made: the
 *  previous file is never destroyed without one. */
export async function saveConfig(
  next: Partial<HarnessConfig> | Record<string, unknown>,
  path: string = CONFIG_PATH,
): Promise<SaveConfigResult> {
  const existing = await readConfigRaw(path);
  const merged = deepMergeConfig(existing ?? {}, next as Record<string, unknown>);
  const json = `${JSON.stringify(merged, null, 2)}\n`;
  // Back up by FILE EXISTENCE, not parse success: a malformed file must be
  // preserved too (it may hold recoverable content; the rewrite replaces it).
  let backup: string | undefined;
  try {
    await stat(path);
    backup = `${path}.bak-${backupStamp()}`;
    await copyFile(path, backup);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // backup failure → abort, no write
  }
  await mkdir(dirname(path), { recursive: true }); // first run: ~/.pi/agent may not exist yet
  // Unique + exclusive temp name: two concurrent saveConfig calls (two pi
  // sessions, or two wizards) must never share a tmp file — the loser would
  // truncate the winner's content or rename it away mid-write. "wx" fails
  // loudly on collision instead of corrupting (a UUID collision is already
  // theoretical; this makes it impossible).
  const tmp = `${path}.tmp-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmp, json, { encoding: "utf8", flag: "wx" });
    await renameRetry(tmp, path); // atomic on POSIX; REPLACE_EXISTING on Windows
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {}); // best-effort tmp cleanup
    throw err;
  }
  resetConfigCache();
  const effective = await loadConfig(path);
  return { written: path, backup, merged, effective };
}

/** Load the config, merged over defaults. Tolerant: a missing file → defaults
 *  silently (expected for a fresh setup); a MALFORMED file → defaults too, but
 *  flagged via configMalformed() so the session can warn instead of every
 *  setting silently stopping (review finding #6). Cached for the process
 *  lifetime (config is read once per session); concurrent cold callers share
 *  one in-flight read. */
export async function loadConfig(path: string = CONFIG_PATH): Promise<HarnessConfig> {
  if (cached) return cached;
  if (inFlight) return inFlight;
  const myEpoch = epoch;
  inFlight = readConfigFile(path, myEpoch).finally(() => {
    if (myEpoch === epoch) inFlight = undefined;
  });
  return inFlight;
}

/** The one cold read (no cache): file → parsed-and-merged config. A read from
 *  a superseded cache generation (see `epoch`) returns its result to the
 *  caller but leaves the cache untouched. */
async function readConfigFile(path: string, myEpoch: number): Promise<HarnessConfig> {
  let raw: string | undefined;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    // Missing/unreadable file → defaults, by design.
  }
  const commit = (config: HarnessConfig): HarnessConfig => {
    if (myEpoch !== epoch) return config; // reset raced this read — do not cache
    cached = config;
    return config;
  };
  if (raw === undefined) return commit({ ...DEFAULT_CONFIG });
  try {
    const parsed = mergeConfig(JSON.parse(raw) as Partial<HarnessConfig>);
    // Parse succeeded — clear the flag (a previous load may have failed).
    if (myEpoch === epoch) malformedPath = undefined;
    return commit(parsed);
  } catch {
    if (myEpoch === epoch) malformedPath = path;
    return commit({ ...DEFAULT_CONFIG });
  }
}

/** True when the file at `path` existed but failed to parse on the last
 *  loadConfig — the effective config silently fell back to defaults. */
export function configMalformed(path: string = CONFIG_PATH): boolean {
  return malformedPath === path;
}

/** Test hook: drop the in-process cache — including any in-flight read (it
 *  resolves to its caller but can no longer populate the cache). */
export function resetConfigCache(): void {
  cached = undefined;
  malformedPath = undefined;
  inFlight = undefined;
  epoch += 1;
}

/** Path of a project's durable layer file: <projectDir>/<slug>.md. */
export function projectDurablePath(cwd?: string): string {
  return join(PROJECT_DURABLE_DIR, `${projectSlug(cwd)}.md`);
}

/** The two layers a layered import reads for a session in `cwd`: global first
 *  (so the project layer wins id collisions), the project layer only when its
 *  slug matches the session cwd. Scope defaults for untagged items ride along
 *  (a layer file's items belong to that layer). */
export function layerFilesFor(cwd?: string): LayerFile[] {
  return [
    { path: DEFAULT_DURABLE_PATH, defaultScope: { scope: "global" } },
    {
      path: projectDurablePath(cwd),
      defaultScope: { scope: "project", project: projectSlug(cwd) },
    },
  ];
}

/** Derive the layer scope a file at `path` represents — used when a user
 *  imports a file by explicit path: the global file → global; anything under
 *  the project dir → project + slug from the filename stem; other paths →
 *  global. Pure path-layout knowledge. */
export function defaultScopeForPath(path: string): ScopeInfo {
  if (path === DEFAULT_DURABLE_PATH) return { scope: "global" };
  if (dirname(path) === PROJECT_DURABLE_DIR) {
    const stem = basename(path, ".md");
    if (stem) return { scope: "project", project: stem };
  }
  return { scope: "global" };
}

/** Cap on a derived project slug: file-system-friendly and unique enough for
 *  every realistic path, while keeping `<slug>.md` filenames short. */
const MAX_SLUG_LEN = 80;

/** Stable, filesystem-safe slug from a directory path. Falls back to "default". */
export function projectSlug(cwd?: string): string {
  const base = (cwd ?? "").trim();
  if (!base) return "default";
  const slug = base
    .replace(/[\\/]+/g, "-")
    .replace(/[^a-z0-9-]+/gi, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase()
    .slice(-MAX_SLUG_LEN);
  return slug || "default";
}
