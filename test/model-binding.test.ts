// Model-binding integration tests. These pin the cross-cutting behaviour the
// unit tests can't: strict per-model isolation at injection, server-side owner
// stamping in the model-facing tools, model-scoped listing, and the
// before_agent_start adopt/cache/render bridge.
//
// Design (see src/inject.ts): the tools receive NO ctx, so before_agent_start
// (which always fires first in a turn with ctx.model) caches the active model
// key; harness_mutate stamps creates from that cache, and harness_list and
// renderHarnessBlock filter on it. Since issue #51 that key selects a model's
// VIEW — the `shared` items plus its own model-bound ones — through the one
// isVisibleTo rule (src/audience.ts); with nothing shared it is still exactly
// the owner's items, which is what the pins below exercise. The cross-model
// cases live in test/cross-model-inject.test.ts and test/cross-model-tools.test.ts.

import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInjection, renderHarnessBlock } from "../src/inject.js";
import { registerTools } from "../src/tools.js";
import { applyDeltas, getState, reconstruct, setActiveModelKey } from "../src/store.js";
import { loadConfig, resetConfigCache } from "../src/config.js";
import { primeDefaultConfig, START_OPTIONS } from "./helpers.js";

type Handler = (event?: unknown, ctx?: unknown) => unknown | Promise<unknown>;

interface ExecResult {
  content: Array<{ type: string; text: string }>;
  details: { count: number; items: Array<{ ownerModel: string; content: string }> };
}

function fakePi(): {
  pi: ExtensionAPI;
  handlers: Map<string, Handler>;
  tools: Map<string, Record<string, unknown>>;
  entries: Array<{ type: string; customType: string; data: unknown }>;
} {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Record<string, unknown>>();
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  const pi = {
    on: (ev: string, h: Handler) => handlers.set(ev, h),
    registerTool: (def: Record<string, unknown>) => tools.set(def.name as string, def),
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
  };
  return { pi: pi as unknown as ExtensionAPI, handlers, tools, entries };
}

function ctxWithModel(
  provider: string,
  id: string,
  api?: string,
): {
  model: { provider: string; id: string; api?: string };
  sessionManager?: { getBranch: () => unknown[] };
} {
  return { model: { provider, id, ...(api ? { api } : {}) } };
}

async function reset(): Promise<void> {
  reconstruct([]);
  setActiveModelKey(undefined);
  // The handlers and both tools read the config (injection, provenance,
  // crossModel). Prime the cache with the shipped defaults from a NON-EXISTENT
  // temp path so these tests never read the developer's real
  // ~/.pi/agent/harness.json (nor inherit a stray cache entry from another
  // file). A test that needs other settings loads its own temp file after this.
  await primeDefaultConfig();
}

describe("renderHarnessBlock — model-bound items stay with their model (strict per-model isolation)", () => {
  beforeEach(reset);

  it("shows only the active model's items; a new model id sees a blank block", () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "prompt",
          content: "sonnet note",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
        {
          op: "create",
          kind: "prompt",
          content: "gemini note",
          evidence: "e",
          ownerModel: "google/gemini",
        },
      ],
      () => {},
    );
    const block = renderHarnessBlock("anthropic/sonnet");
    expect(block).toContain("sonnet note");
    expect(block).not.toContain("gemini note");
    // a brand-new model id → blank slate (the core isolation guarantee)
    expect(renderHarnessBlock("openai/gpt-5")).toBe("");
  });

  it("renders nothing when the model is unknown (undefined)", () => {
    applyDeltas(
      [{ op: "create", kind: "prompt", content: "x", evidence: "e", ownerModel: "a/b" }],
      () => {},
    );
    expect(renderHarnessBlock(undefined)).toBe("");
  });

  // pi ≥ 1.5.1 interplay pin (see renderHarnessBlock's DETERMINISM CONTRACT):
  // Anthropic message threads hash the system prompt into the thread prefix;
  // an unchanged store must render a byte-identical block or every request
  // would mismatch the hash and silently degrade to full resends (also
  // busting the prompt cache). Anything volatile (timestamps, random ids,
  // unordered iteration) entering the render breaks this test on purpose.
  it("is byte-stable across renders while the store is unchanged (thread/cache safety)", () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "prompt",
          content: "note one",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
        {
          op: "create",
          kind: "memory",
          content: "fact two",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
        {
          op: "create",
          kind: "skill",
          content: "skill three",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
      ],
      () => {},
    );
    const first = renderHarnessBlock("anthropic/sonnet");
    const second = renderHarnessBlock("anthropic/sonnet");
    const third = renderHarnessBlock("anthropic/sonnet", { maxTokens: 10_000 });
    expect(first).not.toBe("");
    expect(second).toBe(first);
    expect(third).toBe(first); // same selection under a non-binding budget too
  });
});

