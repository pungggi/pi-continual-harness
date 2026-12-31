// Cross-model harness items (issue #51) — Part C of docs/PLAN-cross-model.md
// §5: the READ surfaces, the share command and the remaining pass-throughs.
//
//  - harness_list: the active model's view (shared + own), `model: "*"`, an
//    explicit model's view, the `shared` row chip, the whole-store `Tally:`
//    line and its structuredContent twin.
//  - /harness status: the audience band, the owner tally, the visible line,
//    and the share-backlog hint.
//  - /harness list: the `shared` chip, `--audience`, the header tallies.
//  - /harness share: steer mode, `--all` (ONE audited batch), the empty
//    states, the grammar gate, completions.
//  - pass-throughs: /refine (digest + the default audience of a proposer's
//    create) and the calibration corpus (the dedupe pool).
//
// Safety: every describe that reaches loadConfig() primes the config cache first
// (resetStore → useConfig: the shipped defaults via helpers.primeDefaultConfig,
// or a TEMP harness.json for an override) — a test must never read the
// developer's real ~/.pi/agent/harness.json. The pure describes
// (buildStatusReport, buildCorpus, renderListReport) never load the config:
// they are handed one.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import continualHarness from "../src/index.js";
import { HARNESS_COMMAND_DESCRIPTION } from "../src/command-meta.js";
import { DEFAULT_CONFIG, loadConfig, resetConfigCache } from "../src/config.js";
import { buildCorpus } from "../src/corpus.js";
import { buildSharePrompt, runHarnessCommand, selectShareCandidates } from "../src/harness.js";
import { renderHarnessBlock } from "../src/inject.js";
import {
  formatItemLines,
  renderListReport,
  selectListItems,
  type ListOptions,
} from "../src/list.js";
import { registerProposer, type ProposeInput } from "../src/proposer.js";
import { runRefine } from "../src/refine.js";
import { MAX_DELTAS } from "../src/schemas.js";
import { buildStatusReport, renderStatusReport } from "../src/status.js";
import {
  applyDeltas,
  getState,
  getVersion,
  reconstruct,
  setActiveModelKey,
  STATE_ENTRY,
} from "../src/store.js";
import { registerTools } from "../src/tools.js";
import { resetTombstones } from "../src/tombstones.js";
import type {
  ComponentKind,
  Delta,
  HarnessItem,
  HarnessState,
  MutationAudit,
} from "../src/types.js";
import { makeFakePi, primeDefaultConfig } from "./helpers.js";

const GLM_54 = "zai/glm-5.4";
const GLM_53 = "zai/glm-5.3";
const DS = "cheapestinference/deepseek-v4.1-flash";

// ---- config + store fixtures -------------------------------------------------

/** The temp dir holding the current test's harness.json (undefined = none). */
let cfgDir: string | undefined;

/** Prime the config cache — never the real ~/.pi/agent/harness.json.
 *  Without overrides: the shipped defaults (helpers.primeDefaultConfig, a
 *  non-existent temp path). With `config`: a TEMP harness.json holding it. */
async function useConfig(config: Record<string, unknown> = {}): Promise<void> {
  releaseConfig();
  if (Object.keys(config).length === 0) {
    await primeDefaultConfig();
    return;
  }
  cfgDir = mkdtempSync(join(tmpdir(), "pi-ch-xtools-"));
  writeFileSync(join(cfgDir, "harness.json"), JSON.stringify(config));
  await loadConfig(join(cfgDir, "harness.json"));
}

function releaseConfig(): void {
  if (cfgDir) rmSync(cfgDir, { recursive: true, force: true });
  cfgDir = undefined;
  resetConfigCache();
}

/** Empty store, no active model, clean recreate detection (a delete in an
 *  earlier test must not stamp the next same-content create), and the given
 *  config in the cache. */
async function resetStore(config: Record<string, unknown> = {}): Promise<void> {
  reconstruct([]);
  setActiveModelKey(undefined);
  resetTombstones();
  await useConfig(config);
}

afterEach(() => {
  releaseConfig();
  reconstruct([]);
  setActiveModelKey(undefined);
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

const stateEntry = (items: HarnessItem[]) => ({
  type: "custom",
  customType: STATE_ENTRY,
  data: { state: { items } satisfies HarnessState, version: 1 },
});

/** A dedupe refinement run that applied nothing (its candidates still emit). */
const dedupeEntry = () => ({
  type: "custom",
  customType: "harness-refinement",
  data: { proposer: "dedupe", applied: 0, appliedDeltas: [], source: "manual" },
});

type CreateDelta = Extract<Delta, { op: "create" }>;

/** Create one memory item owned by `ownerModel` and return it. An absent
 *  audience is the store default ("model") — a create that omits the field. */
function seed(ownerModel: string, content: string, over: Partial<CreateDelta> = {}): HarnessItem {
  const [applied] = applyDeltas(
    [
      {
        op: "create",
        kind: "memory",
        content,
        evidence: `ev: ${content}`,
        ownerModel,
        ...over,
      },
    ],
    () => {},
  );
  if (applied?.op !== "create") throw new Error("fixture: create failed");
  return applied.item;
}

/** A config with every other hint-driver left at its default. */
const cfg = (over: Record<string, unknown> = {}): typeof DEFAULT_CONFIG => ({
  ...DEFAULT_CONFIG,
  ...over,
});

/** Register the extension on a fresh fake over `branch`; `run` invokes
 *  /harness and returns the LAST notify. */
function setup(branch: unknown[] = [], cwd = "/tmp") {
  const fake = makeFakePi(branch, cwd);
  continualHarness(fake.pi);
  const run = async (args: string): Promise<{ msg: string; level: string }> => {
    await fake.commands
      .get("harness")!
      .handler(args, fake.ctx() as unknown as ExtensionCommandContext);
    return fake.notifications.at(-1)!;
  };
  return { ...fake, run };
}

// ---- harness_list ------------------------------------------------------------

interface ListedItem {
  id: string;
  content: string;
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
      shared: number;
      model: number;
    };
  };
}

/** Call harness_list through the REGISTERED tool (tools.registerTools). */
async function list(params: Record<string, unknown>): Promise<ListResult> {
  const { pi, tools, ctx } = makeFakePi([]);
  registerTools(pi);
  const tool = tools.get("harness_list")!;
  return (tool.execute as (...a: unknown[]) => Promise<ListResult>)(
    undefined,
    params,
    undefined,
    undefined,
    ctx(),
  );
}

