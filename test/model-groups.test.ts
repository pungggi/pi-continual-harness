// Model groups (issue #51, Option B; docs/PLAN-cross-model.md §11) — the PURE
// core, unit-tested in isolation:
//
//  - audience.ts: the effective binding key, isVisibleTo and duplicateKey
//    under groups, and visibilityOf (the one config → options conversion);
//  - config.ts: normalizeModelGroups (defensive validation, one group per
//    model, transitive merge) and normalizeCrossModel / loadConfig;
//  - harness.schema.json: the shipped `crossModel.modelGroups` shape;
//  - the token ceilings: model groups add NO tool parameter.
//
// The models are the four of the issue: three GLM ids in ONE group, and
// `cheapestinference/deepseek-v4.1-flash` ungrouped.
//
// Safety: the one describe that reaches loadConfig() primes the cache with a
// TEMP harness.json (never the developer's real ~/.pi/agent/harness.json).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CROSS_MODEL,
  MIN_MODEL_GROUP_SIZE,
  normalizeModelGroups,
  visibilityOf,
  type ModelGroups,
} from "../src/index.js";
import {
  DEFAULT_AUDIENCE,
  duplicateKey,
  effectiveKey,
  groupOf,
  isVisibleTo,
} from "../src/audience.js";
import { isModelGroups, loadConfig, normalizeCrossModel, resetConfigCache } from "../src/config.js";
import {
  memoizedTokenOverlap,
  tokenOverlap,
  tokenOverlapSets,
  tokenSet,
  tokenize,
} from "../src/similarity.js";
import { harnessListTool, harnessMutateTool } from "../src/schemas.js";
import type { HarnessItem } from "../src/types.js";

const GLM_53 = "zai/glm-5.3";
const GLM_53F = "zai/glm-5.3-flash";
const GLM_54 = "zai/glm-5.4";
const DS = "cheapestinference/deepseek-v4.1-flash";
/** The three GLM ids: ONE group, ONE harness. */
const GLM_MEMBERS = [GLM_53, GLM_53F, GLM_54] as const;
/** A second group, for the isolation between groups. */
const KIMI_MEMBERS = ["kimi/k2.6", "kimi/k2.5"] as const;
/** Every model the fixtures use, in a fixed order. */
const MODELS = [...GLM_MEMBERS, DS, ...KIMI_MEMBERS];

/** The issue's own config line. */
const ISSUE_GROUPS = { glm: GLM_MEMBERS };

function resolve(raw: unknown): ModelGroups {
  const groups = normalizeModelGroups(raw);
  if (!groups) throw new Error("fixture: the groups did not resolve");
  return groups;
}
const GLM = resolve(ISSUE_GROUPS);
const BOTH = resolve({ ...ISSUE_GROUPS, kimi: KIMI_MEMBERS });

type Fields = Pick<HarnessItem, "audience" | "ownerModel">;
const item = (over: Partial<Fields> = {}): Fields => ({ ownerModel: GLM_54, ...over });
/** The visibility options a loaded config with the glm group yields. */
const glm = { crossModel: true, modelGroups: GLM };

describe("effectiveKey / groupOf", () => {
  it("a member's effective key is its group, an ungrouped model's is its own key", () => {
    for (const m of GLM_MEMBERS) {
      expect(effectiveKey(m, GLM)).toBe("group:glm");
      expect(groupOf(m, GLM)).toBe("glm");
    }
    expect(effectiveKey(DS, GLM)).toBe(DS);
    expect(groupOf(DS, GLM)).toBeUndefined();
  });

  it("without groups every key is its own effective key (the exact pre-groups rule)", () => {
    for (const m of MODELS) {
      expect(effectiveKey(m)).toBe(m);
      expect(effectiveKey(m, undefined)).toBe(m);
      expect(groupOf(m)).toBeUndefined();
    }
  });

  it("a group NAMED like a model key never captures that model", () => {
    // The prefix keeps an effective key from colliding with a real owner:
    // glm-5.3 is in the group "zai/glm-5.4", the model zai/glm-5.4 is not.
    const odd = resolve({ [GLM_54]: [GLM_53, GLM_53F] });
    expect(effectiveKey(GLM_53, odd)).toBe(`group:${GLM_54}`);
    expect(effectiveKey(GLM_54, odd)).toBe(GLM_54);
    expect(isVisibleTo(item({ ownerModel: GLM_53 }), GLM_54, { modelGroups: odd })).toBe(false);
    expect(isVisibleTo(item({ ownerModel: GLM_53 }), GLM_53F, { modelGroups: odd })).toBe(true);
  });
});

