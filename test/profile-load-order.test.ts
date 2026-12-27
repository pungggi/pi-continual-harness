// Model profiles against the extension LOAD ORDER (issue: the profile changed
// the system prompt only when the harness was the first extension).
//
// Mechanism under test: an extension that loads BEFORE the harness may return
// `systemPrompt` from its `before_agent_start` handler (pi-ask does, to append
// its own text). Pi's ExtensionRunner stores that text as
// `options.forceSystemPrompt` (extensions/runner.js, emitBeforeAgentStart) and
// projects it onto the request verbatim (agent-session.js,
// _installAgentForcedPromptProjection). That text is a FLAT render of the
// prompt taken when the handler ran, so everything the harness patches into
// the options afterwards never reaches the model.
//
// This file runs the harness's registered handler through Pi's REAL
// ExtensionRunner (the 1.6.0 dev dependency, loaded by file URL like the
// system-prompt oracle of profile-blocks.test.ts; 1.11.0 has the same
// emitBeforeAgentStart), in both orders, and asserts what the model is sent:
// the forced text when one exists, else the sections the options build.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfigCache } from "../src/config.js";
import { registerInjection } from "../src/inject.js";
import { resetProfiles, setProfilesPath, startProfiles } from "../src/profile-runtime.js";
import {
  PROFILE_SOURCE_TOOL,
  patchForcedPrompt,
  profileAddendum,
  serializeProfilesFile,
  stripSectionBlocks,
  type ModelProfile,
  type ProfileFields,
} from "../src/profiles.js";
import { reconstruct } from "../src/store.js";
import { makeFakePi, primeDefaultConfig } from "./helpers.js";

const MODEL = { provider: "strata", id: "qwen" };
const BASE = ["read", "bash", "edit", "write", "ask_user", "web_search"];
/** What the profile keeps: the half that makes the tool list observable. */
const ALLOWED = ["read", "bash", "edit", "write", "ask_user", "web_search"];
const OWNER_APPEND = "OWNER APPEND SYSTEM: be terse.";
const PROFILE_APPEND = "PROFILE RULES: one command per call.";
const SKILL = {
  name: "svelte5",
  description: "Svelte 5 rules.",
  basePath: "/skills/svelte5",
  filePath: "/skills/svelte5/SKILL.md",
  disableModelInvocation: false,
};

const PROFILE: ModelProfile = {
  key: "strata/*",
  source: PROFILE_SOURCE_TOOL,
  createdAt: 1,
  updatedAt: 2,
  appendSystem: PROFILE_APPEND,
  contextFiles: ["AGENTS.md"],
  skills: { hide: ["*"] },
  tools: { allow: ALLOWED },
  blocks: { sections: ["project_context", "addendum", "docs"] },
} satisfies ModelProfile & ProfileFields;

interface PiPrompt {
  buildSystemPromptSections(input: unknown): Record<string, string>;
  buildSystemPrompt(input: unknown): string;
}
interface RunnerInstance {
  emitBeforeAgentStart(
    trigger: unknown,
    options: unknown,
  ): Promise<{ systemPromptOptions: Record<string, unknown> }>;
  createContext(): unknown;
  onError(listener: (error: { error: string }) => void): () => void;
}
interface PiRunner {
  new (
    extensions: unknown[],
    runtime: unknown,
    cwd: string,
    sessionManager?: unknown,
  ): RunnerInstance;
}

let piPrompt: Promise<PiPrompt> | undefined;
let piRunner: Promise<PiRunner> | undefined;
function promptOracle() {
  piPrompt ??= import(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js",
      import.meta.url,
    ).href
  ) as Promise<PiPrompt>;
  return piPrompt;
}
function runnerOracle() {
  piRunner ??= (
    import(
      new URL(
        "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        import.meta.url,
      ).href
    ) as Promise<{ ExtensionRunner: PiRunner }>
  ).then((m) => m.ExtensionRunner);
  return piRunner;
}

/** What pi hands the runner: one fresh copy of the base options per run. */
const baseOptions = () => ({
  cwd: "/p",
  model: MODEL,
  appendSystemPrompt: OWNER_APPEND,
  contextFiles: [{ path: "/p/AGENTS.md", content: "Run npm run check." }],
  skills: [SKILL],
  selectedTools: [...BASE],
  toolSnippets: Object.fromEntries(BASE.map((name) => [name, `${name} tool.`])),
});

type Handler = (event?: unknown, ctx?: unknown) => unknown | Promise<unknown>;

/** An extension as the runner lists it: a path and its handlers by event. */
const extension = (path: string, handlers: Record<string, Handler[]>) => ({
  path,
  handlers: new Map(Object.entries(handlers)),
});

/** pi-ask's handler, as installed (src/index.ts): it returns the current
 *  prompt plus its own text, which pi stores as `forceSystemPrompt`. */
