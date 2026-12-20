// `/harness list` (issue #31) — the read view of the store. One compact row
// per item (id, kind, importance, scope, preview) or, with `-f`, a
// harness_list-style full text + evidence rendering (extended with the
// scope). Read-only: selection
// and rendering are pure; harness.ts's handleList stays thin glue (flag
// parsing + one ctx.ui.notify).
//
// Scope semantics mirror the durable layers (issue #7): the default view is
// the session's own layer set — global + the ACTIVE project — the same set
// layered /harness import READS for this cwd (layered export writes more:
// every project layer with active items, foreign included — store.ts).
// Items scoped to a DIFFERENT project are hidden (and counted in a note,
// listed or not) unless you ask for them:
// `--scope project` lists every project-scoped item (rows carry the slug) and
// `--scope all` lists everything. An item's undefined scope counts as global
// (legacy snapshots / durable files — see types.ts).
//
// Audience (issue #51): rows mark `shared` items, `--audience <shared|model>`
// filters by class, and the header tallies the candidate set by audience and
// owner. This module also holds the audience TALLY the other read surfaces
// share (harness_list's `Tally:` line and structuredContent, /harness status),
// so the three cannot drift apart.

import { audienceOf, groupOf, type ModelGroups } from "./audience.js";
import type { Audience, ComponentKind, HarnessItem, SupportInfo } from "./types.js";

/** `--scope` values for /harness list. `undefined` (no flag) = the session's
 *  layer set: global + the active project. */
export type ListScope = "global" | "project" | "all";

/** Options for selectListItems / renderListReport. */
export interface ListOptions {
  /** Filter by component kind (mirrors harness_list's kind parameter). */
  kind?: ComponentKind;
  /** Durable-scope filter; undefined = global + the active project. */
  scope?: ListScope;
  /** `--audience` filter (issue #51): `shared` or `model` items only;
   *  undefined = both. Applied through audienceOf, so an absent audience
   *  filters as "model" exactly like everywhere else. */
  audience?: Audience;
  /** `-f`: full text + evidence per item (default: one compact row). */
  full?: boolean;
  /** The active project's slug (from the session cwd); selects the default
   *  view and labels the header. */
  slug: string;
  /** The `provenance.label` gate (default true): false hides the compact
   *  `(unverified)` chip and the full row's `agent-authored (unverified)`
   *  segment — the same gate that hides the injected block's marker, so one
   *  knob controls the whole trust-boundary presentation. */
  markUnverified?: boolean;
  /** The resolved `crossModel.modelGroups` (issue #51, part 2). While model
   *  groups are configured the header names them (the `groups:` segment) and
   *  a `-f` row names the group of a grouped owner. Absent, or a block with
   *  no groups: every line is byte-identical to before. */
  groups?: ModelGroups | undefined;
}

/** Default char cap for one-line previews (menu rows, notifications). */
export const PREVIEW_LEN = 60;

/** Single-line, whitespace-flattened preview truncated to `max` chars — the
 *  shared truncation style for one-line rows (menu entries, notifications). */
export function preview(text: string, max = PREVIEW_LEN): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// ---- audience tally (shared by every read surface) --------------------------

/** Audience counts of one population of items (issue #51). The exact shape of
 *  a `structuredContent.tally.owners` entry, emitted verbatim. */
export interface AudienceCount {
  /** Items with audience "shared". */
  shared: number;
  /** Items with audience "model" (an absent audience reads as model). */
  model: number;
}

/** Items counted by audience: per owner, plus the two totals. */
export interface AudienceTally {
  /** Per owner key (`ownerModel`; "" = an orphan), in FIRST-APPEARANCE order —
   *  the store's own order, so the tally is deterministic without a sort. */
  owners: Map<string, AudienceCount>;
  shared: number;
  model: number;
}

/** Count `items` by audience, in total and per owner. Pure. The one tally
 *  behind harness_list's `Tally:` line and `structuredContent.tally`, the
 *  `/harness list` header and the `/harness status` audience band — a count
 *  that each surface took itself would drift, like the item renderers did. */
