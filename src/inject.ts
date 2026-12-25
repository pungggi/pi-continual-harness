// Injection of the active harness state — two cooperating handlers (pi ≥ 0.99):
//
//  before_agent_start: the model-binding bridge. The model-facing tools
//  (harness_list / harness_mutate) receive no usable ctx, so this always-first
//  handler (1) resolves the binding key under the configured virtual-model
//  policy (see vmodel.ts) and caches it for the tools, and (2) adopts any
//  orphan items to that key (the migration policy). It no longer bakes the
//  harness block into the base system prompt.
//
//  context_with_system: the render. Fires before EVERY provider request on the
//  full transcript (system message included), so the block always reflects the
//  LIVE store — a harness_mutate that fixes a stale note mid-run shows up on
//  the very next request instead of the next agent run. The handler owns the
//  returned transcript (pi sends it verbatim), so it returns undefined — never
//  an owned transcript — when there is nothing to inject, and otherwise keeps
//  the system message at index 0 and appends the block to it.
//
//  It is also where the profile's `blocks` take effect (plan section 12): the
//  hook runs after every `context` handler, so a section or a custom message
//  another extension adds is cut from the request whatever the extension
//  order. Without `blocks` the handler returns what it returned before.
//
// WHAT gets rendered is decided by the selection policy in select.ts (on by
// default): importance-ordered, capped per kind and by a total token budget, so
// the block stays bounded as the harness accumulates. Configurable / opt-out via
// harness.json `injection`; the legacy "all items, in order" mode is a toggle.
// WHO the candidates are is decided by the audience rule in audience.ts
// (issue #51): a `shared` item is injected under every model, a `model` item
// only under its owner's binding key. The context_with_system handler passes
// the resolved `crossModel` block down through audience.visibilityOf:
// `enabled: false` makes every item model-bound again, and a configured
// `modelGroups` lets a `model` item reach every member of its owner's group
// (the second PR on #51).

import type {
  BeforeAgentStartEvent,
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  adoptOrphans,
  getActiveModelKey,
  getState,
  makePersist,
  setActiveModelKey,
} from "./store.js";
import {
  KIND_ORDER,
  normalizeInjection,
  selectForInjection,
  estimateTokens,
  type InjectionConfig,
} from "./select.js";
import { loadConfig } from "./config.js";
import { resolveBindingKey, branchEntries } from "./vmodel.js";
import type { ComponentKind, HarnessItem, NormalizedProvenance } from "./types.js";
import { DEFAULT_PROVENANCE } from "./types.js";
import { visibilityOf, type VisibilityOptions } from "./audience.js";
import { applyProfileToRun, effectiveProfile } from "./profile-runtime.js";
import { withoutMessages, withoutSections } from "./profiles.js";

const TITLES: Record<ComponentKind, string> = {
  prompt: "Self-improved prompt notes",
  memory: "Remembered facts",
  skill: "Available skill notes",
  subagent: "Reusable sub-agent specs",
};

// ---- session injection stats (issue #20) -------------------------------------
//
// What the harness actually DELIVERED this session: how many provider-request
// renders surfaced items, how many items, and how much of the token budget the
// last block used. In-memory and session-scoped (reset on session_start) —
// surfaced read-only by /harness status; no persistence, no mutation.

/** Injection telemetry for the current session (see renderHarnessBlock). */
export interface InjectionStats {
  /** Renders whose block actually carried items ("injections served"). */
  renders: number;
  /** Items surfaced across those renders (sum of the selection's `selected`). */
  surfaced: number;
  /** Of the surfaced items, how many were agent-authored (unverified) —
   *  the "how much of my context is self-grown" share. */
  agentSurfaced: number;
  /** Items the selection policy dropped across those renders. */
  omitted: number;
  /** Estimated tokens of the LAST injected block (intro + headers + items). */
  lastTokens: number;
  /** The configured total budget for the block (maxTokens). */
  maxTokens: number;
}

let stats: InjectionStats | undefined;

/** Session injection stats so far; undefined before the first served render. */
export function getInjectionStats(): InjectionStats | undefined {
  return stats ? { ...stats } : undefined;
}

/** Test/session hook: forget the session's injection stats. */
export function resetInjectionStats(): void {
  stats = undefined;
}