describe("isVisibleTo under model groups", () => {
  it.each(GLM_MEMBERS)(
    "a model item owned by %s (a member) is visible under EVERY member",
    (owner) => {
      const bound = item({ ownerModel: owner, audience: "model" });
      for (const key of GLM_MEMBERS) expect(isVisibleTo(bound, key, glm)).toBe(true);
    },
  );

  it("…and the same for an item whose audience is absent (it reads as model)", () => {
    const legacy = item({ ownerModel: GLM_53, audience: undefined });
    for (const key of GLM_MEMBERS) expect(isVisibleTo(legacy, key, glm)).toBe(true);
  });

  it("a member's model item stays hidden from the ungrouped model, an unknown model and no model", () => {
    for (const owner of GLM_MEMBERS) {
      const bound = item({ ownerModel: owner });
      expect(isVisibleTo(bound, DS, glm)).toBe(false);
      expect(isVisibleTo(bound, "openai/gpt-5", glm)).toBe(false);
      expect(isVisibleTo(bound, undefined, glm)).toBe(false);
    }
  });

  it("the ungrouped model's own item is visible to it alone — no group reaches it", () => {
    const own = item({ ownerModel: DS });
    expect(isVisibleTo(own, DS, glm)).toBe(true);
    for (const key of GLM_MEMBERS) expect(isVisibleTo(own, key, glm)).toBe(false);
  });

  it("two groups do not see each other's model items", () => {
    const both = { crossModel: true, modelGroups: BOTH };
    for (const owner of KIMI_MEMBERS) {
      for (const key of GLM_MEMBERS) {
        expect(isVisibleTo(item({ ownerModel: owner }), key, both)).toBe(false);
        expect(isVisibleTo(item({ ownerModel: key }), owner, both)).toBe(false);
      }
    }
    // …while each group still sees its own.
    expect(isVisibleTo(item({ ownerModel: KIMI_MEMBERS[1] }), KIMI_MEMBERS[0], both)).toBe(true);
  });

  it("a shared item is visible under every model, as before: groups change nothing for it", () => {
    const shared = item({ ownerModel: GLM_53, audience: "shared" });
    for (const key of MODELS) expect(isVisibleTo(shared, key, glm)).toBe(true);
    expect(isVisibleTo(shared, undefined, glm)).toBe(true);
  });

  it("an orphan matches only the empty key: a blank key is never a group member", () => {
    const orphan = item({ ownerModel: "" });
    expect(isVisibleTo(orphan, "", glm)).toBe(true);
    for (const key of GLM_MEMBERS) expect(isVisibleTo(orphan, key, glm)).toBe(false);
    expect(isVisibleTo(orphan, undefined, glm)).toBe(false);
  });

  it("removing the groups restores the exact isolation on the same data (undo by config)", () => {
    const bound = item({ ownerModel: GLM_53 });
    expect(isVisibleTo(bound, GLM_54, glm)).toBe(true);
    expect(isVisibleTo(bound, GLM_54, { crossModel: true })).toBe(false);
    expect(isVisibleTo(bound, GLM_54)).toBe(false);
    expect(isVisibleTo(bound, GLM_53)).toBe(true);
  });

  it("a groups object with no groups behaves exactly like no option at all", () => {
    const empty: ModelGroups = { groups: new Map(), byModel: new Map() };
    const bound = item({ ownerModel: GLM_53 });
    const shared = item({ ownerModel: DS, audience: "shared" });
    for (const key of [...MODELS, undefined]) {
      for (const it of [bound, shared]) {
        expect(isVisibleTo(it, key, { modelGroups: empty })).toBe(isVisibleTo(it, key));
      }
    }
  });

  it("crossModel:false ignores the groups — the kill switch restores the isolation whole", () => {
    const off = { crossModel: false, modelGroups: GLM };
    const sibling = item({ ownerModel: GLM_53 });
    expect(isVisibleTo(sibling, GLM_54, off)).toBe(false);
    expect(isVisibleTo(sibling, GLM_53, off)).toBe(true);
    const shared = item({ ownerModel: GLM_53, audience: "shared" });
    expect(isVisibleTo(shared, GLM_54, off)).toBe(false);
    expect(isVisibleTo(shared, GLM_53, off)).toBe(true);
    expect(isVisibleTo(sibling, undefined, off)).toBe(false);
  });
});

