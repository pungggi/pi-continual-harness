// Schema equivalence guard (issue #36): src/schemas.ts hand-writes the tool
// schemas as plain JSON objects so the thin entry does not pay for typebox
// (or pi-ai's StringEnum) at pi startup. This test builds the SAME schemas
// with real TypeBox — the shapes the package shipped before the refactor —
// and asserts the emitted JSON is identical, so the hand-written objects
// cannot silently drift from what pi and the providers expect.

import { describe, it, expect } from "vitest";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import { Type } from "typebox";
import {
  harnessListTool,
  harnessMutateTool,
  KIND_VALUES,
  MAX_CHECK_CHARS,
  MAX_CONTENT_CHARS,
  MAX_DELTAS,
  MAX_EVIDENCE_CHARS,
  MAX_REASON_CHARS,
} from "../src/schemas.js";
import { AUDIENCE_VALUES } from "../src/types.js";

// The historical TypeBox definitions, copied from the pre-#36 tools.ts (which
// itself mirrored pi-ai's StringEnum helper) — extended with the length caps
// (maxLength) and the MAX_DELTAS cap the shipped schemas now declare, and with
// the description text kept in sync with src/schemas.ts (tightened 2026-12-19
// for prompt cost; see "prompt cost of the model-facing tools" below).
function StringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: values,
    ...(options?.description ? { description: options.description } : {}),
  });
}

const CreateShape = Type.Object({
  op: Type.Literal("create"),
  kind: StringEnum(KIND_VALUES),
  content: Type.String({
    maxLength: MAX_CONTENT_CHARS,
    description: "The note/fact/description/spec text.",
  }),
  evidence: Type.String({
    maxLength: MAX_EVIDENCE_CHARS,
    description: "Why this belongs here, grounded in trajectory evidence.",
  }),
  importance: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  scope: Type.Optional(
    StringEnum(["global", "project"], {
      description:
        'Scope: "global" (default) or "project", which binds the item to this session\'s project file. Set "project" only for clearly project-specific items.',
    }),
  ),
  check: Type.Optional(
    Type.String({
      maxLength: MAX_CHECK_CHARS,
      description:
        "Optional one-line shell command verifying this item (exit 0 = holds), e.g. 'npm run typecheck'. Auto-runs at /refine only once owner-trusted; until then only via /harness check.",
    }),
  ),
  audience: Type.Optional(
    StringEnum(AUDIENCE_VALUES, {
      description:
        'Audience: "shared" injects the item under every model. Omit for a note specific to this model.',
    }),
  ),
});

const UpdateShape = Type.Object({
  op: Type.Literal("update"),
  id: Type.String({ description: "Id of an existing item." }),
  content: Type.Optional(Type.String({ maxLength: MAX_CONTENT_CHARS })),
  evidence: Type.Optional(Type.String({ maxLength: MAX_EVIDENCE_CHARS })),
  importance: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  active: Type.Optional(Type.Boolean()),
  scope: Type.Optional(
    StringEnum(["global", "project"], {
      description:
        "Move the item to another durable layer (global file or this session's project file); only during a /harness split classification, otherwise omit.",
    }),
  ),
  check: Type.Optional(
    Type.String({
      maxLength: MAX_CHECK_CHARS,
      description:
        'Replaces the check command ("" clears it). Writing one re-marks the item agent-authored (unverified).',
    }),
  ),
  audience: Type.Optional(StringEnum(AUDIENCE_VALUES, { description: "Change the audience." })),
});

const DeleteShape = Type.Object({
  op: Type.Literal("delete"),
  id: Type.String(),
  reason: Type.String({
    maxLength: MAX_REASON_CHARS,
    description: "Why this item is being removed.",
  }),
});

const DeltaShape = Type.Union([CreateShape, UpdateShape, DeleteShape]);

