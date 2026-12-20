// turn_end outcome loop (Phase 5 / limit B-phase-2). The package's SECOND
// autonomous-mutation path (after auto-refine), so — like auto-refine — it is
// locked behind an explicit opt-in:
//
//   ~/.pi/agent/harness.json
//   { "outcomeImportance": { "enabled": true, "bump": 0.03 } }
//
// What it does: when the agent's own output cites an injected item by its
// [h_xxxx] tag, that is unambiguous POSITIVE evidence the item was useful, so
// we nudge its importance up (+bump). This closes the outcome half of the
// fitness loop that manual /harness keep|drop (B-phase-1) and /harness prune
// --decay (A) started: useful items gain importance AND get their updatedAt
// touched (so they survive time-based decay); ignored items keep decaying.
//
// Hard scope cut — CORRECTION/demotion from outcomes is genuinely fuzzy and
// high-false-positive, so it is intentionally NOT autonomized here. Demotion is
// served by the existing audited, reviewable primitives: /harness drop,
// /harness prune --decay, and the dedupe proposer. (See ROADMAP.md.)
//
// Safety properties (promotion only, never deletes): clamped to [0,1]; persisted
// via the same harness-state entries as harness_mutate (branch-local, /tree
// rollback); visible (notify per turn). Pure reference extraction is factored
// into findReferences() so it is unit-testable without a live pi runtime.

import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { isVisibleTo, visibilityOf } from "./audience.js";
import { DEFAULT_REF_BUMP, type VirtualBinding, loadConfig } from "./config.js";
import { turnEndedBadly } from "./auto-refine.js";
import { bumpImportance, getState, makePersist } from "./store.js";
import { isVirtualModel, physicalKeyFromBranch, resolveBindingKey } from "./vmodel.js";
import { messageText } from "./refine.js";
import type { AnyEntry } from "./types.js";

/** A session entry as the outcome loop reads it. A message entry may name
 *  the model that produced it (provider + model): that is how a router
 *  selection records which model answered a response. Open on purpose:
 *  `content` and `customType` ride along unread, as on pi's real entries. */
export interface RoutedEntry {
  type?: string;
  customType?: string;
  message?: { role?: string; provider?: string; model?: string; content?: unknown };
}

/**
 * The binding keys the prompts of a COMPLETED turn may have been keyed by.
 * Pure.
 *
 * Injection resolves the key per provider REQUEST, from the responses so far
 * (vmodel.resolveBindingKey). So the first request of a turn runs under the
 * latest response BEFORE the turn, and every later request of the same turn
 * under the response just before it. A router that switches models can
 * therefore serve the requests of ONE turn under two keys. A citation in the
 * turn's final text may name an item from any of those prompts, so the
 * citable set has to cover them all: that is what "only what the model is
 * INJECTED can honestly be cited" means, exactly.
 *
 * `assistantCountBeforeTurn` is the number of assistant messages the branch
 * held when the turn began. The turn's LAST response keyed no request of its
 * own turn (it keys the next turn's first request), so it is left out: a
 * citation of an item that response's model owns counts only if an earlier
 * request of the turn really carried it.
 *
 * Outside `"physical"` with a virtual selection there is one key, the
 * selection itself. With no response before the turn the first key is
 * undefined (the shared items only), exactly as that first request was
 * injected. Never empty.
 */
export function promptKeysOfTurn(
  model: { provider?: string; id?: string; api?: string } | undefined,
  entries: RoutedEntry[],
  assistantCountBeforeTurn: number,
  policy: VirtualBinding = "virtual",
): Array<string | undefined> {
  if (policy !== "physical" || !isVirtualModel(model)) {
    return [resolveBindingKey(model, entries, policy)];
  }
  const asst = entries.filter((e) => e.type === "message" && e.message?.role === "assistant");
  // The key in force when the turn's first request was built: the latest
  // response before that request's own response. (With nothing left to scan
  // there is no such response; the latest one stands in. The handler never
  // asks then — empty text returns earlier.)
  const first = asst[assistantCountBeforeTurn];
  const before = physicalKeyFromBranch(
    first ? entries.slice(0, Math.max(0, entries.indexOf(first))) : entries,
  );
  // The keys its later requests were re-keyed by, one per earlier response.
  const during = asst
    .slice(assistantCountBeforeTurn, -1)
    .map((e) => {
      const m = e.message;
      return m?.provider && m.model ? `${m.provider}/${m.model}` : undefined;
    })
    .filter((key): key is string => key !== undefined);
  return [...new Set([before, ...during])];
}

// Matches [h_xxxx] citation tags (the same form inject.ts emits).
const REF_RE = /\[(h_[a-z0-9_]+)\]/gi;

/**
 * Extract distinct harness-item ids the agent cited by their [h_xxxx] tag,
 * keeping only those that are currently known (active or not). Pure.
 */
