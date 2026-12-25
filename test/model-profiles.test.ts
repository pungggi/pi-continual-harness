// Model profiles, the PURE half (docs/PLAN-model-profiles.md, section 9): the
// key rule, the boundary validator and its messages, the sidecar file format,
// the active-tool planner, the prompt patch, the schema guard and the token
// ceiling of the third tool. The session half (sidecar I/O, the session entry,
// apply and restore) is test/model-profiles-runtime.test.ts.
//
// Every rule pinned here is one a model meets through `model_profile`: a
// rejection names the field, an unchanged store rewrites a byte-identical file,
// and the profile tool follows the same two rules as every other tool (plan
// section 12).

import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import {
  PROFILE_SOURCE_TOOL,
  PROFILES_FILE_VERSION,
  globMatch,
  ineffectiveEntries,
  isProfileKey,
  matchesAny,
  matchesGlob,
  mcpToolPrefix,
  normalizeProfileFields,
  normalizeStoredProfile,
  outranks,
  parseProfilesFile,
  patchPromptOptions,
  planTools,
  profileAddendum,
  resolveProfile,
  sameNames,
  serializeProfilesFile,
  sortProfiles,
  stripSectionBlocks,
  summarizeProfile,
  validateProfileParams,
  withoutMessages,
  withoutSections,
  type ModelProfile,
  type ProfileFields,
  type ProfileRequest,
} from "../src/profiles.js";
import {
  MAX_PROFILE_APPEND_CHARS,
  MAX_PROFILE_KEY_CHARS,
  MAX_PROFILE_LIST_ITEMS,
  MAX_PROFILE_PATTERN_CHARS,
  MODEL_PROFILE_TOOL,
  PROFILE_ACTIONS,
  THINKING_LEVEL_VALUES,
  modelProfileTool,
} from "../src/schemas.js";

/** A stored profile with fixed bookkeeping values. */
const stored = (key: string, fields: ProfileFields = {}): ModelProfile => ({
  key,
  source: PROFILE_SOURCE_TOOL,
  createdAt: 1,
  updatedAt: 2,
  ...fields,
});

const KEY_ERROR = `key is required: 1-${MAX_PROFILE_KEY_CHARS} characters, no whitespace`;

/** The message of a rejected result. Fails the test when it was accepted. */
function errorOf<T extends object>(r: T): string {
  if ("error" in r && typeof r.error === "string") return r.error;
  throw new Error(`expected a rejection, got ${JSON.stringify(r)}`);
}

function requestOf(r: ReturnType<typeof validateProfileParams>): ProfileRequest {
  if ("request" in r) return r.request;
  throw new Error(`expected a request, got ${r.error}`);
}

function fieldsOf(r: ReturnType<typeof normalizeProfileFields>): ProfileFields {
  if ("fields" in r) return r.fields;
  throw new Error(`expected fields, got ${r.error}`);
}

/** One run's prompt options as Pi hands them to before_agent_start. `cwd` is
 *  not a profile field: it is here to prove the patch leaves it alone. */
function promptOptions() {
  return {
    appendSystemPrompt: "OWNER TEXT",
    contextFiles: [
      { path: "/p/AGENTS.md", content: "a" },
      { path: "/p/notes/TODO.md", content: "t" },
    ],
    skills: [
      { name: "svelte5", description: "s" },
      { name: "android", description: "a" },
    ],
    selectedTools: ["read", "bash"],
    cwd: "/p",
  };
}

/** The slice of a `model_profile` put that names the full profile. */
const FULL: ProfileFields = {
  appendSystem: "Be terse.",
  contextFiles: ["TODO.md"],
  skills: { show: ["svelte5"], hide: ["android"] },
  tools: { allow: ["read", "mcp__fs__*"], deny: ["write"] },
  mcp: { enable: ["fs"], disable: ["legacy"] },
  thinkingLevel: "high",
};