const ItemSchema = Type.Object({
  id: Type.String(),
  kind: StringEnum(KIND_VALUES),
  content: Type.String(),
  evidence: Type.String(),
  importance: Type.Number(),
  active: Type.Boolean(),
  ownerModel: Type.String(),
  // Issue #51: REQUIRED on the output item — executeHarnessList always emits
  // it, resolved through audienceOf (an absent field on a legacy item is
  // reported as "model"), so a script never re-implements that rule.
  audience: StringEnum(AUDIENCE_VALUES),
  scope: Type.Optional(StringEnum(["global", "project"])),
  project: Type.Optional(Type.String()),
  provenance: Type.Optional(
    StringEnum(["owner", "agent"], {
      description:
        'Trust class of the content. Absent = trusted. "agent" = last written by the model itself.',
    }),
  ),
  support: Type.Optional(
    Type.Object({
      citations: Type.Optional(Type.Number()),
      keeps: Type.Optional(Type.Number()),
      drops: Type.Optional(Type.Number()),
      lastCitedAt: Type.Optional(Type.Number()),
      passes: Type.Optional(Type.Number()),
      fails: Type.Optional(Type.Number()),
      lastCheckAt: Type.Optional(Type.Number()),
      lastCheckOk: Type.Optional(Type.Boolean()),
      recreates: Type.Optional(Type.Number()),
    }),
  ),
  check: Type.Optional(
    Type.String({
      description:
        "Optional verification command; exit 0 = the item holds (runs automatically only for trusted items).",
    }),
  ),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
});

/** One owner's counts in the harness_list tally (issue #51). */
const AudienceCountSchema = Type.Object({
  shared: Type.Number(),
  model: Type.Number(),
});

// The owners map is plain JSON Schema on purpose: TypeBox's
// Type.Record(Type.String(), …) emits `patternProperties`, a keyword
// pi-codemode's type renderer ignores — `additionalProperties` is what
// becomes the index signature a script actually sees.
const ListOutputSchema = Type.Object({
  count: Type.Number(),
  items: Type.Array(ItemSchema),
  tally: Type.Object({
    owners: { type: "object", additionalProperties: AudienceCountSchema },
    // Issue #51, part 2: optional (emitted only while model groups are
    // configured), id → member keys. Plain JSON Schema through Type.Unsafe
    // for the `owners` reason above, and Type.Optional like every other
    // optional field (a bare object under Type.Optional would leak typebox's
    // `~optional` marker into the comparison).
    groups: Type.Optional(
      Type.Unsafe({
        type: "object",
        additionalProperties: { type: "array", items: { type: "string" } },
      }),
    ),
    shared: Type.Number(),
    model: Type.Number(),
  }),
});

const MutateOutputSchema = Type.Object({
  applied: Type.Number(),
  created: Type.Number(),
  updated: Type.Number(),
  deleted: Type.Number(),
});

const ListParams = Type.Object({
  kind: Type.Optional(StringEnum(KIND_VALUES)),
  model: Type.Optional(
    Type.String({
      description:
        "Model view as provider/id (its items + shared); omit = the active model; * = all.",
    }),
  ),
});

const MutateParams = Type.Object({
  deltas: Type.Array(DeltaShape, { minItems: 1, maxItems: MAX_DELTAS }),
});

const stub = async () => ({ content: [], details: undefined });

function stable(s: object): unknown {
  // Key order does not matter for schema semantics; compare sorted.
  return JSON.parse(
    JSON.stringify(s, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    ),
  );
}

describe("hand-written schemas match TypeBox output (issue #36)", () => {
  it("harness_list parameters are identical", () => {
    const shipped = harnessListTool(stub).parameters;
    expect(stable(shipped)).toEqual(stable(ListParams));
  });

  it("harness_list outputSchema is identical", () => {
    const shipped = harnessListTool(stub).outputSchema!;
    expect(stable(shipped)).toEqual(stable(ListOutputSchema));
  });

  it("harness_mutate parameters are identical", () => {
    const shipped = harnessMutateTool(stub).parameters;
    expect(stable(shipped)).toEqual(stable(MutateParams));
  });

  it("harness_mutate outputSchema is identical", () => {
    const shipped = harnessMutateTool(stub).outputSchema!;
    expect(stable(shipped)).toEqual(stable(MutateOutputSchema));
  });
});