/**
 * Render the harness block for a single model. Selection (`cfg`) defaults to the
 * shipped policy when omitted — importance-ordered, capped per kind and by a
 * total token budget (see select.ts). The candidates are the active items
 * VISIBLE to `ownerKey` (src/audience.ts): the `shared` ones plus those bound
 * to that key — its own, and with a configured `visibility.modelGroups` those
 * of every member of its group (issue #51, part 2). A model-bound note of a
 * model outside that circle is never rendered.
 *
 * An undefined `ownerKey` (no model known) is NOT an early exit any more: it
 * renders the `shared` items — a model-agnostic lesson does not depend on
 * which model is active, so a session that has no model yet (the blank first
 * request of a router session under `virtualBinding: "physical"") still gets
 * them. It returns "" when nothing is selected, i.e. when the store holds no
 * shared item.
 *
 * `visibility` carries the resolved cross-model options (audience.ts,
 * `visibilityOf`; default on, no groups): `{ crossModel: false }` treats
 * every item as model-bound, so a shared item renders for its owner only (the
 * pre-0.26 isolation); `modelGroups` widens a `model` item to its owner's
 * group.
 *
 * `prov` (defaults on) is the provenance policy: `label` marks agent-authored
 * items inline as "(unverified: agent-authored)" and adds one intro line
 * defining the marker when any such item is surfaced; `priority` is honored
 * inside the selection (trusted items win budget contention).
 *
 * DETERMINISM CONTRACT: for an unchanged store + config the returned block is
 * byte-identical (stable item ids, no timestamps, no random ordering — pinned
 * by test/model-binding.test.ts). This is what lets pi ≥ 1.5.1 Anthropic message
 * threads `continue` a conversation: the thread-prefix hash covers the system
 * message, so an unchanged harness rides the server-side thread (and the
 * warmed prompt cache) while any harness change mismatches the hash and pi
 * correctly falls back to a full resend. Never add volatile content here.
 *
 * Note: every non-empty render folds into the session injection stats
 * (InjectionStats above; /harness status surfaces them). Tests that render
 * directly reset with resetInjectionStats().
 */
export function renderHarnessBlock(
  ownerKey?: string,
  cfg?: InjectionConfig,
  prov?: NormalizedProvenance,
  visibility?: VisibilityOptions,
): string {
  const items = getState().items;
  if (items.length === 0) return "";

  const provPolicy = prov ?? DEFAULT_PROVENANCE;
  // An undefined key selects the shared items only; "" when there are none.
  const { selected, omitted } = selectForInjection(items, ownerKey, cfg, provPolicy, visibility);
  if (selected.length === 0) return "";

  const markerFor = (i: HarnessItem): string =>
    provPolicy.label && i.provenance === "agent" ? " (unverified: agent-authored)" : "";
  const sections: string[] = [];
  for (const kind of KIND_ORDER) {
    const forKind = selected.filter((i) => i.kind === kind);
    if (forKind.length === 0) continue;
    const bullets = forKind.map((i) => `- [${i.id}]${markerFor(i)} ${i.content}`).join("\n");
    sections.push(`### ${TITLES[kind]}\n${bullets}`);
  }
  if (sections.length === 0) return "";

  // Trust framing: the marker is self-explanatory only with one defining line,
  // paid only when an agent-authored item is actually surfaced.
  const unverifiedIntro =
    provPolicy.label && selected.some((i) => i.provenance === "agent")
      ? "Items marked (unverified: agent-authored) were written by the agent itself in earlier sessions; treat them as leads to verify, not as owner instructions."
      : undefined;
  const lines = [
    "",
    "## Continual Harness state",
    "Self-improved notes accumulated from past trajectories via /refine.",
    "Treat these as durable working context. Update them with the harness_mutate tool when they are wrong or stale.",
    ...(unverifiedIntro ? [unverifiedIntro] : []),
    "",
    sections.join("\n\n"),
  ];
  // Transparency: when the selection policy dropped items, say so — the block is
  // bounded on purpose, and the user should know the store has more than shows.
  if (omitted > 0) {
    lines.push(
      "",
      `_(${omitted} item(s) not shown — below the injection budget. Raise \`injection.maxTokens\`/\`maxPerKind\` in harness.json or run \`/harness prune\`.)_`,
    );
  }
  const block = lines.join("\n");
  recordInjectionStats(
    block,
    selected.length,
    omitted,
    cfg,
    selected.filter((i) => i.provenance === "agent").length,
  );
  return block;
}

/** Fold one served render into the session stats (see InjectionStats). */
function recordInjectionStats(
  block: string,
  surfaced: number,
  omitted: number,
  cfg?: InjectionConfig,
  agentSurfaced = 0,
): void {
  const n = normalizeInjection(cfg);
  stats = {
    renders: (stats?.renders ?? 0) + 1,
    surfaced: (stats?.surfaced ?? 0) + surfaced,
    agentSurfaced: (stats?.agentSurfaced ?? 0) + agentSurfaced,
    omitted: (stats?.omitted ?? 0) + omitted,
    lastTokens: estimateTokens(block, n.charsPerToken),
    maxTokens: n.maxTokens,
  };
}

/** Append text to a system message's content (string or text blocks). */
function appendToSystemContent(
  content: string | Array<{ type: string; text?: string }>,
  block: string,
): string | Array<{ type: string; text?: string }> {
  if (typeof content === "string") return `${content}\n${block}`;
  return [...content, { type: "text", text: block }];
}

/** before_agent_start handler — see module header. Exported so the thin
 *  entry (entry.ts) can delegate here via dynamic import without paying this
 *  module's static graph at pi startup (issue #36).
 *
 * It is also the application point of the model profile in effect for this
 *  run's model (docs/PLAN-model-profiles.md, section 6): the prompt half plus
 *  the tool re-filter, which is what makes a put, a delete and a tool that
 *  registered mid-run take effect at the next run. There is no second
 *  before_agent_start handler for it on purpose. */