describe("key rule: pattern matching (Pi's --tools rule, mirrored)", () => {
  it("is anchored: a pattern must match the whole name", () => {
    expect(globMatch("strata/*", "strata/a")).toBe(true);
    expect(globMatch("strata/*", "strata/a/b")).toBe(true); // * spans "/"
    expect(globMatch("strata/*", "xstrata/a")).toBe(false);
    expect(globMatch("strata/*", "strata")).toBe(false);
  });

  it("treats every character but * as literal, regex metacharacters included", () => {
    expect(globMatch("z-ai/glm-5.4", "z-ai/glm-5.4")).toBe(true);
    expect(globMatch("z-ai/glm-5.4", "z-ai/glm-5x4")).toBe(false);
    expect(globMatch("a.b+c", "a.b+c")).toBe(true);
    expect(globMatch("a.b+c", "axbxc")).toBe(false);
    expect(globMatch("v[1]", "v1")).toBe(false);
  });

  // The third column is what the regex matcher said that this walk replaced
  // (`^`, the parts joined by `.*`, `$`): read from it before the change.
  it("globMatch gives the answers of the regex matcher it replaced, pair by pair", () => {
    const table: Array<[pattern: string, name: string, matches: boolean]> = [
      ["zai/glm-5.4", "zai/glm-5.4", true],
      ["zai/glm-5.4", "zai/glm-5x4", false],
      ["glm", "zai/glm-5.4", false],
      ["strata/*", "strata/a", true],
      ["strata/*", "strata/a/b", true],
      ["strata/*", "xstrata/a", false],
      ["strata/*", "strata", false],
      ["*", "anything", true],
      ["*", "", true],
      ["*a", "aaa", true],
      ["a*", "aaa", true],
      ["*a*", "banana", true],
      ["*a*", "bn", false],
      ["a*a", "aaa", true],
      ["a*a*a", "aaaa", true],
      ["a*a*a", "aa", false],
      ["**", "x/y", true],
      ["a**b", "axxb", true],
      ["mcp__*", "mcp__fs__read", true],
      ["mcp__*", "read", false],
      ["*.b+c", "a.b+c", true],
      ["*.b+c", "axbxc", false],
      ["v[1]", "v1", false],
      ["v[1]", "v[1]", true],
      ["(x)?^$|{y}", "(x)?^$|{y}", true],
      ["a\\b", "a\\b", true],
      ["ünï*", "ünïcode", true],
      ["*çe", "garçonçe", true],
      ["*a*aa*aaa", "aaaaaa", true],
      ["*a*aa*aaa", "aaaaab", false],
      ["*-", "-x-", true],
    ];
    expect(table.length).toBeGreaterThanOrEqual(20);
    for (const [pattern, name, matches] of table) {
      expect(globMatch(pattern, name), `${pattern} ~ ${name}`).toBe(matches);
      expect(matchesGlob(pattern, name), `${pattern} ~ ${name}`).toBe(matches);
    }
  });

  it("a pathological pattern finishes at once: no regex, so no backtracking", () => {
    // The regex matcher needed 6.6 s for 12 of these stars and over 15 s for 14.
    const pattern = `${"*a".repeat(16)}*b`;
    const name = "a".repeat(44);
    const started = Date.now();
    expect(globMatch(pattern, name)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(globMatch(pattern, `${name}b`)).toBe(true); // the run the pattern is made for
    // The shape of the finding: runs that grow, and a name that just falls short.
    const growing = `${Array.from({ length: 12 }, (_, i) => `*${"a".repeat(i + 1)}`).join("")}*c`;
    expect(globMatch(growing, `${"a".repeat(77)}c`)).toBe(false); // one a short
    expect(globMatch(growing, `${"a".repeat(78)}c`)).toBe(true);
  });

  it("matchesGlob: without * it is an exact comparison", () => {
    expect(matchesGlob("zai/glm-5.4", "zai/glm-5.4")).toBe(true);
    expect(matchesGlob("glm", "zai/glm-5.4")).toBe(false);
    expect(matchesGlob("zai/*", "zai/glm-5.4")).toBe(true);
    expect(matchesGlob("zai/*", "google/gemini")).toBe(false);
    expect(matchesGlob("*", "anything")).toBe(true);
    expect(matchesGlob("*", "")).toBe(true);
  });

  it("matchesAny: an absent or empty list matches nothing", () => {
    expect(matchesAny(undefined, "read")).toBe(false);
    expect(matchesAny([], "read")).toBe(false);
    expect(matchesAny(["edit", "mcp__*"], "read")).toBe(false);
    expect(matchesAny(["edit", "mcp__*"], "mcp__fs__read")).toBe(true);
  });
});

describe("key rule: what counts as a key", () => {
  it("accepts an exact provider/model id, a glob, and 200 characters", () => {
    expect(isProfileKey("zai/glm-5.4")).toBe(true);
    expect(isProfileKey("strata/*")).toBe(true);
    expect(isProfileKey("a".repeat(MAX_PROFILE_KEY_CHARS))).toBe(true);
  });

  it.each([
    ["a non-string", 42],
    ["undefined", undefined],
    ["nothing", ""],
    ["whitespace only", "   "],
    ["inner whitespace", "zai /glm"],
    ["a double quote (it would break the prompt origin tag)", 'zai/"glm'],
    ["< (markup the prompt tag must not hold)", "zai/<glm"],
    ["201 characters", "a".repeat(MAX_PROFILE_KEY_CHARS + 1)],
  ])("rejects %s", (_label, value) => {
    expect(isProfileKey(value)).toBe(false);
  });

  it("rejects > and & as well", () => {
    expect(isProfileKey("a>b")).toBe(false);
    expect(isProfileKey("a&b")).toBe(false);
  });
});

describe("key rule: precedence (exact > specific glob > broad glob)", () => {
  it("an exact key beats a glob", () => {
    expect(outranks("zai/glm-5.4", "zai/*")).toBe(true);
    expect(outranks("zai/*", "zai/glm-5.4")).toBe(false);
  });

  it("of two globs, the one with more literal characters wins", () => {
    expect(outranks("z-ai/glm-*", "z-ai/*")).toBe(true);
    expect(outranks("z-ai/*", "z-ai/glm-*")).toBe(false);
  });

  it("then the longer pattern, then the lexical order: a total order", () => {
    // 8 literal characters each; the second star makes the pattern longer.
    expect(outranks("z-ai/g*lm*", "z-ai/glm*")).toBe(true);
    // 9 literal characters and the same length: "*" sorts before "g".
    expect(outranks("z-ai/*-5.4", "z-ai/glm-*")).toBe(true);
    expect(outranks("z-ai/glm-*", "z-ai/*-5.4")).toBe(false);
    expect(outranks("z-ai/glm-*", "z-ai/glm-*")).toBe(false);
  });

  it("resolveProfile: nothing without a model or without a match", () => {
    const profiles = [stored("zai/*", { appendSystem: "x" })];
    expect(resolveProfile(profiles, undefined)).toBeUndefined();
    expect(resolveProfile([], "zai/glm-5.4")).toBeUndefined();
    expect(resolveProfile(profiles, "google/gemini")).toBeUndefined();
  });

  it("resolveProfile: the exact key wins, whatever the file order", () => {
    const glob = stored("zai/*", { appendSystem: "family" });
    const exact = stored("zai/glm-5.4", { appendSystem: "one model" });
    expect(resolveProfile([glob, exact], "zai/glm-5.4")?.appendSystem).toBe("one model");
    expect(resolveProfile([exact, glob], "zai/glm-5.4")?.appendSystem).toBe("one model");
    // the glob still covers the rest of the family
    expect(resolveProfile([exact, glob], "zai/glm-4.6")?.appendSystem).toBe("family");
  });

  it("resolveProfile: the more specific glob wins; a tie never depends on file order", () => {
    const broad = stored("z-ai/*", { thinkingLevel: "low" });
    const narrow = stored("z-ai/glm-*", { thinkingLevel: "high" });
    expect(resolveProfile([broad, narrow], "z-ai/glm-5.4")?.thinkingLevel).toBe("high");
    // a lexical tie (same literals, same length): the smaller pattern wins
    const tie = [
      stored("z-ai/glm-*", { thinkingLevel: "high" }),
      stored("z-ai/*-5.4", { thinkingLevel: "max" }),
    ];
    expect(resolveProfile(tie, "z-ai/glm-5.4")?.key).toBe("z-ai/*-5.4");
    expect(resolveProfile([...tie].reverse(), "z-ai/glm-5.4")?.key).toBe("z-ai/*-5.4");
  });

  it("an empty profile counts: {} is how one model opts out of a family profile", () => {
    const profiles = [stored("zai/*", { tools: { deny: ["write"] } }), stored("zai/glm-5.4")];
    const exact = resolveProfile(profiles, "zai/glm-5.4");
    expect(exact?.key).toBe("zai/glm-5.4");
    expect(exact?.tools).toBeUndefined();
    expect(planTools(["read", "write"], exact)).toEqual(["read", "write"]);
  });

  it("sortProfiles lists exact keys first, then globs from the most specific one", () => {
    const input = [
      stored("z-ai/*"),
      stored("z-ai/glm-*"),
      stored("google/gemini"),
      stored("zai/*"),
    ];
    expect(sortProfiles(input).map((p) => p.key)).toEqual([
      "google/gemini",
      "z-ai/glm-*",
      "z-ai/*",
      "zai/*",
    ]);
    // the caller's array is not reordered
    expect(input[0]?.key).toBe("z-ai/*");
  });
});

describe("boundary validation: validateProfileParams", () => {
  it("rejects everything that is not an object", () => {
    for (const raw of [undefined, null, "list", 42, []]) {
      expect(errorOf(validateProfileParams(raw))).toBe("params must be an object");
    }
  });

  it("names an unknown top-level field", () => {
    expect(errorOf(validateProfileParams({ action: "list", model: "zai/*" }))).toBe(
      'unknown field "model"',
    );
  });

  it.each([
    ["a missing action", {}],
    ["an unknown action", { action: "upsert" }],
    ["a non-string action", { action: 42 }],
  ])("rejects %s", (_label, raw) => {
    expect(errorOf(validateProfileParams(raw))).toBe(
      `action must be one of ${PROFILE_ACTIONS.join("|")}`,
    );
  });

  it("list takes neither key nor profile", () => {
    expect(errorOf(validateProfileParams({ action: "list", key: "zai/*" }))).toBe(
      "list takes neither key nor profile",
    );
    expect(errorOf(validateProfileParams({ action: "list", profile: {} }))).toBe(
      "list takes neither key nor profile",
    );
    expect(requestOf(validateProfileParams({ action: "list" }))).toEqual({ action: "list" });
  });

  it.each(["get", "put", "delete"])("%s rejects a missing or invalid key", (action) => {
    const badKeys = [undefined, "", "  ", "zai /*", 'zai/"glm', "zai/<glm>", "a".repeat(201), 7];
    for (const key of badKeys) {
      expect(errorOf(validateProfileParams({ action, key }))).toBe(KEY_ERROR);
    }
  });

  it("accepts a get and a delete, with the key trimmed", () => {
    expect(requestOf(validateProfileParams({ action: "get", key: " zai/* " }))).toEqual({
      action: "get",
      key: "zai/*",
    });
    expect(requestOf(validateProfileParams({ action: "delete", key: "zai/*" }))).toEqual({
      action: "delete",
      key: "zai/*",
    });
  });

  it("get and delete take no profile", () => {
    expect(errorOf(validateProfileParams({ action: "get", key: "k", profile: {} }))).toBe(
      "get takes no profile",
    );
    expect(errorOf(validateProfileParams({ action: "delete", key: "k", profile: {} }))).toBe(
      "delete takes no profile",
    );
  });

  it("put needs an explicit profile: {} stores the empty profile", () => {
    // An omitted `profile` is refused like any other non-object, so a dropped
    // argument can never read as "opt this model out of the family profile".
    expect(errorOf(validateProfileParams({ action: "put", key: "zai/glm-5.4" }))).toBe(
      "profile must be an object",
    );
    expect(
      requestOf(validateProfileParams({ action: "put", key: "zai/glm-5.4", profile: {} })),
    ).toEqual({ action: "put", key: "zai/glm-5.4", fields: {} });
  });

  it("put tells a typo from a stored no-op: the field is named", () => {
    // the motivating typo: `tools.denied` would otherwise be stored as nothing
    expect(
      errorOf(
        validateProfileParams({
          action: "put",
          key: "k",
          profile: { tools: { denied: ["write"] } },
        }),
      ),
    ).toBe('profile.tools: unknown field "denied"');
    expect(
      errorOf(validateProfileParams({ action: "put", key: "k", profile: { toolsAllow: ["r"] } })),
    ).toBe('profile: unknown field "toolsAllow"');
    // `key` is the call's key, not a profile field (nor is a stored `source`)
    expect(
      errorOf(validateProfileParams({ action: "put", key: "k", profile: { key: "other" } })),
    ).toBe('profile: unknown field "key"');
    expect(
      errorOf(validateProfileParams({ action: "put", key: "k", profile: { source: "owner" } })),
    ).toBe('profile: unknown field "source"');
  });

  it("put passes a nested violation through unchanged", () => {
    expect(
      errorOf(
        validateProfileParams({ action: "put", key: "k", profile: { skills: { hide: "a" } } }),
      ),
    ).toBe("profile.skills.hide must be an array of strings");
  });

  it("put returns the normalized fields, not the raw input", () => {
    const raw = {
      action: "put",
      key: "k",
      profile: { appendSystem: "  be terse  ", tools: { allow: [" read ", "read"] } },
    };
    expect(requestOf(validateProfileParams(raw))).toEqual({
      action: "put",
      key: "k",
      fields: { appendSystem: "be terse", tools: { allow: ["read"] } },
    });
  });
});

describe("boundary validation: normalizeProfileFields", () => {
  it("rejects everything that is not a plain object", () => {
    for (const raw of [undefined, null, 42, "x", [], true]) {
      expect(errorOf(normalizeProfileFields(raw))).toBe("profile must be an object");
    }
    expect(fieldsOf(normalizeProfileFields({}))).toEqual({});
  });

  it("appendSystem: a string of at most 2000 characters, trimmed; blank is unset", () => {
    expect(errorOf(normalizeProfileFields({ appendSystem: 42 }))).toBe(
      "profile: appendSystem must be a string",
    );
    const tooLong = "a".repeat(MAX_PROFILE_APPEND_CHARS + 1);
    expect(errorOf(normalizeProfileFields({ appendSystem: tooLong }))).toBe(
      `profile: appendSystem exceeds maxLength ${MAX_PROFILE_APPEND_CHARS}`,
    );
    const atCap = fieldsOf(
      normalizeProfileFields({ appendSystem: "a".repeat(MAX_PROFILE_APPEND_CHARS) }),
    );
    expect(atCap.appendSystem).toHaveLength(MAX_PROFILE_APPEND_CHARS);
    expect(fieldsOf(normalizeProfileFields({ appendSystem: "  be terse  " }))).toEqual({
      appendSystem: "be terse",
    });
    expect(fieldsOf(normalizeProfileFields({ appendSystem: "   \n " }))).toEqual({});
  });

  it("every name list follows the one rule, with the list named", () => {
    const where = "profile.tools.deny";
    const many = Array.from({ length: MAX_PROFILE_LIST_ITEMS + 1 }, (_, i) => `t${i}`);
    const cases: Array<[unknown, string]> = [
      ["read", `${where} must be an array of strings`],
      [null, `${where} must be an array of strings`],
      [many, `${where} exceeds maxItems ${MAX_PROFILE_LIST_ITEMS}`],
      [["read", 42], `${where} must hold strings only`],
      [["read", "  "], `${where} must not hold an empty entry`],
      [["read", "a".repeat(MAX_PROFILE_PATTERN_CHARS + 1)], `${where} entry exceeds maxLength 200`],
    ];
    for (const [list, message] of cases) {
      expect(errorOf(normalizeProfileFields({ tools: { deny: list } }))).toBe(message);
    }
    // trimmed, deduplicated, and dropped when nothing is left
    expect(
      fieldsOf(normalizeProfileFields({ tools: { deny: [" read ", "read", "bash"] } })),
    ).toEqual({ tools: { deny: ["read", "bash"] } });
    expect(fieldsOf(normalizeProfileFields({ tools: { deny: [] } }))).toEqual({});
    // 20 entries of 200 characters is the accepted maximum
    const full = Array.from({ length: MAX_PROFILE_LIST_ITEMS }, (_, i) =>
      `${i}`.padEnd(MAX_PROFILE_PATTERN_CHARS, "x"),
    );
    expect(fieldsOf(normalizeProfileFields({ tools: { deny: full } })).tools?.deny).toHaveLength(
      MAX_PROFILE_LIST_ITEMS,
    );
  });

  it.each([
    ["contextFiles", undefined],
    ["skills", "show"],
    ["skills", "hide"],
    ["tools", "allow"],
    ["tools", "deny"],
    ["mcp", "enable"],
    ["mcp", "disable"],
  ])("%s%s reports its own path", (group, list) => {
    const raw = list === undefined ? { [group]: 7 } : { [group]: { [list]: 7 } };
    const path = list === undefined ? group : `${group}.${list}`;
    expect(errorOf(normalizeProfileFields(raw))).toBe(
      `profile.${path} must be an array of strings`,
    );
  });

  it("a group must be an object holding only its own lists", () => {
    for (const raw of ["x", null, []]) {
      expect(errorOf(normalizeProfileFields({ skills: raw }))).toBe(
        "profile.skills must be an object",
      );
    }
    expect(errorOf(normalizeProfileFields({ skills: { hidden: ["x"] } }))).toBe(
      'profile.skills: unknown field "hidden"',
    );
    expect(errorOf(normalizeProfileFields({ mcp: { disable: ["x"], servers: [] } }))).toBe(
      'profile.mcp: unknown field "servers"',
    );
    // an empty group, or one whose lists are all empty, is not stored
    expect(fieldsOf(normalizeProfileFields({ skills: {} }))).toEqual({});
    expect(fieldsOf(normalizeProfileFields({ tools: { allow: [] } }))).toEqual({});
  });

  it("thinkingLevel must be one of Pi's seven levels", () => {
    const message = `profile: thinkingLevel must be one of ${THINKING_LEVEL_VALUES.join("|")}`;
    expect(errorOf(normalizeProfileFields({ thinkingLevel: "ultra" }))).toBe(message);
    expect(errorOf(normalizeProfileFields({ thinkingLevel: 3 }))).toBe(message);
    for (const level of THINKING_LEVEL_VALUES) {
      expect(fieldsOf(normalizeProfileFields({ thinkingLevel: level }))).toEqual({
        thinkingLevel: level,
      });
    }
  });
});

describe("sidecar file: format, round trip, unparsable, partial", () => {
  /** A profile as the loader rebuilds it from a file that holds no times. */
  const loaded = (key: string, fields: ProfileFields = {}): ModelProfile => ({
    key,
    source: PROFILE_SOURCE_TOOL,
    createdAt: 0,
    updatedAt: 0,
    ...fields,
  });

  it("is { version: 1, profiles: [...] }, indented, newline-terminated, fixed field order", () => {
    expect(PROFILES_FILE_VERSION).toBe(1);
    expect(serializeProfilesFile([stored("a/b", { appendSystem: "x" })])).toBe(
      [
        "{",
        '  "version": 1,',
        '  "profiles": [',
        "    {",
        '      "key": "a/b",',
        '      "source": "tool",',
        '      "createdAt": 1,',
        '      "updatedAt": 2,',
        '      "appendSystem": "x"',
        "    }",
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
    // the model-written fields follow the declared order
    const parsed = parseProfilesFile(serializeProfilesFile([stored("z-ai/glm-5.4", FULL)]));
    expect(Object.keys(parsed.profiles[0] ?? {})).toEqual([
      "key",
      "source",
      "createdAt",
      "updatedAt",
      "appendSystem",
      "contextFiles",
      "skills",
      "tools",
      "mcp",
      "thinkingLevel",
    ]);
  });

  it("round-trips a store", () => {
    const parsed = parseProfilesFile(
      serializeProfilesFile([stored("z-ai/glm-5.4", FULL), stored("strata/*")]),
    );
    expect(parsed).toEqual({
      profiles: [stored("z-ai/glm-5.4", FULL), stored("strata/*")],
      dropped: 0,
    });
  });

  it("rewrites an unchanged store byte-identical, whatever the order it came in", () => {
    // Listing order is a function of the keys alone: exact first, then globs.
    const a = serializeProfilesFile([stored("strata/*"), stored("z-ai/glm-5.4", FULL)]);
    const b = serializeProfilesFile([stored("z-ai/glm-5.4", FULL), stored("strata/*")]);
    expect(a).toBe(b);
    expect(serializeProfilesFile(parseProfilesFile(a).profiles)).toBe(a);
  });

  it.each([
    ["an empty file", ""],
    ["a truncated file", '{"version": 1, "profiles": ['],
    ["not JSON at all", "profiles: []"],
  ])("%s is no profiles plus one error", (_label, text) => {
    expect(parseProfilesFile(text)).toEqual({ profiles: [], error: "not valid JSON", dropped: 0 });
  });

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["an object without profiles", '{"version": 1}'],
    ["a profiles field that is not an array", '{"version": 1, "profiles": {}}'],
  ])("a wrong shape (%s) is no profiles plus one error", (_label, text) => {
    expect(parseProfilesFile(text)).toEqual({
      profiles: [],
      error: 'not an object with a "profiles" array',
      dropped: 0,
    });
  });

  it("drops invalid entries, counts them, and keeps the valid ones", () => {
    const raw = JSON.stringify({
      version: 1,
      profiles: [
        "nope", // not an object
        { appendSystem: "no key" }, // no key
        { key: "a b", appendSystem: "x" }, // not a valid key
        { key: "zai/*", appendSystem: "x", tools: { denied: ["write"] } }, // unknown field
        { key: "zai/*", thinkingLevel: "ultra" }, // bad enum
        { key: "strata/*", appendSystem: "ok" },
      ],
    });
    const parsed = parseProfilesFile(raw);
    expect(parsed.profiles).toEqual([loaded("strata/*", { appendSystem: "ok" })]);
    expect(parsed.dropped).toBe(5);
    expect(parsed.error).toBeUndefined();
  });

  it("a key that appears twice keeps its LAST entry, like a put would", () => {
    const raw = JSON.stringify({
      version: 1,
      profiles: [
        { key: "zai/*", appendSystem: "first" },
        { key: "zai/*", appendSystem: "second" },
      ],
    });
    const parsed = parseProfilesFile(raw);
    expect(parsed.profiles.map((p) => p.appendSystem)).toEqual(["second"]);
    expect(parsed.dropped).toBe(0);
  });

  it("normalizeStoredProfile is lenient on bookkeeping, strict on behavior", () => {
    expect(normalizeStoredProfile(undefined)).toBeUndefined();
    expect(normalizeStoredProfile("x")).toBeUndefined();
    expect(normalizeStoredProfile([])).toBeUndefined();
    expect(normalizeStoredProfile({ key: "a/b", nope: 1 })).toBeUndefined();
    expect(normalizeStoredProfile({ appendSystem: "no key" })).toBeUndefined();
    // a missing or blank source reads as "tool"; a bad time reads as 0
    expect(normalizeStoredProfile({ key: " a/b " })).toEqual(loaded("a/b"));
    expect(
      normalizeStoredProfile({ key: "a/b", source: "  ", createdAt: "y", updatedAt: Number.NaN }),
    ).toEqual(loaded("a/b"));
    expect(
      normalizeStoredProfile({ key: "a/b", source: "owner", createdAt: 5, updatedAt: 6 }),
    ).toEqual({ key: "a/b", source: "owner", createdAt: 5, updatedAt: 6 });
  });
});

describe("planTools: what stays active under a profile", () => {
  const candidates = [
    "read",
    "write",
    "edit",
    MODEL_PROFILE_TOOL,
    "mcp__fs__read",
    "mcp__fs__write",
    "mcp__git__status",
  ];
  const plan = (fields: ProfileFields) => planTools(candidates, stored("zai/*", fields));

  it("without a profile every candidate stays but model_profile, as a copy", () => {
    const ungated = candidates.filter((name) => name !== MODEL_PROFILE_TOOL);
    expect(planTools(candidates, undefined)).toEqual(ungated);
    expect(planTools(candidates, undefined)).not.toBe(candidates);
    expect(planTools(["read", "write"], undefined)).toEqual(["read", "write"]);
    expect(plan({})).toEqual(candidates);
  });

  it("allow keeps only its matches, in the candidates' order", () => {
    expect(plan({ tools: { allow: ["mcp__fs__*", "read"] } })).toEqual([
      "read",
      "mcp__fs__read",
      "mcp__fs__write",
    ]);
    // named (exactly or by glob), it is a match like any other
    expect(plan({ tools: { allow: ["read", "model_*"] } })).toEqual(["read", MODEL_PROFILE_TOOL]);
    expect(plan({ tools: { allow: ["read", MODEL_PROFILE_TOOL] } })).toEqual([
      "read",
      MODEL_PROFILE_TOOL,
    ]);
  });

  it("rule 2: a profile may remove model_profile with tools.allow or tools.deny", () => {
    // an allow list that does not name it leaves it out ...
    expect(plan({ tools: { allow: ["read"] } })).toEqual(["read"]);
    expect(plan({ tools: { allow: [] } })).toEqual([]);
    // ... a deny list that names it, by glob or as everything ...
    expect(plan({ tools: { deny: [MODEL_PROFILE_TOOL, "mcp__*"] } })).toEqual([
      "read",
      "write",
      "edit",
    ]);
    expect(plan({ tools: { deny: ["model_*"] } })).toEqual([
      "read",
      "write",
      "edit",
      "mcp__fs__read",
      "mcp__fs__write",
      "mcp__git__status",
    ]);
    expect(plan({ tools: { deny: ["*"] } })).toEqual([]);
    // ... and both at once: allow keeps it, deny takes it back
    expect(plan({ tools: { allow: ["read", "model_*"], deny: [MODEL_PROFILE_TOOL] } })).toEqual([
      "read",
    ]);
  });

  it("mcp.disable cannot remove model_profile: it names servers, not tools", () => {
    expect(plan({ tools: { allow: ["read"] }, mcp: { disable: [MODEL_PROFILE_TOOL] } })).toEqual([
      "read",
    ]);
    expect(plan({ mcp: { disable: [MODEL_PROFILE_TOOL] } })).toEqual(candidates);
  });

  it("deny drops its matches and keeps the order of the rest", () => {
    expect(plan({ tools: { deny: ["write", "mcp__git__*"] } })).toEqual([
      "read",
      "edit",
      MODEL_PROFILE_TOOL,
      "mcp__fs__read",
      "mcp__fs__write",
    ]);
  });

  it("mcp.disable hides every tool of that server, and only of that server", () => {
    expect(plan({ mcp: { disable: ["fs"] } })).toEqual([
      "read",
      "write",
      "edit",
      MODEL_PROFILE_TOOL,
      "mcp__git__status",
    ]);
    // a server name that is a PREFIX of another names only itself
    expect(plan({ mcp: { disable: ["gi"] } })).toEqual(candidates);
  });

  it("mcp.disable matches the way Pi names tools: other characters become _", () => {
    const withPi = ["read", "mcp__my_server_v2__tool", "mcp__my_server__tool"];
    expect(planTools(withPi, stored("zai/*", { mcp: { disable: ["my-server.v2"] } }))).toEqual([
      "read",
      "mcp__my_server__tool",
    ]);
  });

  it("mcp.enable adds nothing: a profile cannot add a server", () => {
    expect(plan({ mcp: { enable: ["fs", "not-registered"] } })).toEqual(candidates);
  });

  it("allow, deny and mcp.disable compose", () => {
    const lists = { allow: ["read", "mcp__*"], deny: ["mcp__git__*"] };
    // rule 2: the allow list keeps model_profile only when it names it
    expect(plan({ tools: lists, mcp: { disable: ["fs"] } })).toEqual(["read"]);
    expect(
      plan({
        tools: { ...lists, allow: [...lists.allow, MODEL_PROFILE_TOOL] },
        mcp: { disable: ["fs"] },
      }),
    ).toEqual(["read", MODEL_PROFILE_TOOL]);
  });

  it("mcpToolPrefix and sameNames", () => {
    expect(mcpToolPrefix("fs")).toBe("mcp__fs__");
    expect(mcpToolPrefix("my-server.v2")).toBe("mcp__my_server_v2__");
    expect(mcpToolPrefix("a b/c")).toBe("mcp__a_b_c__");
    expect(sameNames(["a", "b"], ["b", "a", "a"])).toBe(true);
    expect(sameNames([], [])).toBe(true);
    expect(sameNames(["a"], ["a", "b"])).toBe(false);
    expect(sameNames(["a", "b"], ["a"])).toBe(false);
  });
});

describe("prompt patch: only appendSystemPrompt, contextFiles, skills and sections", () => {
  const terse = stored("zai/*", { appendSystem: "Be terse." });
  const block = profileAddendum(terse);

  it("profileAddendum wraps the model text in an origin tag", () => {
    expect(block).toBe('<model-profile source="tool" key="zai/*">\nBe terse.\n</model-profile>');
  });

  it("without a profile nothing is touched", () => {
    const options = promptOptions();
    const before = structuredClone(options);
    expect(patchPromptOptions(options, undefined)).toBe(false);
    expect(options).toEqual(before);
  });

  it("a profile with only tool and thinking fields leaves the prompt alone", () => {
    const options = promptOptions();
    const before = structuredClone(options);
    const profile = stored("zai/*", { tools: { deny: ["write"] }, thinkingLevel: "high" });
    expect(patchPromptOptions(options, profile)).toBe(false);
    expect(options).toEqual(before);
  });

  it("appendSystem goes after the owner text, or stands alone without it", () => {
    const options = promptOptions();
    expect(patchPromptOptions(options, terse)).toBe(true);
    expect(options.appendSystemPrompt).toBe(`OWNER TEXT\n\n${block}`);
    const bare = { ...promptOptions(), appendSystemPrompt: "" };
    expect(patchPromptOptions(bare, terse)).toBe(true);
    expect(bare.appendSystemPrompt).toBe(block);
  });

  it("contextFiles are matched on their base name, with either separator", () => {
    const options = promptOptions();
    options.contextFiles.push({ path: "C:\\proj\\NOTES.md", content: "n" });
    const profile = stored("zai/*", { contextFiles: ["TODO.md", "NOTES*"] });
    expect(patchPromptOptions(options, profile)).toBe(true);
    expect(options.contextFiles.map((f) => f.path)).toEqual(["/p/AGENTS.md"]);
    // a path without a separator is its own base name
    const single = { ...promptOptions(), contextFiles: [{ path: "AGENTS.md", content: "a" }] };
    expect(patchPromptOptions(single, stored("zai/*", { contextFiles: ["AGENTS.md"] }))).toBe(true);
    expect(single.contextFiles).toEqual([]);
  });

  it("skills: show keeps only matches, hide drops matches", () => {
    const show = promptOptions();
    expect(patchPromptOptions(show, stored("zai/*", { skills: { show: ["svelte*"] } }))).toBe(true);
    expect(show.skills.map((s) => s.name)).toEqual(["svelte5"]);
    const hide = promptOptions();
    expect(patchPromptOptions(hide, stored("zai/*", { skills: { hide: ["android"] } }))).toBe(true);
    expect(hide.skills.map((s) => s.name)).toEqual(["svelte5"]);
  });

  it("a pattern that matches nothing changes nothing", () => {
    const options = promptOptions();
    const profile = stored("zai/*", { skills: { hide: ["pdf*"] }, contextFiles: ["README.md"] });
    expect(patchPromptOptions(options, profile)).toBe(false);
    expect(options.contextFiles).toHaveLength(2);
    expect(options.skills).toHaveLength(2);
  });

  it("leaves empty lists alone: there is nothing to filter", () => {
    const options = { ...promptOptions(), contextFiles: [], skills: [] };
    const profile = stored("zai/*", { contextFiles: ["*.md"], skills: { show: ["x"] } });
    expect(patchPromptOptions(options, profile)).toBe(false);
  });

  it("touches no other key of the options", () => {
    const options = promptOptions();
    const before = structuredClone(options);
    const profile = stored("zai/*", {
      appendSystem: "Be terse.",
      contextFiles: ["TODO.md"],
      skills: { hide: ["android"] },
    });
    expect(patchPromptOptions(options, profile)).toBe(true);
    expect(options.selectedTools).toEqual(before.selectedTools);
    expect(options.cwd).toBe(before.cwd);
    // a kept entry is the same object, not a copy
    expect(options.skills[0]).toEqual(before.skills[0]);
    expect(options.contextFiles[0]).toEqual(before.contextFiles[0]);
  });
});

describe("listing", () => {
  it("summarizeProfile names every set field, or says there is none", () => {
    expect(summarizeProfile(stored("zai/*"))).toBe("no changes");
    expect(summarizeProfile(stored("zai/*", FULL))).toBe(
      `appendSystem ${"Be terse.".length} chars; hide context files TODO.md; skills.show svelte5; skills.hide android; ` +
        "tools.allow read, mcp__fs__*; tools.deny write; mcp.enable fs; mcp.disable legacy; " +
        "thinkingLevel high",
    );
  });

  it("ineffectiveEntries names what cannot work, with the reason", () => {
    const registered = ["read", "write", MODEL_PROFILE_TOOL, "mcp__fs__read"];
    const profile = stored("zai/*", {
      tools: { allow: ["read", "codex*"], deny: ["read", "ghost"] },
      mcp: { enable: ["fs", "linear"], disable: ["fs", "jira"] },
    });
    expect(ineffectiveEntries(profile, registered)).toEqual([
      'mcp.enable "fs": a profile cannot add an MCP server',
      'mcp.enable "linear": a profile cannot add an MCP server',
      'tools.allow "codex*": matches no registered tool',
      'tools.deny "ghost": matches no registered tool',
      'mcp.disable "jira": no tool of that server is registered',
    ]);
    expect(ineffectiveEntries(stored("zai/*"), registered)).toEqual([]);
  });
});

// The same guard as test/schemas.test.ts (issue #36): src/schemas.ts
// hand-writes the tool schema as a plain JSON object so the thin entry does
// not load typebox at startup. The SAME shape built with real TypeBox must be
// identical, or the hand-written one has drifted from what pi expects.
function stable(s: object): unknown {
  // Key order does not matter for schema semantics; compare sorted.
  return JSON.parse(
    JSON.stringify(s, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    ),
  );
}

describe("model_profile schema equals the TypeBox build", () => {
  const stub = async () => ({ content: [], details: undefined });
  const enumOf = (values: readonly string[], options?: { description?: string }) =>
    Type.Unsafe<string>({
      type: "string",
      enum: values,
      ...(options?.description ? { description: options.description } : {}),
    });
  // Built with Type.* builders only: a plain object wrapped in Type.Optional
  // makes TypeBox emit `~optional`, an artifact of the build and not a
  // property of the schema under comparison.
  const globList = (description?: string) =>
    Type.Array(Type.String({ maxLength: MAX_PROFILE_PATTERN_CHARS }), {
      maxItems: MAX_PROFILE_LIST_ITEMS,
      ...(description ? { description } : {}),
    });
  // TypeBox marks every property required unless it is Type.Optional; the
  // hand-written groups declare no `required`, so their lists are optional.
  const group = (a: string, b: string, description: string) =>
    Type.Object(
      { [a]: Type.Optional(globList()), [b]: Type.Optional(globList()) },
      { description },
    );
  /** All six fields. A profile field is optional wherever the schema lists it. */
  const profileProperties = () => ({
    appendSystem: Type.Optional(
      Type.String({
        maxLength: MAX_PROFILE_APPEND_CHARS,
        description: "Text appended to the system prompt.",
      }),
    ),
    contextFiles: Type.Optional(globList("Context files to leave out (globs on the file name).")),
    skills: Type.Optional(
      group("show", "hide", "Skill-name globs: show keeps only matches, hide drops matches."),
    ),
    tools: Type.Optional(
      group("allow", "deny", "Tool-name globs: allow keeps only matches, deny drops matches."),
    ),
    mcp: Type.Optional(
      group(
        "enable",
        "disable",
        "MCP server names: disable hides a server's tools; enable adds none.",
      ),
    ),
    blocks: Type.Optional(
      group(
        "sections",
        "messages",
        "Prompt blocks to leave out: sections by tag name, messages by customType glob.",
      ),
    ),
    thinkingLevel: Type.Optional(
      enumOf(THINKING_LEVEL_VALUES, { description: "Thinking level while this model is active." }),
    ),
  });
  const params = Type.Object({
    action: enumOf(PROFILE_ACTIONS, { description: "put replaces the profile of a key." }),
    key: Type.Optional(
      Type.String({
        maxLength: MAX_PROFILE_KEY_CHARS,
        description: "Exact provider/model id or a glob like strata/*.",
      }),
    ),
    profile: Type.Optional(
      Type.Object(profileProperties(), {
        description: "The profile. Omitted fields stay unset.",
      }),
    ),
  });
  const storedRow = Type.Object({
    ...profileProperties(),
    key: Type.String(),
    source: Type.String(),
    createdAt: Type.Number(),
    updatedAt: Type.Number(),
  });
  const output = Type.Object({
    result: Type.Object({
      profiles: Type.Optional(Type.Array(storedRow)),
      profile: Type.Optional(storedRow),
      key: Type.Optional(Type.String()),
      activeModel: Type.Optional(Type.String()),
      effective: Type.Optional(Type.String()),
      deleted: Type.Optional(Type.Boolean()),
    }),
    notes: Type.Array(Type.String()),
  });

  it("parameters are identical", () => {
    expect(diffPaths(stable(modelProfileTool(stub).parameters), stable(params))).toEqual([]);
  });

  it("outputSchema is identical", () => {
    expect(diffPaths(stable(modelProfileTool(stub).outputSchema ?? {}), stable(output))).toEqual(
      [],
    );
  });

  it("is the tool the planners and the entry refer to by name", () => {
    const tool = modelProfileTool(stub);
    expect(tool.name).toBe(MODEL_PROFILE_TOOL);
    expect(stable(tool.parameters)).toMatchObject({ required: ["action"] });
    expect(planTools(["read"], stored("zai/*", { tools: { allow: [] } }))).not.toContain(tool.name);
  });
});

describe("token ceiling of model_profile", () => {
  // Pi's estimator (pi-ai estimate.js): characters / 3.5, rounded up. Pi
  // declares { name, description, parameters } of every active tool on EVERY
  // request, so this text is a fixed per-request cost for every user. With
  // the codemode extension on, Pi appends one line to the description of a
  // tool that has an outputSchema — the basis of scripts/measure-tool-schema.mjs
  // (plan section 10: 549 at a6efb06, 636 with `blocks`, ceiling 650). test/schemas.test.ts pins
  // the other two tools without that line.
  function declaredTokens(tool: {
    name: string;
    description?: string;
    parameters: object;
    outputSchema?: { properties?: Record<string, unknown> };
  }): number {
    const suffix = `\n\nCodemode: \`tools.${tool.name}(args)\` resolves to \`{ ${Object.keys(tool.outputSchema?.properties ?? {}).join(", ")} }\`.`;
    const declared = {
      name: tool.name,
      description: `${(tool.description ?? "").trim()}${suffix}`,
      parameters: tool.parameters,
    };
    return Math.ceil(JSON.stringify(declared).length / 3.5);
  }

  it("stays within 650 declared tokens", () => {
    expect(
      declaredTokens(modelProfileTool(async () => ({ content: [], details: undefined }))),
    ).toBeLessThanOrEqual(650);
  });
});

/** The JSON paths where two sorted schemas differ, with both values. */
function diffPaths(a: unknown, b: unknown, path = "", out: string[] = []): string[] {
  if (out.length > 7) return out;
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = [...Object.keys(a), ...Object.keys(b)] as Array<keyof typeof a & keyof typeof b>;
    for (const k of new Set(keys)) diffPaths(a[k], b[k], `${path}/${String(k)}`, out);
  } else if (a !== b) {
    out.push(`${path}: shipped=${JSON.stringify(a)} typebox=${JSON.stringify(b)}`);
  }
  return out;
}

