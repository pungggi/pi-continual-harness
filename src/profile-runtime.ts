// Model profiles — the SESSION half (docs/PLAN-model-profiles.md, sections 4
// to 7): the sidecar file, the session entry, and the one apply/restore
// transition that every application point runs. The rules stay in profiles.ts
// (pure); this module only adds I/O and pi.
//
// WHY A SESSION ENTRY. Pi replays a session's tool loadout from its transcript
// and keeps removed tools inactive on resume. A baseline captured at
// session_start would therefore already lack everything a profile removed
// before a restart, and those tools would never come back. So the extension
// records what the active profile takes away in a `harness-profile` entry and
// restores exactly that: the candidates are ALWAYS the active tools plus the
// recorded removals, and the entry is rewritten whenever the removals change.
//
// WHY ALMOST NOTHING HAPPENS WITHOUT A PROFILE. With no profile in the
// sidecar and nothing recorded in the session, the only change there can be
// is `model_profile` leaving the active tools: the tool is active only under
// a matching profile (plan section 12, rule 1). Where it is not active, every
// function here returns before it touches pi: a session that never used
// profiles pays no call and gets no entry.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MODEL_PROFILE_TOOL, THINKING_LEVEL_VALUES } from "./schemas.js";
import {
  ineffectiveEntries,
  parseProfilesFile,
  patchPromptOptions,
  planTools,
  PROFILE_SOURCE_TOOL,
  resolveProfile,
  sameNames,
  serializeProfilesFile,
  summarizeProfile,
  validateProfileParams,
  type ModelProfile,
  type ProfileFields,
  type PromptOptionsLike,
  type ThinkingLevel,
} from "./profiles.js";

/** Session entry (pi.appendEntry) that records what the active profile takes
 *  away right now. The last valid one on the branch is the restore record. */
export const PROFILE_ENTRY = "harness-profile";

/** Sidecar location: <durable dir>/harness-state.profiles.json. One global
 *  file: the scope is the machine, not the project (plan section 0.4). */
export const DEFAULT_PROFILES_PATH = join(homedir(), ".pi", "agent", "harness-state.profiles.json");

/** What the active profile currently takes away. */
export interface AppliedRemovals {
  /** Active tools the profile removed; given back when it stops applying. */
  removedTools: string[];
  /** Set while a profile's thinking level is installed. `previous` is the
   *  level that was active before the first profile set one. */
  thinking?: { level: ThinkingLevel; previous: ThinkingLevel };
}

/** The slice of a pi model a profile is keyed by. */
export interface ModelLike {
  provider: string;
  id: string;
}

/** A tool result: text for the model, the same data for scripts (profiles.ts
 *  ProfileOutputSchema: { result, notes }). */
export interface ProfileToolData {
  result: Record<string, unknown>;
  notes: string[];
}

type Notify = {
  ui: { notify(message: string, type?: "error" | "info" | "warning"): void };
};
type BranchReader = { sessionManager: { getBranch(): unknown } };

// ---- module state (one session) ---------------------------------------------

let profilesPath = DEFAULT_PROFILES_PATH;
/** The sidecar as loaded at session_start; put and delete keep it in step. */
let profiles: ModelProfile[] = [];
let loadDone = false;
/** The one warning line a session gets for an unusable sidecar. */
let loadProblem: string | undefined;
let applied: AppliedRemovals = { removedTools: [] };
/** The model the removals were last planned for ("provider/id"). */
let currentModel: string | undefined;

/** Redirect the sidecar path (test isolation). The next load reads it. */
export function setProfilesPath(path: string): void {
  profilesPath = path;
}

/** The sidecar path in use. */
export function getProfilesPath(): string {
  return profilesPath;
}

/** Forget the session's profiles and applied removals (test hook / fresh
 *  session). Does NOT touch the file. */
export function resetProfiles(): void {
  profiles = [];
  loadDone = false;
  loadProblem = undefined;
  applied = { removedTools: [] };
  currentModel = undefined;
}

/** The loaded profiles in listing order. */
export function listProfiles(): ModelProfile[] {
  return profiles.map((p) => ({ ...p }));
}

/** The model the removals were last planned for, when one is known. */
export function currentModelKey(): string | undefined {
  return currentModel;
}

/** The profile in effect for the run's model: the one `applyProfileToRun`
 *  resolved at agent start, the model the prompt half was built for. */
export function effectiveProfile(): ModelProfile | undefined {
  return resolveProfile(profiles, currentModel);
}

/** A copy of what the active profile takes away right now. */
export function getAppliedRemovals(): AppliedRemovals {
  return {
    removedTools: [...applied.removedTools],
    ...(applied.thinking ? { thinking: { ...applied.thinking } } : {}),
  };
}

