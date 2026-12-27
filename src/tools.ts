// Model-facing tools. Three tools, kept lean for prompt economy:
//  - harness_list:  read items (optionally by kind).
//  - harness_mutate: apply a batch of structured CRUD deltas.
//  - model_profile:  list, get, put and delete per-model profiles.
//
// Deltas — not prose rewrites — are the unit of self-improvement (ACE).
// Each create requires `evidence`, so the model must ground every addition.
//
// The schema/registration metadata lives in schemas.ts so the thin entry
// (entry.ts) can register the tools WITHOUT importing this module's static
// graph (store.ts); the execute implementations below are the lazy side.

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  harnessListTool,
  harnessMutateTool,
  modelProfileTool,
  MAX_CHECK_CHARS,
  MAX_CONTENT_CHARS,
  MAX_DELTAS,
  MAX_EVIDENCE_CHARS,
  MAX_REASON_CHARS,
  type HarnessListParams,
  type HarnessMutateParams,
} from "./schemas.js";
import { applyDeltas, getActiveModelKey, getState, listItems, makePersist } from "./store.js";
import { executeModelProfile } from "./profile-runtime.js";
import type { PersistFn } from "./store.js";
import {
  audienceOf,
  isVisibleTo,
  visibilityOf,
  type ModelGroups,
  type VisibilityOptions,
} from "./audience.js";
import {
  groupsSegment,
  ownerTally,
  supportSummary,
  tally,
  tallyAudience,
  type AudienceTally,
} from "./list.js";
import { DEFAULT_CROSS_MODEL, loadConfig } from "./config.js";
import { KIND_VALUES } from "./types.js";
import type {
  AppliedDelta,
  ComponentKind,
  Delta,
  HarnessItem,
  MutationAudit,
  MutationOp,
} from "./types.js";

export type { HarnessListParams, HarnessMutateParams };

/** The one sentence harness_list adds to an empty model view (issue #51). It
 *  replaces the dead end "No items for model X" used to be: the store is not
 *  read-only from here, and visibility is a field, not a wall. */
const CROSS_MODEL_POINTER =
  'Items of other models can still be updated or deleted from this model; a lesson that holds for every model can be given audience "shared" to inject it here.';

export function registerTools(pi: ExtensionAPI): void {
  pi.registerTool(harnessListTool(async (_toolCallId, params) => executeHarnessList(params)));
  pi.registerTool(
    harnessMutateTool(async (_toolCallId, params) => executeHarnessMutate(pi, params)),
  );
  pi.registerTool(modelProfileTool(async (_toolCallId, params) => executeModelProfile(params, pi)));
}

// ---- boundary validation (the model-facing write path) -----------------------
//
// pi schema-validates tool input against schemas.ts before execute runs, but
// this is the one write path into persisted state — the guard is cheap
// insurance against schema/tool-host drift and non-pi hosts (ctx.executeTool
// callers). Every rule here mirrors a declared schema constraint.

/** A string field within its declared cap (and a string at all). */
function validText(v: unknown, max: number, field: string, where: string): string | undefined {
  if (typeof v !== "string") return `${where}: ${field} must be a string`;
  if (v.length > max) return `${where}: ${field} exceeds maxLength ${max}`;
  return undefined;
}

/** The optional `audience` of a create/update delta: absent, or one of the
 *  two enum values the schema declares (same rule as `scope`). */
function validAudience(v: unknown): boolean {
  return v === undefined || v === "shared" || v === "model";
}

/** Validate a raw deltas array against the mutate schema's constraints.
 *  Returns the first violation found, or undefined when the batch is sound. */