describe("harness_list — the active model's view (issue #51)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  it("defaults to shared + own; another model's model-bound item stays hidden", async () => {
    seed(GLM_53, "shared lesson", { audience: "shared" });
    seed(GLM_54, "own quirk");
    seed(GLM_53, "foreign quirk");
    setActiveModelKey(GLM_54);
    const text = (await list({})).content[0]!.text;
    expect(text).toContain("shared lesson");
    expect(text).toContain("own quirk");
    expect(text).not.toContain("foreign quirk");
  });

  it("marks a shared row with `shared, ` right before the model; a model-bound row is unchanged", async () => {
    const shared = seed(GLM_53, "shared lesson", { audience: "shared" });
    const own = seed(GLM_54, "own quirk");
    setActiveModelKey(GLM_54);
    const lines = (await list({})).content[0]!.text.split("\n");
    expect(lines[0]).toBe(
      `[${shared.id}] (memory, importance 0.50, active, shared, model ${GLM_53}) shared lesson`,
    );
    expect(lines[2]).toBe(
      `[${own.id}] (memory, importance 0.50, active, model ${GLM_54}) own quirk`,
    );
  });

  it('`model: "*"` lists every item', async () => {
    seed(GLM_53, "shared lesson", { audience: "shared" });
    seed(GLM_54, "own quirk");
    seed(GLM_53, "foreign quirk");
    setActiveModelKey(GLM_54);
    const text = (await list({ model: "*" })).content[0]!.text;
    for (const content of ["shared lesson", "own quirk", "foreign quirk"]) {
      expect(text).toContain(content);
    }
  });

  it('an explicit `model: "<provider/id>"` is THAT model\'s view through the same predicate (shared + its own)', async () => {
    seed(GLM_53, "shared lesson", { audience: "shared" });
    seed(GLM_54, "own quirk");
    seed(GLM_53, "foreign quirk");
    setActiveModelKey(GLM_54);
    // The explicit id overrides the active model.
    const text = (await list({ model: GLM_53 })).content[0]!.text;
    expect(text).toContain("shared lesson");
    expect(text).toContain("foreign quirk");
    expect(text).not.toContain("own quirk");
    // A model with nothing of its own still sees the shared item.
    const ds = (await list({ model: DS })).content[0]!.text;
    expect(ds).toContain("shared lesson");
    expect(ds).not.toContain("foreign quirk");
    expect(ds).not.toContain("own quirk");
  });

  it("no active model and no filter lists everything (the setup case is unchanged)", async () => {
    seed(GLM_53, "a", { audience: "shared" });
    seed(GLM_54, "b");
    seed(GLM_53, "c");
    const res = await list({});
    expect(res.structuredContent.count).toBe(3);
  });

  it("lists inactive items of the view too, marked as before", async () => {
    const own = seed(GLM_54, "old quirk");
    applyDeltas([{ op: "update", id: own.id, active: false }], () => {});
    setActiveModelKey(GLM_54);
    expect((await list({})).content[0]!.text).toContain(
      `(memory, importance 0.50, inactive, model ${GLM_54}) old quirk`,
    );
  });
});

