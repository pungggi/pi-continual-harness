// Model groups (issue #51, Option B; docs/PLAN-cross-model.md §11) — INJECTION
// and the READ surfaces, end to end.
//
//  - injection: the four models of the issue — zai/glm-5.3, zai/glm-5.3-flash
//    and zai/glm-5.4 in ONE group, cheapestinference/deepseek-v4.1-flash
//    ungrouped — through the pure render AND the registered handlers
//    (before_agent_start → context_with_system), with a second group for the
//    isolation between groups;
//  - the decisions that are behaviour, not just wiring: undo by removing the
//    config, items from before the group widening automatically, the kill
//    switch, maintenance from a member;
//  - harness_list (the group's view, the `groups:` segment, the structured
//    tally), /harness list (header + `-f` rows) and /harness status (the
//    `Groups:` line, the grouped `Visible to` line).
//
// Safety: every describe that reaches loadConfig() primes the config cache with
// a TEMP harness.json first (useConfig) — never the developer's real
// ~/.pi/agent/harness.json. The pure builders are handed their config.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import continualHarness, {
  type ModelGroups,
  normalizeModelGroups,
  renderListReport,
  selectForInjection,
} from "../src/index.js";
import {
  DEFAULT_CONFIG,
  type HarnessConfig,
  loadConfig,
  projectSlug,
  resetConfigCache,
} from "../src/config.js";
import { registerInjection, renderHarnessBlock, resetInjectionStats } from "../src/inject.js";
import { buildStatusReport, renderStatusReport } from "../src/status.js";
import {
  applyDeltas,
  getState,
  reconstruct,
  setActiveModelKey,
  STATE_ENTRY,
} from "../src/store.js";
import { registerTools } from "../src/tools.js";
import type { HarnessItem, HarnessState } from "../src/types.js";
import { makeFakePi, primeDefaultConfig, START_OPTIONS } from "./helpers.js";

const GLM_53 = "zai/glm-5.3";
const GLM_53F = "zai/glm-5.3-flash";
const GLM_54 = "zai/glm-5.4";
const DS = "cheapestinference/deepseek-v4.1-flash";
const KIMI_A = "kimi/k2.6";
const KIMI_B = "kimi/k2.5";
/** The three GLM ids: ONE group, ONE harness (the issue's own line). */
const GLM_MEMBERS = [GLM_53, GLM_53F, GLM_54] as const;
const KIMI_MEMBERS = [KIMI_A, KIMI_B] as const;

/** One model-bound item per model, with a tag that keeps ids and contents
 *  unambiguous (one key is a PREFIX of another: glm-5.3 / glm-5.3-flash). */
const OWN = [
  { key: GLM_53, tag: "glm53" },
  { key: GLM_53F, tag: "glm53flash" },
  { key: GLM_54, tag: "glm54" },
  { key: DS, tag: "dsv41flash" },
  { key: KIMI_A, tag: "kimi26" },
  { key: KIMI_B, tag: "kimi25" },
] as const;
const ownId = (key: string): string => `h_own_${OWN.find((m) => m.key === key)!.tag}`;
const ownText = (key: string): string => `own note [${key}]`;

const SHARED_OWNER = GLM_53;
const SHARED_ID = "h_shared";
const SHARED_TEXT = "run npm run check before every push";

/** Every model-bound item of the GLM group. */
const glmOwnIds = GLM_MEMBERS.map(ownId);
const kimiOwnIds = KIMI_MEMBERS.map(ownId);

function resolve(raw: unknown): ModelGroups {
  const groups = normalizeModelGroups(raw);
  if (!groups) throw new Error("fixture: the groups did not resolve");
  return groups;
}
/** The two groups of the fixture: `glm` (the issue's) and `kimi`. */
const GROUPS_CONFIG = { glm: [...GLM_MEMBERS], kimi: [...KIMI_MEMBERS] };
const GROUPS = resolve(GROUPS_CONFIG);
/** A harness.json carrying both groups. */
const groupsConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  crossModel: { modelGroups: GROUPS_CONFIG },
  ...over,
});

let clock = 0;
function item(
  partial: Partial<HarnessItem> & Pick<HarnessItem, "id" | "kind" | "content" | "ownerModel">,
): HarnessItem {
  clock += 1;
  return {
    evidence: "e",
    importance: 0.5,
    active: true,
    createdAt: clock,
    updatedAt: clock,
    ...partial,
  };
}

/** The fixture: ONE shared memory item (owned by zai/glm-5.3) plus one
 *  model-bound prompt item per model. `withShared` false drops the shared one. */
function fixtureItems(withShared = true): HarnessItem[] {
  return [
    ...(withShared
      ? [
          item({
            id: SHARED_ID,
            kind: "memory",
            content: SHARED_TEXT,
            ownerModel: SHARED_OWNER,
            audience: "shared",
          }),
        ]
      : []),
    ...OWN.map((m) =>
      item({ id: ownId(m.key), kind: "prompt", content: ownText(m.key), ownerModel: m.key }),
    ),
  ];
}