describe("duplicateKey under model groups", () => {
  it("model items of the members of one group form ONE pool", () => {
    const keys = GLM_MEMBERS.map((owner) => duplicateKey(item({ ownerModel: owner }), GLM));
    expect(keys).toEqual(["group:glm", "group:glm", "group:glm"]);
  });

  it("an ungrouped owner keeps a pool of its own", () => {
    expect(duplicateKey(item({ ownerModel: DS }), GLM)).toBe(DS);
    expect(duplicateKey(item({ ownerModel: DS }), GLM)).not.toBe("group:glm");
  });

  it("two groups stay two pools", () => {
    expect(duplicateKey(item({ ownerModel: KIMI_MEMBERS[0] }), BOTH)).toBe("group:kimi");
    expect(duplicateKey(item({ ownerModel: GLM_54 }), BOTH)).toBe("group:glm");
  });

  it("a shared item and a model item never pool, not even for the same owner", () => {
    expect(duplicateKey(item({ audience: "shared" }), GLM)).toBe("shared");
    expect(duplicateKey(item(), GLM)).toBe("group:glm");
  });

  it("without groups the pools are per owner, exactly as before", () => {
    expect(duplicateKey(item({ ownerModel: GLM_53 }), undefined)).toBe(GLM_53);
    expect(duplicateKey(item({ ownerModel: GLM_54 }))).toBe(GLM_54);
    expect(duplicateKey(item({ audience: "shared" }))).toBe("shared");
  });
});

describe("visibilityOf — the one config → options conversion", () => {
  it("an absent block is the shipped default: on, and NO modelGroups option", () => {
    expect(visibilityOf(undefined)).toEqual({ crossModel: true });
    expect("modelGroups" in visibilityOf(undefined)).toBe(false);
  });

  it("a block with groups passes them; one without passes the switch alone", () => {
    const withGroups = normalizeCrossModel({ modelGroups: ISSUE_GROUPS });
    expect(visibilityOf(withGroups)).toEqual({ crossModel: true, modelGroups: GLM });
    const bare = normalizeCrossModel({});
    expect(visibilityOf(bare)).toEqual({ crossModel: true });
    expect("modelGroups" in visibilityOf(bare)).toBe(false);
  });

  it("enabled:false yields `{ crossModel: false }` — groups a hand-built block carries are not passed", () => {
    // The loader never produces this block (it drops the groups); a direct
    // caller could. The conversion drops them too, so no surface is ever
    // handed groups under the kill switch.
    const handBuilt = { enabled: false, defaultAudience: "model" as const, modelGroups: GLM };
    expect(visibilityOf(handBuilt)).toEqual({ crossModel: false });
  });
});