describe("harness_list — the whole-store Tally line and structuredContent.tally (issue #51)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  /** Four owners in a deliberately non-alphabetical store order: one shared +
   *  one model-bound (glm-5.3), two model-bound (glm-5.4, one inactive), an
   *  orphan, two shared (deepseek). */
  function seedFourOwners(): HarnessItem[] {
    const a1 = seed(GLM_53, "a1", { audience: "shared" });
    const a2 = seed(GLM_53, "a2");
    const b1 = seed(GLM_54, "b1");
    const b2 = seed(GLM_54, "b2");
    const orphan = seed("", "orphan");
    const c1 = seed(DS, "c1", { audience: "shared" });
    const c2 = seed(DS, "c2", { audience: "shared" });
    applyDeltas([{ op: "update", id: b2.id, active: false }], () => {});
    return [a1, a2, b1, b2, orphan, c1, c2];
  }

  it("trails a non-empty result, computed over the WHOLE store: owners in first-appearance order, non-zero classes only", async () => {
    const [, a2] = seedFourOwners();
    setActiveModelKey(GLM_54);
    const lines = (await list({})).content[0]!.text.split("\n");
    // The view holds a1, b1, b2 and the two shared deepseek items (5 rows ×
    // 2 lines) ...
    expect(lines).toHaveLength(11);
    // Hidden: glm-5.3's own note. Match on its ITEM ID, never on the bare
    // content: ids are base36 and may contain "a2" by chance (a flaky test).
    expect(lines.slice(0, 10).some((l) => l.includes(`[${a2!.id}]`))).toBe(false);
    // ... but the tally names every owner, including the ones the view hides.
    expect(lines.at(-1)).toBe(
      `Tally: ${GLM_53} (2: 1 shared, 1 model), ${GLM_54} (2: 2 model), (orphan) (1: 1 model), ${DS} (2: 2 shared) — audience: 3 shared, 4 model.`,
    );
  });

  it('the same line under a kind filter and under `model: "*"` — it never follows the view', async () => {
    seedFourOwners();
    setActiveModelKey(DS);
    const expected = (await list({})).content[0]!.text.split("\n").at(-1);
    expect((await list({ model: "*" })).content[0]!.text.split("\n").at(-1)).toBe(expected);
    expect((await list({ kind: "memory" })).content[0]!.text.split("\n").at(-1)).toBe(expected);
  });

  it("an empty result carries no tally line", async () => {
    seed(GLM_53, "theirs");
    setActiveModelKey(GLM_54);
    expect((await list({})).content[0]!.text).not.toContain("Tally:");
  });

  it('structuredContent.tally is the line as data: raw owner keys ("" = orphan), whole-store totals', async () => {
    seedFourOwners();
    setActiveModelKey(GLM_54);
    const res = await list({});
    // The view is the active model's (a1, b1, b2, c1, c2); the tally is not.
    expect(res.structuredContent.count).toBe(5);
    expect(res.structuredContent.tally).toEqual({
      owners: {
        [GLM_53]: { shared: 1, model: 1 },
        [GLM_54]: { shared: 0, model: 2 },
        "": { shared: 0, model: 1 },
        [DS]: { shared: 2, model: 0 },
      },
      shared: 3,
      model: 4,
    });
    // A script can look each listed item's owner up by its own ownerModel.
    for (const listed of res.structuredContent.items) {
      expect(res.structuredContent.tally.owners[listed.ownerModel]).toBeDefined();
    }
  });

  it("every structuredContent item carries `audience`, resolved through audienceOf", async () => {
    const shared = seed(GLM_53, "shared lesson", { audience: "shared" });
    const own = seed(GLM_54, "own quirk");
    setActiveModelKey(GLM_54);
    const items = (await list({})).structuredContent.items;
    expect(items.map((i) => [i.content, i.audience])).toEqual([
      [shared.content, "shared"],
      [own.content, "model"],
    ]);
  });

  it('a legacy item with NO audience field reports audience "model" (absent = model)', async () => {
    // A pre-0.26 snapshot: no `audience` on the item.
    reconstruct([
      {
        type: "custom",
        customType: STATE_ENTRY,
        data: {
          state: {
            items: [
              {
                id: "h_legacy",
                kind: "memory",
                content: "legacy note",
                evidence: "e",
                importance: 0.5,
                active: true,
                ownerModel: GLM_54,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          },
        },
      },
    ]);
    expect(getState().items[0]!.audience).toBeUndefined(); // the field is truly absent
    setActiveModelKey(GLM_54);
    const res = await list({});
    expect(res.structuredContent.items[0]!.audience).toBe("model");
    expect(res.structuredContent.tally).toEqual({
      owners: { [GLM_54]: { shared: 0, model: 1 } },
      shared: 0,
      model: 1,
    });
  });
});

describe("harness_list — diagnostics of an empty view (issue #51)", () => {
  const POINTER =
    'Items of other models can still be updated or deleted from this model; a lesson that holds for every model can be given audience "shared" to inject it here.';

  beforeEach(async () => {
    await resetStore();
  });

  it('an empty model view keeps the owner tally and the model:"*" pointer, and adds the cross-model sentence', async () => {
    seed(GLM_53, "theirs");
    seed(GLM_53, "also theirs");
    setActiveModelKey(GLM_54);
    const text = (await list({})).content[0]!.text;
    expect(text).toBe(
      `No items for model ${GLM_54}. The store holds 2 item(s), owned by: ${GLM_53} (2). ` +
        'Re-run with model:"*" to list every model\'s items. ' +
        POINTER,
    );
  });

  it("the sentence rides along under a kind filter (both dead-end variants)", async () => {
    seed(GLM_53, "theirs");
    setActiveModelKey(GLM_54);
    expect((await list({ kind: "prompt" })).content[0]!.text).toContain(POINTER);
    expect((await list({ kind: "memory" })).content[0]!.text).toContain(POINTER);
    // …but never on a genuinely empty store: nothing of any model exists yet.
    reconstruct([]);
    expect((await list({})).content[0]!.text).not.toContain("Items of other models");
  });

  it("with crossModel disabled the pre-0.26 wording stands: no cross-model sentence", async () => {
    await resetStore({ crossModel: { enabled: false } });
    seed(GLM_53, "theirs");
    setActiveModelKey(GLM_54);
    const text = (await list({})).content[0]!.text;
    expect(text).toContain(`No items for model ${GLM_54}.`);
    expect(text).toContain('model:"*"');
    expect(text).not.toContain("Items of other models");
  });

  it('a kind miss counts what the model SEES (shared items included), and hidden ones point at model:"*"', async () => {
    const shared = seed(GLM_53, "shared skill", { audience: "shared", kind: "skill" });
    seed(GLM_53, "foreign memory");
    setActiveModelKey(GLM_54);
    const text = (await list({ kind: "memory" })).content[0]!.text;
    expect(text).toBe(
      `No memory items for model ${GLM_54}; it sees 1 item(s) in other kinds: skill (1). ` +
        '(1 memory item(s) exist for other models — re-run with model:"*" to see them.)',
    );
    // That "1 item(s) in other kinds" IS the shared skill: take its audience
    // away and the model sees nothing at all, so the message flips to the
    // empty-view variant (review L9: the old `shared.id` check could not fail).
    applyDeltas([{ op: "update", id: shared.id, audience: "model" }], () => {});
    const unshared = (await list({ kind: "memory" })).content[0]!.text;
    expect(unshared).toBe(
      `No items for model ${GLM_54}. The store holds 2 item(s), owned by: ${GLM_53} (2). ` +
        'No memory items for this model either; 1 memory item(s) exist for other models — re-run with model:"*" to see them. ' +
        POINTER,
    );
    expect(unshared).not.toContain("other kinds");
  });
});

describe('harness_list with { "crossModel": { "enabled": false } }', () => {
  beforeEach(async () => {
    await resetStore({ crossModel: { enabled: false } });
  });

  it("the default view is the active model's OWN items only: a foreign shared item is hidden", async () => {
    seed(GLM_53, "foreign shared", { audience: "shared" });
    seed(GLM_54, "own quirk");
    setActiveModelKey(GLM_54);
    const text = (await list({})).content[0]!.text;
    expect(text).toContain("own quirk");
    expect(text).not.toContain("foreign shared");
  });

  it('an explicit model\'s view is its own items only; `model: "*"` still lists everything', async () => {
    seed(GLM_53, "foreign shared", { audience: "shared" });
    seed(GLM_54, "own quirk");
    setActiveModelKey(GLM_54);
    const theirs = (await list({ model: DS })).content[0]!.text;
    expect(theirs).not.toContain("foreign shared");
    expect(theirs).toContain("No items for model");
    expect((await list({ model: "*" })).content[0]!.text).toContain("foreign shared");
  });

  it("the tally reports the STORED audience (what a re-enable would share)", async () => {
    seed(GLM_53, "foreign shared", { audience: "shared" });
    seed(GLM_54, "own quirk");
    setActiveModelKey(GLM_54);
    const res = await list({});
    expect(res.structuredContent.tally.shared).toBe(1);
    expect(res.content[0]!.text).toContain("— audience: 1 shared, 1 model.");
  });
});

// ---- /harness status ---------------------------------------------------------

/** The plan's own example: 21 active items — glm-5.4 (10 shared + 4 model),
 *  glm-5.3 (2 shared + 2 model), deepseek (3 model); 3 prompts (project),
 *  18 memories. */
function exampleStore(): HarnessItem[] {
  const items: HarnessItem[] = [];
  const add = (ownerModel: string, count: number, audience: "shared" | "model"): void => {
    for (let k = 0; k < count; k++) {
      items.push(
        item({
          id: `h_${items.length + 1}`,
          kind: "memory",
          content: `note ${items.length + 1}`,
          ownerModel,
          ...(audience === "shared" ? { audience } : {}),
        }),
      );
    }
  };
  add(GLM_54, 10, "shared");
  add(GLM_54, 4, "model");
  add(GLM_53, 2, "shared");
  add(GLM_53, 2, "model");
  add(DS, 3, "model");
  // 3 prompts scoped to a project; the other 18 stay global memories.
  return items.map((i, idx) =>
    idx < 3 ? { ...i, kind: "prompt" as ComponentKind, scope: "project", project: "p" } : i,
  );
}

describe("/harness status — audience band, owner tally, visible line (issue #51)", () => {
  it("renders the three first lines exactly (active items only, inactive ones excluded)", () => {
    const active = exampleStore();
    const inactive = item({
      id: "h_off",
      kind: "memory",
      content: "retired",
      ownerModel: "retired/model",
      active: false,
      audience: "shared",
    });
    const r = buildStatusReport({ items: [...active, inactive] }, [], {
      config: cfg(),
      modelKey: GLM_54,
    });
    expect(renderStatusReport(r, { durable: " Durable: x" }).split("\n").slice(0, 3)).toEqual([
      "Harness: 21 active / 22 total — prompt 3, memory 18, skill 0, subagent 0 — scope 18 global / 3 project — audience 12 shared / 9 model.",
      `Owners: ${GLM_54} (14: 10 shared, 4 model), ${GLM_53} (4: 2 shared, 2 model), ${DS} (3: 3 model).`,
      `Visible to [${GLM_54}]: 16 active (12 shared + 4 own) across 3 model(s).`,
    ]);
    // …and the report fields behind them.
    expect(r.audience).toEqual({ shared: 12, model: 9 });
    expect(r.owners).toEqual([
      { key: GLM_54, shared: 10, model: 4 },
      { key: GLM_53, shared: 2, model: 2 },
      { key: DS, shared: 0, model: 3 },
    ]);
    expect(r.model).toEqual({ visible: 16, shared: 12, own: 4, models: 3, key: GLM_54 });
  });

  it("owners sort by total desc, then key asc; an orphan owner prints as (orphan); an all-shared owner keeps its class", () => {
    const items = [
      item({ id: "h_b2", kind: "prompt", content: "b2", ownerModel: "b", audience: "shared" }),
      item({ id: "h_b1", kind: "prompt", content: "b1", ownerModel: "b", audience: "shared" }),
      item({ id: "h_a2", kind: "prompt", content: "a2", ownerModel: "a" }),
      item({ id: "h_a1", kind: "prompt", content: "a1", ownerModel: "a" }),
      item({ id: "h_o", kind: "prompt", content: "o", ownerModel: "" }),
    ];
    const r = buildStatusReport({ items }, [], { config: cfg() });
    expect(r.owners).toEqual([
      { key: "a", shared: 0, model: 2 },
      { key: "b", shared: 2, model: 0 },
      { key: "(orphan)", shared: 0, model: 1 },
    ]);
    const lines = renderStatusReport(r, { durable: " D" }).split("\n");
    // Every owner spells out its class breakdown, the orphan included: the
    // same owner reads the same way on every surface (harness_list, list).
    expect(lines[1]).toBe("Owners: a (2: 2 model), b (2: 2 shared), (orphan) (1: 1 model).");
    // No model key → no Visible line; the report still splits active items.
    expect(lines.some((l) => l.startsWith("Visible to ["))).toBe(false);
    expect(r.model).toEqual({ visible: 5, shared: 2, own: 3, models: 2 });
  });

  it("no owners (an empty store) → no Owners line; the audience band reads 0 / 0", () => {
    const r = buildStatusReport({ items: [] }, [], { config: cfg() });
    const text = renderStatusReport(r, { durable: " D" });
    expect(text.split("\n")[0]).toBe(
      "Harness: 0 active / 0 total — prompt 0, memory 0, skill 0, subagent 0 — scope 0 global / 0 project — audience 0 shared / 0 model.",
    );
    expect(text).not.toContain("Owners:");
    expect(r.owners).toEqual([]);
  });

  it("enabled:false — a shared item counts for its owner only (the visibility predicate decides)", () => {
    const items = [
      item({ id: "h_s", kind: "prompt", content: "s", ownerModel: GLM_53, audience: "shared" }),
      item({ id: "h_m", kind: "prompt", content: "m", ownerModel: GLM_54 }),
    ];
    const off = cfg({ crossModel: { enabled: false, defaultAudience: "model" } });
    const owner = buildStatusReport({ items }, [], { config: off, modelKey: GLM_53 });
    expect(owner.model).toEqual({ visible: 1, shared: 1, own: 0, models: 2, key: GLM_53 });
    const other = buildStatusReport({ items }, [], { config: off, modelKey: GLM_54 });
    expect(other.model).toEqual({ visible: 1, shared: 0, own: 1, models: 2, key: GLM_54 });
    // ON (the default): the shared item reaches the other model too.
    const on = buildStatusReport({ items }, [], { config: cfg(), modelKey: GLM_54 });
    expect(on.model).toEqual({ visible: 2, shared: 1, own: 1, models: 2, key: GLM_54 });
    // Without a model key every active item is "visible", whatever the switch.
    expect(buildStatusReport({ items }, [], { config: off }).model).toEqual({
      visible: 2,
      shared: 1,
      own: 1,
      models: 2,
    });
  });

  it("the command renders the visible line for the ctx model (thin glue end to end)", async () => {
    await resetStore();
    seed(GLM_53, "shared lesson", { audience: "shared" });
    seed("test/main", "own quirk");
    seed(GLM_53, "foreign quirk");
    // The fake ctx's model is test/main.
    const { run } = setup();
    const msg = (await run("status")).msg;
    expect(msg).toContain(`Owners: ${GLM_53} (2: 1 shared, 1 model), test/main (1: 1 model).`);
    expect(msg).toContain("Visible to [test/main]: 2 active (1 shared + 1 own) across 2 model(s).");
  });
});

describe("/harness status — the share-backlog hint (issue #51)", () => {
  const bound = (ownerModel: string, content: string): HarnessItem =>
    item({ id: `h_${content}`, kind: "prompt", content, ownerModel });
  const SHARE_HINT =
    "model-bound item(s) from 2 model(s) and nothing shared yet: `/harness share` marks the model-agnostic ones shared so every model injects them";
  const ids = (r: { hints: Array<{ id: string }> }): string[] => r.hints.map((h) => h.id);

  it("fires when two owners hold model-bound items and nothing is shared (lowest priority, after the default two)", () => {
    const items = [bound(GLM_54, "a"), bound(GLM_53, "b"), bound(GLM_54, "c")];
    const r = buildStatusReport({ items }, [], { config: cfg() });
    expect(ids(r)).toEqual(["classifier-gate", "outcome-loop", "share-backlog"]);
    expect(r.hints.at(-1)!.text).toBe(`3 ${SHARE_HINT}`);
  });

  it("counts only OWNED model-bound items: an orphan is no model", () => {
    const items = [bound(GLM_54, "a"), bound("", "orphan"), bound(GLM_54, "c")];
    expect(ids(buildStatusReport({ items }, [], { config: cfg() }))).not.toContain("share-backlog");
  });

  it("does not fire with one owner, however many items", () => {
    const items = [bound(GLM_54, "a"), bound(GLM_54, "b")];
    expect(ids(buildStatusReport({ items }, [], { config: cfg() }))).not.toContain("share-backlog");
  });

  it("is silent once a single active shared item exists", () => {
    const items = [
      bound(GLM_54, "a"),
      bound(GLM_53, "b"),
      item({ id: "h_s", kind: "prompt", content: "s", ownerModel: DS, audience: "shared" }),
    ];
    expect(ids(buildStatusReport({ items }, [], { config: cfg() }))).not.toContain("share-backlog");
    // …but an INACTIVE shared item is no shared knowledge yet.
    const off = items.map((i) => (i.id === "h_s" ? { ...i, active: false } : i));
    expect(ids(buildStatusReport({ items: off }, [], { config: cfg() }))).toContain(
      "share-backlog",
    );
  });

  it("is silent when cross-model items are disabled (there is nothing to share)", () => {
    const items = [bound(GLM_54, "a"), bound(GLM_53, "b")];
    const off = cfg({ crossModel: { enabled: false, defaultAudience: "model" } });
    expect(ids(buildStatusReport({ items }, [], { config: off }))).not.toContain("share-backlog");
  });
});

// ---- /harness list -----------------------------------------------------------

describe("/harness list — the shared chip, --audience, the header tally (issue #51)", () => {
  const SLUG = "app";

  /** a: one shared + one model-bound; b: two model-bound. Store order is NOT
   *  the importance order, and b's first item precedes a's. */
  function fixture(): HarnessItem[] {
    return [
      item({ id: "h_b1", kind: "prompt", content: "b first", ownerModel: "b" }),
      item({
        id: "h_a1",
        kind: "memory",
        content: "a shared",
        ownerModel: "a",
        audience: "shared",
      }),
      item({ id: "h_b2", kind: "skill", content: "b second", ownerModel: "b" }),
      item({ id: "h_a2", kind: "memory", content: "a own", ownerModel: "a" }),
      item({
        id: "h_f",
        kind: "memory",
        content: "foreign",
        ownerModel: "b",
        scope: "project",
        project: "other",
      }),
    ];
  }

  it("selectListItems applies --audience, composing with scope and kind", () => {
    const ids = (over: Partial<ListOptions>): string[] =>
      selectListItems(fixture(), { slug: SLUG, ...over }).map((i) => i.id);
    expect(ids({})).toEqual(["h_b1", "h_a1", "h_b2", "h_a2"]);
    expect(ids({ audience: "shared" })).toEqual(["h_a1"]);
    expect(ids({ audience: "model" })).toEqual(["h_b1", "h_b2", "h_a2"]);
    expect(ids({ audience: "model", scope: "all" })).toEqual(["h_b1", "h_b2", "h_a2", "h_f"]);
    // The default view still hides the foreign-project memory.
    expect(ids({ audience: "model", kind: "memory" })).toEqual(["h_a2"]);
    expect(ids({ audience: "shared", kind: "skill" })).toEqual([]);
  });

  it("compact rows carry `shared` right after the scope (before the markers and the preview)", () => {
    const items = [
      item({
        id: "h_s",
        kind: "memory",
        content: "shared fact",
        ownerModel: "a",
        audience: "shared",
        importance: 0.62,
      }),
      item({ id: "h_m", kind: "memory", content: "plain fact", ownerModel: "a" }),
      item({
        id: "h_p",
        kind: "skill",
        content: "project skill",
        ownerModel: "a",
        audience: "shared",
        scope: "project",
        project: SLUG,
      }),
      item({
        id: "h_i",
        kind: "prompt",
        content: "retired",
        ownerModel: "a",
        audience: "shared",
        active: false,
        provenance: "agent",
      }),
    ];
    const lines = renderListReport(items, { slug: SLUG }).split("\n");
    expect(lines.slice(1)).toEqual([
      "[h_s] memory   0.62 global shared shared fact",
      "[h_m] memory   0.50 global plain fact",
      `[h_p] skill    0.50 project:${SLUG} shared project skill`,
      "[h_i] prompt   0.50 global shared (inactive) (unverified) retired",
    ]);
  });

  it("-f puts `shared` right before `model <owner>`", () => {
    const items = [
      item({
        id: "h_s",
        kind: "memory",
        content: "shared fact",
        ownerModel: "test/main",
        audience: "shared",
        importance: 0.42,
      }),
      item({ id: "h_m", kind: "memory", content: "plain fact", ownerModel: "test/main" }),
    ];
    const out = renderListReport(items, { slug: SLUG, full: true });
    expect(out).toContain(
      "[h_s] (memory, importance 0.42, active, shared, model test/main, global) shared fact",
    );
    expect(out).toContain(
      "[h_m] (memory, importance 0.50, active, model test/main, global) plain fact",
    );
  });

  it("the header inserts the audience counts and the owner tally (store order) before the parenthetical", () => {
    const header = renderListReport(fixture(), { slug: SLUG }).split("\n")[0];
    expect(header).toBe(
      `Harness list: 4 item(s) — scope global + project "${SLUG}" — audience: 1 shared, 3 model — owners: b (2: 2 model), a (2: 1 shared, 1 model) (compact; -f for full text).`,
    );
    expect(renderListReport(fixture(), { slug: SLUG, full: true }).split("\n")[0]).toBe(
      `Harness list: 4 item(s) — scope global + project "${SLUG}" — audience: 1 shared, 3 model — owners: b (2: 2 model), a (2: 1 shared, 1 model) (full text).`,
    );
  });

  it("the header names the --audience filter and tallies only what survived it", () => {
    const header = renderListReport(fixture(), {
      slug: SLUG,
      audience: "model",
      kind: "memory",
    }).split("\n")[0];
    expect(header).toBe(
      `Harness list: 1 item(s) — scope global + project "${SLUG}", kind memory, audience model — audience: 0 shared, 1 model — owners: a (1: 1 model) (compact; -f for full text).`,
    );
  });

  it("an empty result has no tally segment, and its guidance names the audience filter", () => {
    const out = renderListReport(fixture(), { slug: SLUG, audience: "shared", kind: "skill" });
    expect(out.split("\n")[0]).toBe(
      `Harness list: 0 item(s) — scope global + project "${SLUG}", kind skill, audience shared (compact; -f for full text).`,
    );
    expect(out).toContain("Widen --scope or drop --kind / --audience.");
    // Without --audience the hint is the pre-0.26 one (no subagent exists).
    expect(renderListReport(fixture(), { slug: SLUG, kind: "subagent" })).toContain(
      "Widen --scope or drop --kind.",
    );
  });

  it("an orphan owner prints as (orphan) in the header", () => {
    const out = renderListReport(
      [item({ id: "h_o", kind: "memory", content: "orphan fact", ownerModel: "" })],
      { slug: SLUG },
    );
    expect(out.split("\n")[0]).toContain(
      "— audience: 0 shared, 1 model — owners: (orphan) (1: 1 model)",
    );
  });
});

describe("/harness list handler — --audience (issue #51)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  function seedTwoOwners(): void {
    seed("a", "shared a", { audience: "shared" });
    seed("a", "model a");
    seed("b", "shared b", { audience: "shared" });
    seed("b", "model b");
  }

  it("filters by --audience for both values, and the header echoes the filter", async () => {
    seedTwoOwners();
    const { run } = setup(); // fake cwd /tmp → slug "tmp"
    let last = await run("list --audience shared");
    expect(last.level).toBe("info");
    expect(last.msg.split("\n")[0]).toBe(
      'Harness list: 2 item(s) — scope global + project "tmp", audience shared — audience: 2 shared, 0 model — owners: a (1: 1 shared), b (1: 1 shared) (compact; -f for full text).',
    );
    expect(last.msg).toContain("shared a");
    expect(last.msg).toContain("shared b");
    expect(last.msg).not.toContain("model a");
    expect(last.msg).not.toContain("model b");

    last = await run("list --audience model");
    expect(last.msg.split("\n")[0]).toBe(
      'Harness list: 2 item(s) — scope global + project "tmp", audience model — audience: 0 shared, 2 model — owners: a (1: 1 model), b (1: 1 model) (compact; -f for full text).',
    );
    expect(last.msg).toContain("model a");
    expect(last.msg).not.toContain("shared a");
  });

  it("an invalid or missing value warns and lists nothing (no silent fallback)", async () => {
    seedTwoOwners();
    const { run, notifications } = setup();
    for (const args of ["list --audience everyone", "list --audience", "list --audience -f"]) {
      expect(await run(args)).toEqual({
        msg: "/harness list: --audience expects shared|model.",
        level: "warning",
      });
    }
    expect(notifications).toHaveLength(3); // warnings only, no listing
  });

  it("the unexpected-argument message names the new flag", async () => {
    const { run } = setup();
    expect(await run("list --full")).toEqual({
      msg: "/harness list: unexpected argument(s): --full — expected -f, --kind <kind>, --scope <global|project|all>, --audience <shared|model>.",
      level: "warning",
    });
  });

  it("the strict parser claims each value for its own flag (no value becomes a stray positional)", async () => {
    seedTwoOwners();
    const { run, notifications } = setup();
    const last = await run("list --kind memory --audience shared -f --scope all");
    expect(last.level).toBe("info");
    expect(last.msg).toContain("2 item(s)");
    expect(last.msg).toContain(", kind memory, audience shared");
    // A stray positional and a repeated flag are still refused.
    notifications.length = 0;
    await run("list --audience shared extra");
    await run("list --audience shared --audience model");
    expect(notifications.map((n) => n.msg)).toEqual([
      "/harness list: unexpected argument(s): extra — expected -f, --kind <kind>, --scope <global|project|all>, --audience <shared|model>.",
      "/harness list: unexpected argument(s): --audience model — expected -f, --kind <kind>, --scope <global|project|all>, --audience <shared|model>.",
    ]);
  });
});