describe("before_agent_start bridge + context_with_system render — adopt + cache + isolate", () => {
  beforeEach(reset);

  /** Fire the two-handler flow and return the rendered system content. */
  async function renderFor(
    handlers: Map<string, Handler>,
    ctx: { model: { provider: string; id: string; api?: string } },
  ): Promise<string | undefined> {
    await handlers.get("before_agent_start")!(
      {
        type: "before_agent_start",
        messageType: "user",
        systemPrompt: "BASE",
        prompt: "hi",
        systemPromptOptions: START_OPTIONS,
      },
      ctx,
    );
    const ret = (await handlers.get("context_with_system")!(
      { messages: [{ role: "system", content: "BASE" }] },
      ctx,
    )) as { messages?: Array<{ role: string; content: string }> } | undefined;
    return ret?.messages?.[0]?.content;
  }

  it("adopts orphan items to the active model, and injects only that model", async () => {
    // legacy orphan (no owner) + an item owned by a different model
    applyDeltas(
      [
        { op: "create", kind: "prompt", content: "legacy orphan", evidence: "e" },
        {
          op: "create",
          kind: "prompt",
          content: "other model",
          evidence: "e",
          ownerModel: "google/gemini",
        },
      ],
      () => {},
    );
    const { pi, handlers, entries } = fakePi();
    registerInjection(pi);

    const content = await renderFor(handlers, ctxWithModel("anthropic", "sonnet"));
    const byContent = new Map(getState().items.map((i) => [i.content, i.ownerModel]));
    // orphan adopted to the active model
    expect(byContent.get("legacy orphan")).toBe("anthropic/sonnet");
    // other-model item is NOT adopted and NOT injected
    expect(byContent.get("other model")).toBe("google/gemini");
    expect(content).toContain("legacy orphan");
    expect(content).not.toContain("other model");
    // adoption persisted a harness-state entry (branchable via /tree)
    expect(entries.some((e) => e.customType === "harness-state")).toBe(true);
  });

  it("does not persist when there is nothing to adopt", async () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "prompt",
          content: "owned",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
      ],
      () => {},
    );
    const { pi, handlers, entries } = fakePi();
    registerInjection(pi);
    await renderFor(handlers, ctxWithModel("anthropic", "sonnet"));
    expect(entries).toHaveLength(0);
  });

  it("re-scopes on model switch: model B's turn injects none of model A's items", async () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "prompt",
          content: "A only",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
      ],
      () => {},
    );
    const { pi, handlers } = fakePi();
    registerInjection(pi);

    // model A's turn → its item is injected
    const a = await renderFor(handlers, ctxWithModel("anthropic", "sonnet"));
    expect(a).toContain("A only");

    // switch to model B → blank slate (the headline isolation guarantee)
    const b = await renderFor(handlers, ctxWithModel("google", "gemini"));
    expect(b).toBeUndefined();
  });

  // pi 1.2: before_agent_start also fires for runs started by
  // pi.sendMessage(..., { triggerTurn: true }) (messageType "custom"). The
  // bridge ignores the event payload (binding comes from ctx), so custom runs
  // get the same adopt + cache + render as user-prompt runs — before 1.2 they
  // silently ran with an empty binding cache.
  it("custom-message runs (pi ≥ 1.2 triggerTurn) adopt + cache + render like user runs", async () => {
    applyDeltas(
      [{ op: "create", kind: "prompt", content: "legacy orphan", evidence: "e" }],
      () => {},
    );
    const { pi, handlers, entries } = fakePi();
    registerInjection(pi);
    const ctx = ctxWithModel("anthropic", "sonnet");

    await handlers.get("before_agent_start")!(
      {
        type: "before_agent_start",
        messageType: "custom",
        systemPrompt: "BASE",
        systemPromptOptions: START_OPTIONS,
        message: {
          role: "custom",
          customType: "pi-schedule/task",
          content: "run the daily review",
        },
      },
      ctx,
    );
    // orphan adopted to the custom run's model and persisted
    expect(getState().items[0]!.ownerModel).toBe("anthropic/sonnet");
    expect(entries.some((e) => e.customType === "harness-state")).toBe(true);
    // ...and rendered on the very next provider request of that custom run
    const ret = (await handlers.get("context_with_system")!(
      { messages: [{ role: "system", content: "BASE" }] },
      ctx,
    )) as { messages?: Array<{ role: string; content: string }> } | undefined;
    expect(ret?.messages?.[0]?.content).toContain("legacy orphan");
  });
});