describe("normalizeModelGroups — validation", () => {
  it("resolves the issue's line to one group with the members in config order", () => {
    expect(GLM.groups.get("glm")).toEqual({ members: GLM_MEMBERS, merged: [] });
    expect([...GLM.groups.keys()]).toEqual(["glm"]);
    expect([...GLM.byModel]).toEqual(GLM_MEMBERS.map((m) => [m, "glm"]));
  });

  it("a non-object, an empty object and nothing well-formed are no groups at all", () => {
    for (const raw of [undefined, null, "glm", 42, [], ["glm"], {}, { glm: "zai/glm-5.4" }]) {
      expect(normalizeModelGroups(raw)).toBeUndefined();
    }
    // Every malformed flavour at once: blank id, non-array, non-string and
    // blank members, a single-member group.
    expect(
      normalizeModelGroups({
        "  ": [GLM_53, GLM_54],
        notAnArray: GLM_53,
        junk: [GLM_53, 7, null, "   ", { id: GLM_54 }],
        single: [GLM_53],
      }),
    ).toBeUndefined();
  });

  it("an EMPTY-STRING id is dropped exactly like a blank one (sweep triage, PR #57)", () => {
    // A parsed JSON object may carry an id that is "" outright. It is no id:
    // it must not become a group named "", an effective key "group:", or a
    // segment on any read surface.
    expect(normalizeModelGroups({ "": [GLM_53, GLM_54] })).toBeUndefined();
    expect(normalizeModelGroups(JSON.parse('{"": ["a/b", "c/d"]}'))).toBeUndefined();
    // …while a real group beside it survives, and no member maps to "".
    const groups = normalizeModelGroups({
      "": [DS, "kimi/k2.6"],
      glm: [...GLM_MEMBERS],
    });
    expect([...groups!.groups.keys()]).toEqual(["glm"]);
    expect([...groups!.byModel.values()]).not.toContain("");
    expect(effectiveKey(DS, groups)).toBe(DS);
    expect(effectiveKey(GLM_53, groups)).toBe("group:glm");
  });

  it("MIN_MODEL_GROUP_SIZE is two: a group needs two DISTINCT members", () => {
    expect(MIN_MODEL_GROUP_SIZE).toBe(2);
    expect(normalizeModelGroups({ one: [GLM_53] })).toBeUndefined();
    expect(normalizeModelGroups({ twice: [GLM_53, GLM_53] })).toBeUndefined();
    expect(normalizeModelGroups({ twice: [GLM_53, " zai/glm-5.3 "] })).toBeUndefined();
  });

  it("drops bad entries and keeps the good ones of the same group", () => {
    const groups = resolve({ glm: [GLM_53, "", 42, ` ${GLM_54} `, null, GLM_53] });
    expect(groups.groups.get("glm")?.members).toEqual([GLM_53, GLM_54]);
  });

  it("trims ids and member keys", () => {
    const groups = resolve({ " glm ": [` ${GLM_53} `, `  ${GLM_54}  `] });
    expect([...groups.groups.keys()]).toEqual(["glm"]);
    expect(groups.groups.get("glm")?.members).toEqual([GLM_53, GLM_54]);
    expect(groups.byModel.get(GLM_54)).toBe("glm");
  });

  it("two ids that are equal after trimming name ONE group (members pooled)", () => {
    const groups = resolve({ glm: [GLM_53, GLM_53F], " glm ": [GLM_54, GLM_53F] });
    expect([...groups.groups.keys()]).toEqual(["glm"]);
    expect(groups.groups.get("glm")).toEqual({
      members: [GLM_53, GLM_53F, GLM_54],
      merged: [],
    });
  });
});