// ---- the item listing the steering prompts share -----------------------------

describe("formatItemLines — the owner on every line, `shared` marked (issue #51)", () => {
  it("ends the parenthetical with `model <owner>` and inserts `shared, ` only for a shared item", () => {
    const lines = formatItemLines(
      [
        item({
          id: "h_a",
          kind: "memory",
          content: "general lesson",
          ownerModel: GLM_54,
          importance: 0.8,
          audience: "shared",
        }),
        item({
          id: "h_b",
          kind: "prompt",
          content: "quirk",
          ownerModel: GLM_53,
          importance: 0.624,
          scope: "project",
          project: "relay",
        }),
        item({ id: "h_o", kind: "skill", content: "orphan", ownerModel: "" }),
      ],
      "fixed",
    );
    expect(lines).toEqual([
      `1. [h_a] (memory, importance 0.80, global, shared, model ${GLM_54}) general lesson`,
      "   evidence: e",
      `2. [h_b] (prompt, importance 0.62, project "relay", model ${GLM_53}) quirk`,
      "   evidence: e",
      "3. [h_o] (skill, importance 0.50, global, model (orphan)) orphan",
      "   evidence: e",
    ]);
  });
});

// ---- /harness share ----------------------------------------------------------

describe("/harness share — selectShareCandidates + buildSharePrompt (pure)", () => {
  it("selects ACTIVE model-bound items of every owner and scope, importance desc (ties keep store order)", () => {
    const items = [
      item({ id: "h_low", kind: "prompt", content: "low", ownerModel: "a", importance: 0.3 }),
      item({
        id: "h_shared",
        kind: "prompt",
        content: "shared",
        ownerModel: "a",
        audience: "shared",
        importance: 0.9,
      }),
      item({
        id: "h_off",
        kind: "prompt",
        content: "inactive",
        ownerModel: "b",
        importance: 0.9,
        active: false,
      }),
      item({
        id: "h_tie1",
        kind: "prompt",
        content: "tie1",
        ownerModel: "b",
        importance: 0.7,
        scope: "project",
        project: "x",
      }),
      item({ id: "h_high", kind: "prompt", content: "high", ownerModel: "c", importance: 0.9 }),
      item({ id: "h_tie2", kind: "prompt", content: "tie2", ownerModel: "c", importance: 0.7 }),
    ];
    expect(selectShareCandidates(items).map((i) => i.id)).toEqual([
      "h_high",
      "h_tie1",
      "h_tie2",
      "h_low",
    ]);
    expect(selectShareCandidates([])).toEqual([]);
  });

  it("states the generalizes / stays rule, the duplicates rule, the per-call cap and the summary", () => {
    const items = [
      item({
        id: "h_a",
        kind: "prompt",
        content: "general lesson",
        ownerModel: GLM_54,
        importance: 0.8,
      }),
      item({ id: "h_b", kind: "memory", content: "a quirk", ownerModel: GLM_53 }),
    ];
    const prompt = buildSharePrompt(items);
    expect(
      prompt.startsWith(
        "/harness share — classify 2 model-bound item(s) for cross-model injection\n",
      ),
    ).toBe(true);
    expect(prompt).toContain(
      "`generalizes` — holds for every model (toolchain, workflow, owner preferences, project facts)",
    );
    expect(prompt).toContain('{ "op": "update", "id": "h_xxx", "audience": "shared" }');
    expect(prompt).toContain(
      "`stays` — specific to its owner model (its quirks, formatting habits, failure modes): no delta at all.",
    );
    expect(prompt).toContain(
      "keep ONE copy as the shared item (the higher importance, or better support on a tie)",
    );
    expect(prompt).toContain("`superseded by h_xxx (shared)`");
    expect(prompt).toContain("Never rewrite an item's content");
    expect(prompt).toContain(`at most ${MAX_DELTAS} deltas per call`);
    expect(prompt).toContain("End with a summary: shared N, kept M, deleted K.");
    // The items are the shared renderer's numbered listing (owner on every line).
    expect(prompt.endsWith(`Items:\n${formatItemLines(items, "fixed").join("\n")}`)).toBe(true);
  });
});

