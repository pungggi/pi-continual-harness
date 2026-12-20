// Cross-model harness items (issue #51) — the STORE half of the plan
// (docs/PLAN-cross-model.md): audience stamping, the one audited migration
// entry, the mutation audit on every applyDeltas batch, the model-facing
// boundary (harness_mutate maintaining ANOTHER model's item), and the durable
// round trip of the `audience:` sub-line.
//
// Every describe that reaches loadConfig() (the tool, onSessionStart) primes
// the config cache from a TEMP harness.json first: a test must never read the
// developer's real ~/.pi/agent/harness.json. The pure store / durable
// describes never load the config at all.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { audienceOf, isVisibleTo } from "../src/audience.js";
import { loadConfig, resetConfigCache } from "../src/config.js";
import { onSessionStart } from "../src/lifecycle.js";
import {
  applyDeltas,
  decayAndPrune,
  exportDurable,
  getState,
  getVersion,
  makePersist,
  migrateAudience,
  parseDurable,
  reconstruct,
  reconstructFromDurable,
  setActiveModelKey,
  setSessionProject,
  snapshotState,
  STATE_ENTRY,
  type PersistFn,
} from "../src/store.js";
import { registerTools } from "../src/tools.js";
import { resetTombstones } from "../src/tombstones.js";
import type {
  AppliedDelta,
  Delta,
  HarnessItem,
  HarnessState,
  MutationAudit,
} from "../src/types.js";
import { makeFakePi } from "./helpers.js";

const GLM_53 = "zai/glm-5.3";
const GLM_54 = "zai/glm-5.4";

function reset(): void {
  reconstruct([]);
  setActiveModelKey(undefined);
  setSessionProject(undefined);
  // Recreate detection is process-wide: a delete in an earlier test would
  // otherwise stamp the next same-content create with support.recreates.
  resetTombstones();
}

/** Prime the config cache from a TEMP harness.json (never the real one).
 *  Returns the temp dir; `release` it when done. */
async function primeConfig(config: Record<string, unknown> = {}): Promise<string> {
  resetConfigCache();
  const dir = mkdtempSync(join(tmpdir(), "pi-ch-xmodel-"));
  const file = join(dir, "harness.json");
  writeFileSync(file, JSON.stringify(config));
  await loadConfig(file);
  return dir;
}

function release(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  resetConfigCache();
}

/** The item a (create) delta applied — the single `applied` of a one-delta batch. */
function itemOf(applied: AppliedDelta | undefined): HarnessItem {
  if (applied?.op !== "create") throw new Error("expected one applied create");
  return applied.item;
}

/** Seed one item owned by `ownerModel` (the default audience unless given). */
function seed(
  ownerModel: string,
  over: Partial<Extract<Delta, { op: "create" }>> = {},
): HarnessItem {
  const [applied] = applyDeltas(
    [
      {
        op: "create",
        kind: "memory",
        content: `note ${ownerModel}`,
        evidence: "e",
        ownerModel,
        ...over,
      },
    ],
    vi.fn<PersistFn>(),
  );
  return itemOf(applied);
}

/** One pre-0.26 snapshot item: every field EXCEPT `audience` (it did not exist). */
function legacyItem(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: "memory",
    content: `note ${id}`,
    evidence: "e",
    importance: 0.5,
    active: true,
    ownerModel: GLM_53,
    createdAt: 1_000,
    updatedAt: 2_000,
    scope: "global",
    ...over,
  };
}

/** A legacy branch: two owners, an orphan, a project item with support
 *  counters, an inactive item, and an agent-authored item with a check. */
function legacyBranch(): unknown[] {
  return [
    {
      type: "custom",
      customType: STATE_ENTRY,
      data: {
        state: {
          items: [
            legacyItem("h_a"),
            legacyItem("h_b", { ownerModel: GLM_54, kind: "prompt" }),
            legacyItem("h_orphan", { ownerModel: "" }),
            legacyItem("h_proj", {
              scope: "project",
              project: "my-app",
              support: { citations: 2, keeps: 1, lastCitedAt: 1_500 },
            }),
            legacyItem("h_inactive", { active: false, importance: 0.9 }),
            legacyItem("h_agent", { provenance: "agent", check: "npm run typecheck" }),
          ],
        },
      },
    },
  ];
}

/** The `data` of a harness-state entry written since issue #51. */
interface EntryData {
  state: HarnessState;
  version: number;
  mutation?: MutationAudit;
}

interface MutateResult {
  content: Array<{ type: string; text: string }>;
  details: {
    applied: unknown[];
    warnings: string[];
    crossModel?: MutationAudit["ops"];
  };
  structuredContent: { applied: number; created: number; updated: number; deleted: number };
}

/** Drive the registered harness_mutate tool like pi does (toolCallId, params). */
async function runMutate(
  tools: Map<string, Record<string, unknown>>,
  deltas: unknown[],
): Promise<MutateResult> {
  const tool = tools.get("harness_mutate");
  if (!tool) throw new Error("harness_mutate is not registered");
  return (await (tool.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
    deltas,
  })) as MutateResult;
}

/** A fresh fake pi with both tools registered. */
function registeredPi(): ReturnType<typeof makeFakePi> {
  const fake = makeFakePi([]);
  registerTools(fake.pi);
  return fake;
}

/** Per-describe state: the temp config dir of the current test. */
interface ConfigSlot {
  dir: string;
  /** Swap the cached config for another temp one mid-test. */
  use: (config: Record<string, unknown>) => Promise<void>;
}

function configSlot(): ConfigSlot {
  const slot: ConfigSlot = {
    dir: "",
    use: async (config) => {
      release(slot.dir);
      slot.dir = await primeConfig(config);
    },
  };
  return slot;
}