describe("normalizeModelGroups — one group per model", () => {
  it("disjoint groups stay separate, in config order", () => {
    expect([...BOTH.groups.keys()]).toEqual(["glm", "kimi"]);
    expect(BOTH.groups.get("kimi")).toEqual({ members: KIMI_MEMBERS, merged: [] });
    expect(BOTH.byModel.get(KIMI_MEMBERS[0])).toBe("kimi");
  });

  it("a model listed in two groups MERGES them; the earliest declared id names the result", () => {
    // glm-5.3-flash is in "glm" and in "fast": every pairing the config
    // declares holds, so all four models end up in one harness named "glm".
    const groups = resolve({ glm: GLM_MEMBERS, fast: [GLM_53F, DS] });
    expect([...groups.groups.keys()]).toEqual(["glm"]);
    expect(groups.groups.get("glm")).toEqual({
      members: [GLM_53, GLM_53F, GLM_54, DS],
      merged: ["fast"],
    });
    expect([...groups.byModel.values()]).toEqual([GLM_53, GLM_53F, GLM_54, DS].map(() => "glm"));
    // Deepseek is a member now: it sees the GLM items, and not the other way
    // round only.
    expect(isVisibleTo(item({ ownerModel: DS }), GLM_54, { modelGroups: groups })).toBe(true);
  });

  it("the merge is transitive, and still names the EARLIEST declared id", () => {
    // a-b, b-c: one component of three groups, named "a".
    const chain = resolve({ a: ["m/a", "m/b"], b: ["m/b", "m/c"], c: ["m/c", "m/d"] });
    expect([...chain.groups.keys()]).toEqual(["a"]);
    expect(chain.groups.get("a")).toEqual({
      members: ["m/a", "m/b", "m/c", "m/d"],
      merged: ["b", "c"],
    });
  });

  it("a group declared LAST that links two earlier ones does not steal the name", () => {
    // a={x,…}, b={y,…}, c={x,y}: c joins a and b; the root is a, not b or
    // c — the union always attaches a later-declared root under an earlier
    // one, whichever of the two roots the shared member was first seen in.
    // (Every group needs two members to exist at all, hence the fillers.)
    const late = resolve({
      a: ["m/x", "m/a2"],
      b: ["m/y", "m/b2"],
      c: ["m/x", "m/y"],
    });
    expect([...late.groups.keys()]).toEqual(["a"]);
    expect(late.groups.get("a")).toEqual({
      members: ["m/x", "m/a2", "m/y", "m/b2"],
      merged: ["b", "c"],
    });
    expect(late.byModel.get("m/y")).toBe("a");
  });

  it("one group absorbs several others that each share a member with it", () => {
    const star = resolve({ core: ["m/a", "m/b"], x: ["m/b", "m/c"], y: ["m/a", "m/d"] });
    expect([...star.groups.keys()]).toEqual(["core"]);
    expect(star.groups.get("core")).toEqual({
      members: ["m/a", "m/b", "m/c", "m/d"],
      merged: ["x", "y"],
    });
  });

  it("is idempotent: an already RESOLVED ModelGroups comes back as the same object", () => {
    // A companion may normalize a config it did not build.
    expect(normalizeModelGroups(GLM)).toBe(GLM);
    expect(isModelGroups(GLM)).toBe(true);
    const empty: ModelGroups = { groups: new Map(), byModel: new Map() };
    expect(normalizeModelGroups(empty)).toBe(empty);
    expect(isModelGroups(empty)).toBe(true);
    // …while anything else is still treated as raw config, or as no groups.
    expect(isModelGroups({ glm: GLM_MEMBERS })).toBe(false);
    expect(isModelGroups({ groups: new Map(), byModel: [] })).toBe(false);
    expect(isModelGroups(null)).toBe(false);
    expect(isModelGroups(undefined)).toBe(false);
  });

  it("`declared first` is JavaScript property order: an integer-like id enumerates before every other id", () => {
    // A parsed JSON object lists integer-like keys first, wherever they stand
    // in the file — so "2" is the earlier declaration, and names the group.
    // Accepted, never dropped: refusing such an id would silently un-group.
    const raw = JSON.parse(`{"glm": ["${GLM_53}", "${GLM_54}"], "2": ["${GLM_54}", "${DS}"]}`);
    const groups = normalizeModelGroups(raw);
    expect([...groups!.groups.keys()]).toEqual(["2"]);
    // Its members lead too: "2" is the earlier declaration, glm folds into it.
    expect(groups!.groups.get("2")).toEqual({
      members: [GLM_54, DS, GLM_53],
      merged: ["glm"],
    });
    expect(groups!.byModel.get(GLM_53)).toBe("2");
    // With no overlap the integer-like id is simply a group of its own.
    const apart = normalizeModelGroups({ glm: [...GLM_MEMBERS], 2: [DS, "kimi/k2.6"] });
    expect([...apart!.groups.keys()]).toEqual(["2", "glm"]);
    expect(apart!.groups.get("2")?.merged).toEqual([]);
  });

  it("a merged member is listed once, in the order it was first declared", () => {
    const groups = resolve({ glm: [GLM_53, GLM_54], fast: [DS, GLM_53, GLM_54] });
    expect(groups.groups.get("glm")?.members).toEqual([GLM_53, GLM_54, DS]);
  });
});