describe("/harness share handler (issue #51)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  it("--all shares every active model-bound item — every owner, every scope — in ONE audited batch, and notifies", async () => {
    const a = seed(GLM_53, "a lesson", { importance: 0.8 });
    const b = seed(GLM_54, "b lesson");
    const shared = seed(DS, "already shared", { audience: "shared" });
    const foreign = seed(GLM_53, "project lesson", { scope: "project", project: "other" });
    const inactive = seed(GLM_53, "inactive lesson");
    applyDeltas([{ op: "update", id: inactive.id, active: false }], () => {});
    const { pi, ctx, notifications, entries } = makeFakePi([]);
    const versionBefore = getVersion();
    // Age every item first (one hour): seeded and shared within the same
    // millisecond, a fresh stamp would be indistinguishable from the old one.
    for (const live of getState().items) live.updatedAt -= 3_600_000;
    const updatedAtBefore = new Map(getState().items.map((i) => [i.id, i.updatedAt]));

    await runHarnessCommand(pi, "share --all", ctx() as unknown as ExtensionCommandContext);

    // The three candidates are shared; the shared and the inactive item are untouched.
    const byContent = new Map(getState().items.map((i) => [i.content, i]));
    for (const content of ["a lesson", "b lesson", "project lesson"]) {
      expect(byContent.get(content)!.audience).toBe("shared");
    }
    expect(byContent.get("already shared")).toBe(shared); // same object: not rewritten
    expect(byContent.get("inactive lesson")!.audience).toBe("model");
    // Every model injects them now.
    expect(renderHarnessBlock(DS)).toContain("a lesson");
    expect(renderHarnessBlock(GLM_54)).toContain("project lesson");
    // Review L6: the switch is not an edit, so NO decay window restarts —
    // `updatedAt` is untouched on every item, shared or not.
    for (const live of getState().items) expect(live.updatedAt).toBe(updatedAtBefore.get(live.id));
    // ONE harness-state entry; its mutation ops are all update → shared, in
    // candidate order, with no actor (owner maintenance, like /harness move).
    expect(entries).toHaveLength(1);
    expect(entries[0]!.customType).toBe(STATE_ENTRY);
    const data = entries[0]!.data as { version: number; mutation?: MutationAudit };
    expect(data.version).toBe(versionBefore + 1);
    expect(data.mutation).toEqual({
      ops: [
        { op: "update", id: a.id, owner: GLM_53, audience: "shared" },
        { op: "update", id: b.id, owner: GLM_54, audience: "shared" },
        { op: "update", id: foreign.id, owner: GLM_53, audience: "shared" },
      ],
    });
    expect(notifications).toEqual([
      {
        msg: "Shared 3 item(s) in one audited batch: every model now injects them. Run /harness export to update the layer files.",
        level: "info",
      },
    ]);
  });

  it("--all leaves trust and content alone (owner surface: no authoredBy, no content rewrite)", async () => {
    const a = seed(GLM_53, "a lesson");
    const { pi, ctx } = makeFakePi([]);
    await runHarnessCommand(pi, "share --all", ctx() as unknown as ExtensionCommandContext);
    const after = getState().items[0]!;
    expect(after.content).toBe(a.content);
    expect(after.evidence).toBe(a.evidence);
    expect(after.provenance).toBeUndefined();
    expect(after.importance).toBe(a.importance);
  });

  it("a throw reports `/harness share failed: <message>`, persists nothing, and leaves every candidate model-bound in memory", async () => {
    seed(GLM_53, "a lesson");
    seed(GLM_54, "another lesson");
    const { pi, ctx, notifications, entries } = makeFakePi([]);
    const versionBefore = getVersion();
    const before = getState().items.map((i) => ({ ...i }));
    const failing = {
      ...pi,
      appendEntry: () => {
        throw new Error("disk full");
      },
    } as unknown as ExtensionAPI;
    await runHarnessCommand(failing, "share --all", ctx() as unknown as ExtensionCommandContext);
    expect(notifications).toEqual([{ msg: "/harness share failed: disk full", level: "error" }]);
    expect(entries).toHaveLength(0); // the failing persist wrote no entry
    // Review L3: no share lives on in memory without its entry. State and
    // version are exactly what they were before the command.
    expect(getState().items).toEqual(before);
    expect(getState().items.map((i) => i.audience)).toEqual(["model", "model"]);
    expect(getVersion()).toBe(versionBefore);
    // And the command works again once the session can record entries.
    await runHarnessCommand(pi, "share --all", ctx() as unknown as ExtensionCommandContext);
    expect(entries).toHaveLength(1);
    expect(getState().items.map((i) => i.audience)).toEqual(["shared", "shared"]);
    expect(getVersion()).toBe(versionBefore + 1);
  });

  it("empty store → the house-style empty message pointing at /refine; nothing sent", async () => {
    const { run, sentMessages, entries } = setup();
    expect(await run("share")).toEqual({
      msg: "No harness items yet. Run /refine after a working session (or /harness import) — a lesson can only be marked shared once it is stored.",
      level: "warning",
    });
    expect(sentMessages).toHaveLength(0);
    expect(entries).toHaveLength(0);
  });

  it("no model-bound ACTIVE item → `Nothing to share`, counting the active items only", async () => {
    const inactive = seed(GLM_53, "shared but retired", { audience: "shared" });
    applyDeltas([{ op: "update", id: inactive.id, active: false }], () => {});
    seed(GLM_54, "already shared", { audience: "shared" });
    const { run, sentMessages } = setup();
    expect(await run("share --all")).toEqual({
      msg: "Nothing to share: 1 active item(s) are already shared.",
      level: "warning",
    });
    expect(sentMessages).toHaveLength(0);
  });

  it("a store with nothing active is a distinct empty state (never `0 item(s) are already shared`)", async () => {
    const only = seed(GLM_53, "retired");
    applyDeltas([{ op: "update", id: only.id, active: false }], () => {});
    const { run } = setup();
    expect(await run("share")).toEqual({
      msg: "No active items to share (1 inactive) — reactivate one (harness_mutate update with active:true) or run /refine.",
      level: "warning",
    });
  });

  it("without --all it steers: the prompt goes out as a followUp and the command mutates nothing", async () => {
    const a = seed(GLM_53, "a lesson", { importance: 0.9 });
    const b = seed(GLM_54, "b lesson");
    const inactive = seed(GLM_53, "inactive lesson");
    applyDeltas([{ op: "update", id: inactive.id, active: false }], () => {});
    const { run, sentMessages, sendOptions, entries } = setup();
    const versionBefore = getVersion();

    expect(await run("share")).toEqual({
      msg: "Steering agent to classify 2 item(s) shared vs model.",
      level: "info",
    });
    expect(sentMessages).toHaveLength(1);
    expect(sendOptions).toEqual([{ deliverAs: "followUp" }]);
    const prompt = sentMessages[0]!;
    expect(prompt).toContain(
      `/harness share — classify 2 model-bound item(s) for cross-model injection`,
    );
    expect(prompt).toContain(
      `1. [${a.id}] (memory, importance 0.90, global, model ${GLM_53}) a lesson`,
    );
    expect(prompt).toContain(
      `2. [${b.id}] (memory, importance 0.50, global, model ${GLM_54}) b lesson`,
    );
    expect(prompt).not.toContain(inactive.id);
    // The command itself persisted nothing and changed no audience.
    expect(entries).toHaveLength(0);
    expect(getVersion()).toBe(versionBefore);
    expect(getState().items.map((i) => i.audience)).toEqual(["model", "model", "model"]);
  });

  it("the grammar gate refuses a misspelled flag and a stray positional; nothing runs", async () => {
    seed(GLM_53, "a lesson");
    const { run, sentMessages, notifications, entries } = setup();
    expect(await run("share --frm x")).toEqual({
      msg: "/harness share: unexpected argument(s): --frm x — expected --all.",
      level: "warning",
    });
    notifications.length = 0;
    expect(await run("share now")).toEqual({
      msg: "/harness share: unexpected argument(s): now — expected --all.",
      level: "warning",
    });
    expect(sentMessages).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(getState().items[0]!.audience).toBe("model");
  });

  it('with { "crossModel": { "enabled": false } } it warns and mutates nothing (either mode)', async () => {
    await resetStore({ crossModel: { enabled: false } });
    seed(GLM_53, "a lesson");
    const { run, sentMessages, entries } = setup();
    const warning = {
      msg: "/harness share: cross-model items are disabled (crossModel.enabled: false in harness.json) — nothing is shared until it is enabled.",
      level: "warning",
    };
    expect(await run("share --all")).toEqual(warning);
    expect(await run("share")).toEqual(warning);
    expect(sentMessages).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(getState().items[0]!.audience).toBe("model");
  });
});

