// Tool schemas + registration metadata — the ONLY non-trivial code the thin
// entry (entry.ts) loads at pi startup (issue #36). Pi awaits every extension
// factory before startup continues, and in the one-shot path it has NOT yet
// loaded typebox or pi-ai — importing either from here costs ~0.4–1.0s
// (measured 2026-10-11). Schemas are therefore hand-written as PLAIN JSON
// Schema objects: exactly what TypeBox's Type.* builders emit, minus the
// library. test/schemas.test.ts guards the equivalence against real TypeBox
// output so the hand-written shapes cannot silently drift.
//
// This module is shared verbatim by BOTH registration paths:
//  - entry.ts (production): registers the tools with lazily-imported executes.
//  - tools.ts registerTools(): registers them with the same extracted execute
//    functions (tests drive this path directly).
// One source of truth: the definitions below can never drift between the two.

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
// Type-only typebox import: erased at runtime, so typebox stays OUT of the
// startup graph (see module header). It remains a peerDependency for exactly
// this typing plus companion packages that build schemas themselves.
import type { TSchema } from "typebox";
import { AUDIENCE_VALUES, KIND_VALUES } from "./types.js";

// Re-exported for existing imports (tests, companions); the one list now
// lives in types.ts so every module shares it.
export { KIND_VALUES };

/** Max deltas in one harness_mutate call. Also the /harness adopt batch cap
 *  (harness.ts ADOPT_BATCH_CAP derives from this constant, not a hand-synced
 *  copy): an adoption must land in ONE audited call. */
export const MAX_DELTAS = 20;

/** Length caps on model-supplied text fields. The injection block is bounded
 *  by token budget at render time, but the STORE and the durable files had no
 *  ceiling — a model could create unbounded-size items that flow into
 *  harness-state.md verbatim. Caps are generous (a whole prompt note fits);
 *  the runtime boundary guard (tools.ts) enforces them for non-pi hosts too. */
export const MAX_CONTENT_CHARS = 8000;
export const MAX_EVIDENCE_CHARS = 4000;
export const MAX_REASON_CHARS = 1000;
/** Cap on a `check` command. A check is one shell line (a test selector, a
 *  grep, a npm script invocation) — NOT a script — so the cap stays tight. */
export const MAX_CHECK_CHARS = 500;

// ---- model_profile (docs/PLAN-model-profiles.md) -----------------------------
//
// The third model-facing tool: per-model profiles. Its caps live here, next to
// the schema that declares them, for the same reason as the caps above: the
// boundary guard (profiles.ts validateProfileParams) enforces them for non-pi
// hosts too. The constants sit in THIS module, not in profiles.ts, so the thin
// entry's startup graph grows by data only.

/** Name of the profile tool. It is active only under a matching profile, and
 *  that profile may remove it with `tools.allow` or `tools.deny`
 *  (profiles.ts planTools, plan section 12). */
export const MODEL_PROFILE_TOOL = "model_profile";
/** Max length of a profile key: an exact "provider/id" or a glob. */
export const MAX_PROFILE_KEY_CHARS = 200;
/** Max length of a profile's `appendSystem` text. It enters the system prompt
 *  on every request while the profile is active, so it stays small. */
export const MAX_PROFILE_APPEND_CHARS = 2000;
/** Max length of one entry of a profile's glob or name lists. */
export const MAX_PROFILE_PATTERN_CHARS = 200;
/** Max entries in one of a profile's glob or name lists. */
export const MAX_PROFILE_LIST_ITEMS = 20;
/** Pi thinking levels, in the order extensions.md lists them for
 *  pi.setThinkingLevel (identical in pi 1.6.0 and 1.11.0). */
export const THINKING_LEVEL_VALUES = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
/** The four `model_profile` actions, in the order the schema declares them. */
export const PROFILE_ACTIONS = ["list", "get", "put", "delete"] as const;

/** Local StringEnum shape — { type: "string", enum: [...] }, the same schema
 *  pi-ai's helper emits (for providers without anyOf/const support). */
function stringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
  return {
    type: "string",
    enum: values,
    ...(options?.description ? { description: options.description } : {}),
  };
}