function seedStore(withShared = true): void {
  const items = fixtureItems(withShared);
  reconstruct([
    {
      type: "custom",
      customType: STATE_ENTRY,
      data: { state: { items } satisfies HarnessState, version: 1 },
    },
  ]);
}

/** The item ids a rendered block carries ("- [h_x] …" bullets). */
function renderedIds(block: string): string[] {
  return [...block.matchAll(/^- \[(h_[a-z0-9_]+)\]/gm)].map((m) => m[1]!);
}
const sorted = (ids: string[]): string[] => [...ids].sort();

function modelCtx(key: string): { provider: string; id: string } {
  const [provider, id] = key.split("/");
  return { provider: provider!, id: id! };
}

/** A config with every other hint-driver left at its default. */
const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({ ...DEFAULT_CONFIG, ...over });
const withGroups = (over: Record<string, unknown> = {}): HarnessConfig =>
  cfg({
    crossModel: {
      enabled: true,
      defaultAudience: "model",
      modelGroups: resolve(GROUPS_CONFIG),
      ...over,
    },
  });

// ---- config + command fixtures (mirrors cross-model-tools.test.ts) ----------

let cfgDir: string | undefined;

/** Prime the config cache with a TEMP harness.json (never the real one).
 *  Without overrides: the shipped defaults. */
async function useConfig(config: Record<string, unknown> = {}): Promise<void> {
  releaseConfig();
  if (Object.keys(config).length === 0) {
    await primeDefaultConfig();
    return;
  }
  cfgDir = mkdtempSync(join(tmpdir(), "pi-ch-groups-"));
  writeFileSync(join(cfgDir, "harness.json"), JSON.stringify(config));
  await loadConfig(join(cfgDir, "harness.json"));
}

function releaseConfig(): void {
  if (cfgDir) rmSync(cfgDir, { recursive: true, force: true });
  cfgDir = undefined;
  resetConfigCache();
}

/** Register the extension on a fresh fake; `run` invokes /harness for `model`
 *  (default: the fake's own test/main) and returns the LAST notify. */
function setup(branch: unknown[] = [], model = "test/main") {
  const fake = makeFakePi(branch);
  continualHarness(fake.pi);
  const run = async (args: string): Promise<{ msg: string; level: string }> => {
    const ctx = { ...fake.ctx(), model: modelCtx(model) };
    await fake.commands.get("harness")!.handler(args, ctx as unknown as ExtensionCommandContext);
    return fake.notifications.at(-1)!;
  };
  return { ...fake, run };
}

/** Fire the registered flow for one model: before_agent_start (binding +
 *  orphan adoption), then the per-request context_with_system render. */
async function renderThroughHandlers(
  model: { provider: string; id: string } | undefined,
): Promise<string | undefined> {
  const f = makeFakePi([]);
  registerInjection(f.pi);
  const ctx = { ...f.ctx(), model };
  await f.fire(
    "before_agent_start",
    {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "BASE",
      prompt: "hi",
      systemPromptOptions: START_OPTIONS,
    },
    ctx,
  );
  const [ret] = (await f.fire(
    "context_with_system",
    { messages: [{ role: "system", content: "BASE" }] },
    ctx,
  )) as Array<{ messages?: Array<{ role: string; content: string }> } | undefined>;
  return ret?.messages?.[0]?.content;
}

interface ListedItem {
  id: string;
  ownerModel: string;
  audience: string;
}
interface ListResult {
  content: Array<{ type: string; text: string }>;
  structuredContent: {
    count: number;
    items: ListedItem[];
    tally: {
      owners: Record<string, { shared: number; model: number }>;
      groups?: Record<string, string[]>;
      shared: number;
      model: number;
    };
  };
}

/** Call harness_list / harness_mutate through the REGISTERED tools. */
function registered() {
  const fake = makeFakePi([]);
  registerTools(fake.pi);
  return fake.tools;
}
async function list(params: Record<string, unknown>): Promise<ListResult> {
  const tool = registered().get("harness_list")!;
  return (await (tool.execute as (...a: unknown[]) => Promise<unknown>)(
    undefined,
    params,
  )) as ListResult;
}
async function mutate(deltas: unknown[]): Promise<string> {
  const tool = registered().get("harness_mutate")!;
  const res = (await (tool.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
    deltas,
  })) as { content: Array<{ type: string; text: string }> };
  return res.content[0]!.text;
}

afterEach(() => {
  releaseConfig();
  reconstruct([]);
  setActiveModelKey(undefined);
});

// ---- injection ---------------------------------------------------------------