describe("store — audience stamping (create / update / normalizeItem)", () => {
  const cfg = configSlot();
  beforeEach(async () => {
    reset();
    cfg.dir = await primeConfig();
  });
  afterEach(() => release(cfg.dir));

  it('create stamps the audience: the delta value, else opts.defaultAudience, else "model"', () => {
    const viaDelta = seed(GLM_53, { audience: "shared" });
    expect(viaDelta.audience).toBe("shared");
    // The caller's default (crossModel.defaultAudience) fills an absent delta value ...
    const [viaDefault] = applyDeltas(
      [{ op: "create", kind: "memory", content: "general", evidence: "e" }],
      vi.fn<PersistFn>(),
      undefined,
      { defaultAudience: "shared" },
    );
    expect(itemOf(viaDefault).audience).toBe("shared");
    // ... but never overrides a delta that names one.
    const [explicit] = applyDeltas(
      [{ op: "create", kind: "memory", content: "local", evidence: "e", audience: "model" }],
      vi.fn<PersistFn>(),
      undefined,
      { defaultAudience: "shared" },
    );
    expect(itemOf(explicit).audience).toBe("model");
    // No delta value and no caller default → "model": nothing crosses models
    // until it is declared general.
    expect(seed(GLM_53).audience).toBe("model");
  });

  it("update switches shared ↔ model, and an absent audience stays absent", () => {
    const item = seed(GLM_53);
    expect(item.audience).toBe("model");
    applyDeltas([{ op: "update", id: item.id, audience: "shared" }], vi.fn<PersistFn>());
    expect(getState().items[0]!.audience).toBe("shared");
    applyDeltas([{ op: "update", id: item.id, audience: "model" }], vi.fn<PersistFn>());
    expect(getState().items[0]!.audience).toBe("model");
    // An update that carries no audience keeps the current one.
    applyDeltas([{ op: "update", id: item.id, content: "edited" }], vi.fn<PersistFn>());
    expect(getState().items[0]!.audience).toBe("model");
    // ... and never invents one on a legacy item (absent stays absent).
    reconstruct(legacyBranch());
    const legacy = getState().items[0]!;
    applyDeltas([{ op: "update", id: legacy.id, content: "edited" }], vi.fn<PersistFn>());
    expect("audience" in getState().items[0]!).toBe(false);
  });

  it("normalizeItem keeps the two known values and drops anything else (same rule as provenance)", () => {
    reconstruct([
      {
        type: "custom",
        customType: STATE_ENTRY,
        data: {
          state: {
            items: [
              legacyItem("h_shared", { audience: "shared" }),
              legacyItem("h_model", { audience: "model" }),
              legacyItem("h_bogus", { audience: "bogus" }),
              legacyItem("h_null", { audience: null }),
              legacyItem("h_absent"),
            ],
          },
        },
      },
    ]);
    const items = getState().items;
    expect(items.map((i) => i.id)).toEqual([
      "h_shared",
      "h_model",
      "h_bogus",
      "h_null",
      "h_absent",
    ]);
    expect(items.map((i) => i.audience)).toEqual([
      "shared",
      "model",
      undefined,
      undefined,
      undefined,
    ]);
    // Dropped, not set to undefined: the snapshot shape stays the legacy one.
    expect(items.map((i) => "audience" in i)).toEqual([true, true, false, false, false]);
    expect(items.every((i) => audienceOf(i) === "model" || i.id === "h_shared")).toBe(true);
  });
});