// Hand-written equivalents of the historical TypeBox shapes (verified by
// test/schemas.test.ts). Optional properties are simply omitted from
// `required`, exactly as Type.Optional does.
const CreateShape = {
  type: "object",
  properties: {
    op: { const: "create", type: "string" },
    kind: stringEnum(KIND_VALUES),
    content: {
      type: "string",
      maxLength: MAX_CONTENT_CHARS,
      description: "The note/fact/description/spec text.",
    },
    evidence: {
      type: "string",
      maxLength: MAX_EVIDENCE_CHARS,
      description: "Why this belongs here, grounded in trajectory evidence.",
    },
    importance: { type: "number", minimum: 0, maximum: 1 },
    // ownerModel is intentionally NOT exposed to the model: it is stamped
    // server-side from the active model so items bind to the model driving the
    // turn without the agent having to (or being able to) name it. So are
    // `support` and `provenance` (stamped by the writing surface, see tools.ts).
    scope: stringEnum(["global", "project"], {
      description:
        'Scope: "global" (default) or "project", which binds the item to this session\'s project file. Set "project" only for clearly project-specific items.',
    }),
    check: {
      type: "string",
      maxLength: MAX_CHECK_CHARS,
      description:
        "Optional one-line shell command verifying this item (exit 0 = holds), e.g. 'npm run typecheck'. Auto-runs at /refine only once owner-trusted; until then only via /harness check.",
    },
    audience: stringEnum(AUDIENCE_VALUES, {
      description:
        'Audience: "shared" injects the item under every model. Omit for a note specific to this model.',
    }),
  },
  required: ["op", "kind", "content", "evidence"],
};

const UpdateShape = {
  type: "object",
  properties: {
    op: { const: "update", type: "string" },
    id: { type: "string", description: "Id of an existing item." },
    content: { type: "string", maxLength: MAX_CONTENT_CHARS },
    evidence: { type: "string", maxLength: MAX_EVIDENCE_CHARS },
    importance: { type: "number", minimum: 0, maximum: 1 },
    active: { type: "boolean" },
    scope: stringEnum(["global", "project"], {
      description:
        "Move the item to another durable layer (global file or this session's project file); only during a /harness split classification, otherwise omit.",
    }),
    check: {
      type: "string",
      maxLength: MAX_CHECK_CHARS,
      description:
        'Replaces the check command ("" clears it). Writing one re-marks the item agent-authored (unverified).',
    },
    audience: stringEnum(AUDIENCE_VALUES, { description: "Change the audience." }),
  },
  required: ["op", "id"],
};

const DeleteShape = {
  type: "object",
  properties: {
    op: { const: "delete", type: "string" },
    id: { type: "string" },
    reason: {
      type: "string",
      maxLength: MAX_REASON_CHARS,
      description: "Why this item is being removed.",
    },
  },
  required: ["op", "id", "reason"],
};

const DeltaShape = {
  anyOf: [CreateShape, UpdateShape, DeleteShape],
};

// outputSchema (pi ≥ 0.99): codemode scripts and ctx.executeTool() callers get
// structuredContent instead of the text; the model still sees `content`.
const ItemSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: stringEnum(KIND_VALUES),
    content: { type: "string" },
    evidence: { type: "string" },
    importance: { type: "number" },
    active: { type: "boolean" },
    ownerModel: { type: "string" },
    // Issue #51: the item's audience. REQUIRED on the output item: the tool
    // always emits it, resolved through audienceOf — an absent field on a
    // legacy item is reported as "model", so a script never has to re-implement
    // the absent-means-model rule. (On the INPUT side it is optional, like on
    // pre-0.26 snapshots and imported items.)
    audience: stringEnum(AUDIENCE_VALUES),
    scope: stringEnum(["global", "project"]),
    project: { type: "string" },
    provenance: stringEnum(["owner", "agent"], {
      description:
        'Trust class of the content. Absent = trusted. "agent" = last written by the model itself.',
    }),
    support: {
      type: "object",
      properties: {
        citations: { type: "number" },
        keeps: { type: "number" },
        drops: { type: "number" },
        lastCitedAt: { type: "number" },
        passes: { type: "number" },
        fails: { type: "number" },
        lastCheckAt: { type: "number" },
        lastCheckOk: { type: "boolean" },
        recreates: { type: "number" },
      },
    },
    check: {
      type: "string",
      description:
        "Optional verification command; exit 0 = the item holds (runs automatically only for trusted items).",
    },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
  required: [
    "id",
    "kind",
    "content",
    "evidence",
    "importance",
    "active",
    "ownerModel",
    "audience",
    "createdAt",
    "updatedAt",
  ],
};

/** One owner's line of the harness_list tally: how many of its items are
 *  shared and how many are model-bound. */
const AudienceCountSchema = {
  type: "object",
  properties: {
    shared: { type: "number" },
    model: { type: "number" },
  },
  required: ["shared", "model"],
};

