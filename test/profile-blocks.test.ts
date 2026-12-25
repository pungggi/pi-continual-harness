// Model profiles, `blocks` at the request (docs/PLAN-model-profiles.md,
// section 12): what the `context_with_system` handler does to the transcript
// pi hands it. The pure helpers are covered in test/model-profiles.test.ts.
// This file runs the REGISTERED handler on top of the session flow that makes
// a profile the one in effect (sidecar → session_start → before_agent_start),
// so every assertion is about what the model would be sent.
//
// Shape under test (Pi 1.6.0 and 1.11.0, `dist/core/system-prompt.js`,
// buildSystemPromptState): the leading system message has `content` "" and a
// `sections` record (name → `<name>…</name>`); a later system message patches
// sections by name. Pi runs every `context` handler first, then
// `context_with_system` on what they left (`extensions/runner.js`, emitContext).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfigCache } from "../src/config.js";
import { registerInjection, resetInjectionStats } from "../src/inject.js";
import { resetProfiles, setProfilesPath, startProfiles } from "../src/profile-runtime.js";
import {
  PROFILE_SOURCE_TOOL,
  serializeProfilesFile,
  type ModelProfile,
  type ProfileFields,
} from "../src/profiles.js";
import { reconstruct, STATE_ENTRY } from "../src/store.js";
import type { HarnessItem, HarnessState } from "../src/types.js";
import { makeFakePi, primeDefaultConfig } from "./helpers.js";

/** The model of the session; every profile below is keyed to it. */
const MODEL = { provider: "test", id: "cheap" };
/** The tools of the session before any profile. */
const BASE = ["read", "bash", "edit", "write"];

const stored = (fields: ProfileFields): ModelProfile => ({
  key: `${MODEL.provider}/${MODEL.id}`,
  source: PROFILE_SOURCE_TOOL,
  createdAt: 1,
  updatedAt: 2,
  ...fields,
});

/** A prompt section as Pi wraps every one but the preamble. */
const tag = (name: string, ...lines: string[]): string =>
  `<${name}>\n${lines.join("\n")}\n</${name}>`;

/** The sections of a prompt, in Pi's order. `context_search_guidelines` and
 *  `house_rules` stand for sections another extension adds. */
const SECTIONS: Record<string, string> = {
  preamble: "You are a coding agent.",
  tools: tag("tools", "### read", "Reads a file.", "### bash", "Runs a command."),
  docs: tag("docs", "AGENTS.md", '<file path="AGENTS.md">', "Run npm run check.", "</file>"),
  context_search_guidelines: tag(
    "context_search_guidelines",
    "Search before you read.",
    "Expand a hit before you cite it.",
  ),
  house_rules: tag("house_rules", "rule 1", "rule 2", "rule 3", "rule 4"),
  cwd: tag("cwd", "/p"),
};

type Msg = Record<string, unknown> & { role: string };

/** The leading system message as Pi builds it. `flat` is a prompt an
 *  extension added as text instead. */
const system = (sections: Record<string, string> = SECTIONS, flat?: string): Msg => ({
  role: "system",
  content: flat ?? "",
  ...(flat === undefined ? { sections } : {}),
  timestamp: 1,
});
const USER: Msg = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 2 };
/** The message pi-context-engine adds before each run. */
const BOOTSTRAP: Msg = {
  role: "custom",
  customType: "context-engine-bootstrap",
  content: "bootstrap",
  display: false,
  timestamp: 3,
};
const NOTICE: Msg = {
  role: "custom",
  customType: "reminders-due",
  content: "n",
  display: true,
  timestamp: 4,
};
const ASSISTANT: Msg = {
  role: "assistant",
  content: [{ type: "text", text: "hello" }],
  timestamp: 5,
};