describe("/harness share — registration, completions, command description (issue #51)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  it("is on the subcommand menu with a help line, and offers --all", async () => {
    const { commands } = setup();
    const complete = async (p: string) => commands.get("harness")!.getArgumentCompletions!(p);
    expect(await complete("sh")).toEqual([
      {
        value: "share",
        label: "share",
        description:
          "Share model-agnostic items across models (--all shares every model-bound item now)",
      },
    ]);
    // fresh token / partial flag → --all; a used --all is not re-offered
    expect(await complete("share ")).toEqual([
      {
        value: "share --all",
        label: "--all",
        description: "Share every active model-bound item now, no agent filter",
      },
    ]);
    expect(await complete("share --a")).toEqual([
      { value: "share --all", label: "--all", description: expect.any(String) },
    ]);
    expect(await complete("share --all ")).toBeNull();
    expect(await complete("share --all --")).toBeNull();
  });

  it("the command description names share (and list, which was missing)", () => {
    expect(HARNESS_COMMAND_DESCRIPTION).toContain("adopt · share · prune");
    // 0.30.0: `serve` sits between `list` and `adopt` in the same list.
    expect(HARNESS_COMMAND_DESCRIPTION).toContain("status · list · serve · adopt");
    // The tail is text, not the NaN of a stray unary plus (review of PR #59).
    expect(HARNESS_COMMAND_DESCRIPTION).toContain(
      "profiles — subcommands autocomplete as you type)",
    );
    expect(HARNESS_COMMAND_DESCRIPTION).not.toContain("NaN");
    const { commands } = setup();
    expect(commands.get("harness")!.description).toBe(HARNESS_COMMAND_DESCRIPTION);
  });

  // Review L9 (issue #51): the `list` menu line still named two of its three
  // filters.
  it("the `list` menu line names all three filters, --audience included", async () => {
    const { commands } = setup();
    const complete = commands.get("harness")!.getArgumentCompletions!;
    expect(await complete("li")).toEqual([
      {
        value: "list",
        label: "list",
        description:
          "Read items: compact rows, -f for full text (--kind/--scope/--audience filter)",
      },
    ]);
    // …and the flag menu one level deeper offers it.
    expect(await complete("list --a")).toEqual([
      { value: "list --audience", label: "--audience", description: expect.any(String) },
    ]);
  });
});