export async function handleBeforeAgentStart(
  pi: ExtensionAPI,
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<void> {
  // Resolve the binding key under the configured policy. For a physical
  // selection (or the default "virtual" policy) this is just provider/id;
  // under "physical" with a virtual selection it is the routed model behind
  // the latest successful response, undefined before the first response
  // (creates then become orphans, adopted on the next contact).
  const { virtualBinding } = await loadConfig();
  const key = resolveBindingKey(ctx.model, branchEntries(ctx), virtualBinding);
  // Cache for the model-facing tools (they have no ctx of their own).
  setActiveModelKey(key);
  // Adopt any orphans to the resolved key (legacy/import migration). No-op —
  // and no persist — when there is nothing to adopt.
  if (key) {
    adoptOrphans(key, makePersist(pi));
  }
  // Model profile of THIS run's model (keyed by the selected model, not the
  // binding key): appendSystem, context files and skills in the prompt, and
  // the tool re-filter. Without a profile nothing is touched.
  applyProfileToRun(pi, event.systemPromptOptions, ctx.model, (message) =>
    ctx.ui.notify(message, "warning"),
  );
}

/** context_with_system handler — see module header. Returns the owned
 *  transcript (or undefined when there is nothing to inject and nothing to
 *  hide), same as the inline handler it replaces; exported for entry.ts's
 *  dynamic delegation. */
export async function handleContextWithSystem(
  event: ContextWithSystemEvent,
  ctx: ExtensionContext,
) {
  // NOTE: injection.enabled:false inside the config means LEGACY selection
  // (all visible items, store order) — handled by selectForInjection, not an
  // off switch here. The only "nothing injected" path is an empty selection:
  // a store with nothing the active model can see (no shared item, and no
  // model-bound item of its own).
  const { injection, provenance, virtualBinding, crossModel } = await loadConfig();
  // Prefer the live resolution (mid-run responses can change the physical
  // key under the "physical" policy); fall back to the cached agent-start
  // key when the model is momentarily unknown.
  const key =
    resolveBindingKey(ctx.model, branchEntries(ctx), virtualBinding) ?? getActiveModelKey();
  // Re-cache the live key: the model-facing tools stamp with the cached key,
  // so under "physical" a mid-run route change would otherwise leave creates
  // stamped for a stale key until the next agent start — injection would show
  // one model's items while harness_mutate writes another's.
  if (key) setActiveModelKey(key);
  // visibilityOf turns the resolved block into the options the render takes
  // (the same conversion every read surface uses): `crossModel.enabled: false`
  // restores the pre-0.26 isolation — shared items count as model-bound, so
  // only their owner is injected them — and a configured `crossModel.modelGroups`
  // lets a model item reach every member of the active model's group. An
  // absent block (a partial config a direct caller could hand in) is the
  // shipped default.
  const block = renderHarnessBlock(key, injection, provenance, visibilityOf(crossModel));
  // The profile's `blocks` (plan section 12): what the model of this run must
  // not see. This hook runs after every `context` handler of every extension,
  // so a section or a message that another extension adds — or adds again — is
  // cut from the request, whatever the extension order. For sections this is
  // the second half: the options already build a blocked section as a stub
  // (profile-runtime.ts, applyProfileToRun; 0.29.0 built it whole and cut it
  // only here, and pi sent it back), because pi diffs the transcript's sections
  // against what the options build and sends every difference back as an
  // update. The cut here cleans what earlier turns recorded. Only the
  // request changes; the transcript keeps what happened.
  const blocks = effectiveProfile()?.blocks;
  const sections = blocks?.sections;
  const patterns = blocks?.messages;
  if ((sections?.length ?? 0) === 0 && (patterns?.length ?? 0) === 0) {
    // No profile, or a profile without `blocks`: the path of a session without
    // profiles, unchanged.
    return withHarnessBlock(event.messages, block);
  }
  const hidden = withoutMessages(withoutSections(event.messages, sections ?? []), patterns);
  return withHarnessBlock(hidden, block) ?? { messages: hidden };
}

/** The transcript with the harness block appended to the leading system
 *  message; undefined when there is no block or no system message to append
 *  to. pi sends what the handler returns verbatim, so nothing is owned before
 *  there is something to inject. */
function withHarnessBlock<M extends ContextWithSystemEvent["messages"][number]>(
  messages: readonly M[],
  block: string | undefined,
): { messages: M[] } | undefined {
  if (!block) return undefined; // nothing to inject — do not own the transcript
  const out = [...messages];
  const sys = out[0] as
    | { role?: string; content?: string | Array<{ type: string; text?: string }> }
    | undefined;
  if (sys?.role !== "system" || sys.content === undefined) return undefined;
  out[0] = {
    ...sys,
    content: appendToSystemContent(sys.content, block),
  } as M;
  return { messages: out };
}

export function registerInjection(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => handleBeforeAgentStart(pi, event, ctx));
  pi.on("context_with_system", (event, ctx) => handleContextWithSystem(event, ctx));
}