export function tallyAudience(items: readonly HarnessItem[]): AudienceTally {
  const tally: AudienceTally = { owners: new Map(), shared: 0, model: 0 };
  for (const i of items) {
    const audience = audienceOf(i);
    tally[audience] += 1;
    const count = tally.owners.get(i.ownerModel) ?? { shared: 0, model: 0 };
    count[audience] += 1;
    tally.owners.set(i.ownerModel, count);
  }
  return tally;
}

/** `9 shared, 3 model` — the NON-ZERO classes only, so an owner with one
 *  class does not read `3 shared, 0 model`. Empty when both are zero. */
export function audienceClasses(c: AudienceCount): string {
  const parts: string[] = [];
  if (c.shared > 0) parts.push(`${c.shared} shared`);
  if (c.model > 0) parts.push(`${c.model} model`);
  return parts.join(", ");
}

/** One owner in a tally line: `zai/glm-5.4 (14: 10 shared, 4 model)`. An
 *  orphan owner prints as `(orphan)`. The class breakdown is always spelled
 *  out (an owner with one class prints `4 model`, never a bare `(4)`): the
 *  same owner must read the same way on every surface (harness_list's
 *  `Tally:` line, the /harness list header, /harness status's `Owners:`
 *  line), and a bare total would hide whether an owner holds shared items. */
export function ownerTally(key: string, count: AudienceCount): string {
  const classes = audienceClasses(count);
  return `${key || "(orphan)"} (${count.shared + count.model}${classes ? `: ${classes}` : ""})`;
}

/** The `groups:` segment the read surfaces add while model groups are
 *  configured (issue #51, part 2), WITHOUT its leading separator:
 *  `groups: glm (zai/glm-5.3, zai/glm-5.3-flash, zai/glm-5.4), kimi (a, b)`.
 *  One segment names every group with its members, in config order, so a
 *  reader knows which owners in the tally share ONE harness of `model`
 *  items: those items are injected under every member, and a copy would
 *  repeat them. An empty string without groups, so the `/harness list`
 *  header and harness_list's `Tally:` line stay byte-identical to before.
 *  Lives here because both read surfaces render through this module. */
export function groupsSegment(groups: ModelGroups | undefined): string {
  const listed = [...(groups?.groups ?? [])].map(([id, g]) => `${id} (${g.members.join(", ")})`);
  return listed.length > 0 ? `groups: ${listed.join(", ")}` : "";
}

/** True when an item belongs to the durable layer(s) the options select. */
function inScope(i: HarnessItem, opts: ListOptions): boolean {
  switch (opts.scope) {
    case "global":
      return i.scope !== "project";
    case "project":
      return i.scope === "project";
    case "all":
      return true;
    default:
      // Session layer set: global + the active project (undefined scope is
      // global; a project item only shows when its slug is the active one).
      return i.scope !== "project" || i.project === opts.slug;
  }
}

/** True when an item is of the `--audience` class the options select
 *  (absent = both). audienceOf, never the raw field: an absent audience is
 *  "model", exactly as injection and harness_list read it. */
function inAudience(i: HarnessItem, opts: ListOptions): boolean {
  return opts.audience === undefined || audienceOf(i) === opts.audience;
}

/** Select the listable items: kind, scope and audience filters, then
 *  importance desc with ties keeping store order — the same stable ranking
 *  policy as injection selection and /harness adopt. Pure. */
export function selectListItems(items: HarnessItem[], opts: ListOptions): HarnessItem[] {
  return items
    .filter(
      (i) => (opts.kind ? i.kind === opts.kind : true) && inScope(i, opts) && inAudience(i, opts),
    )
    .map((i, idx) => [i, idx] as const)
    .sort((a, b) => b[0].importance - a[0].importance || a[1] - b[1])
    .map(([i]) => i);
}

/** Compact row: `[id] kind importance scope [shared] preview` (issue #31's
 *  table); inactive items carry an `(inactive)` marker so the row stays one
 *  line. A `shared` item carries a `shared` chip right after the scope
 *  (issue #51) — the one class of item that injects under every model, so the
 *  owner-less row still says it is not bound to anything. Agent-authored items
 *  carry an `(unverified)` marker — the row-level view of the provenance trust
 *  boundary (same class the injected block marks), hidden when the
 *  `provenance.label` gate is off (`markUnverified`). */
