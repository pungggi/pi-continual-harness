// Cross-model injection (issue #51; docs/PLAN-cross-model.md §4 and §9 — the
// "Inject" acceptance test of Part B): a `shared` item is injected under EVERY
// model, a `model` item only under its owner's binding key.
//
// The fixture is the plan's own: ONE shared memory item, owned by
// zai/glm-5.3, plus one model-bound item per model. Each model must then see
// the shared item and exactly its own item — through the pure render
// (renderHarnessBlock) AND through the registered handlers
// (before_agent_start → context_with_system). An unknown model sees the shared
// item and nothing else; a store without shared items still renders nothing
// for it; two renders are byte-identical; and `crossModel.enabled: false`
// gives the shared item back to its owner alone.
//
// Safety: the handlers reach loadConfig(), so the cache is primed with a path
// under the OS temp dir BEFORE anything fires — the developer's real
// ~/.pi/agent/harness.json is never read (see the beforeEach below).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerInjection, renderHarnessBlock, resetInjectionStats } from "../src/inject.js";
import { loadConfig, resetConfigCache } from "../src/config.js";
import { reconstruct, setActiveModelKey, STATE_ENTRY } from "../src/store.js";
import type { HarnessItem } from "../src/types.js";
import { makeFakePi, START_OPTIONS } from "./helpers.js";

/** The four models of the acceptance criterion. `tag` keeps each own item's
 *  content and id unambiguous — one model key is a PREFIX of another
 *  (glm-5.3 / glm-5.3-flash), so contents are bracketed. */
const MODELS = [
  { key: "zai/glm-5.3", tag: "glm53" },
  { key: "zai/glm-5.3-flash", tag: "glm53flash" },
  { key: "zai/glm-5.4", tag: "glm54" },
  { key: "cheapestinference/deepseek-v4.1-flash", tag: "dsv41flash" },
] as const;
type Model = (typeof MODELS)[number];

const SHARED_OWNER = "zai/glm-5.3";
const SHARED_ID = "h_shared";
const SHARED_TEXT = "run npm run check before every push";
const ownId = (m: Model): string => `h_own_${m.tag}`;
const ownText = (m: Model): string => `own note [${m.tag}]`;
/** Every model but `key` (the ones whose items must NOT render). */
const foreign = (key: string): Model[] => MODELS.filter((m) => m.key !== key);

let n = 0;
function item(
  partial: Partial<HarnessItem> & Pick<HarnessItem, "id" | "kind" | "content" | "ownerModel">,
): HarnessItem {
  n += 1;
  return { evidence: "e", importance: 0.5, active: true, createdAt: n, updatedAt: n, ...partial };
}

/** The plan's fixture: one shared memory item (owned by zai/glm-5.3) plus one
 *  model-bound prompt item per model. With `withShared` false the store holds
 *  model-bound items only. */
function seedStore(withShared = true): void {
  const items: HarnessItem[] = [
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
    ...MODELS.map((m) =>
      item({ id: ownId(m), kind: "prompt", content: ownText(m), ownerModel: m.key }),
    ),
  ];
  reconstruct([
    { type: "custom", customType: STATE_ENTRY, data: { state: { items }, version: 1 } },
  ]);
}

/** The item ids a rendered block carries ("- [h_x] …" bullets), in order. */
function renderedIds(block: string): string[] {
  return [...block.matchAll(/^- \[(h_[a-z0-9_]+)\]/gm)].map((m) => m[1]!);
}

function modelCtx(key: string): { provider: string; id: string } {
  const [provider, id] = key.split("/");
  return { provider: provider!, id: id! };
}

type Rendered = { content: string | undefined; persisted: number };

/** Fire the registered flow for one model (undefined = no model known):
 *  before_agent_start (binding + orphan adoption), then the per-request
 *  context_with_system render. Returns the system message pi would send. */
async function renderThroughHandlers(
  model: { provider: string; id: string } | undefined,
): Promise<Rendered> {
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
  return { content: ret?.messages?.[0]?.content, persisted: f.entries.length };
}