describe("store — the ownership gate (strictOwnership)", () => {
  beforeEach(reset);

  it("by default any model updates and deletes any item, even with an actor known", () => {
    const a = seed(GLM_53);
    const b = seed(GLM_53);
    applyDeltas(
      [{ op: "update", id: a.id, content: "edited by another model" }],
      vi.fn<PersistFn>(),
      GLM_54,
    );
    expect(getState().items[0]!.content).toBe("edited by another model");
    expect(getState().items[0]!.ownerModel).toBe(GLM_53); // the owner is kept
    applyDeltas([{ op: "delete", id: b.id, reason: "stale" }], vi.fn<PersistFn>(), GLM_54);
    expect(getState().items.map((i) => i.id)).toEqual([a.id]);
  });

  it("strictOwnership throws the two-model message and rolls the whole batch back", () => {
    const a = seed(GLM_53);
    const content = a.content;
    const version = getVersion();
    const persist = vi.fn<PersistFn>();
    expect(() =>
      applyDeltas(
        [
          { op: "create", kind: "memory", content: "batch sibling", evidence: "e" },
          { op: "update", id: a.id, content: "hijacked" },
        ],
        persist,
        GLM_54,
        { strictOwnership: true },
      ),
    ).toThrow(`update: item ${a.id} is owned by ${GLM_53}, not the active model ${GLM_54}`);
    // Rolled back: the sibling create is gone, the item is untouched, nothing persisted.
    expect(getState().items.map((i) => [i.id, i.content])).toEqual([[a.id, content]]);
    expect(persist).not.toHaveBeenCalled();
    expect(getVersion()).toBe(version);
    expect(() =>
      applyDeltas([{ op: "delete", id: a.id, reason: "r" }], persist, GLM_54, {
        strictOwnership: true,
      }),
    ).toThrow(`delete: item ${a.id} is owned by ${GLM_53}, not the active model ${GLM_54}`);
    expect(getState().items).toHaveLength(1);
    expect(persist).not.toHaveBeenCalled();
    // The owner itself still passes the gate.
    applyDeltas([{ op: "update", id: a.id, content: "own edit" }], persist, GLM_53, {
      strictOwnership: true,
    });
    expect(getState().items[0]!.content).toBe("own edit");
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("is not enforced without an actor (owner surfaces) and names an orphan as (orphan)", () => {
    const orphan = seed("");
    const persist = vi.fn<PersistFn>();
    applyDeltas([{ op: "update", id: orphan.id, content: "owner surface" }], persist, undefined, {
      strictOwnership: true,
    });
    expect(getState().items[0]!.content).toBe("owner surface");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(() =>
      applyDeltas([{ op: "update", id: orphan.id, content: "x" }], persist, GLM_54, {
        strictOwnership: true,
      }),
    ).toThrow(`update: item ${orphan.id} is owned by (orphan), not the active model ${GLM_54}`);
  });
});

describe("store — the mutation audit handed to persist", () => {
  beforeEach(reset);

  it("an actor batch passes { actor, ops }: one op per delta with owner and audience as the batch left them", () => {
    const a = seed(GLM_53);
    const b = seed(GLM_53, { audience: "shared" });
    const persist = vi.fn<PersistFn>();
    applyDeltas(
      [
        { op: "update", id: a.id, content: "rewritten by another model" },
        { op: "delete", id: b.id, reason: "stale" },
        { op: "create", kind: "memory", content: "new", evidence: "e" },
      ],
      persist,
      GLM_54,
    );
    expect(persist).toHaveBeenCalledTimes(1);
    const [snapshot, version, audit] = persist.mock.calls[0]!;
    expect(version).toBe(getVersion());
    expect(snapshot).toBe(getState());
    // Update + delete of foreign items record BOTH owners (the deleted item's
    // owner would otherwise vanish with it); the create belongs to the actor.
    expect(audit).toEqual({
      actor: GLM_54,
      ops: [
        { op: "update", id: a.id, owner: GLM_53, audience: "model" },
        { op: "delete", id: b.id, owner: GLM_53, audience: "shared" },
        { op: "create", id: getState().items[1]!.id, owner: GLM_54, audience: "model" },
      ],
    });
  });

  it("a batch without actor has NO actor key, and still records owner + audience", () => {
    const a = seed(GLM_53);
    const persist = vi.fn<PersistFn>();
    applyDeltas([{ op: "update", id: a.id, importance: 0.7 }], persist);
    const audit = persist.mock.calls[0]![2]!;
    expect("actor" in audit).toBe(false);
    expect(audit).toEqual({ ops: [{ op: "update", id: a.id, owner: GLM_53, audience: "model" }] });
    // A create with no actor and no explicit owner is an orphan: owner "".
    applyDeltas([{ op: "create", kind: "memory", content: "x", evidence: "e" }], persist);
    expect(persist.mock.calls[1]![2]).toEqual({
      ops: [{ op: "create", id: getState().items[1]!.id, owner: "", audience: "model" }],
    });
  });

  it("a failed batch persists nothing (no audit, no entry)", () => {
    seed(GLM_53);
    const persist = vi.fn<PersistFn>();
    expect(() =>
      applyDeltas(
        [
          { op: "update", id: getState().items[0]!.id, content: "applied first" },
          { op: "delete", id: "h_missing", reason: "boom" },
        ],
        persist,
        GLM_54,
      ),
    ).toThrow("delete: no item with id h_missing");
    expect(persist).not.toHaveBeenCalled();
    expect(getState().items[0]!.content).toBe(`note ${GLM_53}`);
  });

  it("makePersist writes `mutation` only when an audit is given", () => {
    const { pi, entries } = makeFakePi([]);
    const persist = makePersist(pi);
    const state = getState();
    persist(state, 1);
    persist(state, 2, { ops: [] });
    expect(entries.map((e) => e.customType)).toEqual([STATE_ENTRY, STATE_ENTRY]);
    // Without an audit: the plain { state, version } snapshot of every
    // bookkeeping path, byte-identical to before.
    expect(entries[0]!.data).toEqual({ state, version: 1 });
    expect("mutation" in (entries[0]!.data as EntryData)).toBe(false);
    expect(entries[1]!.data).toEqual({ state, version: 2, mutation: { ops: [] } });
  });

  // Review L3 (issue #51): a persist that throws must not leave the batch
  // live without the entry that audits it.
  it("when the session cannot record the entry, nothing of the batch stays live", () => {
    const a = seed(GLM_53);
    const b = seed(GLM_53);
    const before = snapshotState();
    const version = getVersion();
    const { pi, entries } = makeFakePi([]);
    (pi as unknown as { appendEntry: () => unknown }).appendEntry = () => {
      throw new Error("EACCES: session file is read-only");
    };
    expect(() =>
      applyDeltas(
        [
          { op: "update", id: a.id, content: "rewritten" },
          { op: "delete", id: b.id, reason: "stale" },
          { op: "create", kind: "memory", content: "new", evidence: "e" },
        ],
        makePersist(pi),
        GLM_54,
      ),
    ).toThrow("EACCES: session file is read-only");
    expect(entries).toHaveLength(0);
    // No update, no delete, no create survives in memory; same version.
    expect(getState()).toEqual(before);
    expect(getVersion()).toBe(version);
  });
});

describe("store — an audience-only update keeps updatedAt (review L6)", () => {
  beforeEach(reset);

  /** One model-bound item whose updatedAt sits far in the past (1_000), so a
   *  fresh Date.now() can never collide with it. */
  function aged(): HarnessItem {
    const item = seed(GLM_53);
    item.updatedAt = 1_000; // the live object: seed returns the stored item
    return item;
  }

  it("an update that switches only the audience keeps the previous stamp, in both directions", () => {
    const item = aged();
    applyDeltas([{ op: "update", id: item.id, audience: "shared" }], vi.fn<PersistFn>());
    expect(getState().items[0]).toMatchObject({ audience: "shared", updatedAt: 1_000 });
    applyDeltas([{ op: "update", id: item.id, audience: "model" }], vi.fn<PersistFn>());
    expect(getState().items[0]).toMatchObject({ audience: "model", updatedAt: 1_000 });
  });

  it("any other change riding on the same delta still stamps now", () => {
    // Every field that makes an update an EDIT (see applyOne), one per
    // checked batch: each must still stamp a fresh updatedAt.
    const edits: Omit<Extract<Delta, { op: "update" }>, "op" | "id" | "audience">[] = [
      { content: "edited" },
      { evidence: "new evidence" },
      { importance: 0.9 },
      { active: false },
      { scope: "project", project: "app" },
      { support: { keeps: 1 } },
      { check: "npm test" },
    ];
    for (const edit of edits) {
      reset();
      const item = aged();
      applyDeltas([{ op: "update", id: item.id, audience: "shared", ...edit }], vi.fn<PersistFn>());
      expect(getState().items[0]!.audience).toBe("shared");
      expect(getState().items[0]!.updatedAt, JSON.stringify(edit)).toBeGreaterThan(1_000);
    }
    // An update without an audience is unchanged: it always stamps.
    reset();
    const item = aged();
    applyDeltas([{ op: "update", id: item.id, importance: 0.4 }], vi.fn<PersistFn>());
    expect(getState().items[0]!.updatedAt).toBeGreaterThan(1_000);
  });

  it("so sharing restarts no decay window: a stale note shared today still decays like the note it was", () => {
    const DAY = 86_400_000;
    const stale = seed(GLM_53, { content: "stale note" });
    stale.updatedAt = Date.now() - 10 * DAY;
    const fresh = seed(GLM_54, { content: "fresh note" });
    // The `/harness share --all` batch: audience-only updates, every item.
    applyDeltas(
      [stale, fresh].map((i): Delta => ({ op: "update", id: i.id, audience: "shared" })),
      vi.fn<PersistFn>(),
    );
    expect(getState().items.map((i) => i.audience)).toEqual(["shared", "shared"]);
    // decayAfterDays 7: only the ten-day-old note is old enough to decay.
    expect(decayAndPrune({ decayAfterDays: 7 }, vi.fn<PersistFn>())).toEqual({
      pruned: 0,
      decayed: 1,
    });
    expect(getState().items.map((i) => i.importance)).toEqual([0.4, 0.5]);
  });
});

describe("audience migration — one audited entry at session start (acceptance criterion 4)", () => {
  const cfg = configSlot();
  beforeEach(async () => {
    reset();
    cfg.dir = await primeConfig();
  });
  afterEach(() => release(cfg.dir));

  /** Fire the real session_start handler over a fake pi bound to `branch`. */
  async function start(branch: unknown[]): Promise<ReturnType<typeof makeFakePi>> {
    const fake = makeFakePi(branch);
    await onSessionStart(fake.pi, fake.ctx() as unknown as ExtensionContext);
    return fake;
  }

  it('stamps ONE entry (mutation.migration === "audience", a stamp op per item) and changes nothing else', async () => {
    // The pre-migration truth: what reconstruct alone makes of the branch.
    reconstruct(legacyBranch());
    const before = snapshotState().items;
    expect(before).toHaveLength(6);
    expect(before.every((i) => !("audience" in i))).toBe(true);

    const { entries, notifications } = await start(legacyBranch());

    // Exactly ONE new harness-state entry, and it is the migration.
    const persisted = entries.filter((e) => e.customType === STATE_ENTRY);
    expect(persisted).toHaveLength(1);
    const data = persisted[0]!.data as EntryData;
    expect(data.version).toBe(1);
    expect(data.state.items).toEqual(getState().items);
    expect(data.mutation?.migration).toBe("audience");
    expect(data.mutation).toEqual({
      migration: "audience",
      ops: [
        { op: "stamp", id: "h_a", owner: GLM_53, audience: "model" },
        { op: "stamp", id: "h_b", owner: GLM_54, audience: "model" },
        { op: "stamp", id: "h_orphan", owner: "", audience: "model" },
        { op: "stamp", id: "h_proj", owner: GLM_53, audience: "model" },
        { op: "stamp", id: "h_inactive", owner: GLM_53, audience: "model" },
        { op: "stamp", id: "h_agent", owner: GLM_53, audience: "model" },
      ],
    });
    // No model drove it: the audit has exactly these two keys, no `actor`.
    expect(Object.keys(data.mutation ?? {}).sort()).toEqual(["migration", "ops"]);
    // Deep compare: every item equals its pre-migration copy plus audience
    // "model" — updatedAt/createdAt/support/provenance/scope are untouched.
    expect(getState().items).toEqual(before.map((i) => ({ ...i, audience: "model" })));

    // Restored first, then migrated (two distinguishable info lines).
    expect(notifications.map((n) => [n.level, n.msg])).toEqual([
      ["info", "Continual Harness: 6 item(s) restored"],
      [
        "info",
        'Continual Harness: 6 item(s) migrated: audience stamped "model" (no behavior change).',
      ],
    ]);
  });

  it("is idempotent: a second session start on the branch that includes the entry adds nothing", async () => {
    const first = await start(legacyBranch());
    expect(first.entries).toHaveLength(1);
    const second = await start([...legacyBranch(), ...first.entries]);
    expect(second.entries).toHaveLength(0);
    expect(second.notifications.map((n) => n.msg)).toEqual([
      "Continual Harness: 6 item(s) restored",
    ]);
    // The store-level function follows the same no-op rule.
    expect(migrateAudience(vi.fn<PersistFn>())).toBe(0);
    expect(getVersion()).toBe(0); // reset by the second reconstruct, never bumped
  });

  it("an imported create carries an explicit audience, so a later session start writes NO migration entry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-xm-import-"));
    const file = join(dir, "harness-state.md");
    try {
      // A durable file of mixed vintage: one bullet without the audience line
      // (an older install wrote it), one with `audience: shared`.
      writeFileSync(
        file,
        "# Continual Harness State\n\n## Memory facts\n\n" +
          `- **[h_old]** (importance 0.50) legacy note\n  - evidence: e\n  - model: ${GLM_53}\n` +
          "- **[h_new]** (importance 0.50) shared note\n  - evidence: e\n  - audience: shared\n",
      );
      const fake = makeFakePi([]);
      const res = await reconstructFromDurable(file, {}, makePersist(fake.pi));
      expect(res.created).toBe(2);
      // A line-less bullet imports as "model", stated explicitly.
      expect(getState().items.map((i) => [i.id, i.audience])).toEqual([
        ["h_old", "model"],
        ["h_new", "shared"],
      ]);
      // The import entry is the branch a NEW session restores. Nothing is
      // left to stamp: no second migration entry, only the "restored" line.
      const next = await start(fake.entries);
      expect(next.entries).toHaveLength(0);
      expect(next.notifications.map((n) => n.msg)).toEqual([
        "Continual Harness: 2 item(s) restored",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconstructing the branch state without audience (the /tree rollback) still behaves as model-bound", async () => {
    const { entries } = await start(legacyBranch());
    const migrated = (entries[0]!.data as EntryData).state.items;
    expect(migrated.every((i) => i.audience === "model")).toBe(true);
    // /tree to before the migration entry: the snapshot has no audience field.
    reconstruct(legacyBranch());
    const restored = getState().items;
    expect(restored).toHaveLength(6);
    expect(restored.every((i) => !("audience" in i))).toBe(true);
    expect(restored.every((i) => audienceOf(i) === "model")).toBe(true);
    // Identical visibility to the migrated state for every model (and none).
    for (const key of [GLM_53, GLM_54, "cheapestinference/deepseek-v4.1-flash", undefined]) {
      const visible = (items: HarnessItem[]) =>
        items.filter((i) => isVisibleTo(i, key)).map((i) => i.id);
      expect(visible(restored)).toEqual(visible(migrated));
    }
    const byId = new Map(restored.map((i) => [i.id, i]));
    expect(isVisibleTo(byId.get("h_a")!, GLM_53)).toBe(true);
    expect(isVisibleTo(byId.get("h_a")!, GLM_54)).toBe(false);
    expect(isVisibleTo(byId.get("h_b")!, GLM_54)).toBe(true);
    expect(isVisibleTo(byId.get("h_b")!, GLM_53)).toBe(false);
    expect(isVisibleTo(byId.get("h_orphan")!, GLM_53)).toBe(false);
  });

  it("with crossModel.enabled false the migration is skipped: no entry, no audience field", async () => {
    await cfg.use({ crossModel: { enabled: false } });
    const { entries, notifications } = await start(legacyBranch());
    expect(entries).toHaveLength(0);
    expect(getState().items).toHaveLength(6);
    expect(getState().items.every((i) => !("audience" in i))).toBe(true);
    expect(notifications.map((n) => n.msg)).toEqual(["Continual Harness: 6 item(s) restored"]);
  });

  it("soft-fails: an unpersistable stamp warns instead of breaking session start", async () => {
    const fake = makeFakePi(legacyBranch());
    // The session cannot record entries (e.g. a read-only session file).
    (fake.pi as unknown as { appendEntry: () => unknown }).appendEntry = () => {
      throw new Error("EACCES: session file is read-only");
    };
    await expect(
      onSessionStart(fake.pi, fake.ctx() as unknown as ExtensionContext),
    ).resolves.toBeUndefined();
    expect(fake.entries).toHaveLength(0);
    expect(fake.notifications.map((n) => [n.level, n.msg])).toEqual([
      ["info", "Continual Harness: 6 item(s) restored"],
      [
        "warning",
        "Continual Harness: audience migration could not be persisted: EACCES: session file is read-only. " +
          "Items behave as before; it is retried on the next session start.",
      ],
    ]);
    // In memory the items are stamped and still read as model-bound.
    expect(getState().items).toHaveLength(6);
    expect(getState().items.every((i) => audienceOf(i) === "model")).toBe(true);
  });

  it("migrateAudience stamps absent AND invalid values, persists once, and leaves everything else", () => {
    reconstruct([
      {
        type: "custom",
        customType: STATE_ENTRY,
        data: {
          state: {
            items: [
              legacyItem("h_absent"),
              // normalizeItem would drop an invalid value on reconstruct, so the
              // invalid case is written back through a loose handle below to
              // exercise that branch of the function.
              legacyItem("h_invalid"),
              legacyItem("h_shared", { audience: "shared" }),
              legacyItem("h_model", { audience: "model" }),
            ],
          },
        },
      },
    ]);
    (getState().items[1] as unknown as { audience: string }).audience = "bogus";
    const persist = vi.fn<PersistFn>();
    expect(migrateAudience(persist)).toBe(2);
    expect(getState().items.map((i) => i.audience)).toEqual(["model", "model", "shared", "model"]);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0]![1]).toBe(getVersion());
    expect(persist.mock.calls[0]![2]).toEqual({
      migration: "audience",
      ops: [
        { op: "stamp", id: "h_absent", owner: GLM_53, audience: "model" },
        { op: "stamp", id: "h_invalid", owner: GLM_53, audience: "model" },
      ],
    });
  });
});

