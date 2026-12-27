// Model profiles (docs/PLAN-model-profiles.md) — the PURE half: the data
// model, the key rule, the boundary validator and the two planners (active
// tools, prompt options). No I/O and no pi import lives here, so every rule is
// unit-testable and deterministic. The session half — the sidecar file, the
// application on session start, model switch and run start, and the
// restoration — is profile-runtime.ts.
//
// A profile is keyed by an exact "provider/modelId" or by a glob such as
// "strata/*", and lists what changes while a matching model is active:
//
//   appendSystem   text appended to the system prompt (at most 2000 characters)
//   contextFiles   globs on file names: the context files to leave out
//   skills         { show, hide }: globs on skill names
//   tools          { allow, deny }: globs on tool names
//   mcp            { enable, disable }: server names
//   blocks         { sections, messages }: prompt blocks to leave out of the model context
//   thinkingLevel  the level to set while the model is active
//
// Every field is optional; a profile with none ("{}") still counts, because an
// exact key shadows a glob: it is how one model opts out of a family profile.
//
// KEY RULE. An exact key beats a glob. Of two globs, the more specific one
// wins: more literal characters, then the longer pattern, then the lexical
// order (so the result never depends on file order).
//
// RULES FOR model_profile (plan section 12): the tool is active only under a
// matching profile (rule 1), and that profile may remove it with `tools.allow`
// or `tools.deny` (rule 2). The tool list of a profile is the owner's choice;
// the human keeps two surfaces no profile touches: the sidecar file and
// `/harness profiles put|delete`.

import {
  MAX_PROFILE_APPEND_CHARS,
  MAX_PROFILE_KEY_CHARS,
  MAX_PROFILE_LIST_ITEMS,
  MAX_PROFILE_PATTERN_CHARS,
  MODEL_PROFILE_TOOL,
  PROFILE_ACTIONS,
  THINKING_LEVEL_VALUES,
} from "./schemas.js";

/** A Pi thinking level, as `pi.setThinkingLevel` accepts it. */
export type ThinkingLevel = (typeof THINKING_LEVEL_VALUES)[number];

/** Name lists of one group, for example `skills.show` and `skills.hide`. */
export interface ProfileGroup {
  show?: string[];
  hide?: string[];
  allow?: string[];
  deny?: string[];
  enable?: string[];
  disable?: string[];
  sections?: string[];
  messages?: string[];
}

/** `blocks`: what a profile leaves out of the model context (plan section 12). */
export interface ProfileBlocks {
  /** System prompt sections to hide, by their XML tag name (`docs`). */
  sections?: string[];
  /** Globs on the `customType` of custom messages to hide. */
  messages?: string[];
}

/** The model-written fields of a profile: what `put` accepts. */
export interface ProfileFields {
  appendSystem?: string;
  contextFiles?: string[];
  skills?: ProfileGroup;
  tools?: ProfileGroup;
  mcp?: ProfileGroup;
  blocks?: ProfileBlocks;
  thinkingLevel?: ThinkingLevel;
}

/** A stored profile: the fields plus the key, the provenance and timestamps. */
export interface ModelProfile extends ProfileFields {
  /** Exact "provider/modelId" or a glob. Unique in the store. */
  key: string;
  /** Who wrote it. "tool" is the only writer today: the model, through
   *  model_profile. Stamped server-side, never taken from the input. */
  source: string;
  createdAt: number;
  updatedAt: number;
}

/** Provenance of a profile written through the tool. */
export const PROFILE_SOURCE_TOOL = "tool";

/** Version of the sidecar file layout (profile-runtime.ts). */
export const PROFILES_FILE_VERSION = 1;

// ---- key rule ---------------------------------------------------------------

/**
 * Pi's pattern rule for tool names (`--tools`, `toolExposure`; mcp.md):
 * `*` matches any characters (none included), every other character is
 * literal. Anchored, so a pattern must match the whole name. Mirrored here on
 * purpose, so a profile glob means what a `--tools` pattern means.
 *
 * No regex: `*a*aa*aaa*…` as a regex backtracks over every split of a long
 * run of `a` and can run for minutes. This walk is greedy and never steps
 * back: `star` is the last `*` met, `resume` the name position its tail is
 * matched from. A mismatch moves `resume` one ahead (it only moves forward).
 * Pure.
 */