function modelKeyOf(model: ModelLike | undefined): string | undefined {
  return model ? `${model.provider}/${model.id}` : undefined;
}

/** True when nothing can change for a model without a profile: no level is
 *  installed, nothing is recorded but `model_profile`, and `model_profile` is
 *  not among `tools`, so it cannot leave either. */
function gatedAlready(tools: readonly string[]): boolean {
  return (
    applied.thinking === undefined &&
    applied.removedTools.every((name) => name === MODEL_PROFILE_TOOL) &&
    !tools.includes(MODEL_PROFILE_TOOL)
  );
}

// ---- sidecar I/O -------------------------------------------------------------

/**
 * Load the sidecar (session_start). Never throws: a missing file is "no
 * profiles" without a word; an unparsable file, a wrong shape or dropped
 * entries become `loadProblem`, the one warning line of the session.
 */
export async function loadProfiles(path = profilesPath): Promise<{ warning?: string }> {
  loadDone = true;
  loadProblem = undefined;
  try {
    const raw = await readFile(path, "utf8");
    const parsed = parseProfilesFile(raw);
    profiles = parsed.profiles;
    const parts = [
      ...(parsed.error ? [`it is ${parsed.error}`] : []),
      ...(parsed.dropped > 0 ? [`${parsed.dropped} invalid profile(s) dropped`] : []),
    ];
    if (parts.length > 0)
      loadProblem = `${parts.join("; ")}. No profile applies until the file is fixed.`;
  } catch (err) {
    profiles = [];
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      loadProblem = `it could not be read (${(err as Error).message}). No profile applies until it can be.`;
    }
  }
  return loadProblem ? { warning: loadProblem } : {};
}

/** The warning line of the last load, when the sidecar was unusable. */
export function profilesLoadWarning(): string | undefined {
  return loadProblem;
}

async function ensureLoaded(): Promise<void> {
  if (!loadDone) await loadProfiles();
}

/** Write the sidecar atomically: temp file with `wx`, then rename (the
 *  tombstones.ts discipline). The temp file is removed when the write fails. */