describe("harness_mutate boundary — maintaining another model's item", () => {
  const cfg = configSlot();
  beforeEach(async () => {
    reset();
    cfg.dir = await primeConfig();
  });
  afterEach(() => release(cfg.dir));

  it("from zai/glm-5.4: update, deactivate and delete a zai/glm-5.3 item — applied, owner kept, audited, named in the result", async () => {
    const a = seed(GLM_53);
    const b = seed(GLM_53);
    const c = seed(GLM_53);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    const res = await runMutate(fake.tools, [
      { op: "update", id: a.id, content: "rewritten by glm-5.4" },
      { op: "update", id: b.id, active: false },
      { op: "delete", id: c.id, reason: "stale" },
    ]);
    expect(res.content[0]!.text).toBe(
      `Applied 3 delta(s): 0 created, 2 updated, 1 deleted.\n` +
        `Cross-model: updated ${a.id} (owner ${GLM_53}), ${b.id} (owner ${GLM_53}); deleted ${c.id} (owner ${GLM_53}).`,
    );
    expect(res.structuredContent).toEqual({ applied: 3, created: 0, updated: 2, deleted: 1 });
    expect(res.details.applied).toHaveLength(3);
    expect(res.details.warnings).toEqual([]);

    const byId = new Map(getState().items.map((i) => [i.id, i]));
    // The owner never changes; a content rewrite from the agent surface demotes
    // trust to "agent"; a pure deactivate rewrites no content and keeps trust.
    expect(byId.get(a.id)).toMatchObject({
      ownerModel: GLM_53,
      content: "rewritten by glm-5.4",
      provenance: "agent",
      audience: "model",
    });
    expect(byId.get(b.id)).toMatchObject({ ownerModel: GLM_53, active: false });
    expect("provenance" in byId.get(b.id)!).toBe(false);
    expect(byId.has(c.id)).toBe(false);

    // ONE persisted entry records the actor and both owners.
    expect(fake.entries).toHaveLength(1);
    const data = fake.entries[0]!.data as EntryData;
    expect(data.mutation).toEqual({
      actor: GLM_54,
      ops: [
        { op: "update", id: a.id, owner: GLM_53, audience: "model" },
        { op: "update", id: b.id, owner: GLM_53, audience: "model" },
        { op: "delete", id: c.id, owner: GLM_53, audience: "model" },
      ],
    });
    expect(data.state.items.map((i) => i.id)).toEqual([a.id, b.id]);
    // details.crossModel carries the same foreign ops for programmatic callers.
    expect(res.details.crossModel).toEqual(data.mutation?.ops);
  });

  it("a batch with a bad id after a cross-model update rolls everything back", async () => {
    const a = seed(GLM_53);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    await expect(
      runMutate(fake.tools, [
        { op: "update", id: a.id, content: "hijacked" },
        { op: "update", id: "h_nope", content: "boom" },
      ]),
    ).rejects.toThrow("update: no item with id h_nope");
    expect(getState().items.map((i) => [i.id, i.content, i.ownerModel])).toEqual([
      [a.id, a.content, GLM_53],
    ]);
    expect(fake.entries).toHaveLength(0);
  });

  it("with crossModel.enabled false the same update and delete are rejected with the exact two-model message", async () => {
    await cfg.use({ crossModel: { enabled: false } });
    const a = seed(GLM_53);
    const b = seed(GLM_53);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    await expect(
      runMutate(fake.tools, [{ op: "update", id: a.id, content: "hijacked" }]),
    ).rejects.toThrow(`update: item ${a.id} is owned by ${GLM_53}, not the active model ${GLM_54}`);
    await expect(
      runMutate(fake.tools, [{ op: "delete", id: b.id, reason: "stale" }]),
    ).rejects.toThrow(`delete: item ${b.id} is owned by ${GLM_53}, not the active model ${GLM_54}`);
    // Nothing applied: both items untouched, no entry.
    expect(getState().items.map((i) => [i.id, i.content])).toEqual([
      [a.id, a.content],
      [b.id, b.content],
    ]);
    expect(fake.entries).toHaveLength(0);
  });

  it('a temp config with defaultAudience "shared" makes an audience-less create shared', async () => {
    await cfg.use({ crossModel: { defaultAudience: "shared" } });
    const fake = registeredPi();
    await runMutate(fake.tools, [
      { op: "create", kind: "memory", content: "general lesson", evidence: "e" },
      { op: "create", kind: "memory", content: "local one", evidence: "e", audience: "model" },
    ]);
    expect(getState().items.map((i) => [i.content, i.audience])).toEqual([
      ["general lesson", "shared"],
      ["local one", "model"],
    ]);
  });

  it('a create or update with audience "bogus" is rejected by validateDeltas — nothing applied', async () => {
    const a = seed(GLM_53);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    for (const delta of [
      { op: "create", kind: "memory", content: "x", evidence: "e", audience: "bogus" },
      { op: "update", id: a.id, audience: "bogus" },
    ]) {
      const res = await runMutate(fake.tools, [delta]);
      expect(res.content[0]!.text).toBe(
        "Rejected: delta 1: audience must be shared|model. Nothing was applied.",
      );
      expect(res.details).toEqual({
        rejected: true,
        error: "delta 1: audience must be shared|model",
      });
      expect(res.structuredContent).toEqual({ applied: 0, created: 0, updated: 0, deleted: 0 });
    }
    expect(getState().items.map((i) => i.id)).toEqual([a.id]);
    expect(a.audience).toBe("model");
    expect(fake.entries).toHaveLength(0);
  });

  it('with the feature disabled a create\'s audience "shared" is ignored (the item stays model-bound)', async () => {
    await cfg.use({ crossModel: { enabled: false } });
    const fake = registeredPi();
    await runMutate(fake.tools, [
      { op: "create", kind: "memory", content: "x", evidence: "e", audience: "shared" },
    ]);
    const item = getState().items[0]!;
    expect(item.audience).toBe("model");
    expect(isVisibleTo(item, GLM_54)).toBe(false); // not injected under another model
    // Nor can an update switch it while the feature is off.
    await runMutate(fake.tools, [{ op: "update", id: item.id, audience: "shared" }]);
    expect(getState().items[0]!.audience).toBe("model");
  });

  // Review M2 (issue #51): the kill switch used to drop `audience` without a
  // word. Nothing is rejected, but the result says what was ignored.
  it("with the feature disabled an audience the model DID send is reported in a non-blocking warning; nothing is shared", async () => {
    const WARNING =
      "crossModel is disabled (crossModel.enabled: false in harness.json): audience was ignored on 2 delta(s); nothing was shared.";
    await cfg.use({ crossModel: { enabled: false } });
    const mine = seed(GLM_54);
    const stale = seed(GLM_54);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    const res = await runMutate(fake.tools, [
      { op: "create", kind: "memory", content: "x", evidence: "e", audience: "shared" },
      { op: "update", id: mine.id, audience: "shared" },
      // A delete carries no audience: it is not counted.
      { op: "delete", id: stale.id, reason: "stale" },
    ]);
    expect(res.content[0]!.text).toBe(
      `Applied 3 delta(s): 1 created, 1 updated, 1 deleted.\nWarning (1):\n- ${WARNING}`,
    );
    expect(res.details.warnings).toEqual([WARNING]);
    expect(res.structuredContent).toEqual({ applied: 3, created: 1, updated: 1, deleted: 1 });
    // Nothing was rejected, and nothing is shared: the two live items are
    // model-bound and invisible to every other model.
    expect(getState().items.map((i) => [i.id, i.audience])).toEqual([
      [mine.id, "model"],
      [getState().items[1]!.id, "model"],
    ]);
    expect(getState().items.every((i) => !isVisibleTo(i, GLM_53))).toBe(true);
    expect(fake.entries).toHaveLength(1);
  });

  it("the warning appears only when the feature is disabled AND an audience was sent", async () => {
    const mine = seed(GLM_54);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    // Enabled + audience sent: honored, nothing to warn about.
    const on = await runMutate(fake.tools, [{ op: "update", id: mine.id, audience: "shared" }]);
    expect(on.content[0]!.text).not.toContain("Warning");
    expect(on.details.warnings).toEqual([]);
    expect(getState().items[0]!.audience).toBe("shared");
    // Disabled + no audience sent: nothing was ignored, nothing to report.
    await cfg.use({ crossModel: { enabled: false } });
    const off = await runMutate(fake.tools, [{ op: "update", id: mine.id, content: "edited" }]);
    expect(off.content[0]!.text).toBe("Applied 1 delta(s): 0 created, 1 updated, 0 deleted.");
    expect(off.details.warnings).toEqual([]);
  });

  it("rides along with the evidence-grounding warning under one `Warning (N):` block, the batch-level one first", async () => {
    await cfg.use({ crossModel: { enabled: false } });
    const fake = registeredPi();
    const res = await runMutate(fake.tools, [
      {
        op: "create",
        kind: "memory",
        content: "x",
        evidence: "worked perfectly",
        audience: "shared",
      },
    ]);
    expect(res.content[0]!.text).toBe(
      "Applied 1 delta(s): 1 created, 0 updated, 0 deleted.\nWarning (2):\n" +
        "- crossModel is disabled (crossModel.enabled: false in harness.json): audience was ignored on 1 delta(s); nothing was shared.\n" +
        "- delta 1: evidence reads as self-reported success with no trajectory artifact " +
        "(no quote, path, command, or code span) — ground it in what actually " +
        "happened: a verbatim line, a command, an error, or a file",
    );
    expect(res.details.warnings).toHaveLength(2);
  });

  it("switches a foreign item's audience through update, and keeps naming its owner", async () => {
    const a = seed(GLM_53);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    const res = await runMutate(fake.tools, [{ op: "update", id: a.id, audience: "shared" }]);
    expect(getState().items[0]!.audience).toBe("shared");
    expect(res.content[0]!.text).toBe(
      `Applied 1 delta(s): 0 created, 1 updated, 0 deleted.\nCross-model: updated ${a.id} (owner ${GLM_53}).`,
    );
    const shared = fake.entries[0]!.data as EntryData;
    expect(shared.mutation?.ops).toEqual([
      { op: "update", id: a.id, owner: GLM_53, audience: "shared" },
    ]);
  });

  it("names no owner when the actor stayed on its own items, or when no model is known", async () => {
    const own = seed(GLM_54);
    const foreign = seed(GLM_53);
    const other = seed(GLM_53);
    setActiveModelKey(GLM_54);
    const fake = registeredPi();
    // Own item: plain result, no cross-model line, empty details.crossModel.
    const ownRes = await runMutate(fake.tools, [{ op: "update", id: own.id, content: "own edit" }]);
    expect(ownRes.content[0]!.text).toBe("Applied 1 delta(s): 0 created, 1 updated, 0 deleted.");
    expect(ownRes.details.crossModel).toBeUndefined();
    expect((fake.entries[0]!.data as EntryData).mutation).toEqual({
      actor: GLM_54,
      ops: [{ op: "update", id: own.id, owner: GLM_54, audience: "model" }],
    });
    // No model known: unscoped as before — no actor on the entry, no line.
    setActiveModelKey(undefined);
    const unknownRes = await runMutate(fake.tools, [
      { op: "update", id: foreign.id, content: "no actor" },
      { op: "delete", id: other.id, reason: "stale" },
    ]);
    expect(unknownRes.content[0]!.text).toBe(
      "Applied 2 delta(s): 0 created, 1 updated, 1 deleted.",
    );
    expect(unknownRes.content[0]!.text).not.toContain("Cross-model");
    expect(unknownRes.details.crossModel).toBeUndefined();
    const data = fake.entries[1]!.data as EntryData;
    expect("actor" in (data.mutation ?? {})).toBe(false);
    expect(data.mutation?.ops).toEqual([
      { op: "update", id: foreign.id, owner: GLM_53, audience: "model" },
      { op: "delete", id: other.id, owner: GLM_53, audience: "model" },
    ]);
  });
});

