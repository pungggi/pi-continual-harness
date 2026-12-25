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
  serializeProfilesFile,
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

interface Sectioned {
  sections: Record<string, string>;
  content?: string;
}
interface PiPrompt {
  buildSystemPromptSections(input: unknown): Record<string, string>;
  buildSystemPrompt(input: unknown): string;
}
interface PiRunner {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new (extensions: unknown[], runtime: unknown, cwd: string): { emitBeforeAgentStart(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    trigger: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<{ systemPromptOptions: any }> };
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

type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>;

/** An extension as the runner lists it: a path and its handlers by event. */
const extension = (path: string, handlers: Record<string, Handler[]>) => ({
  path,
  handlers: new Map(Object.entries(handlers)),
});

/** pi-ask's handler, as installed (src/index.ts): it returns the current
 *  prompt plus its own text, which pi stores as `forceSystemPrompt`. */
const forcingHandler: Handler = async (event) => ({
  systemPrompt: `${event.systemPrompt as string}\n\nPI_ASK_CONFIG_PROMPT`,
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
  const runner = new ExtensionRunner(list, runtime, "/p");
  runtime.createContext = () => runner.createContext();
  const errors: string[] = [];
  runner.onError((e: { error: string }) => errors.push(e.error));
  const result = await runner.emitBeforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "hi" },
    baseOptions(),
  );
  expect(errors).toEqual([]);
  const options = result.systemPromptOptions;
  const forced = options.forceSystemPrompt as string | undefined;
  return {
    text: forced ?? prompt.buildSystemPrompt(options),
    sections: forced ? {} : prompt.buildSystemPromptSections(options),
    tools: [...options.selectedTools],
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