describe("group injection — the four models of the issue (issue #51, part 2)", () => {
  beforeEach(async () => {
    seedStore();
    setActiveModelKey(undefined);
    resetInjectionStats();
    await useConfig();
  });

  const glm = { modelGroups: GROUPS };

  it.each(GLM_MEMBERS)(
    "renderHarnessBlock(%s) carries the shared item and EVERY glm member's own item",
    (key) => {
      const block = renderHarnessBlock(key, undefined, undefined, glm);
      expect(block).toContain(SHARED_TEXT);
      for (const m of GLM_MEMBERS) expect(block).toContain(ownText(m));
      expect(sorted(renderedIds(block))).toEqual(sorted([SHARED_ID, ...glmOwnIds]));
    },
  );

  it("the ungrouped model (deepseek) still sees the shared item and its own only", () => {
    const block = renderHarnessBlock(DS, undefined, undefined, glm);
    expect(renderedIds(block).sort()).toEqual([SHARED_ID, ownId(DS)].sort());
    for (const id of [...glmOwnIds, ...kimiOwnIds]) expect(block).not.toContain(`[${id}]`);
  });

  it.each(KIMI_MEMBERS)(
    "a second group stays isolated: %s sees its group's items and no glm item",
    (key) => {
      const block = renderHarnessBlock(key, undefined, undefined, glm);
      expect(renderedIds(block).sort()).toEqual([SHARED_ID, ...kimiOwnIds].sort());
      for (const id of glmOwnIds) expect(block).not.toContain(`[${id}]`);
    },
  );

  it("selection counts only the visible items as candidates (omitted never includes another group's)", () => {
    const r = selectForInjection(
      fixtureItems().map((i) => ({ ...i, importance: 1 })),
      GLM_54,
      { maxPerKind: 1 },
      undefined,
      glm,
    );
    // One slot per kind, sections in KIND_ORDER (prompt, memory): the first
    // glm prompt (store order breaks the tie) and the shared memory — never
    // deepseek's or kimi's, which are not candidates at all.
    expect(r.selected.map((i) => i.id)).toEqual([ownId(GLM_53), SHARED_ID]);
    expect(r.omitted).toBe(2); // the other two glm prompts, and nothing else
  });

  it.each([...GLM_MEMBERS, DS])(
    "the handlers inject exactly the group's items for %s (config file)",
    async (key) => {
      await useConfig(groupsConfig());
      const content = await renderThroughHandlers(modelCtx(key));
      expect(content).toBeDefined();
      expect(content!.startsWith("BASE\n")).toBe(true);
      const own = GLM_MEMBERS.includes(key as (typeof GLM_MEMBERS)[number])
        ? glmOwnIds
        : [ownId(key)];
      expect(sorted(renderedIds(content!))).toEqual(sorted([SHARED_ID, ...own]));
    },
  );

  it("an unknown model and no model at all get the shared item only — a group never adopts strangers", async () => {
    await useConfig(groupsConfig());
    for (const model of [modelCtx("openai/gpt-5"), undefined]) {
      const content = await renderThroughHandlers(model);
      expect(content).toContain(SHARED_TEXT);
      expect(renderedIds(content!)).toEqual([SHARED_ID]);
    }
    expect(renderedIds(renderHarnessBlock("openai/gpt-5", undefined, undefined, glm))).toEqual([
      SHARED_ID,
    ]);
  });

  it("DETERMINISM: an unchanged store + config renders byte-identical blocks, pure and through the handlers", async () => {
    await useConfig(groupsConfig());
    for (const key of [...GLM_MEMBERS, DS, KIMI_A]) {
      // The pure render takes the groups as an option; the handlers read them
      // from the config file. Both must produce the very same block.
      const first = renderHarnessBlock(key, undefined, undefined, glm);
      expect(renderHarnessBlock(key, undefined, undefined, glm)).toBe(first);
      const through = await renderThroughHandlers(modelCtx(key));
      expect(through).toBe(`BASE\n${first}`);
      expect(await renderThroughHandlers(modelCtx(key))).toBe(through);
    }
  });

  describe("undo by config: the data never changes", () => {
    it("removing the groups restores the exact isolation on the SAME store", async () => {
      await useConfig(groupsConfig());
      const grouped = await renderThroughHandlers(modelCtx(GLM_54));
      expect(sorted(renderedIds(grouped!))).toEqual(sorted([SHARED_ID, ...glmOwnIds]));
      // The owner of every item is still the exact creator.
      expect(getState().items.find((i) => i.id === ownId(GLM_53))?.ownerModel).toBe(GLM_53);
      // No groups in the file → glm-5.4 sees the shared item and its own again,
      // exactly as a store that never heard of groups.
      await useConfig();
      const ungrouped = await renderThroughHandlers(modelCtx(GLM_54));
      expect(sorted(renderedIds(ungrouped!))).toEqual(sorted([SHARED_ID, ownId(GLM_54)]));
      expect(ungrouped).toBe(`BASE\n${renderHarnessBlock(GLM_54)}`);
      // The same as a pure option: handed the groups glm-5.3 sees glm-5.4's
      // item, handed nothing it does not.
      expect(sorted(renderedIds(renderHarnessBlock(GLM_53, undefined, undefined, glm)))).toContain(
        ownId(GLM_54),
      );
      expect(renderedIds(renderHarnessBlock(GLM_53))).not.toContain(ownId(GLM_54));
    });

    it("re-adding the group brings every member's items back — nothing was merged or deleted", async () => {
      const before = JSON.stringify(getState());
      const seen: Array<string | undefined> = [];
      for (const config of [groupsConfig(), {}, groupsConfig()]) {
        await useConfig(config);
        seen.push(await renderThroughHandlers(modelCtx(GLM_54)));
      }
      expect(JSON.stringify(getState())).toBe(before); // not one byte of the store moved
      expect(seen[1]).toBe(`BASE\n${renderHarnessBlock(GLM_54)}`);
      expect(seen[0]).toBe(seen[2]); // the grouped block is reproducible
      expect(sorted(renderedIds(seen[2]!))).toEqual(sorted([SHARED_ID, ...glmOwnIds]));
    });
  });

  describe("items from before the group widen automatically (no migration)", () => {
    it("a model item created BEFORE the group was configured reaches every member once it is", async () => {
      await useConfig(); // no groups yet
      // Written as a direct-apply proposer would: with an explicit owner.
      applyDeltas(
        [
          {
            op: "create",
            kind: "memory",
            content: "old lesson from glm-5.3",
            evidence: "e",
            ownerModel: GLM_53,
          },
          {
            op: "create",
            kind: "memory",
            content: "old lesson from deepseek",
            evidence: "e",
            ownerModel: DS,
          },
        ],
        () => {},
      );
      // Strict isolation while no group exists: glm-5.4 sees neither.
      const before = renderHarnessBlock(GLM_54);
      expect(before).not.toContain("old lesson");
      expect(await renderThroughHandlers(modelCtx(GLM_54))).toBe(`BASE\n${before}`);
      // …and the moment the group is configured, the glm-5.3 lesson is injected
      // under glm-5.4. The deepseek lesson stays with deepseek. No entry was
      // written for the widening: it is a lens over the config, not a mutation.
      const count = getState().items.length;
      const glmOnly = resolve({ glm: [...GLM_MEMBERS] });
      await useConfig({ crossModel: { modelGroups: { glm: [...GLM_MEMBERS] } } });
      // Through the handlers (the config file) and as a pure option: one rule.
      expect(await renderThroughHandlers(modelCtx(GLM_54))).toContain("old lesson from glm-5.3");
      expect(await renderThroughHandlers(modelCtx(DS))).not.toContain("old lesson from glm-5.3");
      expect(renderHarnessBlock(GLM_54, undefined, undefined, { modelGroups: glmOnly })).toContain(
        "old lesson from glm-5.3",
      );
      expect(renderHarnessBlock(DS, undefined, undefined, { modelGroups: glmOnly })).not.toContain(
        "old lesson from glm-5.3",
      );
      expect(renderHarnessBlock(DS, undefined, undefined, { modelGroups: glmOnly })).toContain(
        "old lesson from deepseek",
      );
      expect(getState().items).toHaveLength(count); // nothing stamped, nothing added
      // …and removing the group again puts the exact old block back.
      await useConfig();
      expect(await renderThroughHandlers(modelCtx(GLM_54))).toBe(`BASE\n${before}`);
    });

    it("a create by one member is injected under the others on their very next request", async () => {
      await useConfig(groupsConfig());
      setActiveModelKey(GLM_53);
      const text = await mutate([
        {
          op: "create",
          kind: "memory",
          content: "ps7 quoting quirk shared by the family",
          evidence: "e",
        },
      ]);
      expect(text).toContain("1 created");
      // …as glm-5.4 (a sibling): injected, although glm-5.4 never wrote it.
      const sibling = await renderThroughHandlers(modelCtx(GLM_54));
      expect(sibling).toContain("ps7 quoting quirk");
      // …as deepseek (outside the group): not injected.
      expect(await renderThroughHandlers(modelCtx(DS))).not.toContain("ps7 quoting quirk");
    });
  });

  describe('with { "crossModel": { "enabled": false, "modelGroups": {…} } }', () => {
    beforeEach(async () => {
      await useConfig({ crossModel: { enabled: false, modelGroups: GROUPS_CONFIG } });
    });

    it("the loaded block carries no groups: the kill switch leaves nothing to widen anything", async () => {
      const config = await loadConfig();
      expect(config.crossModel).toEqual({ enabled: false, defaultAudience: "model" });
      expect(config.crossModel?.modelGroups).toBeUndefined();
    });

    it("the handlers restore the pre-0.26 isolation whole: own items only, a sibling's item withheld", async () => {
      for (const key of GLM_MEMBERS) {
        const content = await renderThroughHandlers(modelCtx(key));
        // The shared item is model-bound again: only its owner is injected it.
        const expected = key === SHARED_OWNER ? sorted([ownId(key), SHARED_ID]) : [ownId(key)];
        expect(sorted(renderedIds(content!))).toEqual(expected);
      }
      // A hand-built option set cannot sneak the groups in either.
      const off = { crossModel: false, modelGroups: GROUPS };
      expect(renderedIds(renderHarnessBlock(GLM_54, undefined, undefined, off))).toEqual([
        ownId(GLM_54),
      ]);
    });
  });

  it("maintenance from a member: a sibling's item is updated in place and every member sees the fix", async () => {
    await useConfig(groupsConfig());
    setActiveModelKey(GLM_54);
    const target = ownId(GLM_53);
    const text = await mutate([
      { op: "update", id: target, content: "own note [zai/glm-5.3] (fixed by 5.4)" },
    ]);
    expect(text).toContain("Cross-model: updated");
    expect(text).toContain(`(owner ${GLM_53})`);
    const item54 = getState().items.find((i) => i.id === target)!;
    expect(item54.ownerModel).toBe(GLM_53); // the creator stays the owner
    for (const key of GLM_MEMBERS) {
      expect(await renderThroughHandlers(modelCtx(key))).toContain("(fixed by 5.4)");
    }
  });
});