function row(i: HarnessItem, opts: ListOptions): string {
  const scope = i.scope === "project" ? `project:${i.project ?? "?"}` : "global";
  return `[${i.id}] ${i.kind.padEnd(8)} ${i.importance.toFixed(2)} ${scope} ${
    audienceOf(i) === "shared" ? "shared " : ""
  }${
    i.active ? "" : "(inactive) "
  }${opts.markUnverified !== false && i.provenance === "agent" ? "(unverified) " : ""}${preview(
    i.content,
  )}`;
}

/** Compact support summary for one line: "cited 3, kept 1, dropped 0" —
 *  only non-zero signals, so clean items add nothing. */
export function supportSummary(s?: SupportInfo): string | undefined {
  if (!s) return undefined;
  const parts: string[] = [];
  if (s.citations) parts.push(`cited ${s.citations}×`);
  if (s.keeps) parts.push(`kept ${s.keeps}×`);
  if (s.drops) parts.push(`dropped ${s.drops}×`);
  if (s.passes) parts.push(`check ok ${s.passes}×`);
  if (s.fails) parts.push(`check failed ${s.fails}×`);
  if (s.recreates) parts.push(`recreated ${s.recreates}×`);
  return parts.length > 0 ? `support: ${parts.join(", ")}` : undefined;
}

/** Full row (`-f`): the harness_list rendering, scope-aware — the same
 *  parenthetical the split/adopt prompts use, plus the evidence line. Since
 *  issue #51, part 2 the row of a MODEL item whose owner is grouped also names
 *  the GROUP (`group glm`, right after the owner): the owner says who wrote
 *  the item, the group says which models inject it. A `shared` item injects
 *  under every model whatever its owner, so it names no group. The trust
 *  segment follows the same `markUnverified` gate as the chip. */
function fullRow(i: HarnessItem, opts: ListOptions): string {
  const group = audienceOf(i) === "shared" ? undefined : groupOf(i.ownerModel, opts.groups);
  const bits = [
    i.kind,
    `importance ${i.importance.toFixed(2)}`,
    i.active ? "active" : "inactive",
    ...(audienceOf(i) === "shared" ? ["shared"] : []),
    `model ${i.ownerModel || "(orphan)"}`,
    ...(group ? [`group ${group}`] : []),
    i.scope === "project" ? `project "${i.project ?? ""}"` : "global",
    ...(opts.markUnverified !== false && i.provenance === "agent"
      ? ["agent-authored (unverified)"]
      : []),
  ];
  const sup = supportSummary(i.support);
  return (
    `[${i.id}] (${bits.join(", ")}) ${i.content}\n  evidence: ${i.evidence}` +
    (i.check ? `\n  check: ${i.check}` : "") +
    (sup ? `\n  ${sup}` : "")
  );
}

/** Numbered item listing shared by the split / adopt / propose-issue
 *  steering prompts (harness.ts, issues.ts). The format had already drifted
 *  once (adopt carries full-precision importance because the agent copies it
 *  verbatim into create deltas — review #25; split rounds to 2). One
 *  renderer, living with the other item renderers, keeps the layout in
 *  lockstep. Since issue #51 the parenthetical ends with the owner
 *  (`model <owner>`, always) and marks `shared` items before it: the share
 *  prompt's whole decision is "does this generalize past its owner?", so the
 *  owner has to be visible on every line. */
export function formatItemLines(items: HarnessItem[], importance: "raw" | "fixed"): string[] {
  return items.flatMap((i, n) => [
    `${n + 1}. [${i.id}] (${i.kind}, importance ${importance === "fixed" ? i.importance.toFixed(2) : i.importance}, ${i.scope === "project" ? `project "${i.project ?? ""}"` : "global"}${audienceOf(i) === "shared" ? ", shared" : ""}, model ${i.ownerModel || "(orphan)"}) ${i.content}`,
    `   evidence: ${i.evidence}`,
  ]);
}

/** Tally `items` by a string key, rendered as "key (n), key (n)".
 *  Shared with tools.ts (the empty-list diagnostics). */
export function tally<T>(items: T[], key: (i: T) => string): string {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(key(i), (counts.get(key(i)) ?? 0) + 1);
  return [...counts.entries()].map(([k, n]) => `${k} (${n})`).join(", ");
}