// ---- /refine pass-through ----------------------------------------------------

/** A direct-apply proposer that creates ONE item and hands the lessons digest
 *  it was given to `seen`. */
const CREATOR = "xtools-creator";

/** A direct-apply proposer that maintains (update + delete + create) the
 *  store in one batch — the shape the audit actor is recorded for (L7). */
const MAINTAINER = "xtools-maintainer";

function captureCreator(): { lessons: string[] } {
  const seen = { lessons: [] as string[] };
  registerProposer({
    name: CREATOR,
    async propose(input: ProposeInput) {
      seen.lessons.push(input.lessons ?? "");
      return {
        deltas: [
          {
            delta: { op: "create", kind: "memory", content: "creator note", evidence: "e" },
            rationale: "fixture",
          },
        ],
      };
    },
  });
  return seen;
}

describe("/refine — crossModel pass-through (issue #51)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  async function refineWithCreator(): Promise<{ lessons: string[] }> {
    const { pi, ctx } = makeFakePi([]);
    const seen = captureCreator();
    await runRefine(pi, ctx() as unknown as ExtensionContext, { proposer: CREATOR });
    return seen;
  }

  it('a direct-apply proposer\'s create gets audience "shared" under { "crossModel": { "defaultAudience": "shared" } }', async () => {
    await useConfig({ crossModel: { defaultAudience: "shared" } });
    await refineWithCreator();
    const created = getState().items.find((i) => i.content === "creator note")!;
    expect(created.audience).toBe("shared");
    expect(created.ownerModel).toBe("test/main"); // stamped with the actor as before
  });

  it('the shipped default stays "model", and the feature off forces "model" whatever the default says', async () => {
    await refineWithCreator();
    expect(getState().items[0]!.audience).toBe("model");
    reconstruct([]);
    await useConfig({ crossModel: { enabled: false, defaultAudience: "shared" } });
    await refineWithCreator();
    expect(getState().items[0]!.audience).toBe("model");
  });

  it("the lessons digest is built under the configured switch (what the actor is injected)", async () => {
    // A shared item owned by ANOTHER model, and one of the actor's own — both
    // with support, so the digest has something to name.
    reconstruct([
      stateEntry([
        item({
          id: "h_shared",
          kind: "prompt",
          content: "shared lesson",
          ownerModel: GLM_53,
          audience: "shared",
          support: { citations: 3 },
        }),
        item({
          id: "h_mine",
          kind: "prompt",
          content: "own lesson",
          ownerModel: "test/main",
          support: { keeps: 1 },
        }),
      ]),
    ]);
    // Default (ON): the actor is injected the shared item → it is in the digest.
    let seen = await refineWithCreator();
    expect(seen.lessons[0]).toContain("[h_shared] (cited 3×)");
    expect(seen.lessons[0]).toContain("[h_mine] (kept 1×)");
    // OFF: the shared item is withheld from the actor → withheld from the improver.
    await useConfig({ crossModel: { enabled: false } });
    seen = await refineWithCreator();
    expect(seen.lessons[0]).not.toContain("h_shared");
    expect(seen.lessons[0]).toContain("[h_mine] (kept 1×)");
  });

  // Review L7 (issue #51): the entry of a direct-apply batch names its actor
  // like a harness_mutate batch does — the acting model was always known here.
  it("a direct-apply batch records the acting model as the entry's actor, and gates nothing", async () => {
    reconstruct([
      stateEntry([
        item({ id: "h_theirs", kind: "prompt", content: "foreign note", ownerModel: GLM_53 }),
        item({ id: "h_gone", kind: "prompt", content: "stale note", ownerModel: GLM_53 }),
      ]),
    ]);
    registerProposer({
      name: MAINTAINER,
      async propose() {
        return {
          deltas: [
            {
              delta: { op: "update", id: "h_theirs", content: "fixed note" },
              rationale: "stale wording",
            },
            { delta: { op: "delete", id: "h_gone", reason: "wrong" }, rationale: "wrong" },
            {
              delta: { op: "create", kind: "memory", content: "new note", evidence: "e" },
              rationale: "missing fact",
            },
          ],
        };
      },
    });
    const { pi, entries, ctx } = makeFakePi([]);
    // The fake ctx's model is test/main; the items belong to glm-5.3.
    await runRefine(pi, ctx() as unknown as ExtensionContext, { proposer: MAINTAINER });
    const state = entries.filter((e) => e.customType === STATE_ENTRY);
    expect(state).toHaveLength(1);
    expect((state[0]!.data as { mutation?: MutationAudit }).mutation).toEqual({
      actor: "test/main",
      ops: [
        { op: "update", id: "h_theirs", owner: GLM_53, audience: "model" },
        { op: "delete", id: "h_gone", owner: GLM_53, audience: "model" },
        {
          op: "create",
          id: getState().items.find((i) => i.content === "new note")!.id,
          owner: "test/main",
          audience: "model",
        },
      ],
    });
    // The actor is a record, not a gate (strictOwnership stays off): the
    // foreign update and delete landed, the create is stamped to the actor.
    expect(getState().items.map((i) => [i.id, i.content, i.ownerModel])).toEqual([
      ["h_theirs", "fixed note", GLM_53],
      [getState().items[1]!.id, "new note", "test/main"],
    ]);
  });

  it("the entry carries no actor when no model is known (a router selection not yet routed under physical binding)", async () => {
    await useConfig({ virtualBinding: "physical" });
    const { pi, entries, ctx } = makeFakePi([]);
    captureCreator();
    const router = {
      ...ctx(),
      model: { provider: "openai-codex", id: "auto", api: "pi-virtual" },
    } as unknown as ExtensionContext;
    await runRefine(pi, router, { proposer: CREATOR });
    const state = entries.filter((e) => e.customType === STATE_ENTRY);
    expect(state).toHaveLength(1);
    const mutation = (state[0]!.data as { mutation?: MutationAudit }).mutation;
    expect("actor" in (mutation ?? {})).toBe(false);
    // No model known: the create is an orphan, as before.
    expect(mutation).toEqual({
      ops: [{ op: "create", id: getState().items[0]!.id, owner: "", audience: "model" }],
    });
  });
});