// ---- harness_list ------------------------------------------------------------

describe("harness_list under model groups", () => {
  beforeEach(async () => {
    seedStore();
    setActiveModelKey(undefined);
    await useConfig(groupsConfig());
  });

  const GROUPS_SEGMENT = ` — groups: glm (${GLM_53}, ${GLM_53F}, ${GLM_54}), kimi (${KIMI_A}, ${KIMI_B})`;

  it("a member's VIEW is the group's view: shared + every member's item, inactive ones included", async () => {
    applyDeltas([{ op: "update", id: ownId(GLM_53F), active: false }], () => {});
    setActiveModelKey(GLM_54);
    const res = await list({});
    expect(res.structuredContent.items.map((i) => i.id).sort()).toEqual(
      sorted([SHARED_ID, ...glmOwnIds]),
    );
    // The row keeps naming the CREATOR; a sibling's item is not re-labelled.
    const row = res.content[0]!.text.split("\n").find((l) => l.includes(`[${ownId(GLM_53)}]`))!;
    expect(row).toContain(`model ${GLM_53})`);
    expect(row).not.toContain("group"); // rows are unchanged — no new chip
  });

  it('an ungrouped model sees shared + own; `model: "*"` still lists everything', async () => {
    setActiveModelKey(DS);
    expect((await list({})).structuredContent.items.map((i) => i.id).sort()).toEqual(
      sorted([SHARED_ID, ownId(DS)]),
    );
    expect((await list({ model: "*" })).structuredContent.count).toBe(7);
  });

  it("an explicit `model: \"<provider/id>\"` is THAT model's view — a member's, so the group's", async () => {
    setActiveModelKey(DS);
    const res = await list({ model: GLM_53F });
    expect(res.structuredContent.items.map((i) => i.id).sort()).toEqual(
      sorted([SHARED_ID, ...glmOwnIds]),
    );
  });

  it("the Tally line gains ONE `groups:` segment, after the owners and the audience", async () => {
    setActiveModelKey(GLM_54);
    const line = (await list({})).content[0]!.text.split("\n").at(-1)!;
    expect(line).toBe(
      `Tally: ${GLM_53} (2: 1 shared, 1 model), ${GLM_53F} (1: 1 model), ${GLM_54} (1: 1 model), ${DS} (1: 1 model), ${KIMI_A} (1: 1 model), ${KIMI_B} (1: 1 model) — audience: 1 shared, 6 model${GROUPS_SEGMENT}.`,
    );
  });

  it('the segment never follows the view: the same line for the ungrouped model, model:"*" and a kind filter', async () => {
    setActiveModelKey(DS);
    const expected = (await list({})).content[0]!.text.split("\n").at(-1);
    expect((await list({ model: "*" })).content[0]!.text.split("\n").at(-1)).toBe(expected);
    expect((await list({ kind: "prompt" })).content[0]!.text.split("\n").at(-1)).toBe(expected);
    expect(expected).toContain(GROUPS_SEGMENT);
  });

  it("structuredContent.tally gains `groups` (id → members) beside the owners", async () => {
    setActiveModelKey(GLM_54);
    const { tally } = (await list({})).structuredContent;
    expect(tally.groups).toEqual({ glm: [...GLM_MEMBERS], kimi: [...KIMI_MEMBERS] });
    expect(tally.shared).toBe(1);
    expect(tally.model).toBe(6);
    expect(Object.keys(tally.owners)).toHaveLength(6); // raw owners, as before
  });

  it("the segment reports the groups AS RESOLVED: an overlap shows one group, not the two declared", async () => {
    await useConfig({
      crossModel: { modelGroups: { glm: [GLM_53, GLM_54], fast: [GLM_54, DS] } },
    });
    setActiveModelKey(GLM_54);
    const res = await list({});
    expect(res.content[0]!.text).toContain(` — groups: glm (${GLM_53}, ${GLM_54}, ${DS}).`);
    expect(res.structuredContent.tally.groups).toEqual({ glm: [GLM_53, GLM_54, DS] });
    // Deepseek joined the group: its item is in glm-5.4's view now.
    expect(res.structuredContent.items.map((i) => i.id)).toContain(ownId(DS));
  });

  it("without groups NOTHING changes: no segment, no structured key (byte-identical tally)", async () => {
    await useConfig();
    setActiveModelKey(GLM_54);
    const bare = await list({});
    expect(bare.content[0]!.text.split("\n").at(-1)).toBe(
      `Tally: ${GLM_53} (2: 1 shared, 1 model), ${GLM_53F} (1: 1 model), ${GLM_54} (1: 1 model), ${DS} (1: 1 model), ${KIMI_A} (1: 1 model), ${KIMI_B} (1: 1 model) — audience: 1 shared, 6 model.`,
    );
    expect("groups" in bare.structuredContent.tally).toBe(false);
    expect(bare.structuredContent.items.map((i) => i.id).sort()).toEqual(
      sorted([SHARED_ID, ownId(GLM_54)]),
    );
  });
});