async function writeProfilesFile(next: ModelProfile[]): Promise<void> {
  const body = serializeProfilesFile(next);
  await mkdir(dirname(profilesPath), { recursive: true });
  const tmp = `${profilesPath}.tmp-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmp, body, { encoding: "utf8", flag: "wx" });
    await rename(tmp, profilesPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** The writes of the sidecar in this process, one after another. Two puts
 *  that start in the same tick would each build their list from the same
 *  snapshot, and the last rename would win: one profile lost. Cross-process
 *  locking is out of scope: two pi processes writing the same file at once
 *  can still overwrite each other. */
let writeChain: Promise<unknown> = Promise.resolve();

/** Run `run` after every write queued before it. A failed write does not
 *  block the next one. */
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const result = writeChain.then(run, run);
  writeChain = result.catch(() => {});
  return result;
}

/** A put or a delete over an unusable sidecar (see `loadProblem`). The
 *  write would rebuild the file from what could be read, and every profile
 *  the read lost would be gone with it. The message names the problem. */
export class ProfilesFileUnusableError extends Error {
  constructor(readonly problem: string) {
    super(`the profile file could not be read, nothing changed: ${problem} Fix the file first.`);
    this.name = "ProfilesFileUnusableError";
  }
}

/** Refuse a write while the sidecar is unusable: nothing is written until
 *  the file is fixed. */
function refuseWhenUnusable(): void {
  if (loadProblem !== undefined) throw new ProfilesFileUnusableError(loadProblem);
}

/** Store (replace) the profile of `key`. The memory follows only after the
 *  file holds it, so a failed write leaves both unchanged. Refuses with
 *  `ProfilesFileUnusableError` while the sidecar is unusable. */
export async function putProfile(
  key: string,
  fields: ProfileFields,
  now = Date.now(),
): Promise<ModelProfile> {
  await ensureLoaded();
  refuseWhenUnusable();
  return serialized(async () => {
    const index = profiles.findIndex((p) => p.key === key);
    const next: ModelProfile = {
      key,
      source: PROFILE_SOURCE_TOOL,
      createdAt: profiles[index]?.createdAt ?? now,
      updatedAt: now,
      ...fields,
    };
    const list = [...profiles];
    if (index === -1) list.push(next);
    else list[index] = next;
    await writeProfilesFile(list);
    profiles = list;
    return { ...next };
  });
}

/** Remove the profile of `key`. False when there is none (nothing is written).
 *  Refuses with `ProfilesFileUnusableError` while the sidecar is unusable. */
export async function deleteProfile(key: string): Promise<boolean> {
  await ensureLoaded();
  refuseWhenUnusable();
  return serialized(async () => {
    const list = profiles.filter((p) => p.key !== key);
    if (list.length === profiles.length) return false;
    await writeProfilesFile(list);
    profiles = list;
    return true;
  });
}

// ---- session entry ----------------------------------------------------------

/** Parse the data of a `harness-profile` entry. Undefined when it is not one. */
export function parseAppliedEntry(data: unknown): AppliedRemovals | undefined {
  if (!data || typeof data !== "object") return undefined;
  const rec = data as Record<string, unknown>;
  const removed = rec.removedTools;
  if (!Array.isArray(removed) || !removed.every((t) => typeof t === "string")) return undefined;
  const isLevel = (v: unknown): v is ThinkingLevel =>
    typeof v === "string" && (THINKING_LEVEL_VALUES as readonly string[]).includes(v);
  const removedTools = [...new Set(removed)];
  if (rec.thinking === undefined) return { removedTools };
  const thinking = rec.thinking as Record<string, unknown> | null;
  if (!thinking || !isLevel(thinking.level) || !isLevel(thinking.previous)) return undefined;
  return { removedTools, thinking: { level: thinking.level, previous: thinking.previous } };
}

/** The last valid `harness-profile` entry of a session branch: the restore
 *  record. Undefined when the branch has none (nothing to restore). */
export function readAppliedEntry(branch: Iterable<unknown>): AppliedRemovals | undefined {
  let found: AppliedRemovals | undefined;
  for (const raw of branch) {
    const e = raw as { type?: string; customType?: string; data?: unknown } | null;
    if (e?.type !== "custom" || e.customType !== PROFILE_ENTRY) continue;
    const parsed = parseAppliedEntry(e.data);
    if (parsed !== undefined) found = parsed;
  }
  return found;
}

function sameRemovals(a: AppliedRemovals, b: AppliedRemovals): boolean {
  const ta = a.thinking;
  const tb = b.thinking;
  return (
    sameNames(a.removedTools, b.removedTools) &&
    (ta === undefined) === (tb === undefined) &&
    ta?.level === tb?.level &&
    ta?.previous === tb?.previous
  );
}

// ---- the apply/restore transition -------------------------------------------

/** What one application of a profile changes. */
export interface ProfileTransition {
  /** The tools to make active. */
  planned: string[];
  /** The removals to record next. */
  next: AppliedRemovals;
  /** Whether `planned` differs from the active tools. */
  toolsChanged: boolean;
  /** The thinking level to set now: the profile's, or the earlier one when a
   *  model without a profile level takes over. */
  setLevel?: ThinkingLevel;
}

/**
 * Plan one transition for the model of `profile`, from the recorded removals
 * `current` and the `active` tools. Restore first, then apply: the candidates
 * are the active tools plus exactly the recorded removals, and `planTools`
 * keeps what the profile leaves. A model without a profile gets every
 * recorded tool back but `model_profile`, which is active only under a
 * matching profile.
 *
 * Thinking level: a profile that names one installs it and records the level
 * to return to. While the level of the profile before it is still active,
 * that is the level from before the FIRST profile level. A level the owner
 * set by hand takes its place: an owner's choice outranks the restore. When
 * a model without a profile level takes over, the recorded level is
 * restored, unless the owner changed the level under the profile.
 * Pure.
 */
export function planTransition(
  current: AppliedRemovals,
  active: readonly string[],
  profile: ModelProfile | undefined,
  activeLevel: ThinkingLevel,
): ProfileTransition {
  const pool = [...new Set([...active, ...current.removedTools])];
  const planned = planTools(pool, profile);
  const kept = new Set(planned);
  const next: AppliedRemovals = { removedTools: pool.filter((name) => !kept.has(name)) };
  if (profile?.thinkingLevel !== undefined) {
    next.thinking = {
      level: profile.thinkingLevel,
      // The earlier level counts only while it is still under the profile's
      // level: else the owner changed it by hand, and that level is the one
      // to come back to.
      previous:
        current.thinking !== undefined && activeLevel === current.thinking.level
          ? current.thinking.previous
          : activeLevel,
    };
  }
  let setLevel: ThinkingLevel | undefined;
  if (next.thinking !== undefined) {
    if (next.thinking.level !== current.thinking?.level) setLevel = next.thinking.level;
  } else if (current.thinking !== undefined && activeLevel === current.thinking.level) {
    setLevel = current.thinking.previous;
  }
  return {
    planned,
    next,
    toolsChanged: !sameNames(planned, active),
    ...(setLevel !== undefined ? { setLevel } : {}),
  };
}

/** Run the transition and record it: set the level, apply the tools, and
 *  write the session entry whenever the removals changed. */
function commit(
  pi: ExtensionAPI,
  active: readonly string[],
  profile: ModelProfile | undefined,
  applyTools: (names: string[]) => void,
): void {
  const t = planTransition(applied, active, profile, pi.getThinkingLevel());
  if (t.setLevel !== undefined) pi.setThinkingLevel(t.setLevel);
  if (t.toolsChanged) applyTools(t.planned);
  if (!sameRemovals(t.next, applied)) {
    applied = t.next;
    pi.appendEntry(PROFILE_ENTRY, getAppliedRemovals());
  }
}

/** Run one application point. A profile must never keep a session from
 *  starting, a model from switching or a run from beginning: the error is
 *  reported and the harness stays as it was. */
function softly(notify: (message: string) => void, run: () => void): void {
  try {
    run();
  } catch (err) {
    notify(`Continual Harness: model profile not applied: ${(err as Error).message}`);
  }
}

/** Apply the profile of `model` through `pi.setActiveTools` (session_start
 *  and model_select). A model without a profile gets the recorded tools back
 *  and loses `model_profile`; one with a profile gets what the profile
 *  leaves, `model_profile` included or not (plan section 12). */
async function syncThroughPi(
  pi: ExtensionAPI,
  model: ModelLike | undefined,
  notify: (m: string) => void,
): Promise<void> {
  await ensureLoaded();
  currentModel = modelKeyOf(model);
  const profile = resolveProfile(profiles, currentModel);
  softly(notify, () => {
    const active = pi.getActiveTools();
    if (profile === undefined && gatedAlready(active)) return;
    commit(pi, active, profile, (names) => pi.setActiveTools(names));
  });
}

/** session_start (plan section 6, with the manager's refinement): load the
 *  sidecar, warn once when it is unusable, read the last `harness-profile`
 *  entry, restore exactly the recorded removals, then apply the profile of
 *  ctx.model. No entry means nothing to restore. */
export async function startProfiles(
  pi: ExtensionAPI,
  ctx: Notify & BranchReader & { model: ModelLike | undefined },
): Promise<void> {
  applied = { removedTools: [] };
  const { warning } = await loadProfiles();
  if (warning) {
    ctx.ui.notify(`Continual Harness: model profiles: ${profilesPath} ${warning}`, "warning");
  }
  applied = readAppliedEntry(ctx.sessionManager.getBranch() as Iterable<unknown>) ?? {
    removedTools: [],
  };
  await syncThroughPi(pi, ctx.model, (message) => ctx.ui.notify(message, "warning"));
}

/** model_select: apply for the new model, or restore. */
export async function onModelSelect(
  pi: ExtensionAPI,
  model: ModelLike,
  notify: (message: string) => void,
): Promise<void> {
  await syncThroughPi(pi, model, notify);
}

/**
 * before_agent_start (inside the existing handler in inject.ts): the prompt
 * half of the profile, plus the tool re-filter. The re-filter is what makes a
 * put, a delete and a tool registered mid-run take effect at the next run.
 * `blocks.sections` is applied here too, in the options (0.29.0 cut it from
 * the request only, and pi's section diff built it back), and once more at
 * each request: `blocks.messages`, and the cleanup of what earlier turns
 * recorded, live in `context_with_system` and apply inside a running run.
 * Pi hands a fresh copy of the options per run, so nothing accumulates.
 * Without a profile only `model_profile` can leave the run's tools.
 */
export function applyProfileToRun<O extends PromptOptionsLike>(
  pi: ExtensionAPI,
  options: O,
  model: ModelLike | undefined,
  notify: (message: string) => void,
): void {
  currentModel = modelKeyOf(model);
  const profile = resolveProfile(profiles, currentModel);
  patchPromptOptions(options, profile);
  softly(notify, () => {
    if (profile === undefined && gatedAlready(options.selectedTools)) return;
    commit(pi, options.selectedTools, profile, (names) => {
      options.selectedTools = names;
    });
  });
}

// ---- the model_profile tool -------------------------------------------------

function registeredToolNames(pi: ExtensionAPI | undefined): string[] | undefined {
  return typeof pi?.getAllTools === "function" ? pi.getAllTools().map((t) => t.name) : undefined;
}

function toolResult(
  result: Record<string, unknown>,
  text: string,
  notes: string[] = [],
): AgentToolResult<ProfileToolData> {
  const data: ProfileToolData = { result, notes };
  // JSON data by construction (plain objects, strings, numbers): the one cast
  // pi's JsonValue slot needs for a named interface.
  return {
    content: [{ type: "text", text }],
    details: data,
    structuredContent: data as unknown as NonNullable<
      AgentToolResult<ProfileToolData>["structuredContent"]
    >,
  };
}

/**
 * `model_profile`: list, get, put, delete. The boundary validator
 * (validateProfileParams) rejects a typo with the field named. A put or a
 * delete takes effect at the next run or model switch. The result names every
 * entry that cannot have an effect and why.
 */
export async function executeModelProfile(
  params: unknown,
  pi?: ExtensionAPI,
): Promise<AgentToolResult<ProfileToolData>> {
  const validated = validateProfileParams(params);
  if ("error" in validated) {
    return toolResult({ error: validated.error }, `model_profile: ${validated.error}`);
  }
  await ensureLoaded();
  const request = validated.request;
  const active = currentModel;
  const effective = resolveProfile(profiles, active)?.key;
  const header =
    active === undefined
      ? "No model is known yet, so no profile is in effect."
      : `Active model: ${active}. Effective profile: ${effective ?? "none"}.`;
  const line = (p: ModelProfile): string =>
    `${p.key} (${p.source}, updated ${new Date(p.updatedAt).toISOString()}) ${summarizeProfile(p)}`;
  const notesFor = (p: ModelProfile): string[] => {
    const registered = registeredToolNames(pi);
    return registered === undefined ? [] : ineffectiveEntries(p, registered);
  };
  try {
    switch (request.action) {
      case "list": {
        const all = listProfiles();
        return toolResult(
          { profiles: all, ...(active ? { activeModel: active } : {}), effective: effective ?? "" },
          all.length === 0 ? `No profiles. ${header}` : `${all.map(line).join("\n")}\n${header}`,
        );
      }
      case "get": {
        const found = profiles.find((p) => p.key === request.key);
        return found
          ? toolResult({ profile: { ...found } }, line(found))
          : toolResult({ key: request.key }, `No profile for "${request.key}".`);
      }
      case "put": {
        const stored = await putProfile(request.key, request.fields);
        const notes = notesFor(stored);
        const lead = `Stored the profile of "${stored.key}". It applies at the next run or model switch; blocks applies already at the next request.`;
        return toolResult(
          { profile: stored },
          [lead, line(stored), ...notes.map((n) => `No effect: ${n}`)].join("\n"),
          notes,
        );
      }
      case "delete": {
        const deleted = await deleteProfile(request.key);
        return deleted
          ? toolResult(
              { key: request.key, deleted: true },
              `Deleted the profile of "${request.key}". It applies at the next run or model switch; blocks applies already at the next request.`,
            )
          : toolResult(
              { key: request.key, deleted: false },
              `No profile for "${request.key}", nothing deleted.`,
            );
      }
    }
  } catch (err) {
    // A refused write over an unusable sidecar carries its own text: the
    // file is the problem, not the write.
    const message =
      err instanceof ProfilesFileUnusableError
        ? err.message
        : `the profile file could not be written, nothing changed: ${(err as Error).message}`;
    return toolResult({ error: message }, `model_profile: ${message}`);
  }
}

/** `/harness profiles`: every profile, the effective one, and what is applied. */
export async function renderProfilesReport(): Promise<string> {
  await ensureLoaded();
  const all = listProfiles();
  const now = getAppliedRemovals();
  const lines = all.map(
    (p) =>
      `${p.key} (${p.source}, updated ${new Date(p.updatedAt).toISOString()}) ${summarizeProfile(p)}`,
  );
  const head =
    all.length === 0 ? "No model profiles." : `${all.length} model profile(s) in ${profilesPath}:`;
  lines.unshift(head);
  lines.push(
    currentModel === undefined
      ? "Active model: none known yet."
      : `Active model: ${currentModel}. Effective profile: ${resolveProfile(profiles, currentModel)?.key ?? "none"}.`,
    `Applied now: ${now.removedTools.length > 0 ? `tools removed ${now.removedTools.join(", ")}` : "no tool removed"}${now.thinking ? `; thinking level ${now.thinking.level} (earlier ${now.thinking.previous})` : ""}.`,
  );
  if (loadProblem) lines.push(`Warning: ${profilesPath} ${loadProblem}`);
  lines.push(
    "Change a profile with the model_profile tool or /harness profiles put|delete; it applies at the next run or model switch, blocks already at the next request.",
  );
  return lines.join("\n");
}