function scopeDescription(opts: ListOptions): string {
  switch (opts.scope) {
    case "global":
      return "scope global";
    case "project":
      return "scope project (any project's items; rows carry the slug)";
    case "all":
      return "scope all";
    default:
      return `scope global + project "${opts.slug}"`;
  }
}

/** The audience segment of a `/harness list` header (issue #51):
 *  ` — audience: 2 shared, 3 model — owners: a (3: 1 shared, 2 model), b (2: 1 shared, 1 model)`.
 *  Counted over the items of `items` whose id is in `shownIds`, in the order
 *  `items` gives them (the store's own). */
function audienceSummary(items: HarnessItem[], shownIds: Set<string>): string {
  const counts = tallyAudience(items.filter((i) => shownIds.has(i.id)));
  const owners = [...counts.owners].map(([key, count]) => ownerTally(key, count));
  return ` — audience: ${counts.shared} shared, ${counts.model} model — owners: ${owners.join(", ")}`;
}

/** Render the whole `/harness list` notify string: header (count + active
 *  filters), rows (compact by default, full text + evidence with `full`),
 *  and distinct empty-state guidance for an empty store vs an empty filter
 *  result (the emptyListMessage lesson: never collapse the two). Pure. */
export function renderListReport(items: HarnessItem[], opts: ListOptions): string {
  const shown = selectListItems(items, opts);
  // Only a block that resolved to at least one group changes the report.
  const groups = opts.groups?.groups.size ? opts.groups : undefined;
  const header =
    `Harness list: ${shown.length} item(s) — ${scopeDescription(opts)}` +
    (opts.kind ? `, kind ${opts.kind}` : "") +
    (opts.audience ? `, audience ${opts.audience}` : "") +
    // Audience counts and owner tally of the CANDIDATE set (what the scope +
    // kind filters left): they describe exactly the rows below, so a filter
    // can be checked against them. Counted in STORE order (the rows are
    // importance-sorted), like harness_list's `Tally:` line. Only on a
    // non-empty result — on an empty one the guidance below already says what
    // the store holds instead.
    (shown.length > 0 ? audienceSummary(items, new Set(shown.map((i) => i.id))) : "") +
    // The configured model groups (issue #51, part 2), on every result: they
    // describe the store, not the filter, so they ride along with an empty
    // filter result too. Nothing at all without groups.
    (groups ? ` — ${groupsSegment(groups)}` : "") +
    ` (${opts.full ? "full text" : "compact; -f for full text"}).`;
  // The default view hides foreign-project items on purpose (they are not
  // this session's layers) — say so instead of letting them look missing.
  // Computed ONCE so the note rides along on every non-empty-store result,
  // empty filter results included (a foreign-only store still gets it).
  let foreignNote: string | undefined;
  if (opts.scope === undefined) {
    const foreign = items.filter(
      (i) =>
        i.scope === "project" &&
        i.project !== opts.slug &&
        (opts.kind ? i.kind === opts.kind : true),
    ).length;
    if (foreign > 0) {
      foreignNote = `+ ${foreign} foreign-project item(s) hidden — re-run with --scope all to see them.`;
    }
  }
  if (shown.length === 0) {
    if (items.length === 0) {
      return [
        header,
        "No harness items yet. Run `/refine` after a working session (or `/harness import`) — items appear here as they are created.",
      ].join("\n");
    }
    // A store whose matching items are ALL foreign must not collapse into
    // generic filter guidance: the hidden note explains where they went
    // (review #32) — the default view hides them, no filter removed them.
    // (No flag echo here: the header already names scope+kind, and a
    // pseudo-flag like `--scope global+project` would not even parse.)
    return [
      header,
      `Nothing matches the current filters. The store holds ${items.length} item(s): ${tally(items, (i) => i.kind)}. Widen --scope or drop --kind${opts.audience ? " / --audience" : ""}.`,
      ...(foreignNote ? [foreignNote] : []),
    ].join("\n");
  }
  const lines = [header, ...shown.map((i) => (opts.full ? fullRow(i, opts) : row(i, opts)))];
  if (foreignNote) lines.push(foreignNote);
  return lines.join("\n");
}