export function validateDeltas(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return "deltas must be an array";
  if (raw.length < 1 || raw.length > MAX_DELTAS) {
    return `deltas must carry between 1 and ${MAX_DELTAS} items`;
  }
  for (const [n, d] of raw.entries()) {
    const where = `delta ${n + 1}`;
    if (!d || typeof d !== "object" || typeof (d as { op?: unknown }).op !== "string") {
      return `${where}: missing op`;
    }
    const delta = d as Record<string, unknown>;
    if (delta.op === "create") {
      if (!KIND_VALUES.includes(delta.kind as never)) return `${where}: unknown kind`;
      const content = validText(delta.content, MAX_CONTENT_CHARS, "content", where);
      if (content) return content;
      const evidence = validText(delta.evidence, MAX_EVIDENCE_CHARS, "evidence", where);
      if (evidence) return evidence;
      if (delta.content === "") return `${where}: content must not be empty`;
      if (delta.evidence === "") return `${where}: evidence must not be empty`;
      // Same range checks as the update branch: the schema declares
      // minimum 0 / maximum 1 on create importance too, and a non-numeric
      // value from a non-pi host would otherwise store NaN (review: the
      // create branch used to skip importance/scope entirely).
      const imp = delta.importance;
      if (imp !== undefined && (typeof imp !== "number" || imp < 0 || imp > 1)) {
        return `${where}: importance must be a number in [0,1]`;
      }
      if (delta.scope !== undefined && delta.scope !== "global" && delta.scope !== "project") {
        return `${where}: scope must be global|project`;
      }
      // Optional field: only validated when present (validText rejects
      // undefined — it is shaped for required fields).
      if (delta.check !== undefined) {
        const chk = validText(delta.check, MAX_CHECK_CHARS, "check", where);
        if (chk) return chk;
      }
      if (!validAudience(delta.audience)) return `${where}: audience must be shared|model`;
    } else if (delta.op === "update") {
      const id = validText(delta.id, 200, "id", where);
      if (id) return id;
      for (const field of ["content", "evidence"] as const) {
        if (delta[field] !== undefined) {
          const err = validText(
            delta[field],
            field === "content" ? MAX_CONTENT_CHARS : MAX_EVIDENCE_CHARS,
            field,
            where,
          );
          if (err) return err;
        }
      }
      const imp = delta.importance;
      if (imp !== undefined && (typeof imp !== "number" || imp < 0 || imp > 1)) {
        return `${where}: importance must be a number in [0,1]`;
      }
      if (delta.active !== undefined && typeof delta.active !== "boolean") {
        return `${where}: active must be a boolean`;
      }
      if (delta.scope !== undefined && delta.scope !== "global" && delta.scope !== "project") {
        return `${where}: scope must be global|project`;
      }
      if (delta.check !== undefined) {
        const chk = validText(delta.check, MAX_CHECK_CHARS, "check", where);
        if (chk) return chk;
      }
      if (!validAudience(delta.audience)) return `${where}: audience must be shared|model`;
    } else if (delta.op === "delete") {
      const id = validText(delta.id, 200, "id", where);
      if (id) return id;
      const reason = validText(delta.reason, MAX_REASON_CHARS, "reason", where);
      if (reason) return reason;
    } else {
      return `${where}: unknown op "${String(delta.op)}"`;
    }
  }
  return undefined;
}

// ---- evidence grounding (self-reported-success detector) -------------------
//
// The hidden-grader lesson: an item's "evidence" must rest on observable
// trajectory signal, not on the agent's own satisfaction. Self-congratulatory
// evidence ("worked perfectly", "great success") with NO grounding artifact
// (no quote, path, command, or code span) is the signature of a note that
// records enthusiasm rather than fact. Non-blocking by design: a heuristic
// must not reject a legitimate write on a phrase match — it warns in the tool
// result, teaching the boundary on the very next call.

/** Self-reported-success phrases (case-insensitive, word-boundary). */
const SELF_PRAISE =
  /\b(worked|works|working|went)\s+(perfectly|great|flawlessly|smoothly)\b|\bflawless(ly)?\b|\bgreat success\b|\beverything (passed|works|worked)\b|\ball (tests|checks) pass(ed)?\b|\bno issues (at all|whatsoever)\b/i;

/** Characters that mark quoted trajectory material: double quotes, code
 *  spans, path/command separators. Any one of them counts as grounding.
 *  The bare apostrophe is deliberately excluded: a contraction ("it's
 *  working great") is not a quote, and treating it as grounding would
 *  suppress the warning on exactly the evidence it exists to flag. */