describe("virtual-model binding policy (pi ≥ 0.99)", () => {
  beforeEach(reset);

  const virtualCtx = ctxWithModel("openai-codex", "auto", "pi-virtual");
  const branchWithResponse = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-x",
        content: [{ type: "text", text: "ok" }],
      },
    },
  ];

  it("default policy (virtual) keys the virtual selection itself", async () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "prompt",
          content: "virtual note",
          evidence: "e",
          ownerModel: "openai-codex/auto",
        },
      ],
      () => {},
    );
    const { pi, handlers } = fakePi();
    registerInjection(pi);
    const ctx = { ...virtualCtx, sessionManager: { getBranch: () => branchWithResponse } };
    await handlers.get("before_agent_start")!(
      {
        type: "before_agent_start",
        messageType: "user",
        systemPrompt: "BASE",
        prompt: "hi",
        systemPromptOptions: START_OPTIONS,
      },
      ctx,
    );
    const ret = (await handlers.get("context_with_system")!(
      { messages: [{ role: "system", content: "BASE" }] },
      ctx,
    )) as
      | {
          messages?: Array<{ role: string; content: string }>;
        }
      | undefined;
    expect(ret?.messages?.[0]?.content).toContain("virtual note");
  });

  it("physical policy keys the routed physical model, so physical-model items survive a router", async () => {
    resetConfigCache();
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-vm-"));
    const cfgFile = join(dir, "harness.json");
    writeFileSync(cfgFile, JSON.stringify({ virtualBinding: "physical" }));
    await loadConfig(cfgFile);
    try {
      applyDeltas(
        [
          {
            op: "create",
            kind: "prompt",
            content: "physical note",
            evidence: "e",
            ownerModel: "anthropic/claude-x",
          },
        ],
        () => {},
      );
      const { pi, handlers } = fakePi();
      registerInjection(pi);
      const ctx = { ...virtualCtx, sessionManager: { getBranch: () => branchWithResponse } };
      await handlers.get("before_agent_start")!(
        {
          type: "before_agent_start",
          messageType: "user",
          systemPrompt: "BASE",
          prompt: "hi",
          systemPromptOptions: START_OPTIONS,
        },
        ctx,
      );
      const ret = (await handlers.get("context_with_system")!(
        { messages: [{ role: "system", content: "BASE" }] },
        ctx,
      )) as
        | {
            messages?: Array<{ role: string; content: string }>;
          }
        | undefined;
      expect(ret?.messages?.[0]?.content).toContain("physical note");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      resetConfigCache();
    }
  });

  it("physical policy with no response yet binds nothing (creates orphan; adopted next contact)", async () => {
    resetConfigCache();
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-vm2-"));
    const cfgFile = join(dir, "harness.json");
    writeFileSync(cfgFile, JSON.stringify({ virtualBinding: "physical" }));
    await loadConfig(cfgFile);
    try {
      const { pi, handlers, entries } = fakePi();
      registerInjection(pi);
      const ctx = { ...virtualCtx, sessionManager: { getBranch: () => [] } };
      const ret = (await handlers.get("before_agent_start")!(
        {
          type: "before_agent_start",
          messageType: "user",
          systemPrompt: "BASE",
          prompt: "hi",
          systemPromptOptions: START_OPTIONS,
        },
        ctx,
      )) as { systemPrompt?: string };
      expect(ret?.systemPrompt).toBeUndefined();
      const rendered = (await handlers.get("context_with_system")!(
        { messages: [{ role: "system", content: "BASE" }] },
        ctx,
      )) as
        | {
            messages?: Array<{ role: string; content: string }>;
          }
        | undefined;
      expect(rendered).toBeUndefined(); // unknown key → inject nothing
      expect(entries).toHaveLength(0); // nothing to adopt either
    } finally {
      rmSync(dir, { recursive: true, force: true });
      resetConfigCache();
    }
  });
});