describe("blocks: what a profile leaves out of the model context (plan section 12)", () => {
  // Pi's section format (dist/core/system-prompt.js, buildSystemPromptSections):
  // every section but the preamble is `<name>\n…\n</name>`.
  const block = (name: string, body: string) => `<${name}>\n${body}\n</${name}>`;
  const tools = block("tools", "- read");
  const docs = block("docs", "Pi documentation:\n- Main documentation: README.md");
  const context = block(
    "project_context",
    'Project-specific instructions:\n<project_instructions path="AGENTS.md">\nL1\nL2\n</project_instructions>',
  );
  const custom = block("context_search_guidelines", "`context_search` searches.");
  const addendum = block("addendum", "APPEND_SYSTEM text");
  const prompt = ["You are pi.", tools, docs, context, custom, addendum].join("\n\n");

  it("sections are hidden by name: a glob and the preamble are rejected, each with its reason", () => {
    // Before, both were accepted and hid nothing: a section is found by its
    // exact tag name, and the preamble has no tag.
    const glob = 'profile.blocks.sections: sections are hidden by name, not by a glob: "*"';
    expect(normalizeProfileFields({ blocks: { sections: ["docs", "*"] } })).toEqual({
      error: glob,
    });
    expect(normalizeProfileFields({ blocks: { sections: ["do*"] } })).toEqual({
      error: 'profile.blocks.sections: sections are hidden by name, not by a glob: "do*"',
    });
    expect(normalizeProfileFields({ blocks: { sections: ["preamble"] } })).toEqual({
      error: 'profile.blocks.sections: "preamble" has no tag, so it cannot be hidden',
    });
    expect(normalizeProfileFields({ blocks: { sections: ["docs", " tools "] } })).toEqual({
      fields: { blocks: { sections: ["docs", "tools"] } },
    });
    // a star is right in messages, the list that is matched by glob
    expect(normalizeProfileFields({ blocks: { messages: ["*"] } })).toEqual({
      fields: { blocks: { messages: ["*"] } },
    });
    // the tool and the command say it as any other bad field, and write nothing
    expect(
      validateProfileParams({
        action: "put",
        key: "test/cheap",
        profile: { blocks: { sections: ["*"] } },
      }),
    ).toEqual({ error: glob });
    // the stored file: an entry with either is dropped at the read, as any other
    expect(
      normalizeStoredProfile({ key: "test/cheap", blocks: { sections: ["*"] } }),
    ).toBeUndefined();
    expect(
      normalizeStoredProfile({ key: "test/cheap", blocks: { sections: ["preamble"] } }),
    ).toBeUndefined();
  });

  it("normalizes like the other groups, and drops what is empty", () => {
    expect(
      normalizeProfileFields({ blocks: { sections: [" docs "], messages: ["a*", "a*"] } }),
    ).toEqual({ fields: { blocks: { sections: ["docs"], messages: ["a*"] } } });
    expect(normalizeProfileFields({ blocks: { sections: [], messages: [] } })).toEqual({
      fields: {},
    });
    expect(normalizeProfileFields({ blocks: {} })).toEqual({ fields: {} });
    expect(normalizeProfileFields({ blocks: ["docs"] })).toEqual({
      error: "profile.blocks must be an object",
    });
    expect(normalizeProfileFields({ blocks: { docs: [] } })).toEqual({
      error: 'profile.blocks: unknown field "docs"',
    });
    expect(normalizeProfileFields({ blocks: { messages: [""] } })).toEqual({
      error: "profile.blocks.messages must not hold an empty entry",
    });
    expect(
      normalizeProfileFields({
        blocks: { sections: Array.from({ length: MAX_PROFILE_LIST_ITEMS + 1 }, (_, i) => `s${i}`) },
      }),
    ).toEqual({ error: `profile.blocks.sections exceeds maxItems ${MAX_PROFILE_LIST_ITEMS}` });
  });

  it("round-trips through the sidecar, in the declared field order", () => {
    const p = stored("zai/*", {
      blocks: { sections: ["docs"], messages: ["context-engine-*"] },
      thinkingLevel: "high",
    });
    const parsed = parseProfilesFile(serializeProfilesFile([p]));
    expect(parsed.profiles).toEqual([p]);
    expect(Object.keys(parsed.profiles[0] ?? {}).slice(4)).toEqual(["blocks", "thinkingLevel"]);
    expect(summarizeProfile(p)).toBe(
      "blocks.sections docs; blocks.messages context-engine-*; thinkingLevel high",
    );
  });

  it("stripSectionBlocks removes the named blocks, across lines, and nothing else", () => {
    const out = stripSectionBlocks(prompt, [
      "docs",
      "project_context",
      "context_search_guidelines",
    ]);
    expect(out).toBe(["You are pi.", tools, addendum].join("\n\n"));
  });

  it("is byte-identical without a matching tag, and reads a name as literal", () => {
    expect(stripSectionBlocks(prompt, [])).toBe(prompt);
    expect(stripSectionBlocks(prompt, ["read"])).toBe(prompt); // content, not a tag
    expect(stripSectionBlocks(prompt, [".*", "tools>]"])).toBe(prompt);
  });

  it("withoutMessages drops the custom messages whose customType matches", () => {
    const messages = [
      { role: "user", content: "hi" },
      { role: "custom", customType: "context-engine-bootstrap", content: "b" },
      { role: "custom", customType: "pi-posh-git-note", content: "n" },
      { role: "custom", customType: "harness-x", content: "h" },
    ];
    const kept = withoutMessages(messages, ["context-engine-*", "pi-posh-git-note"]);
    expect(kept.map((m) => m.content)).toEqual(["hi", "h"]);
    expect(messages).toHaveLength(4); // the input is not modified
    expect(withoutMessages(messages, [])).toEqual(messages);
    expect(withoutMessages(messages, undefined)).toEqual(messages);
  });

  // ---- the structured half: what the options build ---------------------------

  /** The slice of Pi's dist/core/system-prompt.js this file uses. Neither
   *  function is an export of the pi package (its `exports` maps only `.` and
   *  `./rpc-entry`), so the test deep-imports the dist file, as
   *  test/model-profiles-runtime.test.ts does. */
  interface PromptOracle {
    buildSystemPromptSections(input: object): Record<string, string>;
    diffSystemPromptSections(
      previous: Record<string, string | null>,
      current: Record<string, string>,
    ): Record<string, string | null> | undefined;
  }
  let oracle: Promise<PromptOracle> | undefined;
  function promptOracle(): Promise<PromptOracle> {
    oracle ??= import(
      new URL(
        "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js",
        import.meta.url,
      ).href
    ) as Promise<PromptOracle>;
    return oracle;
  }

  /** One run's prompt options with all pi needs to build a section but the
   *  model: APPEND_SYSTEM.md as the append text, one context file, one skill.
   *  No custom sections: a test adds them where they matter. */
  interface PiOptions {
    appendSystemPrompt: string;
    contextFiles: { path: string; content: string }[];
    skills: { name: string; description: string; filePath: string }[];
    selectedTools: string[];
    cwd: string;
    toolSnippets: Record<string, string>;
    sections?: Record<string, string>;
  }
  function piOptions(): PiOptions {
    return {
      appendSystemPrompt: "APPEND_SYSTEM text",
      contextFiles: [{ path: "/p/AGENTS.md", content: "L1" }],
      skills: [{ name: "svelte5", description: "s", filePath: "/skills/svelte5/SKILL.md" }],
      selectedTools: ["read", "bash"],
      cwd: "/p",
      toolSnippets: { read: "r", bash: "b" },
    };
  }

  /** What the `context_with_system` hook leaves of the sections `built`: the
   *  blocked names cut from the leading system message. */
  function afterHook(
    built: Record<string, string>,
    names: string[],
  ): Record<string, string | null> {
    const cut = withoutSections([{ role: "system", content: "", sections: built }], names);
    return cut[0]?.sections ?? {};
  }

  /** One built section; fails the test when pi built none. */
  function section(built: Record<string, string>, name: string): string {
    const text = built[name];
    if (text === undefined) throw new Error(`pi built no "${name}" section: ${Object.keys(built)}`);
    return text;
  }

  it("a blocked section is built as a stub: docs, and `sections` is created", async () => {
    const o = await promptOracle();
    expect(section(o.buildSystemPromptSections(piOptions()), "docs")).toContain("Pi documentation");
    const options = piOptions();
    expect(patchPromptOptions(options, stored("zai/*", { blocks: { sections: ["docs"] } }))).toBe(
      true,
    );
    expect(options.sections).toEqual({ docs: " " });
    const docs = section(o.buildSystemPromptSections(options), "docs");
    expect(docs.length).toBeLessThanOrEqual(20);
    expect(docs).toBe(block("docs", " "));
  });

  it("a blocked addendum keeps the profile's rules and drops APPEND_SYSTEM.md", async () => {
    const o = await promptOracle();
    const options = piOptions();
    const profile = stored("zai/*", {
      appendSystem: "Be terse.",
      blocks: { sections: ["addendum"] },
    });
    expect(patchPromptOptions(options, profile)).toBe(true);
    // the owner text left with the addendum: the profile text stands alone
    expect(options.appendSystemPrompt).toBe(profileAddendum(profile));
    const addendum = section(o.buildSystemPromptSections(options), "addendum");
    expect(addendum).toContain("Be terse.");
    expect(addendum).not.toContain("APPEND_SYSTEM text");
    // a profile without its own text: the addendum is the stub, as any section
    const bare = piOptions();
    patchPromptOptions(bare, stored("zai/*", { blocks: { sections: ["addendum"] } }));
    expect(section(o.buildSystemPromptSections(bare), "addendum")).toBe(block("addendum", " "));
  });

  it("a custom section is overridden too: the named one only, in a copy", async () => {
    const o = await promptOracle();
    const own = { context_search_guidelines: "`context_search` searches.", extra: "E" };
    const options = { ...piOptions(), sections: { ...own } };
    patchPromptOptions(
      options,
      stored("zai/*", { blocks: { sections: ["context_search_guidelines"] } }),
    );
    const built = o.buildSystemPromptSections(options);
    expect(section(built, "context_search_guidelines")).toBe(
      block("context_search_guidelines", " "),
    );
    expect(section(built, "extra")).toBe(block("extra", "E"));
    expect(own.context_search_guidelines).toBe("`context_search` searches."); // not the input
  });

  it("the preamble is never overridden, not even when a caller hands it in", async () => {
    const o = await promptOracle();
    const options = piOptions();
    const before = section(o.buildSystemPromptSections(options), "preamble");
    // the validator rejects it; this is the second door
    expect(
      patchPromptOptions(options, stored("zai/*", { blocks: { sections: ["preamble"] } })),
    ).toBe(false);
    expect(options.sections).toBeUndefined(); // pi throws on `preamble` as a custom section
    expect(section(o.buildSystemPromptSections(options), "preamble")).toBe(before);
  });

  it("REGRESSION 0.29.0: pi's section diff after the hook brings a blocked section back only as the stub", async () => {
    const o = await promptOracle();
    const names = [
      "docs",
      "tools",
      "rules",
      "addendum",
      "project_context",
      "context_search_guidelines",
    ];
    const all = (): PiOptions => ({
      ...piOptions(),
      sections: { context_search_guidelines: "`context_search` searches." },
    });
    const options = all();
    patchPromptOptions(options, stored("zai/*", { blocks: { sections: names } }));
    // What pi does once every context hook has run (dist/core/agent-session.js,
    // prepareNextTurnWithContext → _preparePromptAndToolLoadout): it diffs the
    // sections the transcript carries against the ones the options build, and
    // sends each difference as an update system message. The hook has cut the
    // blocked names, so each one is in the diff: it may come back only as the
    // stub, never with the content the profile hides.
    const built = o.buildSystemPromptSections(options);
    const patch = o.diffSystemPromptSections(afterHook(built, names), built) ?? {};
    for (const name of names) {
      expect(patch[name], name).toBe(block(name, " "));
    }
    // With rules of its own, the profile keeps them in the addendum: they come
    // back, APPEND_SYSTEM.md does not.
    const ruled = all();
    patchPromptOptions(
      ruled,
      stored("zai/*", { appendSystem: "Be terse.", blocks: { sections: names } }),
    );
    const withRules = o.buildSystemPromptSections(ruled);
    const rulesPatch = o.diffSystemPromptSections(afterHook(withRules, names), withRules) ?? {};
    expect(rulesPatch.addendum).toContain("Be terse.");
    expect(rulesPatch.addendum).not.toContain("APPEND_SYSTEM text");
    // Unpatched options, the 0.29.0 behavior: the same diff sent every real
    // section back, whole.
    const whole = o.buildSystemPromptSections(all());
    const back = o.diffSystemPromptSections(afterHook(whole, names), whole) ?? {};
    expect(Object.keys(back).sort()).toEqual([...names].sort());
    expect(back.docs).toContain("Pi documentation");
    expect(back.addendum).toContain("APPEND_SYSTEM text");
    expect(back.context_search_guidelines).toContain("`context_search` searches.");
  });
});
