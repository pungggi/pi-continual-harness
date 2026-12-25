// Model profiles, the SESSION half (docs/PLAN-model-profiles.md, section 9):
// what runs at session_start, on a model switch and at before_agent_start —
// apply and restore, the `harness-profile` session entry that survives a
// restart, the thinking level, the prompt patch against Pi's real section
// builder, the sidecar round trip through the tool, `/harness profiles`, and
// the registration of the entry points. The pure half (key rule, validator,
// file format, planners) is test/model-profiles.test.ts.
//
// A fake pi holds the three things a transition touches — the active tools,
// the thinking level and the session entries — so every assertion below is
// "which call reached pi, with what". The sidecar is a temp file per test.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import continualHarness from "../src/entry.js";
import { runHarnessCommand } from "../src/harness.js";
import {
  PROFILE_ENTRY,
  ProfilesFileUnusableError,
  applyProfileToRun,
  currentModelKey,
  deleteProfile,
  executeModelProfile,
  getAppliedRemovals,
  listProfiles,
  loadProfiles,
  onModelSelect,
  profilesLoadWarning,
  putProfile,
  readAppliedEntry,
  resetProfiles,
  setProfilesPath,
  startProfiles,
  type ModelLike,
} from "../src/profile-runtime.js";
import {
  PROFILE_SOURCE_TOOL,
  serializeProfilesFile,
  type ModelProfile,
  type ProfileFields,
  type ThinkingLevel,
} from "../src/profiles.js";
import { MODEL_PROFILE_TOOL, THINKING_LEVEL_VALUES } from "../src/schemas.js";
import { registerTools } from "../src/tools.js";

type Handler = (event?: unknown, ctx?: unknown) => unknown | Promise<unknown>;
type Entry = { type: string; customType: string; data: unknown };
type Notification = { msg: string; level: string };

/** The tools of a session without profiles. model_profile is among them. */
const BASE = ["read", "bash", "edit", "write", MODEL_PROFILE_TOOL];
/** BASE without model_profile: what a model without a profile keeps. */
const UNPROFILED = BASE.filter((name) => name !== MODEL_PROFILE_TOOL);
/** Tools of the baseline MCP server "legacy". */
const LEGACY = ["mcp__legacy__ls", "mcp__legacy__get"];

const CHEAP: ModelLike = { provider: "test", id: "cheap" };
const FULL: ModelLike = { provider: "test", id: "full" };
const FAST: ModelLike = { provider: "test", id: "fast" };

const stored = (key: string, fields: ProfileFields = {}): ModelProfile => ({
  key,
  source: PROFILE_SOURCE_TOOL,
  createdAt: 1,
  updatedAt: 2,
  ...fields,
});

/** Tool lists as Pi treats them: a set, so the order of a restore is free. */
const sets = (lists: string[][]): string[][] => lists.map((l) => [...l].sort());

const entry = (data: unknown): Entry => ({ type: "custom", customType: PROFILE_ENTRY, data });

/** A pi that records every call a profile transition can make. `state` is
 *  what pi hands back: the active tools, the thinking level and the names of
 *  the registered tools (`getAllTools`, for the tool's no-effect notes). */
function fakePi(activeTools: string[], level: ThinkingLevel = "medium") {
  const state = { active: [...activeTools], level, registered: [...activeTools] };
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Record<string, unknown>>();
  const registrations: string[] = [];
  const entries: Entry[] = [];
  const setTools: string[][] = [];
  const setLevels: ThinkingLevel[] = [];
  const pi = {
    on: (ev: string, h: Handler) => {
      handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
    },
    registerTool: (def: Record<string, unknown>) => {
      registrations.push(def.name as string);
      tools.set(def.name as string, def);
    },
    registerCommand: () => {},
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => [...state.active],
    setActiveTools: (names: string[]) => {
      setTools.push(names);
      state.active = [...names];
    },
    getAllTools: () => state.registered.map((name) => ({ name })),
    getThinkingLevel: () => state.level,
    setThinkingLevel: (next: ThinkingLevel) => {
      setLevels.push(next);
      state.level = next;
    },
  };
  return {
    pi: pi as unknown as ExtensionAPI,
    handlers,
    tools,
    registrations,
    entries,
    setTools,
    setLevels,
    state,
  };
}

/** A session_start ctx: the model Pi selected and the session branch. */
function startCtx(model: ModelLike | undefined, branch: unknown[] = []) {
  const notifications: Notification[] = [];
  const ctx = {
    model,
    ui: {
      notify: (msg: string, level: "error" | "info" | "warning" = "info"): void => {
        notifications.push({ msg, level });
      },
    },
    sessionManager: { getBranch: () => branch },
  };
  return {
    ctx,
    notifications,
    start: (pi: ExtensionAPI): Promise<void> => startProfiles(pi, ctx),
  };
}

/** A ctx for the /harness command: only `ui.notify` is reached. */
function commandCtx() {
  const notifications: Notification[] = [];
  const ctx = {
    ui: {
      notify: (msg: string, level: "error" | "info" | "warning" = "info"): void => {
        notifications.push({ msg, level });
      },
    },
  };
  return { ctx: ctx as unknown as ExtensionCommandContext, notifications };
}

// ---- the sidecar (a temp file per test) --------------------------------------

let dir: string;
let path: string;