describe("normalizeCrossModel / loadConfig — the modelGroups field", () => {
  it("the default block carries no modelGroups (the exact pre-groups shape)", () => {
    expect(DEFAULT_AUDIENCE).toBe("model");
    expect(DEFAULT_CROSS_MODEL).toEqual({ enabled: true, defaultAudience: "model" });
    expect("modelGroups" in DEFAULT_CROSS_MODEL).toBe(false);
    expect(normalizeCrossModel(undefined)).toEqual(DEFAULT_CROSS_MODEL);
    expect("modelGroups" in normalizeCrossModel({})).toBe(false);
    expect("modelGroups" in normalizeCrossModel({ modelGroups: { one: [GLM_53] } })).toBe(false);
  });

  it("a well-formed modelGroups resolves onto the block, nothing else changing", () => {
    const block = normalizeCrossModel({
      enabled: true,
      defaultAudience: "shared",
      modelGroups: ISSUE_GROUPS,
    });
    expect(block).toEqual({
      enabled: true,
      defaultAudience: "shared",
      modelGroups: GLM,
    });
  });

  it("enabled:false drops the groups: the kill switch leaves no group to widen anything", () => {
    const block = normalizeCrossModel({ enabled: false, modelGroups: ISSUE_GROUPS });
    expect(block).toEqual({ enabled: false, defaultAudience: "model" });
    expect(block.modelGroups).toBeUndefined();
  });

  it("loadConfig hands the resolved groups to the session (a TEMP harness.json)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-groups-cfg-"));
    const file = join(dir, "harness.json");
    try {
      writeFileSync(
        file,
        JSON.stringify({ crossModel: { modelGroups: ISSUE_GROUPS }, proposer: "dedupe" }),
      );
      resetConfigCache();
      const config = await loadConfig(file);
      expect(config.crossModel?.modelGroups).toEqual(GLM);
      expect(config.crossModel?.enabled).toBe(true);
      // A sibling key of the file is untouched by the new one.
      expect(config.proposer).toBe("dedupe");
    } finally {
      resetConfigCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("harness.schema.json — crossModel.modelGroups", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../harness.schema.json", import.meta.url), "utf8"),
  ) as { properties: Record<string, { properties?: Record<string, unknown> }> };
  const crossModel = schema.properties.crossModel!.properties!;
  const modelGroups = crossModel.modelGroups as {
    type: string;
    description: string;
    additionalProperties: {
      type: string;
      items: { type: string; minLength: number };
      minItems: number;
    };
    examples: Array<Record<string, string[]>>;
  };

  it("sits beside the two existing crossModel keys", () => {
    expect(Object.keys(crossModel)).toEqual(["enabled", "defaultAudience", "modelGroups"]);
  });

  it("declares group id → an array of at least MIN_MODEL_GROUP_SIZE member keys", () => {
    expect(modelGroups.type).toBe("object");
    expect(modelGroups.additionalProperties).toEqual({
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: MIN_MODEL_GROUP_SIZE,
    });
  });

  it("says what it does and that the kill switch ignores it", () => {
    expect(modelGroups.description).toMatch(/group/i);
    expect(modelGroups.description).toMatch(/`enabled` is `?false`?/i);
  });

  it("its example is the issue's group, and it resolves through the loader", () => {
    expect(modelGroups.examples).toEqual([{ glm: GLM_MEMBERS }]);
    const groups = normalizeModelGroups(modelGroups.examples[0]);
    expect(groups).toEqual(GLM);
  });
});