// Issue #51: `tally` counts the WHOLE store by audience — in total and per
// owner key — as data for codemode scripts and ctx.executeTool() callers (the
// text's trailing `Tally:` line). The owners map uses `additionalProperties`
// rather than TypeBox Record's `patternProperties` on purpose: pi-codemode
// renders the former as an index signature and silently drops the latter.
// `groups` (issue #51, part 2) is the configured model groups, id → member
// keys; optional because the tool emits it only while groups are configured.
// An outputSchema is not declared per request, so neither field costs prompt
// tokens.
const ListOutputSchema = {
  type: "object",
  properties: {
    count: { type: "number" },
    items: { type: "array", items: ItemSchema },
    tally: {
      type: "object",
      properties: {
        owners: { type: "object", additionalProperties: AudienceCountSchema },
        groups: {
          type: "object",
          additionalProperties: { type: "array", items: { type: "string" } },
        },
        shared: { type: "number" },
        model: { type: "number" },
      },
      required: ["owners", "shared", "model"],
    },
  },
  required: ["count", "items", "tally"],
};

const MutateOutputSchema = {
  type: "object",
  properties: {
    applied: { type: "number" },
    created: { type: "number" },
    updated: { type: "number" },
    deleted: { type: "number" },
  },
  required: ["applied", "created", "updated", "deleted"],
};

const ListParams = {
  type: "object",
  properties: {
    kind: stringEnum(KIND_VALUES),
    // `model` selects a VIEW, not an owner filter (issue #51): the shared
    // items plus the items of that model. Wording is budgeted: harness_list
    // is pinned at 130 declared tokens (test/schemas.test.ts).
    model: {
      type: "string",
      description:
        "Model view as provider/id (its items + shared); omit = the active model; * = all.",
    },
  },
};

const MutateParams = {
  type: "object",
  properties: {
    deltas: { type: "array", items: DeltaShape, minItems: 1, maxItems: MAX_DELTAS },
  },
  required: ["deltas"],
};

// model_profile: one tool, four actions, one small nested shape. Every text is
// budgeted (the ceiling is pinned in test/model-profiles.test.ts): Pi declares
// { name, description, parameters } on every request, so each word here is paid
// on every turn. Strictness (unknown fields, missing keys, bad enum values) is
// enforced at the boundary in profiles.ts, not with schema keywords this
// package's schemas have not used before.
const ProfileGlobList = {
  type: "array",
  items: { type: "string", maxLength: MAX_PROFILE_PATTERN_CHARS },
  maxItems: MAX_PROFILE_LIST_ITEMS,
};

const ProfileShape = {
  type: "object",
  properties: {
    appendSystem: {
      type: "string",
      maxLength: MAX_PROFILE_APPEND_CHARS,
      description: "Text appended to the system prompt.",
    },
    contextFiles: {
      ...ProfileGlobList,
      description: "Context files to leave out (globs on the file name).",
    },
    skills: {
      type: "object",
      properties: { show: ProfileGlobList, hide: ProfileGlobList },
      description: "Skill-name globs: show keeps only matches, hide drops matches.",
    },
    tools: {
      type: "object",
      properties: { allow: ProfileGlobList, deny: ProfileGlobList },
      description: "Tool-name globs: allow keeps only matches, deny drops matches.",
    },
    mcp: {
      type: "object",
      properties: { enable: ProfileGlobList, disable: ProfileGlobList },
      description: "MCP server names: disable hides a server's tools; enable adds none.",
    },
    blocks: {
      type: "object",
      properties: { sections: ProfileGlobList, messages: ProfileGlobList },
      description: "Prompt blocks to leave out: sections by tag name, messages by customType glob.",
    },
    thinkingLevel: stringEnum(THINKING_LEVEL_VALUES, {
      description: "Thinking level while this model is active.",
    }),
  },
};

const ModelProfileParams = {
  type: "object",
  properties: {
    action: stringEnum(PROFILE_ACTIONS, {
      description: "put replaces the profile of a key.",
    }),
    key: {
      type: "string",
      maxLength: MAX_PROFILE_KEY_CHARS,
      description: "Exact provider/model id or a glob like strata/*.",
    },
    profile: { ...ProfileShape, description: "The profile. Omitted fields stay unset." },
  },
  required: ["action"],
};