beforeEach(() => {
  resetProfiles();
  dir = mkdtempSync(join(tmpdir(), "pi-ch-profiles-"));
  path = join(dir, "harness-state.profiles.json");
  setProfilesPath(path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The sidecar as an earlier session left it. */
function sidecar(...profiles: ModelProfile[]): void {
  writeFileSync(path, serializeProfilesFile(profiles), "utf8");
}

const readSidecar = (): { version: number; profiles: ModelProfile[] } =>
  JSON.parse(readFileSync(path, "utf8"));

// ---- the model_profile tool, called directly ---------------------------------

interface Result {
  content: Array<{ text: string }>;
  details: { result: Record<string, unknown>; notes: string[] };
}

const text = (r: { content: unknown }): string =>
  (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");

/** Call the tool through a registered definition. */
function through(tool: Record<string, unknown> | undefined, params: unknown): Promise<Result> {
  const execute = tool?.execute as unknown as (id: unknown, p: unknown) => Promise<Result>;
  return execute(undefined, params);
}

// ---- Pi's system prompt builder (the oracle of the prompt patch) -------------

/** The slice of Pi's dist/core/system-prompt.js this file uses. The two
 *  functions are not package exports, so the test deep-imports them. */
interface PromptOracle {
  buildSystemPromptSections(input: Record<string, unknown>): Record<string, string>;
  diffSystemPromptSections(
    previous: Record<string, string>,
    current: Record<string, string>,
  ): Record<string, string | null> | undefined;
}
let oracle: Promise<PromptOracle> | undefined;
function promptOracle(): Promise<PromptOracle> {
  // vitest rewrites import.meta, so import.meta.resolve is not available here:
  // the URL is built from this file, as test/model-groups.test.ts does.
  oracle ??= import(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js",
      import.meta.url,
    ).href
  ) as Promise<PromptOracle>;
  return oracle;
}

/** The sections a profile's run changed, by Pi's own diff. */
async function changedKeys(before: Record<string, unknown>, after: object): Promise<string[]> {
  const o = await promptOracle();
  const previous = o.buildSystemPromptSections(before);
  const current = o.buildSystemPromptSections(after as Record<string, unknown>);
  return Object.keys(o.diffSystemPromptSections(previous, current) ?? {}).sort();
}

/** One run's prompt options as Pi hands them to before_agent_start. `cwd`
 *  and `toolSnippets` are not profile fields: they prove the patch spares
 *  them. */
function runOptions() {
  return {
    appendSystemPrompt: "OWNER TEXT",
    contextFiles: [
      { path: "/p/AGENTS.md", content: "a" },
      { path: "/p/notes/TODO.md", content: "t" },
    ],
    skills: [
      { name: "svelte5", description: "s", filePath: "/skills/svelte5/SKILL.md" },
      { name: "android", description: "a", filePath: "/skills/android/SKILL.md" },
    ],
    selectedTools: [...BASE],
    cwd: "/p",
    toolSnippets: { read: "r", bash: "b", edit: "e", write: "w" },
  };
}

/** The sections Pi builds for options that a profile never touched. */
const untouched = (): Record<string, unknown> => runOptions();

describe("apply at session_start", () => {
  it("a model without a profile loses model_profile at session_start, and the entry records it", async () => {
    const f = fakePi([...BASE, ...LEGACY]);
    const { notifications, start } = startCtx(CHEAP);
    await start(f.pi);
    expect(f.setTools).toEqual([[...UNPROFILED, ...LEGACY]]);
    expect(f.setLevels).toEqual([]);
    expect(f.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
    expect(notifications).toEqual([]);
    expect(getAppliedRemovals()).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });
    expect(currentModelKey()).toBe("test/cheap");
  });

  it("is quiet when model_profile is not active, without a profile and without a recorded entry: no call reaches pi", async () => {
    const f = fakePi(["read", "bash"]); // a session started with --tools read,bash
    const { notifications, start } = startCtx(CHEAP);
    await start(f.pi);
    expect(f.setTools).toEqual([]);
    expect(f.setLevels).toEqual([]);
    expect(f.entries).toEqual([]);
    expect(notifications).toEqual([]);
    expect(getAppliedRemovals()).toEqual({ removedTools: [] });
    expect(currentModelKey()).toBe("test/cheap");
  });

  it("a model with a profile keeps model_profile; one that lost it gets it back at the next session start", async () => {
    sidecar(stored("test/cheap", { tools: { deny: ["write"] } }));
    // Session 1: a model without the profile, model_profile active.
    const first = fakePi([...BASE, ...LEGACY]);
    await startCtx(FULL).start(first.pi);
    expect(first.setTools).toEqual([[...UNPROFILED, ...LEGACY]]);
    expect(first.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);

    // Session 2: Pi replays the loadout without it; the entry names it, so the
    // model with the profile has the tool again. Tools that stay keep their
    // order; the one that comes back is appended.
    resetProfiles();
    const second = fakePi([...UNPROFILED, ...LEGACY]);
    await startCtx(CHEAP, first.entries).start(second.pi);
    expect(second.setTools).toEqual([["read", "bash", "edit", ...LEGACY, MODEL_PROFILE_TOOL]]);
    expect(second.entries).toEqual([entry({ removedTools: ["write"] })]);
    expect(getAppliedRemovals()).toEqual({ removedTools: ["write"] });
  });

  it("applies the profile of ctx.model before the first run and records what it took away", async () => {
    sidecar(
      stored("test/cheap", {
        appendSystem: "Be terse.",
        tools: { deny: ["write"] },
        mcp: { disable: ["legacy"] },
        thinkingLevel: "high",
      }),
    );
    const f = fakePi([...BASE, ...LEGACY]);
    const { notifications, start } = startCtx(CHEAP);
    await start(f.pi);
    expect(f.setTools).toEqual([["read", "bash", "edit", MODEL_PROFILE_TOOL]]);
    expect(f.setLevels).toEqual(["high"]);
    const applied = {
      removedTools: ["write", ...LEGACY],
      thinking: { level: "high", previous: "medium" },
    };
    expect(f.entries).toEqual([entry(applied)]);
    expect(getAppliedRemovals()).toEqual(applied);
    expect(notifications).toEqual([]);
  });

  it("rule 2: a profile with tools.allow = ['read'] hides model_profile too; the human surfaces stay", async () => {
    sidecar(stored("test/cheap", { tools: { allow: ["read"] } }));
    const f = fakePi([...BASE]);
    await startCtx(CHEAP).start(f.pi);
    expect(f.setTools).toEqual([["read"]]);
    const applied = { removedTools: ["bash", "edit", "write", MODEL_PROFILE_TOOL] };
    expect(f.entries).toEqual([entry(applied)]);
    expect(getAppliedRemovals()).toEqual(applied);

    // Human surface 1: the sidecar file still holds the profile, as written.
    expect(readSidecar().profiles.map((p) => p.key)).toEqual(["test/cheap"]);

    // Human surface 2: `/harness profiles` still shows it, as the one in
    // effect and with every tool it removed, the profile tool included.
    const { ctx, notifications } = commandCtx();
    await runHarnessCommand(f.pi, "profiles", ctx);
    expect(notifications).toEqual([
      {
        level: "info",
        msg: [
          `1 model profile(s) in ${path}:`,
          "test/cheap (tool, updated 1970-01-01T00:00:00.002Z) tools.allow read",
          "Active model: test/cheap. Effective profile: test/cheap.",
          "Applied now: tools removed bash, edit, write, model_profile.",
          "Change a profile with the model_profile tool or /harness profiles put|delete; it applies at the next run or model switch, blocks already at the next request.",
        ].join("\n"),
      },
    ]);

    // The write path needs no active tool: a delete through the sidecar
    // gives the recorded tools back at the next run, but model_profile: the
    // model has no profile now (rule 1).
    expect(await deleteProfile("test/cheap")).toBe(true);
    expect(readSidecar().profiles).toEqual([]);
    const options = { ...runOptions(), selectedTools: ["read"] }; // what Pi hands now
    applyProfileToRun(f.pi, options, CHEAP, () => {});
    expect(options.selectedTools).toEqual([...UNPROFILED]);
    expect(f.entries).toEqual([entry(applied), entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
  });

  it("warns once when the sidecar is unusable: no profile applies, and model_profile leaves as for any model without one", async () => {
    writeFileSync(path, "{ not json", "utf8");
    const f = fakePi([...BASE]);
    const { notifications, start } = startCtx(CHEAP);
    await start(f.pi);
    expect(f.setTools).toEqual([UNPROFILED]);
    expect(f.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
    expect(notifications).toEqual([
      {
        msg: `Continual Harness: model profiles: ${path} it is not valid JSON. No profile applies until the file is fixed.`,
        level: "warning",
      },
    ]);
    expect(profilesLoadWarning()).toBe(
      "it is not valid JSON. No profile applies until the file is fixed.",
    );
    expect(listProfiles()).toEqual([]);
  });

  it("says the same when the file cannot be read at all", async () => {
    mkdirSync(path);
    mkdirSync(join(path, "occupied"));
    const { notifications, start } = startCtx(CHEAP);
    await start(fakePi([...BASE]).pi);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.msg).toContain(`${path} it could not be read (`);
    expect(notifications[0]?.level).toBe("warning");
  });
});

describe("tool application and restoration on model switch", () => {
  it("a model without a profile gets the recorded tools back but model_profile; the profile, tool included, applies again on the way back", async () => {
    // rule 2: an allow list keeps model_profile only when it names it
    sidecar(stored("test/cheap", { tools: { allow: ["read", "bash", MODEL_PROFILE_TOOL] } }));
    const f = fakePi([...BASE, ...LEGACY]);
    await startCtx(CHEAP).start(f.pi);
    const removed = ["edit", "write", ...LEGACY];
    expect(f.setTools).toEqual([["read", "bash", MODEL_PROFILE_TOOL]]);
    expect(f.entries).toEqual([entry({ removedTools: removed })]);

    await onModelSelect(f.pi, FULL, () => {});
    expect(sets(f.setTools)).toEqual(
      sets([
        ["read", "bash", MODEL_PROFILE_TOOL],
        [...UNPROFILED, ...LEGACY],
      ]),
    );
    expect(f.entries).toEqual([
      entry({ removedTools: removed }),
      entry({ removedTools: [MODEL_PROFILE_TOOL] }),
    ]);
    expect(getAppliedRemovals()).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });
    expect(currentModelKey()).toBe("test/full");

    await onModelSelect(f.pi, CHEAP, () => {});
    expect(sets(f.setTools)).toEqual(
      sets([
        ["read", "bash", MODEL_PROFILE_TOOL],
        [...UNPROFILED, ...LEGACY],
        ["read", "bash", MODEL_PROFILE_TOOL],
      ]),
    );
    expect(f.entries).toEqual([
      entry({ removedTools: removed }),
      entry({ removedTools: [MODEL_PROFILE_TOOL] }),
      entry({ removedTools: removed }),
    ]);
  });

  it("a switch that changes nothing reaches pi with neither tools nor entry", async () => {
    sidecar(stored("test/*", { tools: { deny: ["write"] } }));
    const f = fakePi([...BASE]);
    await startCtx(CHEAP).start(f.pi);
    expect(f.entries).toHaveLength(1);
    await onModelSelect(f.pi, FULL, () => {});
    expect(f.setTools).toHaveLength(1);
    expect(f.entries).toHaveLength(1);
    expect(currentModelKey()).toBe("test/full");
  });
});

describe("MCP application and restoration", () => {
  it("mcp.disable hides every tool of the server, and only while the profile applies", async () => {
    sidecar(stored("test/cheap", { mcp: { disable: ["my-server"] } }));
    const f = fakePi([...BASE, "mcp__my_server__ls", "mcp__other__ls"]);
    await startCtx(CHEAP).start(f.pi);
    expect(f.setTools).toEqual([[...BASE, "mcp__other__ls"]]);
    expect(getAppliedRemovals()).toEqual({ removedTools: ["mcp__my_server__ls"] });

    await onModelSelect(f.pi, FULL, () => {});
    expect(sets(f.setTools)).toEqual(
      sets([
        [...BASE, "mcp__other__ls"],
        [...UNPROFILED, "mcp__my_server__ls", "mcp__other__ls"],
      ]),
    );
    expect(getAppliedRemovals()).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });
  });
});