describe("harness_mutate — stamps create with the active model", () => {
  beforeEach(reset);

  it("binds new items to the cached active model key", async () => {
    setActiveModelKey("anthropic/sonnet");
    const { pi, tools } = fakePi();
    registerTools(pi);
    const mutate = tools.get("harness_mutate")!;
    await (mutate.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
      deltas: [{ op: "create", kind: "memory", content: "fact", evidence: "e" }],
    });
    expect(getState().items[0]!.ownerModel).toBe("anthropic/sonnet");
  });

  it("leaves items as orphans when no active model is known (adopted next turn)", async () => {
    const { pi, tools } = fakePi();
    registerTools(pi);
    const mutate = tools.get("harness_mutate")!;
    await (mutate.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
      deltas: [{ op: "create", kind: "memory", content: "fact", evidence: "e" }],
    });
    expect(getState().items[0]!.ownerModel).toBe("");
  });
});

describe("harness_mutate — ownership of update/delete (strict only while crossModel is disabled)", () => {
  beforeEach(reset);

  // Since issue #51 any model may update or delete any item BY DEFAULT (the
  // audited entry records actor and owner). The pre-0.26 rejection below
  // survives only with `crossModel.enabled: false`, which restores the strict
  // isolation whole — so both tests pin that mode.
  it("crossModel disabled: rejects an update targeting another model's item (atomic rollback)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-iso-"));
    writeFileSync(join(dir, "harness.json"), JSON.stringify({ crossModel: { enabled: false } }));
    resetConfigCache(); // override the default path reset() primed
    await loadConfig(join(dir, "harness.json"));
    try {
      applyDeltas(
        [
          {
            op: "create",
            kind: "memory",
            content: "theirs",
            evidence: "e",
            ownerModel: "google/gemini",
          },
        ],
        () => {},
      );
      const id = getState().items[0]!.id;
      setActiveModelKey("anthropic/sonnet");
      const { pi, tools } = fakePi();
      registerTools(pi);
      const mutate = tools.get("harness_mutate")!;
      await expect(
        (mutate.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
          deltas: [{ op: "update", id, content: "hijacked" }],
        }),
      ).rejects.toThrow(/owned by/);
      expect(getState().items[0]!.content).toBe("theirs"); // unchanged (rolled back)
    } finally {
      rmSync(dir, { recursive: true, force: true });
      resetConfigCache();
    }
  });

  it("crossModel disabled: rejects a delete targeting another model's item", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-iso2-"));
    writeFileSync(join(dir, "harness.json"), JSON.stringify({ crossModel: { enabled: false } }));
    resetConfigCache(); // override the default path reset() primed
    await loadConfig(join(dir, "harness.json"));
    try {
      applyDeltas(
        [
          {
            op: "create",
            kind: "memory",
            content: "theirs",
            evidence: "e",
            ownerModel: "google/gemini",
          },
        ],
        () => {},
      );
      const id = getState().items[0]!.id;
      setActiveModelKey("anthropic/sonnet");
      const { pi, tools } = fakePi();
      registerTools(pi);
      const mutate = tools.get("harness_mutate")!;
      await expect(
        (mutate.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
          deltas: [{ op: "delete", id, reason: "cross-model" }],
        }),
      ).rejects.toThrow(/owned by/);
      expect(getState().items).toHaveLength(1); // not deleted
    } finally {
      rmSync(dir, { recursive: true, force: true });
      resetConfigCache();
    }
  });

  it("allows update of the active model's own items", async () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "memory",
          content: "mine",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
      ],
      () => {},
    );
    const id = getState().items[0]!.id;
    setActiveModelKey("anthropic/sonnet");
    const { pi, tools } = fakePi();
    registerTools(pi);
    const mutate = tools.get("harness_mutate")!;
    await (mutate.execute as (...a: unknown[]) => Promise<unknown>)(undefined, {
      deltas: [{ op: "update", id, content: "updated" }],
    });
    expect(getState().items[0]!.content).toBe("updated");
  });
});