export function findReferences(text: string, knownIds: Set<string>): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(REF_RE)) {
    const id = m[1]!.toLowerCase();
    if (knownIds.has(id)) found.add(id);
  }
  return [...found];
}

// Number of assistant message-entries already consumed. -1 = unseen; the first
// observed turn_end seeds the cursor (so enabling mid-session never bumps
// retroactively for the whole history).
let scannedMessages = -1;

/** Test hook: reset internal cursor. */
export function resetOutcome(): void {
  scannedMessages = -1;
}

/** turn_end handler — promote importance of referenced items (opt-in).
 *  Exported so the thin entry (entry.ts) can delegate via dynamic import
 *  (issue #36). */
export async function handleOutcomeTurnEnd(
  pi: ExtensionAPI,
  event: TurnEndEvent,
  ctx: ExtensionContext,
): Promise<void> {
  const config = await loadConfig();
  if (!config.outcomeImportance?.enabled) return;
  const bump = config.outcomeImportance.bump ?? DEFAULT_REF_BUMP;
  if (bump <= 0) return;

  const entries = ctx.sessionManager.getBranch() as AnyEntry[];
  const asst = entries.filter((e) => e.type === "message" && e.message?.role === "assistant");
  if (scannedMessages < 0) {
    // Seed on the FIRST observed turn_end regardless of outcome: enabling
    // mid-session never bumps retroactively, and the seed turn's own text
    // (partial or not) is never scanned — the same swallow as a normal
    // seed. Seeding here is what keeps a later completed turn's own
    // citations scannable after an aborted first observation.
    scannedMessages = asst.length;
    return;
  }
  // Aborted/error turns end mid-work: their partial assistant text is not a
  // final outcome. The cursor holds; the next completed turn scans that text
  // together with its own.
  if (turnEndedBadly(event.outcome)) return;
  // `firstFreshIndex` is the cursor BEFORE the slice: the index, among ALL
  // assistant messages, of the turn's FIRST own response (== asst.length −
  // fresh.length). promptKeysOfTurn reads it as exactly that, which is why
  // the cursor is advanced only afterwards.
  const firstFreshIndex = scannedMessages;
  const fresh = asst.slice(firstFreshIndex);
  scannedMessages = asst.length;

  const text = fresh.map((e) => messageText(e.message?.content)).join("\n");
  if (!text.trim()) return;

  // Only what the active model is INJECTED can honestly be cited, so the
  // citable set is exactly the injection's audience rule (src/audience.ts):
  // this model's own items plus the `shared` ones, whoever created them — a
  // shared lesson that helped this model is evidence for it, and the bump
  // is what keeps it high-importance for every model. A model-bound item of
  // a model outside that circle was never in this prompt: citing its id is
  // ignored. An unknown model → the shared items only. Under model groups
  // (issue #51, part 2) the circle is the group: a sibling member's `model`
  // item is injected here, so citing it counts for it too.
  // `crossModel.enabled: false` makes shared items model-bound again, i.e.
  // citable by their owner only, and ignores the groups. visibilityOf is the
  // one conversion of the config block every surface shares.
  //
  // WHICH keys is decided by the configured policy (virtualBinding), the
  // same resolution injection, status and adopt use. Under "physical" with
  // a router selection the prompts carried the ROUTED models' items, so
  // those are what a citation can honestly name. A turn may have been
  // served under more than one key (a router that switches models), and
  // promptKeysOfTurn returns every key its requests ran under. (Before the
  // model groups this loop keyed by the raw selection: a router session
  // under "physical" could then cite the shared items only.)
  const keys = promptKeysOfTurn(ctx.model, entries, firstFreshIndex, config.virtualBinding);
  const visibility = visibilityOf(config.crossModel);
  const citable = new Set(
    getState()
      .items.filter((i) => i.active && keys.some((key) => isVisibleTo(i, key, visibility)))
      .map((i) => i.id),
  );
  const refs = findReferences(text, citable);
  if (refs.length === 0) return;

  let bumped = 0;
  for (const id of refs) {
    // "citation" records the support signal (Harness²: retention needs
    // execution evidence, not creation-time enthusiasm).
    const item = bumpImportance(id, bump, makePersist(pi), { support: "citation" });
    if (item) bumped += 1;
  }
  if (bumped > 0) {
    ctx.ui.notify(
      `Outcome: +${bump} importance for ${bumped} referenced item(s): ${refs.join(", ")}`,
      "info",
    );
  }
}

/** Subscribe to turn_end and promote importance of referenced items (opt-in). */
export function registerOutcome(pi: ExtensionAPI): void {
  pi.on("turn_end", (event, ctx) => handleOutcomeTurnEnd(pi, event, ctx));
}