describe("resume after a restart through the session entry", () => {
  const profiled = ["read", "bash", "edit", MODEL_PROFILE_TOOL, ...LEGACY];

  it("restores exactly what the entry names, although Pi replayed the profiled loadout", async () => {
    sidecar(stored("test/cheap", { tools: { deny: ["write"] } }));
    const first = fakePi([...BASE, ...LEGACY]);
    await startCtx(CHEAP).start(first.pi);
    expect(first.setTools).toEqual([profiled]);

    // Session 2: a fresh module state; Pi starts with the tools it replayed.
    resetProfiles();
    const second = fakePi(profiled);
    await startCtx(FULL, first.entries).start(second.pi);
    expect(sets(second.setTools)).toEqual(sets([[...UNPROFILED, ...LEGACY]]));
    expect(second.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
  });

  it("keeps the profile of the resumed model without a second entry", async () => {
    sidecar(stored("test/cheap", { tools: { deny: ["write"] } }));
    const first = fakePi([...BASE]);
    await startCtx(CHEAP).start(first.pi);
    resetProfiles();
    const second = fakePi(profiled);
    await startCtx(CHEAP, first.entries).start(second.pi);
    expect(second.setTools).toEqual([]);
    expect(second.entries).toEqual([]);
    expect(getAppliedRemovals()).toEqual({ removedTools: ["write"] });
  });

  it("restores nothing without an entry: only model_profile leaves, as for any model without a profile", async () => {
    const f = fakePi(profiled);
    await startCtx(FULL).start(f.pi);
    expect(f.setTools).toEqual([profiled.filter((name) => name !== MODEL_PROFILE_TOOL)]);
    expect(f.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
  });

  it("readAppliedEntry: the last valid harness-profile entry of the branch wins", () => {
    const foreign = { type: "custom", customType: "harness-state", data: { removedTools: ["w"] } };
    expect(readAppliedEntry([])).toBeUndefined();
    expect(readAppliedEntry([null, undefined, foreign])).toBeUndefined();
    expect(readAppliedEntry([entry({ removedTools: "write" })])).toBeUndefined();
    expect(
      readAppliedEntry([entry({ removedTools: ["write"] }), entry({ removedTools: [] })]),
    ).toEqual({ removedTools: [] });
    expect(
      readAppliedEntry([
        entry({ removedTools: ["write", "write"], thinking: { level: "high", previous: "low" } }),
      ]),
    ).toEqual({ removedTools: ["write"], thinking: { level: "high", previous: "low" } });
    expect(
      readAppliedEntry([entry({ removedTools: [], thinking: { level: "ultra" } })]),
    ).toBeUndefined();
  });
});

describe("thinking level set and restored", () => {
  it("installs the level of each of Pi's seven values", async () => {
    for (const level of THINKING_LEVEL_VALUES) {
      resetProfiles();
      sidecar(stored("test/cheap", { thinkingLevel: level }));
      const f = fakePi([...BASE], level === "off" ? "max" : "off");
      await startCtx(CHEAP).start(f.pi);
      expect(f.setLevels, level).toEqual([level]);
      expect(f.entries, level).toEqual([
        entry({ removedTools: [], thinking: { level, previous: level === "off" ? "max" : "off" } }),
      ]);
    }
  });

  it("a model without a profile level gets the level from before the FIRST profile back", async () => {
    sidecar(
      stored("test/cheap", { thinkingLevel: "high" }),
      stored("test/fast", { thinkingLevel: "max" }),
    );
    const f = fakePi([...BASE], "medium");
    const notes: string[] = [];
    await startCtx(CHEAP).start(f.pi);
    expect(f.setLevels).toEqual(["high"]);
    await onModelSelect(f.pi, FAST, (m) => notes.push(m));
    expect(f.setLevels).toEqual(["high", "max"]);
    expect(f.entries.at(-1)?.data).toEqual({
      removedTools: [],
      thinking: { level: "max", previous: "medium" },
    });
    await onModelSelect(f.pi, FULL, (m) => notes.push(m));
    expect(f.setLevels).toEqual(["high", "max", "medium"]);
    expect(f.state.level).toBe("medium");
    expect(f.entries.at(-1)?.data).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });
    expect(getAppliedRemovals()).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });
    expect(notes).toEqual([]);
  });

  it("is not restored after the owner changed the level under the profile", async () => {
    sidecar(stored("test/cheap", { thinkingLevel: "high" }));
    const f = fakePi([...BASE], "medium");
    await startCtx(CHEAP).start(f.pi);
    expect(f.setLevels).toEqual(["high"]);
    f.state.level = "low"; // the owner's choice outranks the restore
    await onModelSelect(f.pi, FULL, () => {});
    expect(f.setLevels).toEqual(["high"]);
    expect(f.state.level).toBe("low");
    // The record drops the level (and names model_profile, gone with the profile): a later switch has nothing to restore.
    expect(f.entries.at(-1)?.data).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });
    await onModelSelect(f.pi, CHEAP, () => {});
    expect(f.setLevels).toEqual(["high", "high"]);
    expect(f.entries.at(-1)?.data).toEqual({
      removedTools: [],
      thinking: { level: "high", previous: "low" },
    });
  });

  it("a level the owner set by hand is also the baseline of the NEXT profile level", async () => {
    sidecar(
      stored("test/cheap", { thinkingLevel: "high" }),
      stored("test/fast", { thinkingLevel: "max" }),
    );
    const f = fakePi([...BASE], "medium");
    await startCtx(CHEAP).start(f.pi);
    expect(f.setLevels).toEqual(["high"]);
    f.state.level = "low"; // the owner's choice outranks the restore
    await onModelSelect(f.pi, FAST, () => {});
    expect(f.setLevels).toEqual(["high", "max"]);
    expect(f.entries.at(-1)?.data).toEqual({
      removedTools: [],
      thinking: { level: "max", previous: "low" },
    });
    await onModelSelect(f.pi, FULL, () => {});
    expect(f.setLevels).toEqual(["high", "max", "low"]);
  });
});