/** A session branch that holds one shared harness item. */
function seededBranch(): unknown[] {
  const item: HarnessItem = {
    id: "h_shared",
    kind: "memory",
    content: "run npm run check before every push",
    evidence: "e",
    importance: 0.5,
    active: true,
    createdAt: 1,
    updatedAt: 1,
    ownerModel: "zai/glm-5.3",
    audience: "shared",
  };
  return [
    { type: "custom", customType: STATE_ENTRY, data: { state: { items: [item] } as HarnessState } },
  ];
}

interface Request {
  messages?: Msg[];
}

/** One session: the sidecar, a fake pi with what a profile transition
 *  touches, the registered injection handlers, and session_start plus
 *  before_agent_start fired for MODEL. `request` is one provider request:
 *  what the context_with_system handler returns for `messages`. */
async function session(profiles: ModelProfile[], branch: unknown[] = []) {
  writeFileSync(path, serializeProfilesFile(profiles), "utf8");
  reconstruct(branch);
  const f = makeFakePi(branch);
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
  // The ctx session_start gets: its notify is typed as profile-runtime's Notify wants it.
  const notifications: Array<{ msg: string; level: string }> = [];
  const notify = (msg: string, level: "error" | "info" | "warning" = "info"): void => {
    notifications.push({ msg, level });
  };
  const ctx = { ...base, model: MODEL, ui: { ...base.ui, notify } };
  await startProfiles(f.pi, ctx);
  await f.fire(
    "before_agent_start",
    {
      type: "before_agent_start",
      messageType: "user",
      systemPrompt: "BASE",
      prompt: "hi",
      systemPromptOptions: {
        appendSystemPrompt: "",
        contextFiles: [],
        skills: [],
        selectedTools: [...BASE],
      },
    },
    ctx,
  );
  const request = async (messages: Msg[]): Promise<Request | undefined> =>
    (await f.fire("context_with_system", { messages }, ctx))[0] as Request | undefined;
  return { f, ctx, request, notifications };
}

/** The sections a returned request still carries. */
const keptSections = (ret: Request | undefined): string[] =>
  Object.keys(ret?.messages?.[0]?.sections as Record<string, string>);

// ---- Pi's system prompt builder (the oracle of the shape under test) --------

/** The slice of dist/core/system-prompt.js this file uses (not a package export). */
interface PromptState {
  content: string;
  sections: Record<string, string>;
}
let oracle: Promise<{ buildSystemPromptState(input: unknown): PromptState }> | undefined;
function promptOracle() {
  oracle ??= import(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js",
      import.meta.url,
    ).href
  ) as Promise<{ buildSystemPromptState(input: unknown): PromptState }>;
  return oracle;
}

// ---- the sidecar (a temp file per test) --------------------------------------

let dir: string;
let path: string;

