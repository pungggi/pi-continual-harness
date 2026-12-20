// Model groups (issue #51, Option B; docs/PLAN-cross-model.md §11, decision 5)
// — the surfaces that work per EFFECTIVE key, so a group holds each lesson
// once and never adopts what it already injects:
//
//  - /harness adopt: a source inside the adopter's group is refused (the
//    group named); "already owned" means owned by ANY member; the prompt says
//    so. Outside a group every line reads as before.
//  - /harness share: the prompt defines `model` by the group while groups are
//    configured, and is byte-identical without them.
//  - the dedupe proposer: `model` items pool per effective key (planner,
//    proposer with and without a classifier, and `/refine --proposer dedupe`
//    end to end); the calibration corpus uses the same pool.
//  - the lessons digest (pure and through /refine) and the outcome loop follow
//    the injection rule, i.e. the group.
//
// Safety: every describe that reaches loadConfig() primes the config cache with
// a TEMP harness.json first (useConfig) — never the developer's real
// ~/.pi/agent/harness.json. The pure builders are handed their options.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import continualHarness, {
  buildLessonsDigest,
  type ClassifyFn,
  DEFAULT_DEDUPE,
  type ModelGroups,
  normalizeModelGroups,
  planDedupe,
  selectForInjection,
} from "../src/index.js";
import { DEFAULT_CONFIG, type HarnessConfig, loadConfig, resetConfigCache } from "../src/config.js";
import { buildCorpus } from "../src/corpus.js";
import { renderHarnessBlock } from "../src/inject.js";
import {
  ADOPT_BATCH_CAP,
  buildAdoptPrompt,
  buildSharePrompt,
  harnessCompletions,
} from "../src/harness.js";
import { buildStatusReport } from "../src/status.js";
import { dedupeProposer, registerProposer, type ProposeInput } from "../src/proposer.js";
import { runRefine } from "../src/refine.js";
import {
  promptKeysOfTurn,
  registerOutcome,
  resetOutcome,
  type RoutedEntry,
} from "../src/outcome.js";
import {
  applyDeltas,
  getState,
  reconstruct,
  setActiveModelKey,
  snapshotState,
  STATE_ENTRY,
} from "../src/store.js";
import type { Delta, HarnessItem, HarnessState } from "../src/types.js";
import { makeFakePi, primeDefaultConfig } from "./helpers.js";

const GLM_53 = "zai/glm-5.3";
const GLM_53F = "zai/glm-5.3-flash";
const GLM_54 = "zai/glm-5.4";
const DS = "cheapestinference/deepseek-v4.1-flash";
const GLM_MEMBERS = [GLM_53, GLM_53F, GLM_54] as const;
/** One lesson, as the issue's observed store held it: a copy per model. */
const LESSON = "run npm run check before every push";

function resolve(raw: unknown): ModelGroups {
  const groups = normalizeModelGroups(raw);
  if (!groups) throw new Error("fixture: the groups did not resolve");
  return groups;
}
const GLM = resolve({ glm: [...GLM_MEMBERS] });
const glmConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  crossModel: { modelGroups: { glm: [...GLM_MEMBERS] } },
  ...over,
});
const glm = { ...DEFAULT_DEDUPE, modelGroups: GLM };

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
const dedupeEntry = (appliedDeltas: unknown[] = []) => ({
  type: "custom",
  customType: "harness-refinement",
  data: { proposer: "dedupe", applied: appliedDeltas.length, appliedDeltas, source: "manual" },
});

type CreateDelta = Extract<Delta, { op: "create" }>;

/** Create one memory item owned by `ownerModel` and return it. */
function seed(ownerModel: string, content: string, over: Partial<CreateDelta> = {}): HarnessItem {
  const [applied] = applyDeltas(
    [{ op: "create", kind: "memory", content, evidence: `ev: ${content}`, ownerModel, ...over }],
    () => {},
  );
  if (applied?.op !== "create") throw new Error("fixture: create failed");
  return applied.item;
}

/** Two model-bound copies of ONE lesson inside the glm group: glm-5.3's
 *  (importance 0.9, the keeper) and glm-5.4's (0.5), with distinct evidence. */
function seedGroupedCopies(): { keeper: HarnessItem; dup: HarnessItem } {
  const keeper = seed(GLM_53, LESSON, { importance: 0.9 });
  const dup = seed(GLM_54, LESSON, { importance: 0.5, evidence: "ev: second run" });
  return { keeper, dup };
}

/** The item ids a rendered block carries ("- [h_x] …" bullets). */
function renderedIds(block: string): string[] {
  return [...block.matchAll(/^- \[(h_[a-z0-9_]+)\]/gm)].map((m) => m[1]!);
}

function modelCtx(key: string): { provider: string; id: string } {
  const [provider, id] = key.split("/");
  return { provider: provider!, id: id! };
}

const cfg = (over: Partial<HarnessConfig> = {}): HarnessConfig => ({ ...DEFAULT_CONFIG, ...over });

// ---- config + command fixtures (mirrors cross-model-tools.test.ts) ----------

let cfgDir: string | undefined;

async function useConfig(config: Record<string, unknown> = {}): Promise<void> {
  releaseConfig();
  if (Object.keys(config).length === 0) {
    await primeDefaultConfig();
    return;
  }
  cfgDir = mkdtempSync(join(tmpdir(), "pi-ch-groups-ad-"));
  writeFileSync(join(cfgDir, "harness.json"), JSON.stringify(config));
  await loadConfig(join(cfgDir, "harness.json"));
}

function releaseConfig(): void {
  if (cfgDir) rmSync(cfgDir, { recursive: true, force: true });
  cfgDir = undefined;
  resetConfigCache();
}