describe("cross-model injection — shared items (issue #51)", () => {
  let dirs: string[] = [];

  beforeEach(async () => {
    dirs = [];
    reconstruct([]);
    setActiveModelKey(undefined);
    resetInjectionStats();
    resetConfigCache();
    // Prime the cache with a path that does not exist → DEFAULT_CONFIG, and
    // never a read of the real ~/.pi/agent/harness.json.
    await loadConfig(join(tmpdir(), `pi-ch-xmodel-no-config-${process.pid}.json`));
  });

  afterEach(() => {
    resetConfigCache();
    setActiveModelKey(undefined);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs = [];
  });

  /** Point the (reset) config cache at a temp harness.json. */
  async function useConfig(cfg: Record<string, unknown>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-xmodel-"));
    dirs.push(dir);
    const cfgFile = join(dir, "harness.json");
    writeFileSync(cfgFile, JSON.stringify(cfg));
    resetConfigCache();
    await loadConfig(cfgFile);
  }

  // (a) the pure render
  it.each(MODELS)(
    "renderHarnessBlock($key) carries the shared item and exactly that model's own item",
    (m) => {
      seedStore();
      const block = renderHarnessBlock(m.key);
      expect(block).toContain(SHARED_TEXT);
      expect(block).toContain(ownText(m));
      expect(renderedIds(block).sort()).toEqual([SHARED_ID, ownId(m)].sort());
      for (const other of foreign(m.key)) expect(block).not.toContain(ownText(other));
    },
  );

  // (b) the registered handlers
  it.each(MODELS)("the handlers inject the shared item and only $key's own item", async (m) => {
    seedStore();
    const { content, persisted } = await renderThroughHandlers(modelCtx(m.key));
    expect(content).toBeDefined();
    expect(content!.startsWith("BASE\n")).toBe(true); // appended, never replaced
    expect(content).toContain(SHARED_TEXT);
    expect(content).toContain(ownText(m));
    expect(renderedIds(content!).sort()).toEqual([SHARED_ID, ownId(m)].sort());
    // Nothing was adopted or written: the fixture has no orphans.
    expect(persisted).toBe(0);
  });

  // (c) an unknown model: a model id that owns nothing, and no model at all
  it("an unknown model renders the shared item and nothing else", () => {
    seedStore();
    for (const key of ["openai/gpt-5", undefined]) {
      const block = renderHarnessBlock(key);
      expect(block).toContain(SHARED_TEXT);
      expect(renderedIds(block)).toEqual([SHARED_ID]);
    }
  });

  it("with no model known the handlers still inject the shared item", async () => {
    seedStore();
    const { content, persisted } = await renderThroughHandlers(undefined);
    expect(content).toContain(SHARED_TEXT);
    expect(renderedIds(content!)).toEqual([SHARED_ID]);
    expect(persisted).toBe(0);
  });

  it("a block-array system message gets the block appended as one more text block", async () => {
    const m = MODELS[2];
    seedStore();
    const f = makeFakePi([]);
    registerInjection(f.pi);
    const ctx = { ...f.ctx(), model: modelCtx(m.key) };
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
    const base = [{ type: "text", text: "BASE" }];
    const [ret] = (await f.fire(
      "context_with_system",
      { messages: [{ role: "system", content: base }] },
      ctx,
    )) as Array<
      | {
          messages?: Array<{
            role: string;
            content: Array<{ type: string; text?: string }>;
          }>;
        }
      | undefined
    >;
    expect(ret?.messages?.[0]?.content).toEqual([
      { type: "text", text: "BASE" },
      { type: "text", text: renderHarnessBlock(m.key) },
    ]);
    // The caller's array is never mutated.
    expect(base).toEqual([{ type: "text", text: "BASE" }]);
  });

  // (d) no shared item → the pre-0.26 behaviour is intact
  it("a store without shared items renders nothing for an unknown key; the handler returns undefined", async () => {
    seedStore(false);
    expect(renderHarnessBlock(undefined)).toBe("");
    expect(renderHarnessBlock("openai/gpt-5")).toBe("");
    expect(await renderThroughHandlers(undefined)).toEqual({ content: undefined, persisted: 0 });
    expect(await renderThroughHandlers(modelCtx("openai/gpt-5"))).toEqual({
      content: undefined,
      persisted: 0,
    });
  });

  // (e) DETERMINISM CONTRACT (see renderHarnessBlock): an unchanged store must
  // render byte-identical blocks, or provider thread/cache prefixes mismatch.
  it("two renders are byte-identical — pure and through the handlers", async () => {
    seedStore();
    for (const m of MODELS) {
      const first = renderHarnessBlock(m.key);
      expect(renderHarnessBlock(m.key)).toBe(first);
      const through = await renderThroughHandlers(modelCtx(m.key));
      // The handler renders exactly the pure default block, appended to BASE.
      expect(through.content).toBe(`BASE\n${first}`);
      expect((await renderThroughHandlers(modelCtx(m.key))).content).toBe(through.content);
    }
    expect(renderHarnessBlock(undefined)).toBe(renderHarnessBlock(undefined));
  });

  // (f) crossModel.enabled: false → the pre-0.26 isolation, one config key
  describe('with { "crossModel": { "enabled": false } }', () => {
    const off = { crossModel: false };

    beforeEach(async () => {
      await useConfig({ crossModel: { enabled: false } });
      const config = await loadConfig();
      expect(config.crossModel?.enabled).toBe(false); // the temp file IS the loaded config
    });

    it("the pure render gives the shared item back to its owner only (visibility option)", () => {
      seedStore();
      const owner = renderHarnessBlock(SHARED_OWNER, undefined, undefined, off);
      expect(owner).toContain(SHARED_TEXT);
      expect(renderedIds(owner).sort()).toEqual([SHARED_ID, ownId(MODELS[0])].sort());
      for (const m of foreign(SHARED_OWNER)) {
        const block = renderHarnessBlock(m.key, undefined, undefined, off);
        expect(block).not.toContain(SHARED_TEXT);
        expect(block).toContain(ownText(m));
      }
      // No model known → nothing is shared any more → nothing to render.
      expect(renderHarnessBlock(undefined, undefined, undefined, off)).toBe("");
      // An explicit true is the default.
      expect(renderHarnessBlock(undefined, undefined, undefined, { crossModel: true })).toContain(
        SHARED_TEXT,
      );
    });

    it("the handlers read the switch from the loaded config", async () => {
      seedStore();
      const owner = await renderThroughHandlers(modelCtx(SHARED_OWNER));
      expect(owner.content).toContain(SHARED_TEXT);
      for (const m of foreign(SHARED_OWNER)) {
        const { content } = await renderThroughHandlers(modelCtx(m.key));
        expect(content).toBeDefined(); // the model's own item still renders
        expect(content).not.toContain(SHARED_TEXT);
      }
      expect(await renderThroughHandlers(undefined)).toEqual({ content: undefined, persisted: 0 });
    });
  });
});