// ---- /harness list -----------------------------------------------------------

describe("/harness list under model groups", () => {
  const slug = "my-proj";
  const base = { slug };
  const SEGMENT = ` — groups: glm (${GLM_53}, ${GLM_53F}, ${GLM_54}), kimi (${KIMI_A}, ${KIMI_B})`;

  beforeEach(() => {
    seedStore();
  });

  it("the header gains the groups segment AFTER the audience counts and the owner tally", () => {
    const items = fixtureItems();
    const report = renderListReport(items, { ...base, groups: GROUPS });
    const header = report.split("\n")[0]!;
    expect(header).toBe(
      `Harness list: 7 item(s) — scope global + project "${slug}" — audience: 1 shared, 6 model — owners: ${GLM_53} (2: 1 shared, 1 model), ${GLM_53F} (1: 1 model), ${GLM_54} (1: 1 model), ${DS} (1: 1 model), ${KIMI_A} (1: 1 model), ${KIMI_B} (1: 1 model)${SEGMENT} (compact; -f for full text).`,
    );
    // The rows themselves carry no group chip in the compact view.
    expect(
      report
        .split("\n")
        .slice(1)
        .some((l) => l.includes("group")),
    ).toBe(false);
  });

  it("-f names the group right after the owner; a shared or ungrouped owner's row gets none", () => {
    const lines = renderListReport(fixtureItems(), { ...base, groups: GROUPS, full: true }).split(
      "\n",
    );
    const rowOf = (id: string): string => lines.find((l) => l.startsWith(`[${id}]`))!;
    expect(
      rowOf(ownId(GLM_53)).startsWith(
        `[${ownId(GLM_53)}] (prompt, importance 0.50, active, model ${GLM_53}, group glm, global) `,
      ),
    ).toBe(true);
    expect(rowOf(SHARED_ID)).toContain(`shared, model ${GLM_53}, global)`);
    expect(rowOf(SHARED_ID)).not.toContain("group glm");
    expect(rowOf(ownId(DS))).toContain(`model ${DS}, global)`);
    expect(rowOf(ownId(DS))).not.toContain("group");
    expect(rowOf(ownId(KIMI_B))).toContain(`group kimi`);
  });

  it("the segment describes the STORE: it rides along on an empty filter result too", () => {
    const report = renderListReport(fixtureItems(), { ...base, groups: GROUPS, kind: "skill" });
    expect(report.split("\n")[0]).toContain(SEGMENT);
    expect(report).toContain("Nothing matches the current filters.");
  });

  it("a groups object with no groups changes nothing (byte-identical to the report without the option)", () => {
    const items = fixtureItems();
    for (const full of [false, true]) {
      const plain = renderListReport(items, { ...base, full });
      expect(
        renderListReport(items, {
          ...base,
          full,
          groups: { groups: new Map(), byModel: new Map() },
        }),
      ).toBe(plain);
    }
  });

  it("the handler reads the groups from the config: the header names them, and nothing does without them", async () => {
    await useConfig(groupsConfig());
    const grouped = (await setup().run("list")).msg;
    expect(grouped).toContain(SEGMENT);
    const full = (await setup().run("list -f")).msg;
    expect(full).toContain("group glm");
    await useConfig();
    const bare = (await setup().run("list")).msg;
    expect(bare).not.toContain("groups:");
    expect(bare).toBe(renderListReport(fixtureItems(), { slug: projectSlug("/tmp") }));
  });
});