beforeEach(async () => {
  resetProfiles();
  resetInjectionStats();
  resetConfigCache();
  // Never the developer's real harness.json (test/helpers.ts).
  await primeDefaultConfig();
  dir = mkdtempSync(join(tmpdir(), "pi-ch-blocks-"));
  path = join(dir, "harness-state.profiles.json");
  setProfilesPath(path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetConfigCache();
});

// ---- tests -------------------------------------------------------------------

describe("blocks.sections: what the request keeps", () => {
  const cut = [
    stored({ blocks: { sections: ["docs", "context_search_guidelines", "house_rules"] } }),
  ];

  it("drops a Pi section, a custom one and a multi-line block from the leading system message, and nothing else", async () => {
    const { request } = await session(cut);
    const input = system();
    const ret = await request([input, USER]);
    expect(keptSections(ret)).toEqual(["preamble", "tools", "cwd"]);
    expect(ret?.messages?.[0]).toEqual({
      role: "system",
      content: "",
      sections: { preamble: SECTIONS.preamble, tools: SECTIONS.tools, cwd: SECTIONS.cwd },
      timestamp: 1,
    });
    // The request pi sent is never edited; the other messages are not rebuilt.
    expect(input.sections).toEqual(SECTIONS);
    expect(ret?.messages?.[1]).toBe(USER);
  });

  it("drops the same name from a later patch, so the section cannot come back; a patch left empty is left out", async () => {
    const { request } = await session(cut);
    const rules = tag("rules", "Be terse.");
    const patch = {
      role: "system",
      content: "",
      timestamp: 9,
      sections: { docs: tag("docs", "NEW"), rules },
    };
    const onlyDocs = {
      role: "system",
      content: "",
      timestamp: 10,
      sections: { docs: tag("docs", "AGAIN") },
    };
    const ret = await request([system(), USER, patch, onlyDocs]);
    expect(ret?.messages).toHaveLength(3);
    expect(ret?.messages?.[2]).toEqual({
      role: "system",
      content: "",
      timestamp: 9,
      sections: { rules },
    });
  });

  it("cuts a section another extension added as flat text", async () => {
    const { request } = await session(cut);
    const addendum = tag("addendum", "OWNER TEXT");
    const cwd = tag("cwd", "/p");
    const flat = `${addendum}\n\n${tag("house_rules", "rule 1", "rule 2", "rule 3")}\n\n${cwd}`;
    const ret = await request([system(SECTIONS, flat), USER]);
    expect(ret?.messages?.[0]).toEqual({
      role: "system",
      content: `${addendum}\n\n${cwd}`,
      timestamp: 1,
    });
  });

  it("never cuts the preamble: it has no tag, so no profile can name it", async () => {
    // Validation refuses "preamble" (model-profiles.test.ts). A stored entry
    // that has it anyway, from a hand edit, is dropped at the read with the
    // warning, and nothing is cut.
    const { request, notifications } = await session([
      stored({ blocks: { sections: ["preamble"] } }),
    ]);
    expect(notifications).toEqual([
      {
        level: "warning",
        msg: expect.stringContaining(
          "1 invalid profile(s) dropped. No profile applies until the file is fixed.",
        ),
      },
    ]);
    expect(await request([system(), USER])).toBeUndefined();
  });
});

describe("blocks.messages: what the request keeps", () => {
  const hidden = [stored({ blocks: { messages: ["context-engine-*"] } })];

  it("leaves out the custom messages whose customType matches a glob; every other message stays", async () => {
    const { request } = await session(hidden);
    const ret = await request([system(), USER, BOOTSTRAP, ASSISTANT, NOTICE]);
    expect(ret?.messages).toEqual([system(), USER, ASSISTANT, NOTICE]);
    expect(ret?.messages?.[3]).toBe(NOTICE);
  });

  it("an exact name hides that type only", async () => {
    const { request } = await session([stored({ blocks: { messages: ["reminders-due"] } })]);
    const ret = await request([BOOTSTRAP, NOTICE]);
    expect(ret?.messages).toEqual([BOOTSTRAP]);
  });

  it("a profile with no `messages` list keeps every message", async () => {
    const { request } = await session([stored({ blocks: { sections: ["docs"] } })]);
    const ret = await request([system(), USER, BOOTSTRAP, NOTICE]);
    expect(ret?.messages?.slice(1)).toEqual([USER, BOOTSTRAP, NOTICE]);
    expect(ret?.messages?.[1]).toBe(USER);
  });
});

describe("both lists, the harness block, and no blocks at all", () => {
  it("applies both lists in one request", async () => {
    const { request } = await session([
      stored({ blocks: { sections: ["docs"], messages: ["context-engine-*"] } }),
    ]);
    const ret = await request([system(), BOOTSTRAP, USER, NOTICE]);
    expect(keptSections(ret)).toEqual([
      "preamble",
      "tools",
      "context_search_guidelines",
      "house_rules",
      "cwd",
    ]);
    expect(ret?.messages?.slice(1)).toEqual([USER, NOTICE]);
  });

  it("still injects the harness block while blocks are active", async () => {
    const { request } = await session(
      [stored({ blocks: { sections: ["docs"], messages: ["context-engine-*"] } })],
      seededBranch(),
    );
    const ret = await request([system(), USER, BOOTSTRAP]);
    const sys = ret?.messages?.[0];
    expect(sys?.role).toBe("system");
    expect(String(sys?.content)).toContain("## Continual Harness state");
    expect(String(sys?.content)).toContain("[h_shared] run npm run check before every push");
    expect(keptSections(ret)).not.toContain("docs");
    expect(ret?.messages?.slice(1)).toEqual([USER]);
  });

  it("without blocks it returns what it returns without a profile", async () => {
    const plain = [
      stored({ appendSystem: "Be terse.", tools: { deny: ["write"] }, thinkingLevel: "high" }),
    ];
    const messages = (): Msg[] => [system(), USER, BOOTSTRAP];

    // Something to inject: the harness block, and nothing else changed.
    const bare = await session([], seededBranch());
    const profiled = await session(plain, seededBranch());
    const a = await bare.request(messages());
    const b = await profiled.request(messages());
    expect(b).toEqual(a);
    expect(keptSections(a)).toEqual(Object.keys(SECTIONS));
    expect(String(a?.messages?.[0]?.content)).toContain("## Continual Harness state");
    expect(a?.messages?.slice(1)).toEqual([USER, BOOTSTRAP]);
    expect(a?.messages?.[1]).toBe(USER);

    // Nothing to inject: undefined, so pi sends its own transcript.
    const emptyBare = await session([]);
    const emptyProfiled = await session([stored({})]);
    expect(await emptyProfiled.request(messages())).toBeUndefined();
    expect(await emptyBare.request(messages())).toBeUndefined();
  });
});

describe("the order against other extensions", () => {
  it("cuts a message that another extension's `context` handler added again before this hook", async () => {
    const { f, ctx, request } = await session([
      stored({ blocks: { messages: ["context-engine-*"] } }),
    ]);
    // Pi (runner.js, emitContext): every `context` handler sees the conversation
    // without the system messages and may return a changed list;
    // context_with_system then sees the full transcript. The second handler
    // here is that extension (pi-context-engine re-injects its bootstrap).
    f.handlers.set("context", [
      (event?: unknown) => ({
        messages: [...(event as { messages: Msg[] }).messages, BOOTSTRAP],
      }),
    ]);
    const [after] = (await f.fire("context", { messages: [USER] }, ctx)) as Array<{
      messages: Msg[];
    }>;
    expect(after?.messages).toEqual([USER, BOOTSTRAP]);
    const ret = await request([system(), ...(after?.messages ?? [])]);
    expect(ret?.messages).toEqual([system(), USER]);
  });
});

describe("the shape the cut relies on", () => {
  it("Pi's own system prompt state: empty content, the sections by name; the cut takes the named ones out", async () => {
    const o = await promptOracle();
    // Pi spreads this state into its system message; the role is what makes
    // the cut look at the message at all.
    const state: Msg = {
      role: "system",
      ...o.buildSystemPromptState({
        appendSystemPrompt: "OWNER TEXT",
        contextFiles: [{ path: "/p/AGENTS.md", content: "a" }],
        skills: [{ name: "svelte5", description: "s", filePath: "/skills/svelte5/SKILL.md" }],
        selectedTools: ["read"],
        cwd: "/p",
        toolSnippets: { read: "r" },
      }),
    };
    expect(state.content).toBe("");
    const names = Object.keys(state.sections as PromptState["sections"]);
    expect(names).toEqual([
      "preamble",
      "tools",
      "rules",
      "docs",
      "addendum",
      "project_context",
      "skills",
      "cwd",
    ]);

    const { request } = await session([stored({ blocks: { sections: ["docs", "skills"] } })]);
    const ret = await request([state, USER]);
    expect(keptSections(ret)).toEqual(names.filter((n) => n !== "docs" && n !== "skills"));
  });
});