const forcingHandler: Handler = async (event) => ({
  systemPrompt: `${(event as { systemPrompt: string }).systemPrompt}\n\nPI_ASK_CONFIG_PROMPT`,
});

let dir: string;
let path: string;

beforeEach(async () => {
  resetProfiles();
  resetConfigCache();
  await primeDefaultConfig();
  dir = mkdtempSync(join(tmpdir(), "pi-ch-order-"));
  path = join(dir, "harness-state.profiles.json");
  setProfilesPath(path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The harness's handlers, registered the way entry.ts registers them, and
 *  its session_start run for MODEL, so the profile is the one in effect. */
async function harnessHandlers() {
  writeFileSync(path, serializeProfilesFile([PROFILE]), "utf8");
  reconstruct([]);
  const f = makeFakePi([]);
  const state = { active: [...BASE] };
  Object.assign(f.pi, {
    getActiveTools: () => [...state.active],
    setActiveTools: (names: string[]) => {
      state.active = [...names];
    },
    getAllTools: () => state.active.map((name) => ({ name })),
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => {},
  });
  registerInjection(f.pi);
  const base = f.ctx();
  const harnessCtx = {
    model: MODEL,
    cwd: "/p",
    sessionManager: { getBranch: () => [] },
    ui: { ...base.ui, notify: () => {} },
  };
  await startProfiles(f.pi, { ...harnessCtx, ui: harnessCtx.ui });
  // The handler's ctx is pi's (the runner's createContext), plus what the
  // harness reads that this test's runner does not provide.
  const wrap =
    (h: Handler): Handler =>
    async (event, c) =>
      h(event, { ...(c as object), ...harnessCtx });
  return {
    before_agent_start: (f.handlers.get("before_agent_start") ?? []).map(wrap),
    context_with_system: (f.handlers.get("context_with_system") ?? []).map(wrap),
  };
}

/** One run through pi's real runner: `before` in load order, the harness
 *  where `harnessIndex` puts it, and what the request would carry: the forced
 *  prompt when a handler set one, else the sections the options build. */
async function run(
  order: ("ask" | "harness" | "noop")[],
): Promise<{ text: string; sections: Record<string, string>; tools: string[] }> {
  const [ExtensionRunner, prompt] = await Promise.all([runnerOracle(), promptOracle()]);
  const harness = await harnessHandlers();
  const noop: Handler = async () => undefined;
  const list = order.map((name, i) =>
    name === "harness"
      ? extension("/harness/entry.js", harness)
      : name === "ask"
        ? extension("/pi-ask/index.ts", { before_agent_start: [forcingHandler] })
        : extension(`/noop-${i}.ts`, { before_agent_start: [noop] }),
  );
  const runtime: Record<string, unknown> = {
    getThinkingLevel: () => "medium",
    setThinkingLevel: () => {},
  };
  const runner = new ExtensionRunner(list, runtime, "/p", undefined);
  runtime.createContext = () => runner.createContext();
  const errors: string[] = [];
  runner.onError((e: { error: string }) => errors.push(e.error));
  let result: { systemPromptOptions: Record<string, unknown> };
  try {
    result = await runner.emitBeforeAgentStart(
      { type: "before_agent_start", messageType: "user", prompt: "hi" },
      baseOptions(),
    );
  } catch (error) {
    // The load order is the variable of this file: name it, or a thrown
    // handler reads like a failure of the harness.
    throw new Error(`emitBeforeAgentStart threw for load order [${order.join(", ")}]`, {
      cause: error,
    });
  }
  expect(errors, `handler errors for load order [${order.join(", ")}]`).toEqual([]);
  const options = result.systemPromptOptions;
  const forced = options.forceSystemPrompt as string | undefined;
  return {
    text: forced ?? prompt.buildSystemPrompt(options),
    sections: forced ? {} : prompt.buildSystemPromptSections(options),
    tools: [...(options.selectedTools as string[])],
  };
}

describe("model profile against the extension load order", () => {
  it("harness first: docs, skills, the owner's append text and project_context are gone, the profile's rules are in, the tools are the profile's", async () => {
    const r = await run(["harness", "ask"]);
    expect(r.text).not.toContain("Pi documentation");
    expect(r.text).not.toContain("<skills>");
    expect(r.text).not.toContain(OWNER_APPEND);
    expect(r.text).not.toContain("project_instructions");
    expect(r.text).toContain(PROFILE_APPEND);
    expect(r.tools).toEqual(ALLOWED);
  });

  it("a no-op extension before the harness changes nothing", async () => {
    const r = await run(["noop", "harness"]);
    expect(r.sections.docs?.length ?? 0).toBeLessThanOrEqual(20);
    // A blocked section stays as a stub (the diff lever, profile-runtime.ts):
    // the tag, one blank line, nothing of the owner's text.
    expect(r.sections.project_context?.length ?? 0).toBeLessThanOrEqual(40);
    expect(r.sections.project_context).not.toContain("project_instructions");
    expect(r.text).not.toContain(OWNER_APPEND);
    expect(r.text).toContain(PROFILE_APPEND);
    expect(r.tools).toEqual(ALLOWED);
  });

  it("a forcing extension (pi-ask) BEFORE the harness: the profile still reaches the model", async () => {
    const r = await run(["ask", "harness"]);
    // pi-ask's own text stays: the harness replaces the stale render, not the other extension's work.
    expect(r.text).toContain("PI_ASK_CONFIG_PROMPT");
    expect(r.text).not.toContain("Pi documentation");
    expect(r.text).not.toContain("<skills>");
    expect(r.text).not.toContain(OWNER_APPEND);
    expect(r.text).not.toContain("project_instructions");
    expect(r.text).toContain(PROFILE_APPEND);
    expect(r.tools).toEqual(ALLOWED);
  });
});

// The flat-text half on its own. The runner tests above reach it only through
// the `ask` path (appendSystem set, `blocks.sections` set), so the two early
// returns, the empty-skills rule and the append spacing are pinned here.
describe("patchForcedPrompt", () => {
  type Options = Parameters<typeof patchForcedPrompt>[0];
  /** A full options record: the policy reads only forceSystemPrompt and skills. */
  function opts(forceSystemPrompt: string | undefined, skills: (typeof SKILL)[]): Options {
    return {
      forceSystemPrompt,
      skills,
      contextFiles: [],
      appendSystemPrompt: "",
    } as unknown as Options;
  }
  // pi's layout: the preamble, then the sections, `<addendum>` (the owner's
  // APPEND_SYSTEM) last.
  const ADDENDUM_BLOCK = "<addendum>\nOWNER APPEND SYSTEM: be terse.\n</addendum>";
  const text = [
    "You are a coding assistant.",
    "<project_context>\n# Repo\n</project_context>",
    "<skills>\n- svelte5\n</skills>",
    ADDENDUM_BLOCK,
  ].join("\n\n");
  const RULES = profileAddendum(PROFILE);

  it("returns false and leaves the options alone without a forced prompt", () => {
    const options = opts(undefined, [SKILL]);
    expect(patchForcedPrompt(options, PROFILE)).toBe(false);
    expect(options.forceSystemPrompt).toBeUndefined();
  });

  it("cuts every blocked section and the empty skill list, then appends the profile's rules once", () => {
    const options = opts(text, []);
    expect(patchForcedPrompt(options, PROFILE)).toBe(true);
    const out = options.forceSystemPrompt as string;
    expect(out).toBe(`You are a coding assistant.\n\n${RULES}`);
    expect(out).not.toContain("project_context");
    expect(out).not.toContain("<skills>");
    expect(out).not.toContain(OWNER_APPEND);
  });

  it("keeps the skill block when the profile hides no skill", () => {
    const options = opts(text, [SKILL]);
    expect(patchForcedPrompt(options, PROFILE)).toBe(true);
    expect(options.forceSystemPrompt).toContain("<skills>");
  });

  it("puts ONE blank line before the rules when the cut block ended the text", () => {
    // `<addendum>` is pi's last section. Its separator must not double with
    // the one the append adds (the PR's first head produced four newlines).
    const options = opts(`PREAMBLE.\n\n${ADDENDUM_BLOCK}`, []);
    patchForcedPrompt(options, PROFILE);
    expect(options.forceSystemPrompt).toBe(`PREAMBLE.\n\n${RULES}`);
    expect(options.forceSystemPrompt).not.toContain("\n\n\n");
  });

  it("returns false when the forced text already follows the profile", () => {
    const once = opts(text, []);
    patchForcedPrompt(once, PROFILE);
    const applied = once.forceSystemPrompt as string;
    const again = opts(applied, []);
    expect(patchForcedPrompt(again, PROFILE)).toBe(false);
    expect(again.forceSystemPrompt).toBe(applied);
  });

  it("a section name that matches nothing changes nothing (idempotent strip)", () => {
    // The guard behind the `text === forced` return: a name absent from the
    // text must not make the two differ.
    const bare = {
      ...PROFILE,
      appendSystem: undefined,
      blocks: { sections: [] },
    } as unknown as ModelProfile;
    expect(stripSectionBlocks("plain text", ["skills"])).toBe("plain text");
    const options = opts(stripSectionBlocks(text, ["not-there"]), [SKILL]);
    const before = options.forceSystemPrompt as string;
    expect(before).toBe(text);
    expect(patchForcedPrompt(options, bare)).toBe(false);
    expect(options.forceSystemPrompt).toBe(before);
  });
});