// pi 1.5 moved tool-argument validation to @earendil-works/pi-schema (a
// breaking change: TypeBox-only features no longer apply, JSON-Schema tools
// gain the coercion TypeBox tools had, and failure messages changed format).
// These tests run the SHIPPED hand-written schemas through the same
// compile({ coerce: true }) path pi applies to tool arguments, so the package
// is certified against the validator that actually guards harness_mutate —
// not just against TypeBox's emitted JSON (the suite above).
describe("pi-schema tool-argument validation (pi 1.5)", () => {
  // parameters is typed TSchema (typebox); pi-schema has its own JsonSchema
  // type over the same JSON — the shapes are asserted identical to TypeBox
  // output in the suite above.
  const paramsOf = (tool: { parameters: object }) => tool.parameters as unknown as JsonSchema;
  const mutate = compile(paramsOf(harnessMutateTool(stub)), { coerce: true });
  const list = compile(paramsOf(harnessListTool(stub)), { coerce: true });

  const create = (over: Record<string, unknown> = {}) => ({
    op: "create",
    kind: "memory",
    content: "prefers tab indentation",
    evidence: "user corrected indentation twice this session",
    ...over,
  });

  it("accepts a well-formed batch", () => {
    const r = mutate.parse({ deltas: [create(), { op: "delete", id: "h_1", reason: "stale" }] });
    expect(r.ok).toBe(true);
  });

  it("coerces loosely typed args like TypeBox tools now do", () => {
    const r = mutate.parse({
      deltas: [
        create({ importance: "0.8" }),
        { op: "update", id: "h_1", active: "true", importance: "0" },
      ],
    });
    expect(r).toEqual({
      ok: true,
      value: {
        deltas: [
          create({ importance: 0.8 }),
          { op: "update", id: "h_1", active: true, importance: 0 },
        ],
      },
    });
  });

  it("wraps a bare delta in a one-item array", () => {
    const r = mutate.parse({ deltas: create() });
    if (!r.ok) throw new Error(`expected coercion: ${JSON.stringify(r.errors)}`);
    expect((r.value as { deltas: unknown[] }).deltas).toHaveLength(1);
  });

  it("still rejects schema violations after coercion", () => {
    // One failure per keyword; assert path+keyword, not the message text —
    // pi-schema message wording is not this package's contract.
    const expectReject = (input: unknown, path: string, keyword: string) => {
      const r = mutate.parse(input);
      if (r.ok) throw new Error("expected rejection");
      expect(r.errors[0]).toMatchObject({ path, keyword });
    };

    expectReject({ deltas: [create({ importance: 1.5 })] }, "/deltas/0/importance", "maximum");
    expectReject({ deltas: [create({ importance: -0.1 })] }, "/deltas/0/importance", "minimum");
    expectReject(
      { deltas: [{ op: "create", kind: "memory", content: "no why" }] },
      "/deltas/0/evidence",
      "required",
    );
    expectReject({ deltas: [create({ kind: "bogus" })] }, "/deltas/0/kind", "enum");
    expectReject({ deltas: [] }, "/deltas", "minItems");
    expectReject(
      {
        deltas: Array.from({ length: MAX_DELTAS + 1 }, () => ({
          op: "delete",
          id: "h_1",
          reason: "r",
        })),
      },
      "/deltas",
      "maxItems",
    );
  });

  it("harness_list params validate", () => {
    expect(list.parse({}).ok).toBe(true);
    expect(list.parse({ kind: "memory", model: "anthropic/claude-sonnet-4" }).ok).toBe(true);
    expect(list.parse({ kind: "bogus" }).ok).toBe(false);
  });

  // Issue #51: `audience` is the model's to choose on create and update.
  it("audience is an optional enum on create and update", () => {
    // The declared shape per delta op (structural view of the hand-written
    // schema; the TypeBox suite above pins it against the reference copy).
    interface Shape {
      properties: Record<string, { const?: string }>;
      required: string[];
    }
    const shapes = (
      harnessMutateTool(stub).parameters as unknown as {
        properties: { deltas: { items: { anyOf: Shape[] } } };
      }
    ).properties.deltas.items.anyOf;
    const shapeOf = (op: string) => shapes.find((s) => s.properties.op?.const === op);
    expect(shapeOf("create")?.properties.audience).toEqual({
      type: "string",
      enum: ["shared", "model"],
      description:
        'Audience: "shared" injects the item under every model. Omit for a note specific to this model.',
    });
    expect(shapeOf("update")?.properties.audience).toEqual({
      type: "string",
      enum: ["shared", "model"],
      description: "Change the audience.",
    });
    // Not in `required` on either shape: omitting it stays the common case.
    expect(shapeOf("create")?.required).not.toContain("audience");
    expect(shapeOf("update")?.required).not.toContain("audience");
    // Valid on both ops ...
    expect(
      mutate.parse({
        deltas: [create({ audience: "shared" }), { op: "update", id: "h_1", audience: "model" }],
      }).ok,
    ).toBe(true);
    // ... and an invalid value fails pi-schema validation (path + keyword,
    // like the suite above: the message wording is pi-schema's, not ours).
    for (const op of ["create", "update"] as const) {
      const r = mutate.parse({
        deltas: [
          op === "create" ? create({ audience: "bogus" }) : { op, id: "h_1", audience: "bogus" },
        ],
      });
      if (r.ok) throw new Error(`expected rejection for ${op}`);
      expect(r.errors[0]).toMatchObject({ path: `/deltas/0/audience`, keyword: "enum" });
    }
  });

  // Issue #51: the whole-store tally rides along as data, and every item
  // carries its audience. The OUTPUT schema is certified against the same
  // validator as the arguments above — a `structuredContent` that does not
  // match it would hand codemode scripts a shape their types deny.
  it("harness_list outputSchema accepts the emitted structuredContent and rejects a missing tally (issue #51)", () => {
    const output = compile(harnessListTool(stub).outputSchema as unknown as JsonSchema, {
      coerce: true,
    });
    const item = {
      id: "h_a",
      kind: "memory",
      content: "run the checks before every push",
      evidence: "e",
      importance: 0.5,
      active: true,
      ownerModel: "zai/glm-5.4",
      audience: "model",
      createdAt: 1,
      updatedAt: 2,
    };
    const ok = output.parse({
      count: 2,
      items: [item, { ...item, id: "h_b", audience: "shared" }],
      tally: {
        // "" is the raw key of an orphan owner; a model key may contain a slash.
        owners: { "zai/glm-5.4": { shared: 1, model: 1 }, "": { shared: 0, model: 1 } },
        // Model groups (issue #51, part 2): group id → member keys. Optional.
        groups: { glm: ["zai/glm-5.3", "zai/glm-5.4"] },
        shared: 1,
        model: 2,
      },
    });
    if (!ok.ok) throw new Error(`expected acceptance: ${JSON.stringify(ok.errors)}`);
    // Without groups the tool omits the key entirely (the pre-groups shape).
    const withoutGroups = output.parse({
      count: 1,
      items: [item],
      tally: { owners: { "zai/glm-5.4": { shared: 0, model: 1 } }, shared: 0, model: 1 },
    });
    if (!withoutGroups.ok)
      throw new Error(`expected acceptance: ${JSON.stringify(withoutGroups.errors)}`);

    const expectReject = (input: unknown, path: string, keyword: string) => {
      const r = output.parse(input);
      if (r.ok) throw new Error(`expected rejection at ${path}`);
      expect(r.errors[0]).toMatchObject({ path, keyword });
    };
    const withTally = {
      count: 1,
      items: [item],
      tally: { owners: { "zai/glm-5.4": { shared: 0, model: 1 } }, shared: 0, model: 1 },
    };
    expectReject({ count: 0, items: [] }, "/tally", "required");
    expectReject(
      { ...withTally, items: [{ ...item, audience: undefined }] },
      "/items/0/audience",
      "required",
    );
    expectReject(
      { ...withTally, items: [{ ...item, audience: "everyone" }] },
      "/items/0/audience",
      "enum",
    );
    expectReject(
      { ...withTally, tally: { ...withTally.tally, owners: { x: { shared: 1 } } } },
      "/tally/owners/x/model",
      "required",
    );
    // A group maps to an array of member KEYS. A bare string is coerced into a
    // one-element array (model shorthand is forgiven, like everywhere else),
    // but a non-string member and a non-object `groups` are refused.
    expectReject(
      { ...withTally, tally: { ...withTally.tally, groups: { glm: [{}] } } },
      "/tally/groups/glm/0",
      "type",
    );
    expectReject(
      { ...withTally, tally: { ...withTally.tally, groups: "glm" } },
      "/tally/groups",
      "type",
    );
  });
});