describe("prompt cost — model groups add no tool parameter", () => {
  const stub = () => Promise.resolve({ content: [], details: {}, structuredContent: {} });

  it("neither tool's parameters mention groups: the 730 / 130 ceilings are untouched", () => {
    // docs/PLAN-cross-model.md §11 decision 9: groups are CONFIG, never a
    // model-facing parameter. test/schemas.test.ts pins the numbers; this
    // pins that nothing was smuggled into the declared text.
    for (const tool of [harnessListTool(stub), harnessMutateTool(stub)]) {
      const declared = JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      });
      expect(declared).not.toMatch(/group/i);
    }
  });

  it("the groups ride in the harness_list OUTPUT only (free: not declared per request)", () => {
    const output = JSON.stringify(harnessListTool(stub).outputSchema);
    expect(output).toContain('"groups"');
    expect(JSON.stringify(harnessMutateTool(stub).outputSchema)).not.toContain("groups");
  });
});

// The status hint runs the dedupe planner inside a manual command, so the
// planner's comparator tokenizes each distinct content once (review finding 2).
describe("memoizedTokenOverlap — the planner's comparator tokenizes each text once", () => {
  const pairs: Array<[string, string]> = [
    ["a b c d e f", "a b c d e f"],
    ["a b c d e f", "a b c d e g"],
    ["a b c d e f", "a b c d g h"],
    ["run npm run check", "Run, NPM! run-check"],
    ["", "a b"],
    ["a b", ""],
    ["", ""],
    ["... ---", "!!!"],
  ];

  it("scores exactly as tokenOverlap on every pair, however often it is called", () => {
    const overlap = memoizedTokenOverlap();
    for (const [a, b] of pairs) {
      expect(overlap(a, b)).toBe(tokenOverlap(a, b));
      expect(overlap(b, a)).toBe(tokenOverlap(b, a)); // symmetric, like the original
      expect(overlap(a, b)).toBe(tokenOverlap(a, b)); // the cached call
    }
    // The numbers the dedupe tests rely on.
    expect(tokenOverlap("a b c d e f", "a b c d e f")).toBe(1);
    expect(tokenOverlap("a b c d e f", "a b c d e g")).toBeCloseTo(5 / 7, 12);
    expect(tokenOverlap("a b c d e f", "a b c d g h")).toBeCloseTo(0.5, 12);
  });

  it("rests on the token set and the set overlap: the old implementation, split in two", () => {
    const text = "Run, NPM! run-check";
    expect(tokenize(text)).toEqual(["run", "npm", "run", "check"]);
    expect(tokenSet(text)).toEqual(new Set(["run", "npm", "check"]));
    // 0 when either side has no tokens, like the string form.
    expect(tokenOverlapSets(new Set(), new Set(["a"]))).toBe(0);
    expect(tokenOverlapSets(new Set(["a"]), new Set())).toBe(0);
    expect(tokenOverlap("", "")).toBe(0);
    expect(tokenOverlap("... ---", "!!!")).toBe(0);
    expect(tokenOverlapSets(new Set(["a", "b"]), new Set(["b", "c"]))).toBeCloseTo(1 / 3, 12);
  });

  it("two comparators do not share a cache: each pass tokenizes its own state", () => {
    const first = memoizedTokenOverlap();
    const second = memoizedTokenOverlap();
    expect(first).not.toBe(second);
    expect(first("a b c", "a b d")).toBe(second("a b c", "a b d"));
  });
});