const GROUNDING_ARTIFACT = /["`/\\]/;

/** Warning for evidence that reads as self-reported success without any
 *  trajectory artifact. Undefined when the evidence looks grounded (or is
 *  not self-congratulatory in the first place). Pure; exported for tests. */
export function groundingWarning(evidence: string): string | undefined {
  if (!SELF_PRAISE.test(evidence)) return undefined;
  if (GROUNDING_ARTIFACT.test(evidence)) return undefined;
  return (
    "evidence reads as self-reported success with no trajectory artifact " +
    "(no quote, path, command, or code span) — ground it in what actually " +
    "happened: a verbatim line, a command, an error, or a file"
  );
}

/** The `shared, ` segment of a harness_list row's parenthetical (issue #51):
 *  present only for a shared item, right before `model <owner>` — the same
 *  spot the /harness list -f row and the steering-prompt listing use. */
function audienceChip(i: HarnessItem): string {
  return audienceOf(i) === "shared" ? "shared, " : "";
}

/** `structuredContent.tally.groups` (issue #51, part 2): group id → member
 *  keys, the `groups:` segment as data. Emitted ONLY while model groups are
 *  configured (like `crossModel.modelGroups` itself), so a result without
 *  groups keeps its exact pre-groups shape. */
function groupsTally(groups: ModelGroups): Record<string, string[]> {
  return Object.fromEntries([...groups.groups].map(([id, g]) => [id, g.members]));
}

/** The trailing `Tally:` line of a non-empty harness_list result (issue #51):
 *  `Tally: anthropic/sonnet (12: 9 shared, 3 model), google/gemini (4: 4 model) — audience: 9 shared, 7 model — groups: glm (a, b)`.
 *  One owner segment per owner, in ownerTally's format (list.ts): the total,
 *  then the non-zero classes. Computed over the WHOLE store, not the listed
 *  view: the view is what this model injects, the tally is where the store's
 *  knowledge lives — which models hold it, and how much of it is already
 *  shared. An owner the view hides is exactly the one the agent needs to know
 *  about before deciding what to mark shared. While model groups are
 *  configured a final `groups:` segment names them (list.groupsSegment — the
 *  same segment as the /harness list header). It is APPENDED, after the
 *  audience: the line without groups stays a strict prefix of the line with. */
function tallyLine(counts: AudienceTally, groups: ModelGroups | undefined): string {
  const owners = [...counts.owners].map(([key, count]) => ownerTally(key, count));
  const listed = groupsSegment(groups);
  return `Tally: ${owners.join(", ")} — audience: ${counts.shared} shared, ${counts.model} model${listed ? ` — ${listed}` : ""}.`;
}

/** harness_list execute: list items, optionally filtered. */
export async function executeHarnessList(
  params: HarnessListParams,
): Promise<AgentToolResult<unknown>> {
  const kind = params.kind as ComponentKind | undefined;
  const modelFilter = params.model as string | undefined;
  // Cross-model policy (issue #51) from the cached config — the same read as
  // harness_mutate, so one config key switches both tools together. With it
  // OFF every item reads as model-bound: the pre-0.26 listing, whole.
  const config = await loadConfig();
  // The view rule is the same conversion injection uses (audience.visibilityOf):
  // a member's view is its whole group's view while model groups are
  // configured, and with the switch OFF every item reads as model-bound: the
  // pre-0.26 listing, whole. The groups behind the `groups:` segment and the
  // structured tally are the ones the conversion passed — none while off.
  const visibility: VisibilityOptions = visibilityOf(config.crossModel);
  const groups = visibility.modelGroups;
  // The VIEW key decides what the listing shows, through the one audience
  // rule (isVisibleTo): the shared items plus the key's own — every member's
  // under model groups — active and inactive alike. Default = the active
  // model's view (what gets injected this turn); "*" = every model; an
  // explicit id = that model's view. When no active model is known (no turn
  // started) and no filter is given, return all so the agent is never silently
  // shown an empty store during setup.
  const viewKey =
    modelFilter === undefined ? getActiveModelKey() : modelFilter === "*" ? undefined : modelFilter;
  let items = listItems(kind);
  if (viewKey !== undefined) items = items.filter((i) => isVisibleTo(i, viewKey, visibility));
  const counts = tallyAudience(listItems());
  return {
    content: [
      {
        type: "text",
        text:
          items.length === 0
            ? emptyListMessage(kind, viewKey, visibility)
            : `${items
                .map((i) => {
                  // Same support line as /harness list -f: feedback signals the
                  // agent should see when grounding its next deltas.
                  const sup = supportSummary(i.support);
                  return `[${i.id}] (${i.kind}, importance ${i.importance.toFixed(2)}, ${i.active ? "active" : "inactive"}, ${audienceChip(i)}model ${i.ownerModel || "(orphan)"}) ${i.content}\n  evidence: ${i.evidence}${i.check ? `\n  check: ${i.check}` : ""}${sup ? `\n  ${sup}` : ""}`;
                })
                .join("\n")}\n${tallyLine(counts, groups)}`,
      },
    ],
    details: { count: items.length, items },
    structuredContent: {
      count: items.length,
      items: items.map((i) => ({
        id: i.id,
        kind: i.kind,
        content: i.content,
        evidence: i.evidence,
        importance: i.importance,
        active: i.active,
        ownerModel: i.ownerModel,
        // Always present (audienceOf resolves an absent field to "model"), so
        // a script never has to re-implement the absent-means-model rule.
        audience: audienceOf(i),
        ...(i.scope ? { scope: i.scope } : {}),
        ...(i.project ? { project: i.project } : {}),
        ...(i.support ? { support: i.support } : {}),
        ...(i.check ? { check: i.check } : {}),
        createdAt: i.createdAt,
        updatedAt: i.updatedAt,
      })),
      // Whole-store tally, the `Tally:` line as data. Owner keys are the raw
      // ownerModel ("" = orphan), so a script can look an item's owner up.
      // `groups` (issue #51, part 2) rides along only while groups are
      // configured: id → members, i.e. which of those owners share one
      // harness of `model` items.
      tally: {
        owners: Object.fromEntries(
          [...counts.owners].map(([key, count]) => [
            key,
            { shared: count.shared, model: count.model },
          ]),
        ),
        ...(groups ? { groups: groupsTally(groups) } : {}),
        shared: counts.shared,
        model: counts.model,
      },
    },
  };
}

/** The ops of a batch's audit that changed an item NOT owned by the actor
 *  (issue #51). Undefined when no model drove the batch, or when every
 *  update/delete stayed on the actor's own items — then there is nothing to
 *  call out and the result stays as lean as before. Creates never count: a
 *  created item belongs to the actor (or is an orphan nobody owns). */
function foreignOps(audit: MutationAudit | undefined): MutationOp[] | undefined {
  if (audit?.actor === undefined) return undefined;
  const foreign = audit.ops.filter((op) => op.op !== "create" && op.owner !== audit.actor);
  return foreign.length > 0 ? foreign : undefined;
}

/** One result line naming the foreign items a batch maintained, grouped by
 *  op and in delta order — the actor learns WHOSE note it just changed:
 *  `Cross-model: updated h_a (owner zai/glm-5.3); deleted h_b (owner zai/glm-5.3).` */
function crossModelLine(foreign: MutationOp[]): string {
  const named = (op: "update" | "delete"): string =>
    foreign
      .filter((o) => o.op === op)
      .map((o) => `${o.id} (owner ${o.owner || "(orphan)"})`)
      .join(", ");
  const parts: string[] = [];
  const updated = named("update");
  if (updated) parts.push(`updated ${updated}`);
  const deleted = named("delete");
  if (deleted) parts.push(`deleted ${deleted}`);
  return `Cross-model: ${parts.join("; ")}.`;
}

/** harness_mutate execute: apply a batch of deltas as the active model. */
export async function executeHarnessMutate(
  pi: ExtensionAPI,
  params: HarnessMutateParams,
): Promise<AgentToolResult<unknown>> {
  const invalid = validateDeltas(params.deltas);
  if (invalid !== undefined) {
    return {
      content: [{ type: "text", text: `Rejected: ${invalid}. Nothing was applied.` }],
      details: { rejected: true, error: invalid },
      structuredContent: { applied: 0, created: 0, updated: 0, deleted: 0 },
    };
  }
  const incoming = params.deltas as Delta[];
  // Cross-model policy (issue #51) from the cached config (session_start loads
  // it; a cold cache reads the file once here):
  //  - ON (default): `audience` is the model's to choose on create/update, a
  //    create without one gets `crossModel.defaultAudience`, and any model may
  //    update, deactivate or delete any item — the audited entry records actor
  //    and owner, and the result names the owner.
  //  - OFF: the pre-0.26 isolation, whole — `audience` is stripped like every
  //    server-only field, creates are model-bound, and an update/delete of
  //    another model's item is rejected with the two-model error (rolled back).
  const config = await loadConfig();
  const crossModel = config.crossModel ?? DEFAULT_CROSS_MODEL;
  // With cross-model items OFF, `audience` joins the stripped fields below.
  // Counted BEFORE the strip: a field the model deliberately set, dropped
  // without a word, is a silent failure path — the agent would believe it
  // shared a lesson that no other model is injected (review M2). The count
  // feeds a NON-BLOCKING warning after the batch (nothing is rejected).
  const audienceDropped = crossModel.enabled
    ? 0
    : incoming.filter((d) => (d.op === "create" || d.op === "update") && d.audience !== undefined)
        .length;
  // `support`, `ownerModel` and `provenance` are SERVER-ONLY (support: review
  // r4341960971; ownerModel: per-model isolation promises the model can never
  // choose the owner — creates stamp to the active model, updates keep theirs;
  // provenance: the trust class is stamped from the writing SURFACE, never
  // taken from the model — agent writes can only lose trust, never gain it).
  // The shapes tolerate additional properties, so a schema-valid call could
  // otherwise carry `support: { citations: 999 }` (fabricated feedback),
  // `ownerModel: "someone/else"` (a cross-model smuggle) or
  // `provenance: "owner"` (a trust upgrade). Strip all three at the tool
  // boundary — the only model-facing write path. Internal writers (dedupe
  // merge, keep/drop, outcome loop, direct-apply proposers) call applyDeltas
  // directly and keep them; the proposers pass authoredBy:"agent" instead.
  // With cross-model items OFF, `audience` joins them: the feature is
  // disabled, so a declared audience must not be honored either (the caller
  // is told through `audienceDropped` instead of being left in the dark).
  const deltas = incoming.map((d): Delta => {
    if (d.op !== "create" && d.op !== "update") return d;
    const copy: Delta & {
      support?: unknown;
      ownerModel?: unknown;
      provenance?: unknown;
      audience?: unknown;
    } = { ...d };
    delete copy.support;
    delete copy.ownerModel;
    delete copy.provenance;
    if (!crossModel.enabled) delete copy.audience;
    return copy;
  });
  // Warnings (non-blocking), the batch-level one first: (1) the kill switch
  // dropped an `audience` the model asked for; (2) evidence-grounding — scan
  // CREATE deltas for self-reported success with no trajectory artifact. Both
  // teach the boundary in the result without rejecting the write.
  const warnings: string[] = [];
  if (audienceDropped > 0) {
    warnings.push(
      `crossModel is disabled (crossModel.enabled: false in harness.json): audience was ignored on ${audienceDropped} delta(s); nothing was shared.`,
    );
  }
  deltas.forEach((d, i) => {
    if (d.op !== "create") return;
    const w = groundingWarning(d.evidence);
    if (w) warnings.push(`delta ${i + 1}: ${w}`);
  });
  // The active model is the ACTOR: creates bind to it, and it is recorded as
  // such on the audited entry. When the active model is unknown (no turn
  // started) there is no actor — creates become orphans, adopted next turn,
  // and the entry records none. With cross-model items OFF the actor also
  // scopes update/delete to its own items (the pre-0.26 isolation).
  // authoredBy:"agent" is the trust boundary: everything written through this
  // tool (creates AND content rewrites) stamps provenance: "agent".
  //
  // The batch hands its audit to the persist callback: intercept it here so
  // the result can name the owners of foreign items (the entry keeps the same
  // record — see makePersist).
  const append = makePersist(pi);
  let audit: MutationAudit | undefined;
  const persist: PersistFn = (snapshot, ver, batchAudit) => {
    audit = batchAudit;
    append(snapshot, ver, batchAudit);
  };
  const applied: AppliedDelta[] = applyDeltas(deltas, persist, getActiveModelKey(), {
    authoredBy: "agent",
    defaultAudience: crossModel.enabled ? crossModel.defaultAudience : "model",
    ...(crossModel.enabled ? {} : { strictOwnership: true }),
  });
  const created = applied.filter((a) => a.op === "create").length;
  const updated = applied.filter((a) => a.op === "update").length;
  const deleted = applied.filter((a) => a.op === "delete").length;
  // Cross-model maintenance is allowed, not silent: when the actor changed
  // another model's item the result says whose (one line, grouped by op).
  const foreign = foreignOps(audit);
  return {
    content: [
      {
        type: "text",
        text:
          `Applied ${applied.length} delta(s): ${created} created, ${updated} updated, ${deleted} deleted.` +
          (foreign ? `\n${crossModelLine(foreign)}` : "") +
          (warnings.length > 0
            ? `\nWarning (${warnings.length}):\n- ${warnings.join("\n- ")}`
            : ""),
      },
    ],
    details: { applied, warnings, version: getState().items.length, crossModel: foreign },
    structuredContent: { applied: applied.length, created, updated, deleted },
  };
}

/** Diagnostic message for an empty (filtered) harness_list result.
 *
 *  "Harness state is empty." collapsed three very different situations into
 *  one opaque line, and users read it as "the feature is broken": the store
 *  is genuinely empty (a new session starts empty — durable sync is opt-in),
 *  everything is owned by another model (per-model isolation), or the kind
 *  filter matched nothing. Each case gets its own actionable explanation,
 *  attributed from what the store actually holds — a kind miss for a model
 *  that owns items is never misdiagnosed as model isolation, and the
 *  model:"*" pointer only appears when it would actually surface something.
 *
 *  `ownerKey` is the view the listing was filtered to (undefined = none) and
 *  `visibility` the cross-model switch the filter ran under (issue #51):
 *  "what this model sees" is the same isVisibleTo rule, so a shared item
 *  counts for its view here exactly as it does in the rows. */
function emptyListMessage(
  kind: ComponentKind | undefined,
  ownerKey: string | undefined,
  visibility: VisibilityOptions,
): string {
  const all = listItems();
  if (all.length === 0) {
    return (
      "Harness state is empty (0 items). Items are created by /refine (after a working session) " +
      "or by harness_mutate creates, and persist on the session branch: a NEW session starts empty " +
      'unless durable sync is enabled — set "autoImport": true in ~/.pi/agent/harness.json to ' +
      "import/export the durable layers automatically."
    );
  }
  if (ownerKey !== undefined) {
    const visible = all.filter((i) => isVisibleTo(i, ownerKey, visibility));
    if (visible.length === 0) {
      // Model isolation is the whole story: this model sees nothing at all.
      const parts = [
        `No items for model ${ownerKey}. The store holds ${all.length} item(s), owned by: ` +
          `${tally(all, (i) => i.ownerModel || "(orphan)")}.`,
      ];
      if (kind !== undefined) {
        // The model:"*" pointer is only honest when the requested kind
        // exists for another model — with the same kind filter it would
        // still return nothing (the header's "only when it would surface
        // something" guarantee, review #26).
        const kindElsewhere = all.filter((i) => i.kind === kind);
        if (kindElsewhere.length > 0) {
          parts.push(
            `No ${kind} items for this model either; ${kindElsewhere.length} ${kind} item(s) exist for other models — re-run with model:"*" to see them.`,
          );
        } else {
          parts.push(
            `No ${kind} items for this model or any other model; across all models the store holds: ${tally(all, (i) => i.kind)}.`,
          );
        }
      } else {
        parts.push(`Re-run with model:"*" to list every model's items.`);
      }
      // Since issue #51 an empty view is no longer a dead end (cross-model
      // items ON): the other models' items are maintainable from here, and a
      // lesson that holds for every model can be made visible by audience.
      // OFF, the pre-0.26 wording stands unchanged — neither half is true
      // then (strict ownership, audience stripped at the boundary).
      if (visibility.crossModel !== false) parts.push(CROSS_MODEL_POINTER);
      return parts.join(" ");
    }
    // The model sees items, so only a kind filter can have emptied the result
    // (an unfiltered view of a non-empty `visible` is never empty). Counted
    // over what it SEES — shared items included, they are not its property.
    const kindElsewhere =
      kind !== undefined
        ? all.filter((i) => i.kind === kind && !isVisibleTo(i, ownerKey, visibility))
        : [];
    return (
      `No ${kind} items for model ${ownerKey}; it sees ${visible.length} item(s) in other kinds: ` +
      `${tally(visible, (i) => i.kind)}.` +
      (kindElsewhere.length > 0
        ? ` (${kindElsewhere.length} ${kind} item(s) exist for other models — re-run with model:"*" to see them.)`
        : "")
    );
  }
  // No owner filter: only a kind filter can have emptied the result.
  return `No ${kind} items. The store holds ${all.length} item(s) in other kinds: ${tally(all, (i) => i.kind)}.`;
}