// Output as data for codemode scripts and ctx.executeTool() callers. Declared
// per request? No: an outputSchema costs no prompt tokens beyond Pi's short
// codemode line, which names the two top-level keys only.
const StoredProfileSchema = {
  type: "object",
  properties: {
    ...ProfileShape.properties,
    key: { type: "string" },
    source: { type: "string" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
  required: ["key", "source", "createdAt", "updatedAt"],
};

const ProfileOutputSchema = {
  type: "object",
  properties: {
    result: {
      type: "object",
      properties: {
        profiles: { type: "array", items: StoredProfileSchema },
        profile: StoredProfileSchema,
        key: { type: "string" },
        activeModel: { type: "string" },
        /** Pattern effective for the active model; "" when none is. */
        effective: { type: "string" },
        /** delete only: whether a profile was removed. */
        deleted: { type: "boolean" },
      },
    },
    notes: { type: "array", items: { type: "string" } },
  },
  required: ["result", "notes"],
};

/** Tool params as derived from the schemas (the hand-written Static<>). */
export type HarnessListParams = { kind?: ComponentKindValue; model?: string };
/** Tool params as derived from the schemas (the hand-written Static<>). */
export type HarnessMutateParams = { deltas: unknown[] };
/** Tool params as derived from the schema (the hand-written Static<>): every
 *  field is optional in the shape, and validateProfileParams (profiles.ts)
 *  decides which each action requires. */
export type ModelProfileParams = {
  action?: (typeof PROFILE_ACTIONS)[number];
  key?: string;
  profile?: Record<string, unknown>;
};

type ComponentKindValue = (typeof KIND_VALUES)[number];

/** Cast a hand-written JSON Schema object to the TSchema pi expects
 *  (the same thing TypeBox's Type.Unsafe does internally). */
function asSchema(s: object): TSchema {
  return s as TSchema;
}

/** pi's execute slot with params narrowed to P. Derived from pi's own
 *  signature (only the params position is swapped), so the rest/return types
 *  cannot drift from ToolDefinition. */
type ToolExecute<P> = ToolDefinition<TSchema, unknown>["execute"] extends (
  toolCallId: string,
  _params: infer _P,
  ...rest: infer R
) => infer Ret
  ? (toolCallId: string, params: P, ...rest: R) => Ret
  : never;

/** Full harness_list definition around an `execute` supplied by the caller.
 *  execute is typed with the hand-written Static<> above; the one cast back
 *  to pi's Static<TSchema> (unknown) slot lives in the factories — the
 *  schema↔type correspondence is guarded by test/schemas.test.ts (TypeBox
 *  equivalence + pi-schema conformance), not re-asserted at every
 *  registration site. */
export function harnessListTool(
  execute: ToolExecute<HarnessListParams>,
): ToolDefinition<TSchema, unknown> {
  return {
    name: "harness_list",
    label: "List harness state",
    description:
      "List items in the Continual Harness state (self-improved prompt notes, memory, skill descriptions, sub-agent specs), optionally by kind and model view.",
    promptSnippet: "Read Continual Harness self-improvement state",
    promptGuidelines: [
      "Call harness_list before proposing changes so you operate on current state.",
    ],
    parameters: asSchema(ListParams),
    outputSchema: asSchema(ListOutputSchema),
    execute: execute as ToolDefinition<TSchema, unknown>["execute"],
  };
}

/** Full model_profile definition around an `execute` supplied by the caller
 *  (typing contract as in harnessListTool above). */
export function modelProfileTool(
  execute: ToolExecute<ModelProfileParams>,
): ToolDefinition<TSchema, unknown> {
  return {
    name: MODEL_PROFILE_TOOL,
    label: "Manage model profiles",
    description:
      "Manage per-model profiles: system prompt text, context files, skills, tools and MCP tools a model gets. A profile applies at the next run or model switch.",
    promptSnippet: "Per-model profiles: prompt text, context files, skills, tools",
    promptGuidelines: [
      "Use model_profile for a setting that should hold for one model only. Keep profiles small.",
    ],
    parameters: asSchema(ModelProfileParams),
    outputSchema: asSchema(ProfileOutputSchema),
    execute: execute as ToolDefinition<TSchema, unknown>["execute"],
  };
}

/** Full harness_mutate definition around an `execute` supplied by the caller
 *  (typing contract as in harnessListTool above). */
export function harnessMutateTool(
  execute: ToolExecute<HarnessMutateParams>,
): ToolDefinition<TSchema, unknown> {
  return {
    name: "harness_mutate",
    label: "Mutate harness state",
    description:
      "Apply structured CRUD deltas to the Continual Harness state; each create needs trajectory evidence. Items you create or rewrite are stamped agent-authored (unverified); provenance is server-set.",
    promptSnippet: "Propose evidence-backed CRUD deltas to self-improvement state",
    promptGuidelines: [
      "Use harness_mutate during /refine or when you notice a durable, reusable correction. Ground every create in evidence. Prefer small surgical deltas.",
    ],
    parameters: asSchema(MutateParams),
    outputSchema: asSchema(MutateOutputSchema),
    execute: execute as ToolDefinition<TSchema, unknown>["execute"],
  };
}