// ---- /harness status ---------------------------------------------------------

describe("/harness status under model groups", () => {
  const ownersLine = `Owners: ${GLM_53} (2: 1 shared, 1 model), ${DS} (1: 1 model), ${KIMI_B} (1: 1 model), ${KIMI_A} (1: 1 model), ${GLM_53F} (1: 1 model), ${GLM_54} (1: 1 model).`;
  const groupsLine = `Groups: glm (${GLM_53}, ${GLM_53F}, ${GLM_54}) holds 3 model-bound item(s) as one harness; kimi (${KIMI_A}, ${KIMI_B}) holds 2 model-bound item(s) as one harness.`;

  it("renders the Groups line right after the Owners line, and names the active model's group", () => {
    const r = buildStatusReport({ items: fixtureItems() }, [], {
      config: withGroups(),
      modelKey: GLM_54,
    });
    expect(renderStatusReport(r, { durable: " Durable: x" }).split("\n").slice(0, 4)).toEqual([
      "Harness: 7 active / 7 total — prompt 6, memory 1, skill 0, subagent 0 — scope 7 global / 0 project — audience 1 shared / 6 model.",
      ownersLine,
      groupsLine,
      `Visible to [${GLM_54}] in group glm: 4 active (1 shared + 1 own + 2 group) across 6 model(s).`,
    ]);
  });

  it("the report fields behind the lines: groups as resolved, and the active model's share of `own`", () => {
    const r = buildStatusReport({ items: fixtureItems() }, [], {
      config: withGroups(),
      modelKey: GLM_54,
    });
    expect(r.groups).toEqual([
      { id: "glm", members: [...GLM_MEMBERS], merged: [], model: 3 },
      { id: "kimi", members: [...KIMI_MEMBERS], merged: [], model: 2 },
    ]);
    expect(r.model).toEqual({
      visible: 4,
      shared: 1,
      own: 3, // the model-bound items it is injected: always `visible − shared`
      group: { id: "glm", siblings: 2 }, // …of which the OTHER members': 3 − 2 = 1 strictly its own
      models: 6,
      key: GLM_54,
    });
  });

  it("an ungrouped active model keeps the exact pre-groups `Visible to` line and no `group` field", () => {
    const r = buildStatusReport({ items: fixtureItems() }, [], {
      config: withGroups(),
      modelKey: DS,
    });
    expect(r.model).toEqual({ visible: 2, shared: 1, own: 1, models: 6, key: DS });
    const lines = renderStatusReport(r, { durable: " Durable: x" }).split("\n");
    expect(lines[2]).toBe(groupsLine);
    expect(lines[3]).toBe(`Visible to [${DS}]: 2 active (1 shared + 1 own) across 6 model(s).`);
  });

  it("without a model key there is no `group` annotation, but the groups are still listed", () => {
    const r = buildStatusReport({ items: fixtureItems() }, [], { config: withGroups() });
    expect(r.groups).toHaveLength(2);
    expect("group" in r.model).toBe(false);
    expect(r.model.key).toBeUndefined();
  });

  it("counts ACTIVE model-bound items of the members only: shared, inactive and foreign items are not the group's", () => {
    const items = [
      ...fixtureItems(false),
      item({ id: "h_off", kind: "prompt", content: "retired", ownerModel: GLM_53, active: false }),
    ];
    const r = buildStatusReport({ items }, [], { config: withGroups() });
    expect(r.groups?.find((g) => g.id === "glm")).toEqual({
      id: "glm",
      members: [...GLM_MEMBERS],
      merged: [],
      model: 3,
    });
    expect(r.audience).toEqual({ shared: 0, model: 6 });
  });

  it("a merged group is listed once, with the absorbed id named — an overlap is never folded away silently", () => {
    const groups = resolve({ glm: [GLM_53, GLM_54], fast: [GLM_54, DS] });
    const r = buildStatusReport({ items: fixtureItems() }, [], {
      config: cfg({ crossModel: { enabled: true, defaultAudience: "model", modelGroups: groups } }),
      modelKey: DS,
    });
    const line = renderStatusReport(r, { durable: "x" })
      .split("\n")
      .find((l) => l.startsWith("Groups:"))!;
    expect(line).toBe(
      `Groups: glm (${GLM_53}, ${GLM_54}, ${DS}) holds 3 model-bound item(s) as one harness (includes "fast": a model is listed in more than one of them).`,
    );
    // Deepseek is in the group now: its model-bound share comes from siblings.
    expect(r.model).toMatchObject({
      visible: 4,
      shared: 1,
      own: 3,
      group: { id: "glm", siblings: 2 },
    });
  });

  it("without groups the report has no `groups` field and no `Groups:` line (byte-identical render)", () => {
    const plain = buildStatusReport({ items: fixtureItems() }, [], {
      config: cfg(),
      modelKey: GLM_54,
    });
    expect(plain.groups).toBeUndefined();
    const rendered = renderStatusReport(plain, { durable: " Durable: x" });
    expect(rendered).not.toContain("Groups:");
    expect(rendered).not.toContain("in group");
    expect(plain.model).toEqual({ visible: 2, shared: 1, own: 1, models: 6, key: GLM_54 });
  });

  it("a hand-built `enabled: false` block that still carries groups reports none of it", () => {
    const off = buildStatusReport({ items: fixtureItems() }, [], {
      config: cfg({
        crossModel: { enabled: false, defaultAudience: "model", modelGroups: GROUPS },
      }),
      modelKey: GLM_54,
    });
    expect(off.groups).toBeUndefined();
    expect(off.model).toEqual({ visible: 1, shared: 0, own: 1, models: 6, key: GLM_54 });
  });

  it("the command renders both lines for a grouped ctx model (thin glue end to end)", async () => {
    seedStore();
    await useConfig(groupsConfig());
    const msg = (await setup([], GLM_54).run("status")).msg;
    expect(msg).toContain(groupsLine);
    expect(msg).toContain(
      `Visible to [${GLM_54}] in group glm: 4 active (1 shared + 1 own + 2 group) across 6 model(s).`,
    );
    // …and nothing of it without groups.
    await useConfig();
    seedStore();
    const bare = (await setup([], GLM_54).run("status")).msg;
    expect(bare).not.toContain("Groups:");
    expect(bare).toContain(
      `Visible to [${GLM_54}]: 2 active (1 shared + 1 own) across 6 model(s).`,
    );
  });
});