// Prompt cost (2026-12-19): Pi declares { name, description, parameters } of
// every active tool on EVERY provider request, so this text is a fixed
// per-request cost of the package. The two tools are "kept lean for prompt
// economy" (tools.ts header); these tests pin that instead of leaving it to
// convention. `npm run build && node scripts/measure-tool-schema.mjs` prints
// the numbers, including the codemode suffix line Pi appends at request time.

/** Pi's estimator (pi-ai estimate.js): characters / 3.5, rounded up. */
function declaredTokens(tool: { name: string; description?: string; parameters: object }): number {
  const declared = {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
  return Math.ceil(JSON.stringify(declared).length / 3.5);
}

describe("prompt cost of the model-facing tools", () => {
  // Measured after the schema-text diet: 637 and 120 tokens (0.25.0 shipped
  // 754 and 148). Issue #51 added `audience` to the create/update shapes:
  // harness_mutate measured 712 on 2026-12-20 (+75), so its ceiling rose from
  // 670 to 730 (owner decision, docs/PLAN-cross-model.md §7). harness_list
  // gained an optional output field (free: an outputSchema is not declared per
  // request) and its `model` parameter was reworded to say it selects a VIEW
  // (124 measured, +4: review L9 of issue #51). The ceilings leave
  // roughly 2-5 % headroom; wording that costs more must raise a number here
  // on purpose — or cut elsewhere first.
  const CEILING = { harness_mutate: 730, harness_list: 130 } as const;

  it("harness_mutate stays within its declaration budget", () => {
    expect(declaredTokens(harnessMutateTool(stub))).toBeLessThanOrEqual(CEILING.harness_mutate);
  });

  it("harness_list stays within its declaration budget", () => {
    expect(declaredTokens(harnessListTool(stub))).toBeLessThanOrEqual(CEILING.harness_list);
  });

  it("server-only fields are not described as caller-settable", () => {
    // executeHarnessMutate strips support/ownerModel/provenance from incoming
    // deltas (tools.ts): they are stamped by the writing surface, never taken
    // from the model. Describing them in the model-facing schema would spend
    // prompt tokens on inputs that can only be dropped.
    const tool = harnessMutateTool(stub);
    const declared = JSON.stringify(tool.parameters);
    for (const field of ["support", "ownerModel", "provenance"]) {
      expect(declared).not.toContain(field); // neither a property nor a mention
    }
    expect(tool.description).not.toMatch(/\b(support|ownerModel)\b/);
    // provenance may be named only to say the model cannot set it
    expect(tool.description).toMatch(/provenance is (server-set|not model-controllable)/);
  });
});