export function globMatch(pattern: string, name: string): boolean {
  let p = 0; // position in the pattern
  let n = 0; // position in the name
  let star = -1; // position of the last `*` in the pattern, -1 when there is none yet
  let resume = 0; // the name position the text after `star` is matched from
  while (n < name.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      resume = n;
    } else if (p < pattern.length && pattern[p] === name[n]) {
      p++;
      n++;
    } else if (star !== -1) {
      // The tail after the last `*` matched too little: let that `*` take
      // one more character and try the tail again.
      p = star + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++; // trailing `*` takes the rest
  return p === pattern.length;
}

/** Whether `pattern` (an exact name or a glob) matches `name`. Pure. */
export function matchesGlob(pattern: string, name: string): boolean {
  return globMatch(pattern, name);
}

/** Whether `name` matches any pattern of a list. An absent or empty list
 *  matches nothing. */
export function matchesAny(patterns: readonly string[] | undefined, name: string): boolean {
  return patterns?.some((p) => matchesGlob(p, name)) ?? false;
}

/** A valid profile key or tool-pattern: 1 to 200 characters, no whitespace and
 *  none of the four characters that would need escaping inside the origin tag
 *  of the prompt (profileAddendum). */
export function isProfileKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const v = value.trim();
  return v.length > 0 && v.length <= MAX_PROFILE_KEY_CHARS && !/[\s"<>&]/.test(v);
}

/** Literal (non-wildcard) characters of a pattern: its specificity. */
function literalChars(pattern: string): number {
  return pattern.length - (pattern.match(/\*/g)?.length ?? 0);
}

/**
 * Whether pattern `a` beats pattern `b` when both match the same model: an
 * exact key beats a glob; otherwise the glob with more literal characters
 * wins, then the longer one, then the lexical order. Total, so a sort by it is
 * stable whatever the file order. Pure.
 */
export function outranks(a: string, b: string): boolean {
  const aGlob = a.includes("*");
  const bGlob = b.includes("*");
  if (aGlob !== bGlob) return bGlob;
  const la = literalChars(a);
  const lb = literalChars(b);
  if (la !== lb) return la > lb;
  if (a.length !== b.length) return a.length > b.length;
  return a < b;
}

/** The one profile that applies to `modelKey` ("provider/id"), or undefined
 *  when none does (and when no model is known). Pure. */
export function resolveProfile(
  profiles: readonly ModelProfile[],
  modelKey: string | undefined,
): ModelProfile | undefined {
  if (modelKey === undefined) return undefined;
  let best: ModelProfile | undefined;
  for (const p of profiles) {
    if (!matchesGlob(p.key, modelKey)) continue;
    if (best === undefined || outranks(p.key, best.key)) best = p;
  }
  return best;
}

/** Listing order: exact keys first, then globs from the most specific one. */
export function sortProfiles(profiles: readonly ModelProfile[]): ModelProfile[] {
  return [...profiles].sort((a, b) => (a.key === b.key ? 0 : outranks(a.key, b.key) ? -1 : 1));
}

// ---- normalization and validation -------------------------------------------

type Group = keyof ProfileGroup;
/** The two lists each group accepts, with the one rule every name follows. */
const GROUPS: Record<string, readonly Group[]> = {
  skills: ["show", "hide"],
  tools: ["allow", "deny"],
  mcp: ["enable", "disable"],
  blocks: ["sections", "messages"],
};
const FIELDS = [
  "appendSystem",
  "contextFiles",
  "skills",
  "tools",
  "mcp",
  "blocks",
  "thinkingLevel",
] as const;

/** Normalize one name list: strings only, trimmed, deduplicated, at most
 *  MAX_PROFILE_LIST_ITEMS entries of MAX_PROFILE_PATTERN_CHARS characters. */
function readList(raw: unknown, where: string): { list: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: `${where} must be an array of strings` };
  if (raw.length > MAX_PROFILE_LIST_ITEMS) {
    return { error: `${where} exceeds maxItems ${MAX_PROFILE_LIST_ITEMS}` };
  }
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { error: `${where} must hold strings only` };
    const v = item.trim();
    if (v === "") return { error: `${where} must not hold an empty entry` };
    if (v.length > MAX_PROFILE_PATTERN_CHARS) {
      return { error: `${where} entry exceeds maxLength ${MAX_PROFILE_PATTERN_CHARS}` };
    }
    if (!list.includes(v)) list.push(v);
  }
  return { list };
}