describe("the prompt patch changes only the allowed sections", () => {
  const ALLOWED = ["addendum", "project_context", "skills", "tools", "rules"];

  it("touches only addendum, project_context, skills, tools and rules", async () => {
    const f = fakePi([...BASE]);
    const cases: Array<[ProfileFields, string[]]> = [
      [{ appendSystem: "Be terse." }, ["addendum"]],
      [{ contextFiles: ["TODO.md"] }, ["project_context"]],
      [{ skills: { hide: ["android"] } }, ["skills"]],
      [{ tools: { allow: ["read"] } }, ["rules", "tools"]],
    ];
    for (const [fields, keys] of cases) {
      sidecar(stored("test/cheap", fields));
      await loadProfiles();
      const options = runOptions();
      applyProfileToRun(f.pi, options, CHEAP, () => {});
      expect(await changedKeys(untouched(), options), JSON.stringify(fields)).toEqual(keys);
    }
  });

  it("never preamble, docs or cwd, with every field set at once", async () => {
    sidecar(
      stored("test/cheap", {
        appendSystem: "Be terse.",
        contextFiles: ["TODO.md"],
        skills: { show: ["svelte5"] },
        tools: { allow: ["read", "bash"] },
        mcp: { disable: ["legacy"] },
      }),
    );
    await loadProfiles();
    const options = runOptions();
    applyProfileToRun(fakePi([...BASE]).pi, options, CHEAP, () => {});
    const keys = await changedKeys(untouched(), options);
    expect(keys).toEqual(["addendum", "project_context", "skills", "tools"]);
    expect(keys.every((k) => ALLOWED.includes(k))).toBe(true);
    expect(options.cwd).toBe("/p");
    expect(options.appendSystemPrompt).toBe(
      `OWNER TEXT\n\n<model-profile source="tool" key="test/cheap">\nBe terse.\n</model-profile>`,
    );
  });
});