// ---- hints that follow the groups --------------------------------------------

describe("/harness status — the hints under model groups", () => {
  const bound = (
    ownerModel: string,
    content: string,
    over: Partial<HarnessItem> = {},
  ): HarnessItem =>
    item({
      id: `h_${content.replace(/[^a-z0-9]+/gi, "_")}_${ownerModel.replace(/[^a-z0-9]+/gi, "_")}`,
      kind: "memory",
      content,
      ownerModel,
      ...over,
    });
  const ids = (r: { hints: Array<{ id: string }> }): string[] => r.hints.map((h) => h.id);
  const groupCfg = (raw: unknown, over: Record<string, unknown> = {}): HarnessConfig =>
    cfg({
      crossModel: { enabled: true, defaultAudience: "model", modelGroups: resolve(raw), ...over },
    });

  it("share-backlog counts HARNESSES (effective keys), not models: one group is not a split", () => {
    const items = [bound(GLM_53, "a"), bound(GLM_54, "b"), bound(GLM_53F, "c"), bound(DS, "d")];
    // No groups: four models → the hint, worded as before.
    expect(ids(buildStatusReport({ items }, [], { config: cfg() }))).toContain("share-backlog");
    // One group of the three glm models + deepseek: TWO harnesses.
    const r = buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) });
    expect(ids(r)).toContain("share-backlog");
    expect(r.hints.find((h) => h.id === "share-backlog")!.text).toBe(
      "4 model-bound item(s) from 2 separate harness(es) and nothing shared yet: `/harness share` marks the model-agnostic ones shared so every model injects them",
    );
    // Every model in one group: ONE harness, nothing is split → silent.
    expect(
      ids(buildStatusReport({ items }, [], { config: groupCfg({ all: [...GLM_MEMBERS, DS] }) })),
    ).not.toContain("share-backlog");
  });

  it("group-duplicates fires when two members of one group hold the same lesson", () => {
    const items = [
      bound(GLM_53, "run npm run check before every push"),
      bound(GLM_54, "run npm run check before every push"),
    ];
    expect(ids(buildStatusReport({ items }, [], { config: cfg() }))).not.toContain(
      "group-duplicates",
    );
    const r = buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) });
    expect(r.hints.at(-1)!.id).toBe("group-duplicates");
    expect(r.hints.at(-1)!.text).toBe(
      "1 model-bound item(s) repeat a lesson another model of their group already holds: `/refine --proposer dedupe` merges them so the group holds each lesson once",
    );
  });

  it("counts every repeated item, and sits right after share-backlog in the stable order", () => {
    const lesson = "run npm run check before every push";
    const items = [
      bound(GLM_53, lesson),
      bound(GLM_54, lesson),
      bound(GLM_53F, lesson),
      bound(DS, "other"),
    ];
    const r = buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) });
    expect(ids(r).slice(-2)).toEqual(["share-backlog", "group-duplicates"]);
    expect(r.hints.at(-1)!.text).toMatch(/^2 model-bound item\(s\) repeat/);
  });

  it("is silent for repeats across DIFFERENT harnesses (they never render together)", () => {
    const lesson = "run npm run check before every push";
    // glm-5.3 and deepseek: not in one group → two prompts, two copies is right.
    const items = [bound(GLM_53, lesson), bound(DS, lesson)];
    expect(
      ids(buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) })),
    ).not.toContain("group-duplicates");
  });

  it("is silent for repeats inside ONE owner's items (an ordinary duplicate, not a group matter)", () => {
    // glm-5.3 holds the same lesson twice; glm-5.4 holds something else. The
    // pair merges (same owner), but no member repeats ANOTHER member's lesson.
    const items = [
      bound(GLM_53, "same wording here"),
      bound(GLM_53, "same wording here again"),
      bound(GLM_54, "a different note entirely"),
    ];
    expect(
      ids(buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) })),
    ).not.toContain("group-duplicates");
  });

  it("a shared item never counts as a member's repeat (a shared and a model item are no pair)", () => {
    const lesson = "run npm run check before every push";
    const items = [bound(GLM_53, lesson, { audience: "shared" }), bound(GLM_54, lesson)];
    expect(
      ids(buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) })),
    ).not.toContain("group-duplicates");
  });

  it("follows the configured dedupe threshold, like the proposer it points at", () => {
    const items = [bound(GLM_53, "a b c d e f"), bound(GLM_54, "a b c d e g")]; // overlap 5/7 ≈ 0.71
    expect(
      ids(buildStatusReport({ items }, [], { config: groupCfg({ glm: [...GLM_MEMBERS] }) })),
    ).toContain("group-duplicates");
    const strict: HarnessConfig = {
      ...groupCfg({ glm: [...GLM_MEMBERS] }),
      dedupe: { threshold: 0.9, merge: true },
    };
    expect(ids(buildStatusReport({ items }, [], { config: strict }))).not.toContain(
      "group-duplicates",
    );
  });

  it("is silent without groups and with the switch off", () => {
    const lesson = "run npm run check before every push";
    const items = [bound(GLM_53, lesson), bound(GLM_54, lesson)];
    expect(ids(buildStatusReport({ items }, [], { config: cfg() }))).not.toContain(
      "group-duplicates",
    );
    const off = cfg({
      crossModel: { enabled: false, defaultAudience: "model", modelGroups: GROUPS },
    });
    expect(ids(buildStatusReport({ items }, [], { config: off }))).not.toContain(
      "group-duplicates",
    );
  });
});