// ---- calibration corpus pass-through -----------------------------------------

describe("calibration corpus — the dedupe pool follows crossModel (issue #51)", () => {
  /** Two shared memories of DIFFERENT owners with an informative overlap
   *  (4/8 = 0.5): one candidate with the feature on, none with it off. */
  const sharedPair = (): HarnessItem[] => [
    item({
      id: "h_a",
      kind: "memory",
      content: "a b c d e f",
      ownerModel: GLM_53,
      audience: "shared",
      importance: 0.9,
    }),
    item({
      id: "h_b",
      kind: "memory",
      content: "a b c d g h",
      ownerModel: GLM_54,
      audience: "shared",
      importance: 0.5,
    }),
  ];
  /** A branch with the pair snapshotted twice and a no-merge dedupe run. */
  const entries = (pair: HarnessItem[] = sharedPair()): unknown[] => [
    stateEntry(pair),
    stateEntry(pair),
    dedupeEntry(),
  ];

  it("crossModel false emits no cross-owner not_dup pairs; absent and true are the default pool", () => {
    expect(buildCorpus(entries(), { crossModel: false }).pairs).toEqual([]);
    const on = buildCorpus(entries());
    expect(on.pairs).toHaveLength(1);
    expect(on.pairs[0]).toMatchObject({ label: "not_dup", meta: { owners: [GLM_53, GLM_54] } });
    expect(buildCorpus(entries(), { crossModel: true })).toEqual(on);
  });

  it("the switch never touches same-owner pairs", () => {
    const same = sharedPair().map((i) => ({ ...i, ownerModel: GLM_53 }));
    expect(buildCorpus(entries(same), { crossModel: false }).pairs).toHaveLength(1);
  });

  it("/harness export-corpus passes crossModel.enabled from the config", async () => {
    await resetStore({ crossModel: { enabled: false } });
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-xtools-corpus-"));
    try {
      const off = setup(entries());
      const res = await off.run(`export-corpus ${join(dir, "off")}`);
      expect(res.level).toBe("info");
      expect(readFileSync(join(dir, "off", "dedupe-pairs.jsonl"), "utf8")).toBe("");

      // Default config (ON): the cross-owner shared pair is a candidate.
      await useConfig();
      const on = setup(entries());
      await on.run(`export-corpus ${join(dir, "on")}`);
      const records = readFileSync(join(dir, "on", "dedupe-pairs.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { label: string; meta: { owners: string[] } });
      expect(records).toMatchObject([
        { label: "not_dup", meta: { kinds: ["memory"], owners: [GLM_53, GLM_54] } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