/** Validate the profile fields of a `put` (and of a stored entry). Returns
 *  the normalized fields — empty values omitted — or the first violation. */
export function normalizeProfileFields(
  raw: unknown,
): { fields: ProfileFields } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "profile must be an object" };
  }
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (!(FIELDS as readonly string[]).includes(k))
      return { error: `profile: unknown field "${k}"` };
  }
  const fields: ProfileFields = {};
  const append = rec.appendSystem;
  if (append !== undefined) {
    if (typeof append !== "string") return { error: "profile: appendSystem must be a string" };
    if (append.length > MAX_PROFILE_APPEND_CHARS) {
      return {
        error: `profile: appendSystem exceeds maxLength ${MAX_PROFILE_APPEND_CHARS}`,
      };
    }
    const v = append.trim();
    if (v !== "") fields.appendSystem = v;
  }
  if (rec.contextFiles !== undefined) {
    const r = readList(rec.contextFiles, "profile.contextFiles");
    if ("error" in r) return r;
    if (r.list.length > 0) fields.contextFiles = r.list;
  }
  for (const [name, lists] of Object.entries(GROUPS)) {
    const group = rec[name];
    if (group === undefined) continue;
    if (!group || typeof group !== "object" || Array.isArray(group)) {
      return { error: `profile.${name} must be an object` };
    }
    const g = group as Record<string, unknown>;
    for (const k of Object.keys(g)) {
      if (!lists.includes(k as Group)) {
        return { error: `profile.${name}: unknown field "${k}"` };
      }
    }
    const out: ProfileGroup = {};
    for (const list of lists) {
      const v = g[list];
      if (v === undefined) continue;
      const r = readList(v, `profile.${name}.${list}`);
      if ("error" in r) return r;
      // `blocks.sections` hides sections by their exact tag name: a glob has
      // no effect there, and the preamble has no tag at all. Both would be
      // accepted and hide nothing, so they are refused here, with the reason.
      if (name === "blocks" && list === "sections") {
        const glob = r.list.find((entry) => entry.includes("*"));
        if (glob !== undefined) {
          return {
            error: `profile.blocks.sections: sections are hidden by name, not by a glob: "${glob}"`,
          };
        }
        if (r.list.includes("preamble")) {
          return {
            error: 'profile.blocks.sections: "preamble" has no tag, so it cannot be hidden',
          };
        }
      }
      if (r.list.length > 0) out[list] = r.list;
    }
    if (Object.keys(out).length > 0) fields[name as "skills" | "tools" | "mcp" | "blocks"] = out;
  }
  const level = rec.thinkingLevel;
  if (level !== undefined) {
    if (
      typeof level !== "string" ||
      !(THINKING_LEVEL_VALUES as readonly string[]).includes(level)
    ) {
      return { error: `profile: thinkingLevel must be one of ${THINKING_LEVEL_VALUES.join("|")}` };
    }
    fields.thinkingLevel = level as ThinkingLevel;
  }
  return { fields };
}

/** A validated `model_profile` call. */
export type ProfileRequest =
  | { action: "list" }
  | { action: "get" | "delete"; key: string }
  | { action: "put"; key: string; fields: ProfileFields };

/** The key of a `get`, `put` or `delete` call, once `isProfileKey` accepted it. */
function trimmedKey(value: unknown): string {
  return (value as string).trim();
}