describe("no profile changes nothing but model_profile", () => {
  it("a run without a profile gets the same prompt options, but model_profile leaves its tools", async () => {
    const f = fakePi([...BASE]);
    const options = runOptions();
    const before = untouched();
    applyProfileToRun(f.pi, options, FULL, () => {});
    const { selectedTools, ...promptFields } = options;
    const { selectedTools: beforeTools, ...beforeFields } = before;
    expect(selectedTools).toEqual(UNPROFILED);
    expect(beforeTools).toEqual([...BASE]);
    expect(promptFields).toEqual(beforeFields);
    // The fixture declares no snippet for model_profile, so Pi's prompt is the same.
    expect(await changedKeys(before, options)).toEqual([]);
    // With the snippet Pi declares for an active tool, the tools section loses
    // it: one prompt change when the tool leaves or comes back.
    const declared = {
      ...runOptions(),
      toolSnippets: { ...runOptions().toolSnippets, [MODEL_PROFILE_TOOL]: "Profiles." },
    };
    expect(
      await changedKeys(declared, {
        ...declared,
        selectedTools: [...UNPROFILED],
      }),
    ).toEqual(["tools"]);
    expect(f.setTools).toEqual([]);
    expect(f.setLevels).toEqual([]);
    expect(f.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
  });

  it("a run without a profile is quiet once model_profile is gone: no call reaches pi, no entry", async () => {
    const f = fakePi([...UNPROFILED]);
    const options = { ...runOptions(), selectedTools: [...UNPROFILED] };
    const snapshot = JSON.stringify(options);
    applyProfileToRun(f.pi, options, FULL, () => {});
    expect(JSON.stringify(options)).toBe(snapshot);
    expect(f.setTools).toEqual([]);
    expect(f.setLevels).toEqual([]);
    expect(f.entries).toEqual([]);
  });

  it("the run after the model lost its profile: model_profile leaves the run's tools, and the entry names it", async () => {
    sidecar(stored("test/cheap", { appendSystem: "Be terse." }));
    await loadProfiles();
    const f = fakePi([...BASE]);
    const under = runOptions();
    applyProfileToRun(f.pi, under, CHEAP, () => {});
    expect(under.selectedTools).toEqual([...BASE]); // a model with a profile has the tool
    expect(f.entries).toEqual([]); // the profile removes nothing: nothing to record

    await deleteProfile("test/cheap");
    const after = runOptions();
    applyProfileToRun(f.pi, after, CHEAP, () => {});
    expect(after.selectedTools).toEqual(UNPROFILED);
    expect(after.appendSystemPrompt).toBe("OWNER TEXT"); // the profile text left with the profile
    expect(f.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
    expect(getAppliedRemovals()).toEqual({ removedTools: [MODEL_PROFILE_TOOL] });

    const again = runOptions();
    applyProfileToRun(f.pi, again, CHEAP, () => {});
    expect(again).toEqual(after);
    expect(f.entries).toHaveLength(1);
  });

  it("the run after the first profile was stored: model_profile is back in the run's tools", async () => {
    const f = fakePi([...BASE]);
    await startCtx(CHEAP).start(f.pi); // no profile yet: the tool left, and the entry names it
    expect(f.entries).toEqual([entry({ removedTools: [MODEL_PROFILE_TOOL] })]);
    await putProfile("test/cheap", { appendSystem: "Be terse." });

    const options = { ...runOptions(), selectedTools: [...UNPROFILED] }; // what Pi hands now
    applyProfileToRun(f.pi, options, CHEAP, () => {});
    expect(options.selectedTools).toEqual([...UNPROFILED, MODEL_PROFILE_TOOL]);
    expect(options.appendSystemPrompt).toContain("Be terse.");
    expect(f.entries).toEqual([
      entry({ removedTools: [MODEL_PROFILE_TOOL] }),
      entry({ removedTools: [] }),
    ]);
    expect(getAppliedRemovals()).toEqual({ removedTools: [] });
  });

  it("an empty profile, or one that removes nothing active, leaves the prompt alone", async () => {
    const f = fakePi([...BASE]);
    const quiet: ProfileFields[] = [{}, { mcp: { disable: ["legacy"] }, thinkingLevel: "low" }];
    for (const fields of quiet) {
      sidecar(stored("test/cheap", fields));
      await loadProfiles();
      const options = runOptions();
      applyProfileToRun(f.pi, options, CHEAP, () => {});
      expect(await changedKeys(untouched(), options), JSON.stringify(fields)).toEqual([]);
    }
    expect(f.setTools).toEqual([]);
  });

  // `blocks.sections` is the one field that reaches other sections than
  // ALLOWED, and only as a stub (plan section 12; 0.29.0 cut them from the
  // request only, and pi's section diff built them back whole).
  it("blocks.sections: before_agent_start makes the options build the named sections as a stub", async () => {
    sidecar(stored("test/cheap", { blocks: { sections: ["docs", "tools"] } }));
    await loadProfiles();
    const options: { sections?: Record<string, string> } & ReturnType<typeof runOptions> =
      runOptions();
    applyProfileToRun(fakePi([...BASE]).pi, options, CHEAP, () => {});
    expect(options.sections).toEqual({ docs: " ", tools: " " });
    expect(await changedKeys(untouched(), options)).toEqual(["docs", "tools"]);
  });

  it("the same profile renders the same prompt on every run", async () => {
    sidecar(stored("test/cheap", { appendSystem: "Be terse.", skills: { hide: ["android"] } }));
    await loadProfiles();
    const first = runOptions();
    const second = runOptions();
    const f = fakePi([...BASE]);
    applyProfileToRun(f.pi, first, CHEAP, () => {});
    applyProfileToRun(f.pi, second, CHEAP, () => {});
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(f.setTools).toEqual([]);
    expect(f.entries).toHaveLength(0); // nothing is removed, so nothing is recorded
  });
});

describe("put, get, delete round trip on a temp sidecar", () => {
  it("stores through the tool, reads back through get and list, and deletes", async () => {
    const f = fakePi([...BASE]);
    expect(existsSync(path)).toBe(false);
    const none = await executeModelProfile({ action: "list" }, f.pi);
    expect(text(none)).toBe("No profiles. No model is known yet, so no profile is in effect.");
    expect(none.details.result).toEqual({ profiles: [], effective: "" });
    expect(existsSync(path)).toBe(false); // nothing is written for a read

    const put = await executeModelProfile(
      {
        action: "put",
        key: "test/cheap",
        profile: { appendSystem: "Be terse.", tools: { deny: ["write"] } },
      },
      f.pi,
    );
    expect(text(put)).toMatch(
      /^Stored the profile of "test\/cheap"\. It applies at the next run or model switch; blocks applies already at the next request\.\ntest\/cheap \(tool, updated \S+\) appendSystem 9 chars; tools\.deny write$/,
    );
    expect(put.details.notes).toEqual([]); // "write" is registered: the entry has an effect
    expect(text(put)).not.toContain("No effect:");
    const file = readSidecar();
    expect(file.version).toBe(1);
    expect(file.profiles).toEqual([
      {
        key: "test/cheap",
        source: "tool",
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
        appendSystem: "Be terse.",
        tools: { deny: ["write"] },
      },
    ]);
    const [profile] = file.profiles;
    expect(profile?.createdAt).toBe(profile?.updatedAt);

    const got = await executeModelProfile({ action: "get", key: "test/cheap" }, f.pi);
    expect(got.details.result).toEqual({ profile });
    expect(text(await executeModelProfile({ action: "get", key: "test/full" }, f.pi))).toBe(
      'No profile for "test/full".',
    );
    await startCtx(CHEAP).start(f.pi); // now a model is known: list names it and the effective profile
    const list = await executeModelProfile({ action: "list" }, f.pi);
    expect(list.details.result).toEqual({
      profiles: [profile],
      activeModel: "test/cheap",
      effective: "test/cheap",
    });
    expect(text(list)).toContain("Active model: test/cheap. Effective profile: test/cheap.");

    const removed = await executeModelProfile({ action: "delete", key: "test/cheap" }, f.pi);
    expect(removed.details.result).toEqual({ key: "test/cheap", deleted: true });
    expect(readSidecar().profiles).toEqual([]);
    expect(listProfiles()).toEqual([]);
    expect(text(await executeModelProfile({ action: "get", key: "test/cheap" }, f.pi))).toBe(
      'No profile for "test/cheap".',
    );
    const again = await executeModelProfile({ action: "delete", key: "test/cheap" }, f.pi);
    expect(again.details.result).toEqual({ key: "test/cheap", deleted: false });
  });

  it("a put replaces the profile and keeps its createdAt", async () => {
    const first = await putProfile("test/cheap", { appendSystem: "a" }, 1000);
    const second = await putProfile("test/cheap", { thinkingLevel: "low" }, 2000);
    expect(first.createdAt).toBe(1000);
    expect(second).toEqual({
      key: "test/cheap",
      source: "tool",
      createdAt: 1000,
      updatedAt: 2000,
      thinkingLevel: "low",
    });
    expect(readSidecar().profiles).toEqual([second]);
    expect(await deleteProfile("test/full")).toBe(false);
    expect(await deleteProfile("test/cheap")).toBe(true);
    expect(readSidecar().profiles).toEqual([]);
  });

  it("a rejected call names the field and writes nothing", async () => {
    const f = fakePi([...BASE]);
    const typo = await executeModelProfile({ action: "put", key: "test/cheap" }, f.pi);
    expect(typo.details.result).toEqual({ error: "profile must be an object" });
    expect(text(typo)).toBe("model_profile: profile must be an object");
    expect(existsSync(path)).toBe(false);
  });

  it("a failed write changes nothing and says so", async () => {
    await putProfile("test/cheap", { appendSystem: "a" });
    rmSync(path);
    mkdirSync(path);
    mkdirSync(join(path, "occupied")); // the rename onto a directory fails on every platform
    const f = fakePi([...BASE]);
    const failed = await executeModelProfile(
      { action: "put", key: "test/full", profile: {} },
      f.pi,
    );
    expect(text(failed)).toMatch(
      /^model_profile: the profile file could not be written, nothing changed: /,
    );
    expect(typeof failed.details.result.error).toBe("string");
    expect(listProfiles().map((p) => p.key)).toEqual(["test/cheap"]);
    expect(readdirSync(join(path, "occupied"))).toEqual([]); // no temp file is left behind
  });

  it("two writes in the same tick both land: the writes of this process run one after another", async () => {
    const keys = (): string[] =>
      readSidecar()
        .profiles.map((p) => p.key)
        .sort();
    const [first, second] = await Promise.all([
      putProfile("test/cheap", { appendSystem: "Be terse." }),
      putProfile("test/fast", { appendSystem: "Be quick." }),
    ]);
    expect([first.key, second.key]).toEqual(["test/cheap", "test/fast"]);
    expect(keys()).toEqual(["test/cheap", "test/fast"]); // each one built on the other
    expect(
      listProfiles()
        .map((p) => p.key)
        .sort(),
    ).toEqual(["test/cheap", "test/fast"]);

    // A put and a delete of another key: the delete keeps what the put stored.
    await putProfile("test/full", { appendSystem: "Be complete." });
    const [, deleted] = await Promise.all([
      putProfile("test/cheap", { appendSystem: "Be brief." }),
      deleteProfile("test/fast"),
    ]);
    expect(deleted).toBe(true);
    expect(keys()).toEqual(["test/cheap", "test/full"]);
    expect(readSidecar().profiles[0]?.appendSystem).toBe("Be brief.");
  });
});

describe("a put or a delete over an unusable sidecar is refused: nothing is lost", () => {
  // Two profiles in a file that does not parse (the trailing comma). A put
  // would have rebuilt the file from the empty read, and both would be gone
  // without a word.
  const broken = `{"version":1,"profiles":[
    {"key":"test/cheap","source":"tool","createdAt":1,"updatedAt":1,"appendSystem":"Be terse."},
    {"key":"test/fast","source":"tool","createdAt":1,"updatedAt":1,"appendSystem":"Be quick."},
  ]}`;
  const problem = "it is not valid JSON. No profile applies until the file is fixed.";
  const notice = `the profile file could not be read, nothing changed: ${problem} Fix the file first.`;
  const refused = new RegExp(`^model_profile: ${notice.replace(/[.]/g, "\\.")}$`);

  it("an unparsable file with two profiles: the put is refused and the file is unchanged", async () => {
    writeFileSync(path, broken, "utf8");
    const f = fakePi([...BASE]);
    const put = await executeModelProfile(
      { action: "put", key: "test/full", profile: { appendSystem: "Be complete." } },
      f.pi,
    );
    expect(text(put)).toMatch(refused);
    expect(put.details.result).toEqual({ error: text(put).replace("model_profile: ", "") });
    expect(readFileSync(path, "utf8")).toBe(broken); // byte for byte
    expect(listProfiles()).toEqual([]);
  });

  it("a delete and the slash form are refused with the same words", async () => {
    writeFileSync(path, broken, "utf8");
    const f = fakePi([...BASE]);
    const removed = await executeModelProfile({ action: "delete", key: "test/cheap" }, f.pi);
    expect(text(removed)).toMatch(refused);
    const { ctx, notifications } = commandCtx();
    await runHarnessCommand(f.pi, 'profiles put test/full {"appendSystem":"Be complete."}', ctx);
    expect(notifications).toEqual([{ level: "error", msg: `/harness profiles: ${notice}` }]);
    expect(readFileSync(path, "utf8")).toBe(broken);
  });

  it("the functions refuse with ProfilesFileUnusableError that names the problem", async () => {
    writeFileSync(path, broken, "utf8");
    await expect(putProfile("test/full", {})).rejects.toBeInstanceOf(ProfilesFileUnusableError);
    await expect(putProfile("test/full", {})).rejects.toMatchObject({ problem });
    await expect(deleteProfile("test/cheap")).rejects.toBeInstanceOf(ProfilesFileUnusableError);
    expect(readFileSync(path, "utf8")).toBe(broken);
    expect(readdirSync(dir)).toEqual(["harness-state.profiles.json"]); // no temp file
  });

  it("a file with a dropped entry: a put and a delete are refused, so the entry stays", async () => {
    const raw = JSON.stringify({
      version: 1,
      profiles: [
        {
          key: "test/cheap",
          source: "tool",
          createdAt: 1,
          updatedAt: 1,
          appendSystem: "Be terse.",
        },
        { source: "tool", createdAt: 1, updatedAt: 1 }, // no key: dropped at the read
        { key: "test/fast", source: "tool", createdAt: 1, updatedAt: 1, appendSystem: "Be quick." },
      ],
    });
    writeFileSync(path, raw, "utf8");
    expect(await loadProfiles()).toEqual({
      warning: "1 invalid profile(s) dropped. No profile applies until the file is fixed.",
    });
    expect(listProfiles().map((p) => p.key)).toEqual(["test/cheap", "test/fast"]);
    const f = fakePi([...BASE]);
    const put = await executeModelProfile({ action: "put", key: "test/full", profile: {} }, f.pi);
    expect(text(put)).toBe(
      "model_profile: the profile file could not be read, nothing changed: 1 invalid profile(s) dropped. " +
        "No profile applies until the file is fixed. Fix the file first.",
    );
    const removed = await executeModelProfile({ action: "delete", key: "test/fast" }, f.pi);
    expect(text(removed)).toBe(text(put));
    expect(readFileSync(path, "utf8")).toBe(raw); // the dropped entry is still in it
  });
});

describe("enable on a baseline server is a no-op with a note", () => {
  it("mcp.enable cannot add a server: the note says so and no tool is removed", async () => {
    const tools = [...BASE, "mcp__fs__read", ...LEGACY]; // fs and legacy are baseline servers (mcp.json)
    const f = fakePi(tools);
    const put = await executeModelProfile(
      { action: "put", key: "test/cheap", profile: { mcp: { enable: ["fs"] } } },
      f.pi,
    );
    expect(put.details.notes).toEqual(['mcp.enable "fs": a profile cannot add an MCP server']);
    expect(text(put)).toContain('No effect: mcp.enable "fs": a profile cannot add an MCP server');

    await startCtx(CHEAP).start(f.pi);
    expect(f.setTools).toEqual([]);
    expect(f.entries).toEqual([]);
    expect(f.state.active).toEqual(tools);
    expect(getAppliedRemovals()).toEqual({ removedTools: [] });
  });

  it("names the entries that match no registered tool", async () => {
    const put = await executeModelProfile(
      {
        action: "put",
        key: "test/cheap",
        profile: {
          tools: { allow: ["read", "bash"], deny: ["nope"] },
          mcp: { disable: ["ghost"] },
        },
      },
      fakePi([...BASE]).pi,
    );
    expect(put.details.notes).toEqual([
      'tools.deny "nope": matches no registered tool',
      'mcp.disable "ghost": no tool of that server is registered',
    ]);
  });
});

describe("/harness profiles lists", () => {
  it("every profile, the one in effect, and what it removes right now", async () => {
    sidecar(stored("test/cheap", { appendSystem: "Be terse.", tools: { deny: ["write"] } }));
    const f = fakePi([...BASE]);
    await startCtx(CHEAP).start(f.pi);
    const { ctx, notifications } = commandCtx();
    await runHarnessCommand(f.pi, "profiles", ctx);
    expect(notifications).toEqual([
      {
        level: "info",
        msg: [
          `1 model profile(s) in ${path}:`,
          "test/cheap (tool, updated 1970-01-01T00:00:00.002Z) appendSystem 9 chars; tools.deny write",
          "Active model: test/cheap. Effective profile: test/cheap.",
          "Applied now: tools removed write.",
          "Change a profile with the model_profile tool or /harness profiles put|delete; it applies at the next run or model switch, blocks already at the next request.",
        ].join("\n"),
      },
    ]);
  });

  it("says so when there are none, with the warning of an unusable sidecar", async () => {
    writeFileSync(path, "[]", "utf8");
    const { ctx, notifications } = commandCtx();
    await runHarnessCommand(fakePi([...BASE]).pi, "profiles", ctx);
    expect(notifications).toHaveLength(1);
    const msg = notifications[0]?.msg ?? "";
    expect(msg).toContain("No model profiles.");
    expect(msg).toContain(`Warning: ${path} it is not an object with a "profiles" array.`);
    expect(msg).toContain("Active model: none known yet.");
    expect(msg).toContain("Applied now: no tool removed.");
  });
});

describe("/harness profiles put and delete: the human write form (plan section 12, rule 2)", () => {
  const usage = expect.stringContaining("/harness profiles put <key> <json>");

  it("stores a first profile for a model that has no tool to write one with, stamped source tool", async () => {
    const f = fakePi([...BASE]);
    await startCtx(CHEAP).start(f.pi); // rule 1: no profile, so no model_profile tool
    expect(f.state.active).toEqual([...UNPROFILED]);
    const { ctx, notifications } = commandCtx();
    // JSON with spaces inside a string: the raw text is parsed, not the token split
    await runHarnessCommand(
      f.pi,
      'profiles put test/cheap {"appendSystem":"Be  terse.","tools":{"allow":["read","bash","nope"]}}',
      ctx,
    );
    expect(notifications).toEqual([
      {
        level: "info",
        msg: expect.stringContaining(
          'Stored the profile of "test/cheap". It applies at the next run or model switch; blocks applies already at the next request.',
        ),
      },
    ]);
    expect(notifications[0]?.msg).toContain(
      'No effect: tools.allow "nope": matches no registered tool',
    ); // the tool's notes, as the model would get them
    expect(readSidecar().profiles).toEqual([
      expect.objectContaining({
        key: "test/cheap",
        source: "tool", // older harness versions keep reading it
        appendSystem: "Be  terse.",
        tools: { allow: ["read", "bash", "nope"] },
      }),
    ]);

    // The next run applies it, and rule 2 holds: the allow list hides the tool.
    const options = { ...runOptions(), selectedTools: [...UNPROFILED] }; // what Pi hands now
    applyProfileToRun(f.pi, options, CHEAP, () => {});
    expect(options.selectedTools).toEqual(["read", "bash"]);
    expect(options.appendSystemPrompt).toContain("Be  terse.");

    // The model has no tool now: the owner still deletes, and the run is clean again.
    const second = commandCtx();
    await runHarnessCommand(f.pi, "profiles delete test/cheap", second.ctx);
    expect(second.notifications).toEqual([
      {
        level: "info",
        msg: 'Deleted the profile of "test/cheap". It applies at the next run or model switch; blocks applies already at the next request.',
      },
    ]);
    expect(readSidecar().profiles).toEqual([]);
    const again = { ...runOptions(), selectedTools: ["read", "bash"] };
    applyProfileToRun(f.pi, again, CHEAP, () => {});
    expect(again.selectedTools).toEqual([...UNPROFILED]);
    expect(again.appendSystemPrompt).toBe("OWNER TEXT");
  });

  it("the same validation as the tool: a typo, bad JSON or a stray token is an error and writes nothing", async () => {
    const f = fakePi([...BASE]);
    const answer = async (args: string): Promise<Notification | undefined> => {
      const { ctx, notifications } = commandCtx();
      await runHarnessCommand(f.pi, args, ctx);
      expect(notifications).toHaveLength(1);
      return notifications[0];
    };
    expect(await answer('profiles put test/cheap {"tools":{"denied":["write"]}}')).toEqual({
      level: "error",
      msg: '/harness profiles: profile.tools: unknown field "denied"',
    });
    expect(await answer('profiles put test/cheap {"thinkingLevel":"often"}')).toEqual({
      level: "error",
      msg: expect.stringContaining("thinkingLevel must be one of"),
    });
    expect(await answer("profiles put test/cheap {not json")).toEqual({
      level: "error",
      msg: expect.stringMatching(/^\/harness profiles: the profile is not JSON: /),
    });
    expect(await answer("profiles put test/cheap")).toEqual({ level: "error", msg: usage });
    expect(await answer("profiles put")).toEqual({ level: "error", msg: usage });
    expect(await answer("profiles delete test/cheap extra")).toEqual({
      level: "error",
      msg: usage,
    });
    expect(await answer(`profiles delete ${"a".repeat(201)}`)).toEqual({
      level: "error",
      msg: expect.stringContaining("key is required"),
    });
    expect(existsSync(path)).toBe(false);
    // a delete of a key without a profile is not an error, as for the tool
    expect(await answer("profiles delete test/cheap")).toEqual({
      level: "info",
      msg: 'No profile for "test/cheap", nothing deleted.',
    });
  });

  it("the verb may be upper case; a plain `profiles` with a stray word still meets the grammar gate", async () => {
    const f = fakePi([...BASE]);
    const { ctx, notifications } = commandCtx();
    await runHarnessCommand(f.pi, "PROFILES PUT test/cheap {}", ctx);
    expect(notifications[0]?.level).toBe("info");
    expect(readSidecar().profiles.map((p) => p.key)).toEqual(["test/cheap"]);

    const stray = commandCtx();
    await runHarnessCommand(f.pi, "profiles list", stray.ctx);
    expect(stray.notifications).toHaveLength(1);
    expect(stray.notifications[0]?.msg).toContain("profiles");
    expect(stray.notifications[0]?.msg).not.toContain("Effective profile"); // not the listing
  });
});

describe("model_select is registered exactly once", () => {
  it("the entry registers one handler, and it applies the profile of the new model", async () => {
    sidecar(stored("test/fast", { tools: { deny: ["edit"] } }));
    const f = fakePi([...BASE]);
    await startCtx(CHEAP).start(f.pi);
    continualHarness(f.pi);
    const handlers = f.handlers.get("model_select") ?? [];
    expect(handlers).toHaveLength(1);
    const { ctx } = startCtx(FAST);
    await handlers[0]?.({ type: "model_select", model: FAST, previousModel: CHEAP }, ctx);
    expect(f.setTools).toEqual([
      UNPROFILED, // session_start: test/cheap has no profile
      ["read", "bash", "write", MODEL_PROFILE_TOOL], // the new model has one
    ]);
    expect(currentModelKey()).toBe("test/fast");
  });
});

describe("model_profile is registered", () => {
  it("registerTools registers it once, next to the two harness tools, and its execute reaches the sidecar", async () => {
    const f = fakePi([...BASE]);
    registerTools(f.pi);
    expect(f.registrations).toEqual(["harness_list", "harness_mutate", MODEL_PROFILE_TOOL]);
    const tool = f.tools.get(MODEL_PROFILE_TOOL);
    expect(tool?.name).toBe(MODEL_PROFILE_TOOL);

    const storedNow = await through(tool, {
      action: "put",
      key: "test/cheap",
      profile: { appendSystem: "Be terse." },
    });
    expect(text(storedNow)).toContain('Stored the profile of "test/cheap".');
    expect(readSidecar().profiles.map((p) => p.key)).toEqual(["test/cheap"]);
    expect(text(await through(tool, { action: "list" }))).toContain("test/cheap (tool, updated ");
    // The entry registers the same definition once more, for production pi.
    const entry_ = fakePi([...BASE]);
    continualHarness(entry_.pi);
    expect(entry_.registrations.filter((name) => name === MODEL_PROFILE_TOOL)).toHaveLength(1);
  });
});