describe("durable round trip — the audience sub-line", () => {
  beforeEach(reset);

  /** A temp durable file path + its cleanup. */
  function durableFile(): { file: string; done: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-xm-durable-"));
    return {
      file: join(dir, "harness-state.md"),
      done: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  /** A hand-written durable file: one memory bullet per entry, followed by
   *  the sub-lines `extra` names. */
  function durableDoc(items: Array<{ id: string; content: string; extra?: string }>): string {
    const bullets = items
      .map(
        (i) => `- **[${i.id}]** (importance 0.50) ${i.content}\n  - evidence: e\n${i.extra ?? ""}`,
      )
      .join("\n");
    return `# Continual Harness State\n\n## Memory facts\n\n${bullets}\n`;
  }

  it("exports `audience: shared` right after the model line and imports it back", async () => {
    const shared = seed(GLM_53, { audience: "shared" });
    const local = seed(GLM_54);
    const { file, done } = durableFile();
    try {
      await exportDurable(file);
      const body = readFileSync(file, "utf8");
      // Right after the model line of the shared item, and nowhere else.
      expect(body).toContain(`  - model: ${GLM_53}\n  - audience: shared\n`);
      expect(body).toMatch(new RegExp(`  - model: ${GLM_54}\\n(?!  - audience)`));
      expect(body.match(/audience: shared/g)).toHaveLength(1);
      const parsed = parseDurable(body);
      expect(parsed.find((p) => p.id === shared.id)?.audience).toBe("shared");
      expect("audience" in parsed.find((p) => p.id === local.id)!).toBe(false);
      // Both items vanish (deleted in another session) → the file restores
      // the audience with the item.
      applyDeltas(
        [
          { op: "delete", id: shared.id, reason: "gone" },
          { op: "delete", id: local.id, reason: "gone" },
        ],
        vi.fn<PersistFn>(),
      );
      expect(getState().items).toHaveLength(0);
      const res = await reconstructFromDurable(file, {}, vi.fn<PersistFn>());
      expect(res.created).toBe(2);
      const restored = getState().items;
      expect(restored.find((i) => i.id === shared.id)?.audience).toBe("shared");
      // A create from a line-less bullet is stamped "model" EXPLICITLY (never
      // left un-migrated, so the next session start writes no migration entry
      // for it).
      expect(restored.find((i) => i.id === local.id)?.audience).toBe("model");
      // Idempotent: re-importing the unchanged file persists nothing.
      const persist = vi.fn<PersistFn>();
      await reconstructFromDurable(file, {}, persist);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      done();
    }
  });

  it("a store without shared items exports byte-identically to the previous format (no audience lines)", async () => {
    const item = seed("anthropic/sonnet");
    // An explicit "model" stamp (every create since 0.26) adds NO line.
    expect(item.audience).toBe("model");
    const { file, done } = durableFile();
    try {
      await exportDurable(file);
      expect(readFileSync(file, "utf8")).toBe(
        `# Continual Harness State\n\n## Memory facts\n\n` +
          `- **[${item.id}]** (importance 0.50) note anthropic/sonnet\n` +
          `  - evidence: e\n  - model: anthropic/sonnet\n`,
      );
    } finally {
      done();
    }
  });

  it("a file WITHOUT the line keeps the live audience: a shared item stays shared, a repeated import persists nothing", async () => {
    const shared = seed(GLM_53, { audience: "shared" });
    const { file, done } = durableFile();
    try {
      // No audience line at all: what an older install or pi-reflect writes.
      writeFileSync(
        file,
        durableDoc([{ id: shared.id, content: shared.content, extra: `  - model: ${GLM_53}\n` }]),
      );
      // The live item already matches the file: a no-op, and still shared.
      const persist = vi.fn<PersistFn>();
      const res = await reconstructFromDurable(file, {}, persist);
      expect(res.updated).toBe(0);
      expect(getState().items[0]!.audience).toBe("shared");
      expect(persist).not.toHaveBeenCalled();
      // A repeated import of that file persists nothing either.
      const again = vi.fn<PersistFn>();
      await reconstructFromDurable(file, {}, again);
      expect(again).not.toHaveBeenCalled();
      expect(getState().items[0]!.audience).toBe("shared");

      // Even through a REAL update the audience is not touched: the file
      // rewrites the content and says nothing about the audience.
      writeFileSync(
        file,
        durableDoc([
          { id: shared.id, content: "rewritten offline", extra: `  - model: ${GLM_53}\n` },
        ]),
      );
      const res2 = await reconstructFromDurable(file, {}, persist);
      expect(res2.updated).toBe(1);
      expect(getState().items[0]).toMatchObject({
        content: "rewritten offline",
        audience: "shared",
      });
      expect(persist).toHaveBeenCalledTimes(1);
    } finally {
      done();
    }
  });

  it("regression (review M1): a stale durable file never reverts a share", async () => {
    // autoImport is on and the durable file is current: two model-bound items.
    const a = seed(GLM_53);
    const b = seed(GLM_54);
    const { file, done } = durableFile();
    try {
      await exportDurable(file);
      // `/harness share --all` in the session ...
      applyDeltas(
        [a, b].map((i): Delta => ({ op: "update", id: i.id, audience: "shared" })),
        vi.fn<PersistFn>(),
      );
      // ... but the session ends before its turn_end export. The next
      // session_start sync reads the file as it was: no audience lines.
      // Before the fix that import silently reverted every share.
      const persist = vi.fn<PersistFn>();
      const res = await reconstructFromDurable(file, {}, persist);
      expect(res.updated).toBe(0);
      expect(getState().items.map((i) => i.audience)).toEqual(["shared", "shared"]);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      done();
    }
  });

  it("an explicit `audience: model` line un-shares (the only way a file does), and `audience: shared` shares", async () => {
    const shared = seed(GLM_53, { audience: "shared" });
    const local = seed(GLM_54);
    const { file, done } = durableFile();
    try {
      writeFileSync(
        file,
        durableDoc([
          {
            id: shared.id,
            content: shared.content,
            extra: `  - model: ${GLM_53}\n  - audience: model\n`,
          },
          {
            id: local.id,
            content: local.content,
            extra: `  - model: ${GLM_54}\n  - audience: shared\n`,
          },
        ]),
      );
      const persist = vi.fn<PersistFn>();
      const res = await reconstructFromDurable(file, {}, persist);
      expect(res.updated).toBe(2);
      // Written explicitly, never deleted: both items keep the post-migration
      // shape whatever their audience.
      expect(getState().items.map((i) => i.audience)).toEqual(["model", "shared"]);
      expect(persist).toHaveBeenCalledTimes(1);
      // Idempotent afterwards: the live items match the file.
      const again = vi.fn<PersistFn>();
      await reconstructFromDurable(file, {}, again);
      expect(again).not.toHaveBeenCalled();
    } finally {
      done();
    }
  });

  it("a corrupt value is ignored (no line); the match is case-insensitive like the other sub-lines", async () => {
    const local = seed(GLM_54);
    const shared = seed(GLM_53, { audience: "shared" });
    const { file, done } = durableFile();
    const body = durableDoc([
      { id: "h_x", content: "bogus", extra: "  - audience: bogus\n" },
      { id: "h_y", content: "empty", extra: "  - audience:\n" },
      { id: "h_z", content: "upper", extra: "  - Audience: SHARED\n" },
      { id: "h_m", content: "explicit", extra: "  - audience: model\n" },
    ]);
    try {
      const byId = new Map(parseDurable(body).map((p) => [p.id, p]));
      expect(byId.get("h_x")?.audience).toBeUndefined();
      expect(byId.get("h_y")?.audience).toBeUndefined();
      expect(byId.get("h_z")?.audience).toBe("shared");
      expect(byId.get("h_m")?.audience).toBe("model");
      // Importing a corrupt value changes NO audience: it parses as no line,
      // so the live audience stands (a model item stays model, a shared one
      // shared) and it does not even count as a change.
      writeFileSync(
        file,
        durableDoc([
          {
            id: local.id,
            content: local.content,
            extra: `  - model: ${GLM_54}\n  - audience: bogus\n`,
          },
          {
            id: shared.id,
            content: shared.content,
            extra: `  - model: ${GLM_53}\n  - audience: everyone\n`,
          },
        ]),
      );
      const persist = vi.fn<PersistFn>();
      const res = await reconstructFromDurable(file, {}, persist);
      expect(res.updated).toBe(0);
      expect(getState().items.map((i) => i.audience)).toEqual(["model", "shared"]);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      done();
    }
  });
});