async function resetStore(config: Record<string, unknown> = {}): Promise<void> {
  reconstruct([]);
  setActiveModelKey(undefined);
  await useConfig(config);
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

afterEach(() => {
  releaseConfig();
  reconstruct([]);
  setActiveModelKey(undefined);
});

// ---- /harness adopt ----------------------------------------------------------

describe("/harness adopt — per effective key (issue #51, part 2)", () => {
  const REFUSED = `${GLM_53} and the active model ${GLM_54} share model group "glm" — every model-bound item of ${GLM_53} is already injected here. Adopt from a model outside the group (see /harness status).`;

  beforeEach(async () => {
    // The adopter is zai/glm-5.4, a member of the glm group.
    await resetStore(glmConfig());
    seed(GLM_53, "a glm-5.3 lesson");
  });

  it("a source INSIDE the adopter's group is refused, the group named; nothing is sent or written", async () => {
    const f = setup([], GLM_54);
    const res = await f.run(`adopt --from ${GLM_53}`);
    expect(res).toEqual({ msg: REFUSED, level: "warning" });
    expect(f.sentMessages).toEqual([]);
    expect(f.entries).toEqual([]);
  });

  it("--all is refused the same way (the guard comes before the mode)", async () => {
    const f = setup([], GLM_54);
    expect((await f.run(`adopt --from ${GLM_53} --all`)).msg).toBe(REFUSED);
    expect(f.sentMessages).toEqual([]);
  });

  it("the self-adopt guard still wins for the active model's own key (\"already the active model's harness\")", async () => {
    const res = await setup([], GLM_54).run(`adopt --from ${GLM_54}`);
    expect(res.msg).toContain("is already the active model's harness");
    expect(res.msg).not.toContain("model group");
  });

  it("from OUTSIDE the group: a VERBATIM copy a sibling holds is filtered — the group cannot receive the same text twice", async () => {
    // Deepseek holds two lessons; glm-5.3 (a sibling of the adopter) already
    // holds the first.
    seed(GLM_53, "shared wording of a lesson");
    seed(DS, "shared wording of a lesson");
    const fresh = seed(DS, "a deepseek-only lesson");
    const f = setup([], GLM_54);
    const res = await f.run(`adopt --from ${DS}`);
    expect(res.level).toBe("info");
    expect(res.msg).toBe(
      `Steering agent to review for adoption 1 item(s) from ${DS} (1 already held by group "glm").`,
    );
    expect(f.sentMessages).toHaveLength(1);
    expect(f.sendOptions[0]).toEqual({ deliverAs: "followUp" });
    const prompt = f.sentMessages[0]!;
    expect(prompt).toContain(`1 item(s) up for adoption from ${DS}`);
    expect(prompt).toContain(fresh.content);
    expect(prompt).not.toContain("shared wording of a lesson");
    // The prompt tells the agent whose items count as "already here", and
    // asks for what an exact filter cannot see: the same lesson in other
    // words (review finding 1).
    expect(prompt).toContain(
      `- Your harness is the model group "glm" (${GLM_53}, ${GLM_53F}, ${GLM_54}): an item ANY of these models owns is already injected here.`,
    );
    expect(prompt).toContain(
      "Verbatim copies were filtered out of the list below; still SKIP an item whose LESSON one of these models already holds in other words",
    );
    expect(prompt).toContain("harness_list shows this whole harness");
    expect(prompt).toContain("other overlaps clean up later with `/refine --proposer dedupe`");
    expect(prompt).not.toContain("Skip an item whose content you already own");
    // Nothing was mutated: adopt steers, the agent copies.
    expect(f.entries).toEqual([]);
  });

  it("a REWORDED copy of a sibling's lesson passes the exact filter and IS offered: the prompt's ask and the dedupe are the guard", async () => {
    // The limit of decision 5, pinned so it is never claimed away: the
    // store-level filter compares content, not meaning.
    seed(GLM_53, "always run npm run check before a push");
    const reworded = seed(DS, "run npm run check before pushing");
    const f = setup([], GLM_54);
    const res = await f.run(`adopt --from ${DS}`);
    expect(res.msg).toBe(`Steering agent to review for adoption 1 item(s) from ${DS}.`);
    expect(f.sentMessages[0]).toContain(`[${reworded.id}]`);
    expect(f.sentMessages[0]).toContain(
      "still SKIP an item whose LESSON one of these models already holds in other words",
    );
  });

  it("--all under a group summarizes against the group, not the active model alone", async () => {
    seed(DS, "a deepseek lesson");
    const f = setup([], GLM_54);
    await f.run(`adopt --from ${DS} --all`);
    expect(f.sentMessages[0]).toContain(
      "- Summarize at the end: adopted N item(s), skipped any your group already held.",
    );
    expect(f.sentMessages[0]).not.toContain("skipped any you already owned");
    // …and reads exactly as before for an adopter in no group.
    const bare = setup([], DS);
    seed(GLM_53, "a glm lesson");
    await bare.run(`adopt --from ${GLM_53} --all`);
    expect(bare.sentMessages[0]).toContain(
      "- Summarize at the end: adopted N item(s), skipped any you already owned.",
    );
    expect(bare.sentMessages[0]).not.toContain("your group");
  });

  it("content the adopter ITSELF owns is skipped through the same group-wide rule", async () => {
    const own = seed(GLM_54, "mine already");
    seed(DS, "mine already");
    seed(DS, "new here");
    const f = setup([], GLM_54);
    await f.run(`adopt --from ${DS}`);
    expect(f.sentMessages[0]).toContain("new here");
    expect(f.sentMessages[0]).not.toContain(`[${own.id}]`);
    expect(f.notifications.at(-1)!.msg).toContain('(1 already held by group "glm")');
  });

  it("an empty pool names the group-wide reason", async () => {
    seed(DS, "a glm-5.3 lesson"); // …which the sibling glm-5.3 already holds
    const res = await setup([], GLM_54).run(`adopt --from ${DS}`);
    expect(res).toEqual({
      msg: `Nothing to adopt from ${DS}: of 1 active item(s), 1 already held by group "glm" (identical content).`,
      level: "warning",
    });
  });

  it("the skip runs BEFORE the batch cap, so a >cap source still yields new items", async () => {
    for (let n = 0; n < ADOPT_BATCH_CAP + 3; n++)
      seed(DS, `deepseek lesson ${n}`, { importance: 0.9 });
    const held = seed(DS, "held by the sibling", { importance: 1 }); // highest-ranked, but held
    seed(GLM_53, "held by the sibling");
    const f = setup([], GLM_54);
    await f.run(`adopt --from ${DS} --all`);
    const prompt = f.sentMessages[0]!;
    expect(prompt).toContain(`${ADOPT_BATCH_CAP} item(s) up for adoption`);
    expect(prompt).not.toContain(`[${held.id}]`);
    expect(prompt).toContain(`deepseek lesson ${ADOPT_BATCH_CAP - 1}`);
  });

  it("an UNGROUPED adopter reads exactly as before: `already owned`, the plain skip line, no group in the prompt", async () => {
    const own = seed(DS, "shared wording of a lesson");
    seed(GLM_53, "shared wording of a lesson");
    seed(GLM_53, "glm-5.3 only");
    const f = setup([], DS); // deepseek: in no group
    const res = await f.run(`adopt --from ${GLM_53}`);
    expect(res.msg).toBe(
      `Steering agent to review for adoption 2 item(s) from ${GLM_53} (1 already owned).`,
    );
    const prompt = f.sentMessages[0]!;
    expect(prompt).toContain("Skip an item whose content you already own");
    expect(prompt).not.toContain("model group");
    expect(prompt).not.toContain(`[${own.id}]`);
  });

  it("an unknown source keeps the owners diagnosis, groups or not", async () => {
    const res = await setup([], GLM_54).run("adopt --from openai/gpt-5");
    expect(res.level).toBe("warning");
    expect(res.msg).toContain(`No active items owned by openai/gpt-5.`);
    expect(res.msg).toContain(`${GLM_53} (1)`);
  });

  it("--from completion is unchanged (it needs no config): the sibling owners are still offered", async () => {
    const completions = harnessCompletions(`adopt --from ${GLM_53.slice(0, 6)}`) as Array<{
      value: string;
    }>;
    expect(completions.map((c) => c.value)).toEqual([`adopt --from ${GLM_53}`]);
  });

  describe('with { "crossModel": { "enabled": false, "modelGroups": {…} } }', () => {
    it("a sibling source is NOT refused: the adopter is not injected its items, so adopting is legitimate", async () => {
      await useConfig({ crossModel: { enabled: false, modelGroups: { glm: [...GLM_MEMBERS] } } });
      const f = setup([], GLM_54);
      const res = await f.run(`adopt --from ${GLM_53}`);
      expect(res.level).toBe("info");
      expect(res.msg).toBe(`Steering agent to review for adoption 1 item(s) from ${GLM_53}.`);
      expect(f.sentMessages[0]).not.toContain("model group");
    });
  });

  it("without groups in the config the wording is the pre-groups one for a member too", async () => {
    await useConfig();
    expect((await setup([], GLM_54).run(`adopt --from ${GLM_53}`)).msg).toBe(
      `Steering agent to review for adoption 1 item(s) from ${GLM_53}.`,
    );
  });
});

describe("buildAdoptPrompt — the group line (pure)", () => {
  const items = [item({ id: "h_a", kind: "memory", content: "adopt me", ownerModel: DS })];
  const group = { id: "glm", members: [GLM_53, GLM_53F, GLM_54] };

  it("without a group the two-argument and the empty-options calls are byte-identical", () => {
    expect(buildAdoptPrompt(items, DS, {})).toBe(buildAdoptPrompt(items, DS));
    expect(buildAdoptPrompt(items, DS)).not.toContain("model group");
  });

  it("with a group it replaces the skip rule with the group-wide one and names the members", () => {
    const msg = buildAdoptPrompt(items, DS, { group });
    expect(msg).toContain(
      `- Your harness is the model group "glm" (${GLM_53}, ${GLM_53F}, ${GLM_54}): an item ANY of these models owns is already injected here.`,
    );
    // The exact filter ran before the prompt, so the ask is for reworded copies.
    expect(msg).toContain(
      "Verbatim copies were filtered out of the list below; still SKIP an item whose LESSON one of these models already holds in other words (harness_list shows this whole harness).",
    );
    expect(msg).toContain("inject under the whole group");
    expect(msg).not.toContain("Skip an item whose content you already own");
    expect(msg).not.toContain("skipped any your group"); // the plain (non --all) summary stands
    // Everything else is untouched, line for line.
    const plain = buildAdoptPrompt(items, DS).split("\n");
    const grouped = msg.split("\n");
    expect(grouped).toHaveLength(plain.length);
    expect(
      grouped.filter((l) => !l.includes("Skip an item") && !l.includes("model group")),
    ).toEqual(plain.filter((l) => !l.startsWith("- Skip an item")));
  });

  it("--all under a group swaps the summary line too, and only then", () => {
    const all = buildAdoptPrompt(items, DS, { all: true, group });
    expect(all).toContain(
      "- Summarize at the end: adopted N item(s), skipped any your group already held.",
    );
    expect(all).not.toContain("skipped any you already owned");
    expect(buildAdoptPrompt(items, DS, { all: true })).toContain(
      "- Summarize at the end: adopted N item(s), skipped any you already owned.",
    );
    // Without --all the filter summary is the same line, group or not.
    expect(buildAdoptPrompt(items, DS, { group })).toContain(
      "- Summarize at the end: adopted N, skipped M (stays)",
    );
  });
});

// ---- /harness share ----------------------------------------------------------

describe("/harness share — the prompt under model groups", () => {
  const items = () => [
    item({ id: "h_a", kind: "memory", content: "a glm lesson", ownerModel: GLM_53 }),
    item({ id: "h_b", kind: "memory", content: "a deepseek lesson", ownerModel: DS }),
  ];
  const BOTH = resolve({ glm: [...GLM_MEMBERS], kimi: ["kimi/k2.6", "kimi/k2.5"] });

  it("without groups the prompt is byte-identical to the one-argument call", () => {
    const plain = buildSharePrompt(items());
    expect(buildSharePrompt(items(), {})).toBe(plain);
    expect(buildSharePrompt(items(), { groups: { groups: new Map(), byModel: new Map() } })).toBe(
      plain,
    );
    expect(plain).toContain("A `model` item injects only under the model that owns it");
  });

  it("with groups it defines `model` by the group, lists the groups, and rewrites the stays rule", () => {
    const msg = buildSharePrompt(items(), { groups: BOTH });
    expect(msg).toContain(
      "A `model` item injects under every model of its owner's group, or under that owner alone when it belongs to no group; a `shared` item injects under EVERY model.",
    );
    expect(msg).toContain(
      `Model groups: glm = ${GLM_53}, ${GLM_53F}, ${GLM_54}; kimi = kimi/k2.6, kimi/k2.5.`,
    );
    expect(msg).toContain(
      "- `stays` — specific to its owner's group (its quirks, formatting habits, failure modes): no delta at all. It keeps injecting under that group.",
    );
    expect(msg).not.toContain("injects only under the model that owns it");
    expect(msg).not.toContain("specific to its owner model");
    // The rules that do not depend on groups are the same lines.
    const plain = buildSharePrompt(items());
    for (const line of plain.split("\n").slice(-4)) expect(msg).toContain(line); // the items
    expect(msg).toContain("`generalizes` — holds for every model");
    expect(msg).toContain("End with a summary: shared N, kept M, deleted K.");
  });

  it("lists the groups AS RESOLVED: two declared groups that share a model show as one", () => {
    const merged = resolve({ glm: [GLM_53, GLM_54], fast: [GLM_54, DS] });
    expect(buildSharePrompt(items(), { groups: merged })).toContain(
      `Model groups: glm = ${GLM_53}, ${GLM_54}, ${DS}.`,
    );
  });

  it("the handler passes the configured groups; steer mode still mutates nothing", async () => {
    await resetStore(glmConfig());
    seed(GLM_53, "a glm lesson");
    const f = setup();
    const res = await f.run("share");
    expect(res.level).toBe("info");
    expect(f.sentMessages[0]).toContain(`Model groups: glm = ${GLM_53}, ${GLM_53F}, ${GLM_54}.`);
    expect(f.entries).toEqual([]);
    // …and nothing of it without groups.
    await useConfig();
    const bare = setup();
    await bare.run("share");
    expect(bare.sentMessages[0]).not.toContain("Model groups:");
  });
});

// ---- dedupe ------------------------------------------------------------------

describe("dedupe — `model` items pool per effective key (issue #51, part 2)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  it("merges two members' copies of one lesson: the keeper is the higher-importance item, evidence unioned", () => {
    const { keeper, dup } = seedGroupedCopies();
    const proposed = planDedupe(snapshotState(), glm);
    expect(proposed.map((p) => p.delta)).toEqual([
      { op: "update", id: keeper.id, evidence: `ev: ${LESSON}\nev: second run` },
      { op: "delete", id: dup.id, reason: `merged into ${keeper.id} (overlap 1.00)` },
    ]);
    expect(proposed[0]!.rationale).toContain(`merged 1 duplicate(s) (${dup.id}) into ${keeper.id}`);
  });

  it("without groups the same two items are NOT duplicates (per-owner pools, as before)", () => {
    seedGroupedCopies();
    expect(planDedupe(snapshotState(), DEFAULT_DEDUPE)).toEqual([]);
    expect(planDedupe(snapshotState(), { ...DEFAULT_DEDUPE, crossModel: true })).toEqual([]);
  });

  it("an ungrouped option set built by hand behaves like no groups", () => {
    seedGroupedCopies();
    const empty: ModelGroups = { groups: new Map(), byModel: new Map() };
    expect(planDedupe(snapshotState(), { ...DEFAULT_DEDUPE, modelGroups: empty })).toEqual([]);
  });

  it("merge:false restores delete-only across the members", () => {
    const { keeper, dup } = seedGroupedCopies();
    expect(planDedupe(snapshotState(), { ...glm, merge: false }).map((p) => p.delta)).toEqual([
      { op: "delete", id: dup.id, reason: `near-duplicate of ${keeper.id} (overlap 1.00)` },
    ]);
  });

  it("the configured threshold applies to a cross-member pair like to any other", () => {
    seed(GLM_53, "a b c d e f");
    seed(GLM_54, "a b c d e g"); // overlap 5/7 ≈ 0.71: distinct evidence → update + delete
    expect(planDedupe(snapshotState(), glm).map((p) => p.delta.op)).toEqual(["update", "delete"]);
    expect(planDedupe(snapshotState(), { ...glm, threshold: 0.9 })).toEqual([]);
  });

  it("isolation stays: copies in DIFFERENT harnesses never pool (a member and an ungrouped model)", () => {
    const a = seed(GLM_53, LESSON);
    const b = seed(DS, LESSON);
    expect(planDedupe(snapshotState(), glm)).toEqual([]);
    expect(a.id).not.toBe(b.id);
  });

  it("a shared item and a member's model item are no pair, even for the same owner", () => {
    seed(GLM_53, LESSON, { audience: "shared" });
    seed(GLM_54, LESSON);
    expect(planDedupe(snapshotState(), glm)).toEqual([]);
  });

  it("crossModel:false pools strictly per owner again, whatever the groups say", () => {
    seedGroupedCopies();
    expect(planDedupe(snapshotState(), { ...glm, crossModel: false })).toEqual([]);
  });

  it("the dedupe proposer reads the groups from the config block (no classify)", async () => {
    seedGroupedCopies();
    const config = cfg({
      crossModel: { enabled: true, defaultAudience: "model", modelGroups: GLM },
      dedupe: { threshold: 0.6, merge: true },
    });
    const res = await dedupeProposer.propose({
      state: snapshotState(),
      evidence: "",
      lookback: 10,
      config,
    });
    expect(res.deltas?.map((p) => p.delta.op)).toEqual(["update", "delete"]);
    // …and merges nothing without the groups.
    const bare = await dedupeProposer.propose({
      state: snapshotState(),
      evidence: "",
      lookback: 10,
      config: cfg({ dedupe: { threshold: 0.6, merge: true } }),
    });
    expect(bare.deltas).toBeUndefined();
  });

  it("the classifier-confirmed path pools the same way: the pair is ASKED, and only a yes merges", async () => {
    seedGroupedCopies();
    const config = cfg({
      crossModel: { enabled: true, defaultAudience: "model", modelGroups: GLM },
    });
    const asked: string[] = [];
    const answer =
      (value: boolean): ClassifyFn =>
      async (input) => {
        asked.push(...Object.keys(input.questions));
        return { ok: true, answers: { p0: { value } }, model: "test/classifier" };
      };
    const yes = await dedupeProposer.propose({
      state: snapshotState(),
      evidence: "",
      lookback: 10,
      config,
      classify: answer(true),
    });
    expect(asked).toEqual(["p0"]);
    expect(yes.deltas?.map((d) => d.delta.op)).toEqual(["update", "delete"]);
    expect(yes.modelCall?.ok).toBe(true);
    const no = await dedupeProposer.propose({
      state: snapshotState(),
      evidence: "",
      lookback: 10,
      config,
      classify: answer(false),
    });
    expect(no.deltas).toBeUndefined();
    // Without groups the pair is never even a candidate.
    asked.length = 0;
    const ungrouped = await dedupeProposer.propose({
      state: snapshotState(),
      evidence: "",
      lookback: 10,
      config: cfg(),
      classify: answer(true),
    });
    expect(asked).toEqual([]);
    expect(ungrouped.deltas).toBeUndefined();
  });

  it("end to end: /refine --proposer dedupe leaves ONE copy, and every member renders it exactly once", async () => {
    const { keeper } = seedGroupedCopies();
    await useConfig(glmConfig());
    const f = makeFakePi([]);
    await runRefine(
      f.pi,
      { ...f.ctx(), model: modelCtx(GLM_54) } as unknown as ExtensionCommandContext,
      {
        proposer: "dedupe",
      },
    );
    const left = getState().items.filter((i) => i.content === LESSON);
    expect(left).toHaveLength(1);
    expect(left[0]!.id).toBe(keeper.id); // the creator keeps the item: owner unchanged
    expect(left[0]!.ownerModel).toBe(GLM_53);
    // One audited batch (the snapshot with the actor) + the refine audit entry.
    const snapshot = f.entries.find((e) => e.customType === STATE_ENTRY)!;
    expect(snapshot.data).toMatchObject({
      mutation: { actor: GLM_54, ops: [{ op: "update" }, { op: "delete" }] },
    });
    expect(f.entries.at(-1)).toMatchObject({
      customType: "harness-refinement",
      data: { proposer: "dedupe", applied: 2 },
    });
    for (const key of GLM_MEMBERS) {
      expect(
        renderedIds(renderHarnessBlock(key, undefined, undefined, { modelGroups: GLM })),
      ).toEqual([keeper.id]);
    }
    // …and without groups the same run merges nothing (a fresh store, so the
    // ids of the first half cannot blur the comparison).
    reconstruct([]);
    const again = seedGroupedCopies();
    await useConfig();
    const g = makeFakePi([]);
    await runRefine(
      g.pi,
      { ...g.ctx(), model: modelCtx(GLM_54) } as unknown as ExtensionCommandContext,
      {
        proposer: "dedupe",
      },
    );
    expect(
      getState()
        .items.filter((i) => i.content === LESSON)
        .map((i) => i.id)
        .sort(),
    ).toEqual([again.keeper.id, again.dup.id].sort());
  });

  it("the group-duplicates hint disappears once the merge ran (status agrees with the store)", async () => {
    seedGroupedCopies();
    await useConfig(glmConfig());
    const ids = (): string[] =>
      buildStatusReport(getState(), [], {
        config: cfg({ crossModel: { enabled: true, defaultAudience: "model", modelGroups: GLM } }),
      }).hints.map((h) => h.id);
    expect(ids()).toContain("group-duplicates");
    const f = makeFakePi([]);
    await runRefine(
      f.pi,
      { ...f.ctx(), model: modelCtx(GLM_54) } as unknown as ExtensionCommandContext,
      {
        proposer: "dedupe",
      },
    );
    expect(ids()).not.toContain("group-duplicates");
  });
});