/**
 * Boundary validation of the raw tool params (the style of tools.ts
 * validateDeltas): pi validates the shape against schemas.ts first, this
 * guards the write path against schema drift and non-pi hosts, and it is
 * STRICT — an unknown field, a key where none belongs or a missing one is
 * rejected, so a typo (`tools.denied`) is told apart from a stored no-op.
 */
export function validateProfileParams(
  raw: unknown,
): { request: ProfileRequest } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "params must be an object" };
  }
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k !== "action" && k !== "key" && k !== "profile") {
      return { error: `unknown field "${k}"` };
    }
  }
  const action = rec.action;
  if (typeof action !== "string" || !(PROFILE_ACTIONS as readonly string[]).includes(action)) {
    return { error: `action must be one of ${PROFILE_ACTIONS.join("|")}` };
  }
  if (action === "list") {
    if (rec.key !== undefined || rec.profile !== undefined) {
      return { error: "list takes neither key nor profile" };
    }
    return { request: { action: "list" } };
  }
  if (!isProfileKey(rec.key)) {
    return {
      error: `key is required: 1-${MAX_PROFILE_KEY_CHARS} characters, no whitespace`,
    };
  }
  const key = trimmedKey(rec.key);
  if (action === "put") {
    const n = normalizeProfileFields(rec.profile);
    if ("error" in n) return n;
    return { request: { action: "put", key, fields: n.fields } };
  }
  if (rec.profile !== undefined) return { error: `${action} takes no profile` };
  return { request: { action: action === "get" ? "get" : "delete", key } };
}

/**
 * A stored entry as the sidecar holds it. Lenient where the owner may hand-edit
 * (lengths), strict where a wrong type would change behavior: a bad key or an
 * unknown field makes the entry invalid, and the loader drops it.
 */
export function normalizeStoredProfile(raw: unknown): ModelProfile | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isProfileKey(rec.key)) return undefined;
  // The profile fields are whatever is left after the four bookkeeping keys.
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k !== "key" && k !== "source" && k !== "createdAt" && k !== "updatedAt") rest[k] = v;
  }
  const n = normalizeProfileFields(rest);
  if ("error" in n) return undefined;
  const time = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    key: rec.key.trim(),
    source:
      typeof rec.source === "string" && rec.source.trim() !== "" ? rec.source : PROFILE_SOURCE_TOOL,
    createdAt: time(rec.createdAt),
    updatedAt: time(rec.updatedAt),
    ...n.fields,
  };
}

/** Result of parsing the sidecar: the valid profiles, and `error` when the
 *  file as a whole is unusable (not JSON, or not `{ profiles: [...] }`). */
export interface ParsedProfiles {
  profiles: ModelProfile[];
  error?: string;
  /** Entries dropped because they did not read as a profile. */
  dropped: number;
}

/** Parse the sidecar text. Never throws: an unparsable file is "no profiles"
 *  plus an error message for the one warning line of the session. */
export function parseProfilesFile(text: string): ParsedProfiles {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { profiles: [], error: "not valid JSON", dropped: 0 };
  }
  const list = (parsed as { profiles?: unknown } | null)?.profiles;
  if (!Array.isArray(list)) {
    return { profiles: [], error: 'not an object with a "profiles" array', dropped: 0 };
  }
  const profiles: ModelProfile[] = [];
  let dropped = 0;
  for (const raw of list) {
    // A key that appears twice cannot happen through the tool (put replaces);
    // in a hand-edited file the LAST entry wins, like a put would.
    const p = normalizeStoredProfile(raw);
    if (p === undefined) dropped++;
    else {
      const i = profiles.findIndex((x) => x.key === p.key);
      if (i === -1) profiles.push(p);
      else profiles[i] = p;
    }
  }
  return { profiles, dropped };
}

/** The sidecar text: listing order and a fixed field order, so an unchanged
 *  store rewrites a byte-identical file. */