describe("harness_list — the active model's view (shared + own), '*' and an explicit id", () => {
  beforeEach(reset);

  async function list(
    tool: Record<string, unknown>,
    params: Record<string, unknown>,
  ): Promise<string> {
    const res = (await (tool.execute as (...a: unknown[]) => Promise<unknown>)(
      undefined,
      params,
    )) as ExecResult;
    return res.content[0]!.text;
  }

  it("defaults to the active model's view; '*' returns all; an explicit id is that model's view", async () => {
    applyDeltas(
      [
        {
          op: "create",
          kind: "memory",
          content: "mine",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
        {
          op: "create",
          kind: "memory",
          content: "theirs",
          evidence: "e",
          ownerModel: "google/gemini",
        },
      ],
      () => {},
    );
    setActiveModelKey("anthropic/sonnet");
    const { pi, tools } = fakePi();
    registerTools(pi);
    const listTool = tools.get("harness_list")!;

    // default = the active model's view (its own items; nothing is shared here)
    let text = await list(listTool, {});
    expect(text).toContain("mine");
    expect(text).not.toContain("theirs");

    // '*' = every model
    text = await list(listTool, { model: "*" });
    expect(text).toContain("mine");
    expect(text).toContain("theirs");

    // another model's view (explicit id)
    text = await list(listTool, { model: "google/gemini" });
    expect(text).not.toContain("mine");
    expect(text).toContain("theirs");
  });

  it("empty result explains WHY — genuinely empty store vs model filter vs kind filter", async () => {
    const { pi, tools } = fakePi();
    registerTools(pi);
    const listTool = tools.get("harness_list")!;

    // 1. Genuinely empty store: zero-state guidance, not a bare "empty".
    setActiveModelKey(undefined);
    let text = await list(listTool, {});
    expect(text).toContain("0 items");
    expect(text).toContain("harness_mutate"); // how items get created
    expect(text).toContain("autoImport"); // why a new session starts empty

    // 2. Store has items, none owned by the active model: name the owners and
    //    point at model:"*" instead of reading as "broken".
    applyDeltas(
      [
        {
          op: "create",
          kind: "memory",
          content: "theirs",
          evidence: "e",
          ownerModel: "google/gemini",
        },
        {
          op: "create",
          kind: "skill",
          content: "also theirs",
          evidence: "e",
          ownerModel: "google/gemini",
        },
      ],
      () => {},
    );
    setActiveModelKey("anthropic/sonnet");
    text = await list(listTool, {});
    expect(text).toContain("No items for model anthropic/sonnet");
    expect(text).toContain("google/gemini (2)");
    expect(text).toContain('model:"*"');

    // model:"*" with a kind filter that matches nothing: kind-aware message.
    text = await list(listTool, { model: "*", kind: "prompt" });
    expect(text).toContain("No prompt items");
    expect(text).toContain("memory (1)");
    expect(text).toContain("skill (1)");

    // 3. Kind filter alone (no owner filter) with matching items elsewhere.
    setActiveModelKey(undefined);
    text = await list(listTool, { kind: "subagent" });
    expect(text).toContain("No subagent items");
    expect(text).toContain("other kinds");

    // 4. Kind miss for an OWNING model (review #23): the model owns items, so
    //    the diagnosis must be kind-scoped — never "No items for model" — and
    //    the model:"*" pointer appears only because skills exist elsewhere.
    applyDeltas(
      [
        {
          op: "create",
          kind: "memory",
          content: "mine",
          evidence: "e",
          ownerModel: "anthropic/sonnet",
        },
      ],
      () => {},
    );
    setActiveModelKey("anthropic/sonnet");
    text = await list(listTool, { kind: "skill" });
    expect(text).not.toContain("No items for model"); // the model DOES own items
    expect(text).toContain("No skill items for model anthropic/sonnet");
    expect(text).toContain("memory (1)");
    expect(text).toContain('model:"*"'); // 2 skills exist for google/gemini
    expect(text).toContain("skill item(s) exist for other models");

    // 5. Kind miss for an owning model, requested kind absent EVERYWHERE →
    //    no model:"*" dead end (it would still return nothing).
    text = await list(listTool, { kind: "prompt" });
    expect(text).not.toContain("No items for model");
    expect(text).toContain("No prompt items for model anthropic/sonnet");
    expect(text).toContain("memory (1)");
    expect(text).not.toContain('model:"*"');

    // 6. Model owns NOTHING + requested kind absent everywhere (review #26):
    //    model:"*" would still return nothing with the same kind filter —
    //    the pointer must not appear.
    setActiveModelKey("openai/gpt-5.2");
    text = await list(listTool, { kind: "prompt" });
    expect(text).toContain("No items for model openai/gpt-5.2");
    expect(text).toContain("No prompt items for this model or any other model");
    expect(text).toContain("memory (2)"); // the honest kind tally
    expect(text).not.toContain('model:"*"');

    // 7. Model owns NOTHING + the kind exists elsewhere: the pointer is
    //    honest here — model:"*" (same kind filter) surfaces those items.
    text = await list(listTool, { kind: "skill" });
    expect(text).toContain("No items for model openai/gpt-5.2");
    expect(text).toContain("skill item(s) exist for other models");
    expect(text).toContain('model:"*"');
  });
});