// ---- calibration corpus ------------------------------------------------------

describe("calibration corpus — the pool follows the groups (issue #51, part 2)", () => {
  beforeEach(async () => {
    await resetStore();
  });

  /** Two MODEL items of two glm members with an informative overlap (4/8 = 0.5):
   *  one not_dup candidate under the group, none per owner. */
  const pair = (): HarnessItem[] => [
    item({
      id: "h_a",
      kind: "memory",
      content: "a b c d e f",
      ownerModel: GLM_53,
      importance: 0.9,
    }),
    item({
      id: "h_b",
      kind: "memory",
      content: "a b c d g h",
      ownerModel: GLM_54,
      importance: 0.5,
    }),
  ];
  const entries = (items: HarnessItem[] = pair()): unknown[] => [
    stateEntry(items),
    stateEntry(items),
    dedupeEntry(),
  ];

  it("members of one group are compared: the cross-member not_dup pair is emitted with both owners", () => {
    expect(buildCorpus(entries(), { modelGroups: GLM }).pairs).toMatchObject([
      { label: "not_dup", meta: { kinds: ["memory"], owners: [GLM_53, GLM_54] } },
    ]);
    // Without groups, and with the switch off, the pair is no candidate.
    expect(buildCorpus(entries()).pairs).toEqual([]);
    expect(buildCorpus(entries(), { modelGroups: GLM, crossModel: false }).pairs).toEqual([]);
  });

  it("a cross-member MERGE is reconstructed as a dup pair from the audit trail", () => {
    const [a, b] = pair() as [HarnessItem, HarnessItem];
    // Pre-run snapshot, post-run snapshot, then the audit entry (the order a
    // dedupe run that applied deltas leaves on the branch).
    const trail = [
      stateEntry([a, b]),
      stateEntry([a]),
      dedupeEntry([{ op: "delete", id: b.id, reason: `merged into ${a.id} (overlap 1.00)` }]),
    ];
    expect(buildCorpus(trail, { modelGroups: GLM }).pairs).toMatchObject([
      { label: "dup", a: a.content, b: b.content, meta: { owners: [GLM_53, GLM_54] } },
    ]);
  });

  it("/harness export-corpus passes the groups from the config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-groups-corpus-"));
    try {
      await useConfig(glmConfig());
      await setup(entries()).run(`export-corpus ${join(dir, "grouped")}`);
      const read = (sub: string): unknown[] =>
        readFileSync(join(dir, sub, "dedupe-pairs.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { label: string; meta: { owners: string[] } });
      expect(read("grouped")).toMatchObject([
        { label: "not_dup", meta: { kinds: ["memory"], owners: [GLM_53, GLM_54] } },
      ]);
      await useConfig();
      await setup(entries()).run(`export-corpus ${join(dir, "bare")}`);
      expect(read("bare")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- lessons digest + outcome loop -------------------------------------------

describe("the improver's and the outcome loop's view follow the group", () => {
  /** A cited lesson owned by glm-5.3 and a kept one owned by glm-5.4. */
  const state = (): HarnessState => ({
    items: [
      item({
        id: "h_sib",
        kind: "prompt",
        content: "sibling lesson",
        ownerModel: GLM_53,
        support: { citations: 3 },
      }),
      item({
        id: "h_mine",
        kind: "prompt",
        content: "own lesson",
        ownerModel: GLM_54,
        support: { keeps: 1 },
      }),
    ],
  });

  beforeEach(async () => {
    await resetStore();
  });

  it("buildLessonsDigest names a member's item for the whole group, and only under the groups", () => {
    expect(buildLessonsDigest(state(), [], { ownerKey: GLM_54, modelGroups: GLM })).toContain(
      "[h_sib] (cited 3×)",
    );
    const bare = buildLessonsDigest(state(), [], { ownerKey: GLM_54 });
    expect(bare).not.toContain("h_sib");
    expect(bare).toContain("[h_mine] (kept 1×)"); // its own, as always
    expect(
      buildLessonsDigest(state(), [], { ownerKey: GLM_54, crossModel: false, modelGroups: GLM }),
    ).not.toContain("h_sib");
    expect(buildLessonsDigest(state(), [], { ownerKey: DS, modelGroups: GLM })).not.toContain(
      "h_sib",
    ); // outside the group
  });

  it("/refine builds the digest under the configured groups: the improver on glm-5.4 is told about glm-5.3's lesson", async () => {
    const SPY = "groups-lessons-spy";
    const seen: string[] = [];
    registerProposer({
      name: SPY,
      async propose(input: ProposeInput) {
        seen.push(input.lessons ?? "");
        return {};
      },
    });
    const run = async (): Promise<void> => {
      const f = makeFakePi([]);
      await runRefine(
        f.pi,
        { ...f.ctx(), model: modelCtx(GLM_54) } as unknown as ExtensionCommandContext,
        {
          proposer: SPY,
        },
      );
    };
    reconstruct([stateEntry(state().items)]);
    await useConfig(glmConfig());
    await run();
    expect(seen.at(-1)).toContain("[h_sib] (cited 3×)");
    expect(seen.at(-1)).toContain("[h_mine] (kept 1×)");
    await useConfig();
    await run();
    expect(seen.at(-1)).not.toContain("h_sib");
  });

  it("the outcome loop bumps a cited item of a sibling member (it is injected here), never one from outside", async () => {
    const asst = (text: string) => ({
      type: "message",
      message: { role: "assistant", content: text },
    });
    const branchSeed = (): unknown[] => [
      stateEntry([
        item({ id: "h_sib", kind: "memory", content: "fact", ownerModel: GLM_53 }),
        item({ id: "h_foreign", kind: "memory", content: "fact", ownerModel: DS }),
        item({ id: "h_mine", kind: "memory", content: "fact", ownerModel: GLM_54 }),
      ]),
      asst("seed"),
    ];
    const cite = async (): Promise<number[]> => {
      const branch = branchSeed();
      // The live store is the branch's snapshot (what session_start restores).
      reconstruct(branch);
      const f = makeFakePi(branch);
      // A fresh cursor per run: the first turn_end seeds, the next one scans.
      resetOutcome();
      registerOutcome(f.pi);
      const ctx = () => ({ ...f.ctx(), model: modelCtx(GLM_54) });
      await f.fire("turn_end", { turnIndex: 0 }, ctx());
      branch.push(asst("citing [h_sib], [h_foreign] and [h_mine]"));
      await f.fire("turn_end", { turnIndex: 1 }, ctx());
      const byId = new Map(getState().items.map((i) => [i.id, i.importance]));
      return ["h_sib", "h_foreign", "h_mine"].map((id) => Number(byId.get(id)!.toFixed(2)));
    };
    await useConfig({ outcomeImportance: { enabled: true, bump: 0.05 }, ...glmConfig() });
    expect(await cite()).toEqual([0.55, 0.5, 0.55]); // sibling: injected through the group
    await useConfig({ outcomeImportance: { enabled: true, bump: 0.05 } });
    expect(await cite()).toEqual([0.5, 0.5, 0.55]); // no groups: the sibling's item is not in the prompt
  });

  it('the key follows virtualBinding like injection does: a router session under "physical" cites what the ROUTED model is injected', async () => {
    // Pre-existing defect, surfaced by decision 7 (review finding 5): this
    // loop used to key by the raw selection, so a router session under
    // "physical" could cite the shared items only, group or not.
    const router = { provider: "jev", id: "router", api: "pi-virtual" };
    const cite = async (routed: { provider: string; model: string }): Promise<number[]> => {
      const asst = (content: string): unknown => ({
        type: "message",
        message: { role: "assistant", provider: routed.provider, model: routed.model, content },
      });
      const branch: unknown[] = [
        stateEntry([
          item({ id: "h_sib", kind: "memory", content: "fact", ownerModel: GLM_53 }),
          item({ id: "h_foreign", kind: "memory", content: "fact", ownerModel: DS }),
        ]),
        asst("seed"),
      ];
      reconstruct(branch);
      const f = makeFakePi(branch);
      resetOutcome();
      registerOutcome(f.pi);
      const ctx = () => ({ ...f.ctx(), model: router });
      await f.fire("turn_end", { turnIndex: 0 }, ctx());
      branch.push(asst("citing [h_sib] and [h_foreign]"));
      await f.fire("turn_end", { turnIndex: 1 }, ctx());
      const byId = new Map(getState().items.map((i) => [i.id, i.importance]));
      return ["h_sib", "h_foreign"].map((id) => Number(byId.get(id)!.toFixed(2)));
    };
    await useConfig({
      outcomeImportance: { enabled: true, bump: 0.05 },
      virtualBinding: "physical",
      crossModel: { modelGroups: { glm: [...GLM_MEMBERS] } },
    });
    // Routed to glm-5.4 (a group member): the sibling's item WAS in that prompt.
    expect(await cite({ provider: "zai", model: "glm-5.4" })).toEqual([0.55, 0.5]);
    // Routed to deepseek (outside the group): the sibling's item was NOT in
    // that prompt; deepseek's own item was, so it is the one that counts.
    expect(await cite({ provider: "cheapestinference", model: "deepseek-v4.1-flash" })).toEqual([
      0.5, 0.55,
    ]);
  });

  // ---- a router that switches models (review, second pass) -------------------

  /** A router selection and the two models it routes to. No groups here. */
  const ROUTER = { provider: "jev", id: "router", api: "pi-virtual" as const };
  const A = { provider: "a", model: "model-a" }; // "a/model-a" owns h_w
  const B = { provider: "b", model: "model-b" }; // "b/model-b" owns h_x
  const routed = (m: { provider: string; model: string }, content: string): RoutedEntry => ({
    type: "message",
    message: { role: "assistant", provider: m.provider, model: m.model, content },
  });

  /** Drive the loop over `turns` of routed responses under "physical": the
   *  first turn is the seed (never scanned), every later one is scanned.
   *  Returns the importances of h_w and h_x. */
  async function runTurns(turns: RoutedEntry[][]): Promise<[number, number]> {
    await useConfig({
      outcomeImportance: { enabled: true, bump: 0.05 },
      virtualBinding: "physical",
    });
    const branch: unknown[] = [
      stateEntry([
        item({ id: "h_w", kind: "memory", content: "w", ownerModel: "a/model-a" }),
        item({ id: "h_x", kind: "memory", content: "x", ownerModel: "b/model-b" }),
      ]),
    ];
    reconstruct(branch);
    const f = makeFakePi(branch);
    resetOutcome();
    registerOutcome(f.pi);
    const ctx = () => ({ ...f.ctx(), model: ROUTER });
    for (const [n, turn] of turns.entries()) {
      branch.push(...turn);
      await f.fire("turn_end", { turnIndex: n }, ctx());
    }
    const byId = new Map(getState().items.map((i) => [i.id, i.importance]));
    return [Number(byId.get("h_w")!.toFixed(2)), Number(byId.get("h_x")!.toFixed(2))];
  }

  it('promptKeysOfTurn (pure): one key outside a virtual selection under "physical"', () => {
    const entries = [routed(A, "seed"), routed(B, "x")];
    // The default policy keys by the selection, whatever the branch says.
    expect(promptKeysOfTurn(ROUTER, entries, 1, "virtual")).toEqual(["jev/router"]);
    expect(promptKeysOfTurn(ROUTER, entries, 1)).toEqual(["jev/router"]);
    // A physical selection is its own key; no model is no key.
    expect(promptKeysOfTurn({ provider: "a", id: "model-a" }, entries, 1, "physical")).toEqual([
      "a/model-a",
    ]);
    expect(promptKeysOfTurn(undefined, entries, 1, "physical")).toEqual([undefined]);
  });

  it('promptKeysOfTurn (pure): a router under "physical", read from the branch', () => {
    // Sticky: one key. Switched between turns: the key in force BEFORE it.
    expect(promptKeysOfTurn(ROUTER, [routed(A, "seed"), routed(A, "x")], 1, "physical")).toEqual([
      "a/model-a",
    ]);
    expect(promptKeysOfTurn(ROUTER, [routed(A, "seed"), routed(B, "x")], 1, "physical")).toEqual([
      "a/model-a",
    ]);
    // Two requests in the turn: the second ran under the first response.
    expect(
      promptKeysOfTurn(ROUTER, [routed(A, "seed"), routed(B, "1"), routed(B, "2")], 1, "physical"),
    ).toEqual(["a/model-a", "b/model-b"]);
    // No response before the turn: the shared items only, then the routed one.
    expect(promptKeysOfTurn(ROUTER, [routed(A, "first")], 0, "physical")).toEqual([undefined]);
    expect(promptKeysOfTurn(ROUTER, [routed(A, "1"), routed(B, "2")], 0, "physical")).toEqual([
      undefined,
      "a/model-a",
    ]);
  });

  it("promptKeysOfTurn (pure): the argument is the index of the turn's FIRST own response, so its last one is no key (sweep triage, PR #57)", () => {
    // The handler passes its cursor from BEFORE the slice, which is exactly
    // asst.length - fresh.length. Read as that index, the turn's own LAST
    // response is never a key of its own turn.
    const seed = routed(A, "seed");
    // One response in the turn, routed to B: the turn's only request ran
    // under the key in force before it (A). B's key is NOT returned.
    const one = [seed, routed(B, "citing [h_x]")];
    const cursor = one.length - one.slice(1).length;
    expect(cursor).toBe(1);
    expect(promptKeysOfTurn(ROUTER, one, cursor, "physical")).toEqual(["a/model-a"]);
    // A A B: both requests of the turn ran under A; B is the last response.
    expect(
      promptKeysOfTurn(
        ROUTER,
        [seed, routed(A, "1"), routed(A, "2"), routed(B, "3")],
        1,
        "physical",
      ),
    ).toEqual(["a/model-a"]);
    // A B B: the second request ran under the first response (B); the last is out.
    expect(promptKeysOfTurn(ROUTER, [seed, routed(B, "1"), routed(B, "2")], 1, "physical")).toEqual(
      ["a/model-a", "b/model-b"],
    );
  });

  it("promptKeysOfTurn (pure): foreign entries and a response that names no model", () => {
    // User messages and custom entries between the responses change nothing …
    expect(
      promptKeysOfTurn(
        ROUTER,
        [
          { type: "message", message: { role: "user" } },
          routed(A, "seed"),
          { type: "custom", customType: "harness-state" },
          routed(B, "x"),
        ],
        1,
        "physical",
      ),
    ).toEqual(["a/model-a"]);
    // … and an assistant message without provider/model is no key source.
    expect(
      promptKeysOfTurn(
        ROUTER,
        [routed(A, "seed"), { type: "message", message: { role: "assistant" } }, routed(B, "x")],
        1,
        "physical",
      ),
    ).toEqual(["a/model-a"]);
    // The result is never empty, even with nothing left to scan.
    expect(promptKeysOfTurn(ROUTER, [routed(A, "seed")], 1, "physical")).toEqual(["a/model-a"]);
  });

  it("a sticky router: the routed model's own item is citable, the other's is not", async () => {
    expect(await runTurns([[routed(A, "seed")], [routed(A, "citing [h_w] and [h_x]")]])).toEqual([
      0.55, 0.5,
    ]);
  });

  it("a router that switches models between turns: the turn's prompt was keyed by the model routed BEFORE it", async () => {
    // Turn 2's only request was built while turn 1's response (model A) was
    // the latest, so it carried h_w and not h_x, although model B answered.
    expect(await runTurns([[routed(A, "seed")], [routed(B, "citing [h_w] and [h_x]")]])).toEqual([
      0.55, 0.5,
    ]);
  });

  it("a turn with two requests: the second ran under the first response's model, so both items were in its prompts", async () => {
    expect(
      await runTurns([
        [routed(A, "seed")],
        [routed(B, "working"), routed(B, "citing [h_w] and [h_x]")],
      ]),
    ).toEqual([0.55, 0.55]);
  });

  it("the turn's LAST response keys nothing in its own turn: an item only that model owns was never in the prompts", async () => {
    expect(
      await runTurns([
        [routed(A, "seed")],
        [routed(A, "working"), routed(B, "citing [h_w] and [h_x]")],
      ]),
    ).toEqual([0.55, 0.5]);
  });

  it("the first turn of a branch has no key yet: its prompt held the shared items only", async () => {
    // The seed turn_end observes an empty branch; the next turn is the very
    // first one with a response, and nothing precedes it.
    expect(await runTurns([[], [routed(A, "citing [h_w] and [h_x]")]])).toEqual([0.5, 0.5]);
  });
});

// ---- session start ------------------------------------------------------------

describe("session start — a merged group is announced once", () => {
  it("warns when two declared groups share a model: the group, the absorbed ids, the members", async () => {
    // Decision 4 is by design, but an overlap is rarely what a typo meant and
    // it widens injection from the next request on (review finding 8).
    await resetStore({
      crossModel: { modelGroups: { glm: [GLM_53, GLM_54], fast: [GLM_54, DS] } },
    });
    const f = makeFakePi([]);
    continualHarness(f.pi);
    await f.fire("session_start", { reason: "startup" }, f.ctx());
    expect(f.notifications).toEqual([
      {
        msg: `Continual Harness: model group "glm" also covers "fast" (a model is listed in more than one group): ${GLM_53}, ${GLM_54}, ${DS} share one harness. Check crossModel.modelGroups in harness.json if that is not intended.`,
        level: "warning",
      },
    ]);
  });

  it("is silent for groups that do not overlap, and without groups", async () => {
    await resetStore(glmConfig());
    const grouped = makeFakePi([]);
    continualHarness(grouped.pi);
    await grouped.fire("session_start", { reason: "startup" }, grouped.ctx());
    expect(grouped.notifications).toEqual([]);
    await resetStore();
    const bare = makeFakePi([]);
    continualHarness(bare.pi);
    await bare.fire("session_start", { reason: "startup" }, bare.ctx());
    expect(bare.notifications).toEqual([]);
  });
});

// ---- selection sanity (the candidate set is the group's) ---------------------

describe("selectForInjection — a group's items compete in ONE order under ONE budget", () => {
  it("a sibling's high-importance note can outrank the model's own, like any other visible item", () => {
    const items = [
      item({
        id: "h_low",
        kind: "prompt",
        content: "own low",
        ownerModel: GLM_54,
        importance: 0.4,
      }),
      item({
        id: "h_high",
        kind: "prompt",
        content: "sibling high",
        ownerModel: GLM_53,
        importance: 0.9,
      }),
      item({ id: "h_out", kind: "prompt", content: "outside high", ownerModel: DS, importance: 1 }),
    ];
    const r = selectForInjection(items, GLM_54, { maxPerKind: 1 }, undefined, { modelGroups: GLM });
    expect(r.selected.map((i) => i.id)).toEqual(["h_high"]);
    expect(r.omitted).toBe(1); // h_low only: h_out was never a candidate
  });
});