export function serializeProfilesFile(profiles: readonly ModelProfile[]): string {
  const ordered = sortProfiles(profiles).map((p) => {
    const out: Record<string, unknown> = {
      key: p.key,
      source: p.source,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
    for (const f of FIELDS) {
      if (p[f] !== undefined) out[f] = p[f];
    }
    return out;
  });
  return `${JSON.stringify({ version: PROFILES_FILE_VERSION, profiles: ordered }, null, 2)}\n`;
}

// ---- active tools -----------------------------------------------------------

/** Prefix of every tool of an MCP server. mcp.md: tools are named
 *  `mcp__<server>__<tool>`, with every character of the server name other than
 *  letters, digits and `_` replaced by `_`. */
export function mcpToolPrefix(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`;
}

/**
 * The tools that stay active from the `candidates` (the unprofiled active
 * set). Without a profile one tool stays out: `model_profile` is active only
 * under a matching profile (plan section 12, rule 1). Under a profile, in
 * order: an `allow` list keeps only its matches; a `deny` list drops its
 * matches; an `mcp.disable` entry drops every tool of that server. The lists
 * treat `model_profile` like any other tool, so a profile may remove it
 * (rule 2); `mcp.disable` cannot, as it names servers. The order of the
 * candidates is kept (Pi treats the active tools as a set and keeps the order
 * of the ones that stay). Pure.
 */
export function planTools(
  candidates: readonly string[],
  profile: ModelProfile | undefined,
): string[] {
  if (profile === undefined) {
    return candidates.filter((name) => name !== MODEL_PROFILE_TOOL);
  }
  const allow = profile.tools?.allow;
  const deny = profile.tools?.deny;
  const disabled = profile.mcp?.disable ?? [];
  return candidates.filter((name) => {
    if (allow !== undefined && !matchesAny(allow, name)) return false;
    if (matchesAny(deny, name)) return false;
    return !disabled.some((server) => name.startsWith(mcpToolPrefix(server)));
  });
}

/** Whether two name lists hold the same names (a set comparison). */
export function sameNames(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

// ---- prompt options ---------------------------------------------------------

/** The slice of Pi's `systemPromptOptions` a profile may change (the four the
 *  plan allows): structural, so pi's NormalizedBuildSystemPromptOptions fits
 *  without importing pi's internal type. */
export interface PromptOptionsLike<
  S extends { name: string } = { name: string },
  F extends { path: string; content: string } = { path: string; content: string },
> {
  appendSystemPrompt: string;
  contextFiles: F[];
  skills: S[];
  selectedTools: string[];
  /** pi's custom sections, by tag name. A truthy text REPLACES the core
   *  section of that name (`dist/core/system-prompt.js`,
   *  buildSystemPromptSections): the lever of `blocks.sections`. */
  sections?: Record<string, string>;
  /** pi ≥ 1.6: set when a `before_agent_start` handler returned `systemPrompt`.
   *  pi projects this FLAT text onto the request instead of the sections, so a
   *  profile must patch it too when an earlier handler forced it (see
   *  patchForcedPrompt). */
  forceSystemPrompt?: string;
}

/** What a blocked section is replaced with. It must be truthy:
 *  buildSystemPromptSections ignores an empty custom section, so the core
 *  section would stay. Pi wraps it as `<name>\n \n</name>`. */
const NEUTRALIZED_SECTION = " ";

/** The text a profile's `appendSystem` adds to the prompt: the model's text
 *  inside an origin tag, so the model (and the owner reading the transcript)
 *  can tell it from text the OWNER configured. Deterministic: no timestamp,
 *  so an unchanged profile keeps the prompt prefix cached. */
export function profileAddendum(profile: ModelProfile): string {
  return `<model-profile source="${profile.source}" key="${profile.key}">\n${profile.appendSystem}\n</model-profile>`;
}

function baseName(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut === -1 ? path : path.slice(cut + 1);
}

/**
 * Apply the prompt half of a profile to one run's `options` (Pi hands
 * before_agent_start a fresh copy per run, so this never accumulates). Only
 * `appendSystemPrompt`, `contextFiles`, `skills` and `sections` are touched,
 * and nothing is touched without a profile or without the matching field: a
 * model without a profile gets a byte-identical prompt. Returns whether
 * anything changed.
 */
export function patchPromptOptions<
  S extends { name: string },
  F extends { path: string; content: string },
>(options: PromptOptionsLike<S, F>, profile: ModelProfile | undefined): boolean {
  if (profile === undefined) return false;
  let changed = false;
  if (profile.appendSystem !== undefined) {
    const block = profileAddendum(profile);
    options.appendSystemPrompt = options.appendSystemPrompt
      ? `${options.appendSystemPrompt}\n\n${block}`
      : block;
    changed = true;
  }
  const hideFiles = profile.contextFiles;
  if (hideFiles !== undefined && options.contextFiles.length > 0) {
    const kept = options.contextFiles.filter((f) => !matchesAny(hideFiles, baseName(f.path)));
    if (kept.length !== options.contextFiles.length) {
      options.contextFiles = kept;
      changed = true;
    }
  }
  const skills = profile.skills;
  if (skills !== undefined && options.skills.length > 0) {
    const kept = options.skills.filter((s) => {
      if (skills.show !== undefined && !matchesAny(skills.show, s.name)) return false;
      return !matchesAny(skills.hide, s.name);
    });
    if (kept.length !== options.skills.length) {
      options.skills = kept;
      changed = true;
    }
  }
  if (blockSections(options, profile)) changed = true;
  if (patchForcedPrompt(options, profile)) changed = true;
  return changed;
}

/**
 * The forced-prompt half (pi ≥ 1.6, `extensions/runner.js`,
 * emitBeforeAgentStart): a `before_agent_start` handler that ran BEFORE this
 * one may have returned `systemPrompt`, which pi stores as
 * `options.forceSystemPrompt` and projects onto the request verbatim
 * (`agent-session.js`, _installAgentForcedPromptProjection). That text is a
 * FLAT render taken before the profile touched the options, so the profile
 * would reach the model only when the harness is the first extension
 * (0.29.0/0.29.1). Without a forced prompt nothing happens. With one, the
 * same rules apply to the flat text: every blocked section is cut with
 * `stripSectionBlocks` (the cut `context_with_system` makes on the
 * transcript), and the profile's own rules are appended — the flat `<addendum>`
 * went with the owner's text, as `blocks.sections` asks. Returns whether
 * anything changed. Pure.
 */
export function patchForcedPrompt<
  S extends { name: string },
  F extends { path: string; content: string },
>(options: PromptOptionsLike<S, F>, profile: ModelProfile): boolean {
  const forced = options.forceSystemPrompt;
  if (forced === undefined) return false;
  const names = [...(profile.blocks?.sections ?? [])];
  // A skill list the profile empties leaves no `<skills>` block either: the
  // flat render still carries the one built before the filter ran.
  if (options.skills.length === 0) names.push("skills");
  let text = stripSectionBlocks(forced, names);
  if (profile.appendSystem !== undefined) {
    const addendum = profileAddendum(profile);
    if (!text.includes(addendum)) {
      // pi puts `<addendum>` last, so a blocked one leaves its separator at
      // the end of the stripped text. Cut it, or the addendum starts after
      // two blank lines instead of one.
      const body = text.replace(/\n+$/, "");
      text = body ? `${body}\n\n${addendum}` : addendum;
    }
  }
  if (text === forced) return false;
  options.forceSystemPrompt = text;
  return true;
}

/**
 * The structured half of `blocks.sections`: every blocked section is
 * neutralized in the options, not only cut from the request by
 * `context_with_system`. Why both: after the context hooks, pi diffs the
 * sections the transcript carries against the ones the options build
 * (`dist/core/agent-session.js`, prepareNextTurnWithContext →
 * _preparePromptAndToolLoadout) and sends each difference as an update system
 * message. A section that the hook cut but the options still build therefore
 * came back into the same request (0.29.0: `blocks.sections` hid nothing).
 * With the options building a stub, the diff can bring back only the stub.
 *
 * The addendum is the append text, so a blocked addendum keeps only the
 * profile's own rules and drops APPEND_SYSTEM.md. The preamble is never
 * touched: it has no tag, and pi rejects it as a custom section. Returns
 * whether anything changed.
 */
function blockSections<S extends { name: string }, F extends { path: string; content: string }>(
  options: PromptOptionsLike<S, F>,
  profile: ModelProfile,
): boolean {
  const names = profile.blocks?.sections;
  if (names === undefined) return false;
  // A copy, like the filtered lists above: the caller's record stays as it was.
  const sections = { ...options.sections };
  let replaced = false;
  let addendum = false;
  for (const name of names) {
    if (name === "addendum") {
      options.appendSystemPrompt =
        profile.appendSystem === undefined ? NEUTRALIZED_SECTION : profileAddendum(profile);
      addendum = true;
    } else if (name !== "preamble") {
      sections[name] = NEUTRALIZED_SECTION;
      replaced = true;
    }
  }
  if (replaced) options.sections = sections;
  return addendum || replaced;
}

// ---- hidden blocks ---------------------------------------------------------

/** A section name is data, never a pattern: escape it for a RegExp. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Leave the sections named in `names` out of a prompt text. Pi wraps every
 * section but the preamble as `<name>\n…\n</name>` (`dist/core/system-prompt.js`,
 * `buildSystemPromptSections`), so one block runs from its opening tag to the
 * first `\n</name>`, across any number of lines. Where a block separated two
 * parts, one separator stays. A name that matches nothing changes nothing.
 * Pure.
 */
export function stripSectionBlocks(text: string, names: readonly string[]): string {
  let out = text;
  for (const name of names) {
    const tag = escapeRegExp(name);
    const block = new RegExp(`(\n\n)?<${tag}>\n[^]*?\n</${tag}>(\n\n)?`, "g");
    out = out.replace(block, (_match, before: string | undefined, after: string | undefined) =>
      before || after ? "\n\n" : "",
    );
  }
  return out;
}

/**
 * Leave the custom messages out whose `customType` matches one of `patterns`
 * (the profile glob rule). A message without a `customType` always stays.
 * Returns a new list; nothing is dropped from one without a match. Pure.
 */
export function withoutMessages<M>(
  messages: readonly M[],
  patterns: readonly string[] | undefined,
): M[] {
  // Unconstrained on purpose: a constraint made only of optional fields
  // (`customType?`) rejects every message role that has none.
  return messages.filter((m) => {
    const { customType } = m as { customType?: string };
    return customType === undefined || !matchesAny(patterns, customType);
  });
}

// ---- hidden blocks: the request's system messages ---------------------------

/** What `withoutSections` reads of a message: pi's `SystemMessage` fields, loosely. */
export interface SystemMessageLike {
  role: string;
  content?: unknown;
  /** pi's `SystemMessage.sections`: the leading system message holds the prompt
   *  by name (`<name>\n…\n</name>`), a later one holds a patch by name (`null`
   *  removes the section). */
  sections?: Record<string, string | null>;
  toolsAdded?: readonly unknown[];
  toolsRemoved?: readonly unknown[];
}

/** True when a system message carries no text, no section and no tool declaration. */
function carriesNothing(message: SystemMessageLike): boolean {
  const text =
    message.content === undefined
      ? ""
      : typeof message.content === "string"
        ? message.content
        : " ";
  return (
    text === "" &&
    Object.keys(message.sections ?? {}).length === 0 &&
    (message.toolsAdded?.length ?? 0) === 0 &&
    (message.toolsRemoved?.length ?? 0) === 0
  );
}

/**
 * Leave the sections named in `names` out of the request's messages — the half
 * of a profile's `blocks.sections` that `context_with_system` applies. Pi hands
 * that hook the transcript, and there the prompt is structured
 * (`dist/core/system-prompt.js`, `buildSystemPromptState`): the leading system
 * message has an empty `content` and a `sections` record (name →
 * `<name>\n…\n</name>`), and a later system message patches sections by name. So a
 * named section is a key to drop, on every system message, or a later patch
 * would add it back. A system message that carries its text flat instead (a
 * prompt an extension added as text) is cut with `stripSectionBlocks`. The
 * preamble has no tag, so it is never a block. A later system message left with
 * nothing to carry is left out; the leading one always stays. Returns a new
 * list and new messages; nothing matches, nothing changes. Pure.
 */
export function withoutSections<M extends SystemMessageLike>(
  messages: readonly M[],
  names: readonly string[],
): M[] {
  const tags = names.filter((name) => name !== "preamble");
  const out: M[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "system" || tags.length === 0) {
      out.push(message);
      return;
    }
    let next = message;
    const sections = message.sections;
    if (sections !== undefined) {
      const kept = Object.fromEntries(
        Object.entries(sections).filter(([name]) => !tags.includes(name)),
      );
      if (Object.keys(kept).length !== Object.keys(sections).length) {
        const { sections: _cut, ...rest } = message;
        // A spread off the original keeps the key order of the message pi built.
        next = (Object.keys(kept).length === 0 ? rest : { ...message, sections: kept }) as M;
      }
    }
    if (typeof next.content === "string") {
      const text = stripSectionBlocks(next.content, tags);
      if (text !== next.content) next = { ...next, content: text };
    }
    if (index > 0 && next !== message && carriesNothing(next)) return;
    out.push(next);
  });
  return out;
}

// ---- listing ----------------------------------------------------------------

/** One line that sums up a profile, for the tool's `list` and
 *  `/harness profiles`. */
export function summarizeProfile(profile: ModelProfile): string {
  const parts: string[] = [];
  if (profile.appendSystem !== undefined) {
    parts.push(`appendSystem ${profile.appendSystem.length} chars`);
  }
  if (profile.contextFiles !== undefined) {
    parts.push(`hide context files ${profile.contextFiles.join(", ")}`);
  }
  const group = (name: string, lists: readonly string[]): void => {
    const g = profile[name as "skills" | "tools" | "mcp"];
    if (g === undefined) return;
    for (const list of lists) {
      const v = g[list as "show"];
      if (v !== undefined) parts.push(`${name}.${list} ${v.join(", ")}`);
    }
  };
  group("skills", ["show", "hide"]);
  group("tools", ["allow", "deny"]);
  group("mcp", ["enable", "disable"]);
  if (profile.blocks?.sections !== undefined) {
    parts.push(`blocks.sections ${profile.blocks.sections.join(", ")}`);
  }
  if (profile.blocks?.messages !== undefined) {
    parts.push(`blocks.messages ${profile.blocks.messages.join(", ")}`);
  }
  if (profile.thinkingLevel !== undefined) parts.push(`thinkingLevel ${profile.thinkingLevel}`);
  return parts.length > 0 ? parts.join("; ") : "no changes";
}

/**
 * The entries of `profile` that cannot have an effect, each with the reason,
 * judged against the `registered` tool names (the only half a tool call can
 * see; prompt-side entries are applied at the next run and not judged here).
 * `mcp.enable` never has one: a profile cannot add a server (plan 0.2).
 * Pure.
 */
export function ineffectiveEntries(profile: ModelProfile, registered: readonly string[]): string[] {
  const notes: string[] = [];
  for (const server of profile.mcp?.enable ?? []) {
    notes.push(`mcp.enable "${server}": a profile cannot add an MCP server`);
  }
  for (const [list, label] of [
    [profile.tools?.allow, "tools.allow"],
    [profile.tools?.deny, "tools.deny"],
  ] as const) {
    for (const pattern of list ?? []) {
      if (!registered.some((name) => matchesGlob(pattern, name))) {
        notes.push(`${label} "${pattern}": matches no registered tool`);
      }
    }
  }
  for (const server of profile.mcp?.disable ?? []) {
    const prefix = mcpToolPrefix(server);
    if (!registered.some((name) => name.startsWith(prefix))) {
      notes.push(`mcp.disable "${server}": no tool of that server is registered`);
    }
  }
  return notes;
}
