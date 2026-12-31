// /harness — durable I/O. The two-way round-trip seam with pi-reflect.
//
//   /harness status [path]               counts + durable layer presence/mtime
//   /harness list [-f] [--kind] [--scope] [--audience]
//                                         read items: compact rows, -f = full text
//   /harness serve [--port <n>] [--durable] [--include-inactive] [--no-evidence]
//                  [--host <h>] [--no-open]
//                                         store viewer in the browser: read
//                                         + keep/drop/edit/move/delete, on
//                                         127.0.0.1 only (`serve stop` ends it)
//   /harness profiles                   model profiles + the one in effect
//     profiles put <key> <json>         store the profile of a key (human form)
//     profiles delete <key>             delete the profile of a key
//   /harness export [path]               layered export (or full snapshot to path)
//   /harness import [--prune] [path]     layered import (or single file from path)
//   /harness move <id> <global|project>  move an item between durable layers
//   /harness split                       steer the agent to classify scopes
//   /harness adopt --from <provider/id> [--all]
//                                         steer the agent to adopt another
//                                         model's items (copy, not move; a
//                                         source inside the active model's
//                                         GROUP is already injected here)
//   /harness share [--all]               steer the agent to mark model-agnostic
//                                         items `shared` (--all shares every
//                                         model-bound item in one batch)
//   /harness setup [--preset <name>] [--yes]  guided config wizard (issue #22)
//   /harness propose-issue [id]           steer the agent to draft a GitHub
//                                         issue on ANOTHER package's repo
//                                         (ask-first: never files unconfirmed)
//
// The command registers getArgumentCompletions so the TUI offers a filtered
// menu of subcommands (and, one level deeper, flags / item ids / values) as
// you type — see completions() below. The handler itself stays parsing-only.
//
// Durable I/O is LAYERED on per-item scope (issue #7): every item belongs to
// the global layer (~/.pi/agent/harness-state.md) or a project layer
// (~/.pi/agent/harness-state/<slug>.md). Without an explicit path, export
// writes each layer from the items' own scope and import merges global first,
// then the current project's file (project wins id collisions; --prune drops
// only items absent from EVERY layer). An explicit path keeps the classic
// single-file semantics — untagged items default to the layer the path
// represents (see defaultScopeForPath).
//
// Importing stays a manual, reviewable action by default; opt into the
// session_start auto-import + turn_end auto-export bundle with
// harness.json { "autoImport": true } (see durable.ts).

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { stat } from "node:fs/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  applyDeltas,
  bumpImportance,
  decayAndPrune,
  DEFAULT_DURABLE_PATH,
  exportDurable,
  exportDurableLayers,
  getActiveModelKey,
  getState,
  importDurableLayers,
  makePersist,
  modelKey,
  reconstructFromDurable,
  type DurableImportResult,
} from "./store.js";
import {
  defaultScopeForPath,
  DEFAULT_CROSS_MODEL,
  layerFilesFor,
  loadConfig,
  projectDurablePath,
  projectSlug,
} from "./config.js";
import { AUDIENCE_VALUES, KEEP_DROP_BUMP, KIND_LABEL, KIND_ORDER } from "./types.js";
import type { Audience, Delta, HarnessItem } from "./types.js";
import { MAX_DELTAS } from "./schemas.js";
import { branchEntries, resolveBindingKey } from "./vmodel.js";
import { audienceOf, CROSS_MODEL_DISABLED_MESSAGE, groupOf, type ModelGroups } from "./audience.js";
import { buildCorpus } from "./corpus.js";
import { buildStatusReport, renderStatusReport } from "./status.js";
import { getInjectionStats } from "./inject.js";
import { nextHint } from "./hints.js";
import { formatItemLines, preview, renderListReport, type ListScope } from "./list.js";
import { buildLessonsDigest } from "./lessons.js";
import { defaultLayerPaths } from "./durable.js";
import { runHarnessCheck } from "./checks.js";
import { handleSetup, PRESET_COMPLETIONS } from "./setup.js";
import { buildIssuePrompt, crossPackageCandidates, crossPackageRefs } from "./issues.js";
import { executeModelProfile, renderProfilesReport } from "./profile-runtime.js";
import {
  getViewerServer,
  loadDurableLayers,
  startViewerServer,
  stopViewerServer,
  VIEWER_BIND_HOST,
  type ViewerServer,
} from "./serve.js";

/** One row of the /harness subcommand menu (label = name, value = name). */
interface CompletionEntry {
  name: string;
  description: string;
}

const SUBCOMMANDS: CompletionEntry[] = [
  { name: "import", description: "Import durable state, layered (--prune to prune stale items)" },
  {
    name: "export",
    description: "Export active items to durable layers (or one file with a path)",
  },
  {
    name: "export-corpus",
    description: "Export calibration corpus JSONL for pi-reflex (dedupe pairs + lifecycle)",
  },
  {
    name: "status",
    description:
      "Show harness status (counts, audit-trail impact, injection stats, durable layers)",
  },
  {
    name: "list",
    description: "Read items: compact rows, -f for full text (--kind/--scope/--audience filter)",
  },
  {
    name: "serve",
    description:
      "Store viewer in the browser: read + keep/drop/edit/move/delete, 127.0.0.1 only (serve stop ends it)",
  },
  { name: "prune", description: "Decay & prune inactive items (--decay <days>)" },
  {
    name: "profiles",
    description:
      "List model profiles and the one in effect; put <key> <json> / delete <key> writes one",
  },
  { name: "keep", description: "Bump item importance (+0.1)" },
  { name: "drop", description: "Lower item importance (−0.1)" },
  { name: "move", description: "Move an item between durable scopes (global | project)" },
  { name: "split", description: "Steer the agent to classify every item global vs project" },
  {
    name: "adopt",
    description: "Steer the agent to adopt another model's items (--from <provider/id> [--all])",
  },
  {
    name: "share",
    description:
      "Share model-agnostic items across models (--all shares every model-bound item now)",
  },
  { name: "push-mem", description: "Persist active items to pi-mem (--all, --kind, --model)" },
  {
    name: "setup",
    description: "Guided config wizard — presets: quiet | recommended | power (--yes for scripted)",
  },
  {
    name: "lessons",
    description: "Evidence-gated lessons from past refines (the digest /refine steers with)",
  },
  {
    name: "check",
    description:
      "Run item `check` commands now — any trust class ([id] to run one); records pass/fail as support",
  },
  {
    name: "propose-issue",
    description:
      "Steer the agent to draft a GitHub issue for another package ([id]; nothing is filed without your confirmation)",
  },
];

// KIND_ORDER (types.ts) is the one kind list; KIND_LABEL supplies menu labels.

/** `--scope` values /harness list offers (semantics in src/list.ts). */
const LIST_SCOPES: Array<{ value: ListScope; description: string }> = [
  { value: "global", description: "Global-scope items only (~/.pi/agent/harness-state.md)" },
  { value: "project", description: "Project-scoped items (any project; rows carry the slug)" },
  { value: "all", description: "Every item, foreign-project included" },
];

/** `--audience` values /harness list offers (issue #51). The enum itself is
 *  types.ts's (the one list the tool schemas derive from); the parser and
 *  the completion menu below both read THIS table, so they cannot drift. */
const LIST_AUDIENCES: Array<{ value: Audience; description: string }> = [
  { value: "shared", description: "Items injected under every model" },
  { value: "model", description: "Items bound to their owner model" },
];

/** The values behind LIST_SCOPES / LIST_AUDIENCES, in menu order — what the
 *  strict parser accepts and the "expects a|b|c" warnings name. */
const LIST_SCOPE_VALUES: readonly ListScope[] = LIST_SCOPES.map((s) => s.value);
const LIST_AUDIENCE_VALUES: readonly Audience[] = LIST_AUDIENCES.map((a) => a.value);

/** Flags each subcommand accepts, in menu order. */
const FLAGS: Record<string, CompletionEntry[]> = {
  import: [{ name: "--prune", description: "Drop live items missing from the durable file" }],
  prune: [{ name: "--decay", description: "Decay items not updated for <days> before pruning" }],
  "push-mem": [
    { name: "--all", description: "Push every active item, not just memories" },
    { name: "--kind", description: `Limit to one kind (${KIND_ORDER.join("|")})` },
    { name: "--model", description: 'Limit to one owner model (provider/id or "active")' },
  ],
  adopt: [
    {
      name: "--from",
      description: "Source model (provider/id) whose active items are up for adoption",
    },
    { name: "--all", description: "Adopt everything; skip the generalizes-vs-stays filter" },
  ],
  share: [
    {
      name: "--all",
      description: "Share every active model-bound item now, no agent filter",
    },
  ],
  list: [
    { name: "-f", description: "Full item text + evidence instead of the compact preview rows" },
    { name: "--kind", description: `Limit to one kind (${KIND_ORDER.join("|")})` },
    { name: "--scope", description: "global | project | all (default: global + this project)" },
    { name: "--audience", description: `Limit to one audience (${AUDIENCE_VALUES.join("|")})` },
  ],
  setup: [
    { name: "--preset", description: "Apply one preset: quiet | recommended | power" },
    { name: "--yes", description: "Scripted consent — skip every confirm prompt" },
  ],
  serve: [
    { name: "--port", description: "Port to listen on, 0-65535 (0, the default: the OS picks)" },
    {
      name: "--host",
      description: `Address to bind: ${VIEWER_BIND_HOST} only (every other value is refused)`,
    },
    {
      name: "--no-open",
      description: "Do not open the viewer in a browser (a no-op today: pi offers no hook)",
    },
    {
      name: "--durable",
      description: "Also show the durable layer files of every project, read-only",
    },
    { name: "--include-inactive", description: "Show inactive items too" },
    { name: "--no-evidence", description: "Withhold the evidence text from the page" },
  ],
};

// preview() lives in src/list.ts (shared with /harness list rows).

/**
 * Argument autocomplete for /harness (pi calls this with the FULL text after
 * the command name; a selected item's `value` REPLACES that whole text, so
 * multi-token rows re-emit the tokens already typed). Two levels:
 *
 *   /harness <partial-subcommand>      → matching subcommands
 *   /harness <sub> …<partial-token>    → flags / ids / kind+model values for sub
 *
 * Returns null where a menu would only get in the way (path arguments,
 * numeric flag values, unknown subcommands) so the editor falls back to its
 * own behavior.
 */
/** /harness completions — see the block comment above `completions()`. */
function completions(argumentPrefix: string) {
  // Level 1 — still typing the first token: the subcommand menu.
  if (!/\s/.test(argumentPrefix)) {
    const q = argumentPrefix.toLowerCase();
    return filterSubcommands(q);
  }
  const tokens = argumentPrefix.trim().split(/\s+/).filter(Boolean);
  // Fresh token (trailing whitespace) → the token being completed is "";
  // otherwise it is the last typed token. `before` are the committed ones.
  const fresh = argumentPrefix !== argumentPrefix.trimEnd();
  const last = fresh ? "" : (tokens.at(-1) ?? "");
  const before = fresh ? tokens : tokens.slice(0, -1);

  // A stray leading space ("/harness  imp") still means level 1, matching the
  // handler's tolerant split.
  if (before.length === 0) return filterSubcommands(last.toLowerCase());

  const sub = before[0]!.toLowerCase();
  // `/harness serve stop` takes nothing further: no flag menu after it.
  if (sub === "serve" && before.includes("stop")) return null;
  const values = completeFlagValue(sub, before.at(-1)!, last, before, fresh);
  if (values !== null) return values;
  return completePositional(sub, last, before);
}

/** Flag-VALUE completion: the token right before the one being typed names a
 *  value flag (--kind/--model/--preset/--scope/--audience/--from). Returns the
 *  matching value menu, or null when the previous token is not a value flag. */
function completeFlagValue(
  sub: string,
  prev: string,
  last: string,
  before: string[],
  fresh: boolean,
): ReturnType<typeof filterValues> {
  if (prev === "--kind" && (sub === "push-mem" || sub === "list")) {
    return filterValues(
      KIND_ORDER.map((k) => ({ value: k, description: KIND_LABEL[k] })),
      last,
      before,
    );
  }
  if (prev === "--model" && sub === "push-mem") {
    const owners = [
      ...new Set(
        getState()
          .items.filter((i) => i.active && i.ownerModel)
          .map((i) => i.ownerModel),
      ),
    ];
    return filterValues(
      [
        { value: "active", description: "The model driving this command" },
        ...owners.map((m) => ({ value: m, description: "Items owned by this model" })),
      ],
      last,
      before,
    );
  }
  if (prev === "--preset" && sub === "setup") {
    return filterValues(PRESET_COMPLETIONS, last, before);
  }
  if (prev === "--scope" && sub === "list") {
    return filterValues(LIST_SCOPES, last, before);
  }
  if (prev === "--audience" && sub === "list") {
    return filterValues(LIST_AUDIENCES, last, before);
  }
  // --from completes from the model keys actually present in the store (the
  // adoption source pool), with each owner's active-item count as the help
  // line — the same store-backed completion style as --model above.
  if (prev === "--from" && sub === "adopt") {
    return filterValues(
      [...activeOwnerCounts().entries()].map(([m, n]) => ({
        value: m,
        description: `${n} active item(s) owned by this model`,
      })),
      last,
      before,
    );
  }

  // A fresh token right after a value flag with no menu of its own (--port,
  // --host) is that flag's VALUE: offering the other flags here would emit a
  // row the editor cannot use.
  if (fresh && (ARG_SPECS[sub]?.value ?? []).includes(prev)) return null;

  // Flag NAME completion ("-" prefix, or a fresh token for flag-taking subs —
  // the "-" prefix also matches short flags like list's -f). A fresh
  // --kind/--scope/--model value was already completed above (early
  // return), so a fresh token here means "offer the remaining flags".
  // Object.hasOwn guards BOTH the condition and the lookup (review finding
  // #2): a bogus subcommand naming an inherited Object member ("constructor",
  // "toString", …) otherwise resolves FLAGS[sub] to Function — the `?? []`
  // does not catch it (Function is not nullish) and .filter throws. Same
  // class as the expandPreset fix in review #26.
  if (last.startsWith("-") || (fresh && Object.hasOwn(FLAGS, sub))) {
    const used = new Set(before.filter((t) => t.startsWith("-")));
    const rows = (Object.hasOwn(FLAGS, sub) ? FLAGS[sub]! : []).filter((f) => !used.has(f.name));
    const items = rows
      .filter((f) => f.name.startsWith(last))
      .map((f) => ({
        value: [...before, f.name].join(" "),
        label: f.name,
        description: f.description,
      }));
    return items.length > 0 ? items : null;
  }
  return null;
}

/** Positional completion: item ids for keep/drop/move/propose-issue (and
 *  the target scope for move's second positional). Returns null for
 *  path/number/free-text arguments — no menu is better than a wrong one. */
function completePositional(
  sub: string,
  last: string,
  before: string[],
): ReturnType<typeof filterValues> {
  // The token being typed is the VALUE of a value flag (--port, --decay):
  // never a positional, so no id or keyword menu here.
  if ((ARG_SPECS[sub]?.value ?? []).includes(before.at(-1) ?? "")) return null;
  if (sub === "keep" || sub === "drop" || sub === "move" || sub === "propose-issue") {
    const positionals = before.slice(1).filter((t) => !t.startsWith("--"));
    // move takes a second positional: the target scope.
    if (sub === "move") {
      if (positionals.length >= 2) return null; // id + scope chosen; done
      if (positionals.length === 1) {
        return filterValues(
          [
            {
              value: "global",
              description: "The shared durable file (~/.pi/agent/harness-state.md)",
            },
            {
              value: "project",
              description: "This project's durable file (harness-state/<slug>.md)",
            },
          ],
          last,
          before,
        );
      }
    } else if (positionals.length > 0) {
      return null; // id already chosen; nothing left to complete
    }
    const items = getState()
      .items.filter((i) => i.active && i.id.startsWith(last))
      .map((i: HarnessItem) => ({
        value: [...before, i.id].join(" "),
        label: i.id,
        description: `${i.kind} · ${preview(i.content)}`,
      }));
    return items.length > 0 ? items : null;
  }
  // serve takes one positional, `stop` (its other arguments are flags).
  if (sub === "serve") {
    return before.includes("stop")
      ? null
      : filterValues(
          [{ value: "stop", description: "Shut the running viewer down" }],
          last,
          before,
        );
  }
  // Everything else is a path/number/free-text argument — no menu.
  return null;
}

function filterSubcommands(prefix: string) {
  const items = SUBCOMMANDS.filter((s) => s.name.startsWith(prefix)).map((s) => ({
    value: s.name,
    label: s.name,
    description: s.description,
  }));
  return items.length > 0 ? items : null;
}

/** Flag-value completion: `value` = committed tokens + the chosen value. */
function filterValues(
  rows: Array<{ value: string; description: string }>,
  prefix: string,
  before: string[],
) {
  const items = rows
    .filter((r) => r.value.startsWith(prefix))
    .map((r) => ({
      value: [...before, r.value].join(" "),
      label: r.value,
      description: r.description,
    }));
  return items.length > 0 ? items : null;
}

/** /harness command body — subcommand dispatch. Exported so the thin entry
 *  (entry.ts) can delegate here via dynamic import without paying this
 *  module's static graph at pi startup (issue #36). */
export async function runHarnessCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? "status").toLowerCase();
  const rest = parts.slice(1);
  // The write forms of `profiles` take a key and raw JSON, which the token
  // split would cut: they are routed before the grammar gate.
  const verb = rest[0]?.toLowerCase();
  if (sub === "profiles" && (verb === "put" || verb === "delete")) {
    await handleProfileWrite(pi, ctx, verb, args);
    return;
  }
  // Grammar gate before dispatch: reject unknown flags and extra positionals
  // for every subcommand that declares a grammar (see ARG_SPECS). Without it,
  // `prune --decya 30` silently pruned with no decay and `push-mem --knd
  // skill` silently pushed memories — value validation alone does not catch a
  // misspelled FLAG (review finding on the strict-flag helpers).
  if (!checkRest(ctx, sub, rest)) return;
  switch (sub) {
    case "import":
      await handleImport(pi, ctx, rest);
      return;
    case "export":
      await handleExport(ctx, rest);
      return;
    case "export-corpus":
      await handleExportCorpus(ctx, rest);
      return;
    case "prune":
      await handlePrune(pi, ctx, rest);
      return;
    case "keep":
      await handleBump(pi, ctx, rest, KEEP_DROP_BUMP, "keep");
      return;
    case "drop":
      await handleBump(pi, ctx, rest, -KEEP_DROP_BUMP, "drop");
      return;
    case "move":
      await handleMove(pi, ctx, rest);
      return;
    case "split":
      await handleSplit(pi, ctx);
      return;
    case "adopt":
      await handleAdopt(pi, ctx, rest);
      return;
    case "share":
      await handleShare(pi, ctx, rest);
      return;
    case "push-mem":
      await handlePushMem(pi, ctx, rest);
      return;
    case "setup":
      await handleSetup(ctx, rest);
      return;
    case "lessons":
      handleLessons(ctx);
      return;
    case "check":
      await runHarnessCheck(pi, ctx, rest);
      return;
    case "propose-issue":
      await handleProposeIssue(pi, ctx, rest);
      return;
    case "list":
      await handleList(ctx, rest);
      return;
    case "serve":
      await handleServe(pi, ctx, rest);
      return;
    case "profiles":
      await handleProfiles(ctx);
      return;
    default:
      await handleStatus(ctx);
      return;
  }
}

/** /harness argument completions — exported for entry.ts's lazy delegation. */
export function harnessCompletions(argumentPrefix: string) {
  return completions(argumentPrefix);
}

/** Explicit path argument, if any (flags like --prune are skipped). */
function explicitPath(rest: string[]): string | undefined {
  return rest.find((a) => !a.startsWith("-"));
}

// ---- strict flag parsing (the no-silent-fallback rule) ----------------------
//
// handleList documents the rule: "invalid flag values AND unexpected arguments
// warn instead of silently falling back — a filter that quietly ignores its
// own argument would make the listing lie." These helpers give every other
// subcommand the same semantics.

/** The argument grammar one subcommand accepts: which boolean flags, which
 *  flags take a value, and how many positional tokens. Value CONTENT is
 *  validated separately per flag (enumFlagValue & friends) — the grammar
 *  only claims value tokens so they are not mistaken for positionals. */
interface ArgSpec {
  /** Flags without a value, e.g. --all. */
  bool?: string[];
  /** Flags that consume the NEXT token as their value, e.g. --kind. */
  value?: string[];
  /** Max non-flag, non-value tokens (default 0). */
  maxPositionals?: number;
  /** What the positionals are, for the warning copy. */
  positionalName?: string;
}

/** Grammars enforced by checkRest. Subcommands without an entry (status,
 *  list) keep their own handling: status ignores arguments (it is the
 *  fallback subcommand), list enforces a stricter parser of its own. */
const ARG_SPECS: Record<string, ArgSpec> = {
  import: { bool: ["--prune"], maxPositionals: 1, positionalName: "path" },
  export: { maxPositionals: 1, positionalName: "path" },
  "export-corpus": { maxPositionals: 1, positionalName: "directory" },
  prune: { value: ["--decay"] },
  keep: { maxPositionals: 1, positionalName: "item id" },
  drop: { maxPositionals: 1, positionalName: "item id" },
  move: { maxPositionals: 2, positionalName: "item id + scope" },
  adopt: { bool: ["--all"], value: ["--from"] },
  share: { bool: ["--all"] },
  "push-mem": { bool: ["--all"], value: ["--kind", "--model"] },
  setup: { bool: ["--yes"], value: ["--preset"] },
  split: {},
  lessons: {},
  check: { maxPositionals: 1, positionalName: "item id" },
  "propose-issue": { maxPositionals: 1, positionalName: "item id" },
  profiles: {},
  serve: {
    bool: ["--no-open", "--durable", "--include-inactive", "--no-evidence"],
    value: ["--port", "--host"],
    maxPositionals: 1,
    positionalName: "stop",
  },
};

/** Enforce `sub`'s argument grammar: every token must be a known flag, a
 *  known flag's value, or one of at most maxPositionals positionals. Warns
 *  and returns false on anything else — a misspelled flag or stray token
 *  must not be silently ignored (`prune --decya 30` used to prune with no
 *  decay at all). */
function checkRest(ctx: ExtensionCommandContext, sub: string, rest: string[]): boolean {
  const spec = ARG_SPECS[sub];
  if (!spec) return true;
  const bool = spec.bool ?? [];
  const value = spec.value ?? [];
  const maxPos = spec.maxPositionals ?? 0;
  const unexpected: string[] = [];
  let positionals = 0;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (value.includes(t)) {
      if (i + 1 >= rest.length) {
        unexpected.push(`${t} (missing value)`);
        break;
      }
      i += 1; // claim the value token; its CONTENT is validated per-flag
      continue;
    }
    if (bool.includes(t)) continue;
    if (t.startsWith("-")) {
      unexpected.push(t);
      continue;
    }
    positionals += 1;
    if (positionals > maxPos) unexpected.push(t);
  }
  if (unexpected.length === 0) return true;
  const expected = [
    ...bool,
    ...value.map((f) => `${f} <value>`),
    ...(maxPos > 0 ? [`at most ${maxPos} ${spec.positionalName ?? "positional argument(s)"}`] : []),
  ];
  ctx.ui.notify(
    `/harness ${sub}: unexpected argument(s): ${unexpected.join(" ")} — expected ${expected.join(", ") || "no arguments"}.`,
    "warning",
  );
  return false;
}

/** Read `--flag <value>` where the value must be one of `values`.
 *  Returns the value, undefined when the flag is absent, or "invalid" when it
 *  is present but its value is missing, looks like another flag, or is not
 *  allowed — the caller warns and aborts on "invalid", never guesses. */
function enumFlagValue(
  rest: string[],
  flag: string,
  values: readonly string[],
): string | undefined | "invalid" {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  const v = rest[i + 1];
  return v !== undefined && !v.startsWith("-") && values.includes(v) ? v : "invalid";
}

/** Read `--flag <number>` where the number must be finite and > 0. Same
 *  absent / invalid contract as enumFlagValue. */
function positiveNumberFlagValue(rest: string[], flag: string): number | undefined | "invalid" {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  const v = rest[i + 1];
  const n = Number(v);
  return v !== undefined && !v.startsWith("-") && Number.isFinite(n) && n > 0 ? n : "invalid";
}

/** Read `--port <n>`: a port number 0-65535 (0 lets the OS pick one). Same
 *  absent / invalid contract; digits only, so `80eighty` never parses. */
function portFlagValue(rest: string[], flag: string): number | undefined | "invalid" {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  // The SAME value twice (`--port 8000 --port 8000`) slips past checkRest AND
  // positionals(): both skip the second `8000` because the value is in the
  // skip set. Only a count of the flag itself catches it (review round 2).
  if (flagCount(rest, flag) > 1) return "invalid";
  const v = rest[i + 1];
  if (v === undefined || !/^\d{1,5}$/.test(v) || Number(v) > 65535) return "invalid";
  return Number(v);
}

/** Count how many times a value flag occurs in `rest`. A free-form value
 *  flag given twice (`--host 127.0.0.1 --host 127.0.0.1`) is NOT caught by
 *  checkRest: the first occurrence claims its value, the second one is read
 *  as the value of nothing and still resolves to the FIRST address, so the
 *  command started silently (review of #67, finding 8). */
function flagCount(rest: string[], flag: string): number {
  let n = 0;
  for (const r of rest) if (r === flag) n++;
  return n;
}

/** Read `--flag <freeform-value>` (e.g. --model, whose values are not
 *  enumerable). Same absent / invalid contract; any non-flag token is valid.
 *  Given twice, the flag is invalid: silently using the first value is never
 *  what the user meant. */
function stringFlagValue(rest: string[], flag: string): string | undefined | "invalid" {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  if (flagCount(rest, flag) > 1) return "invalid";
  const v = rest[i + 1];
  return v !== undefined && !v.startsWith("-") ? v : "invalid";
}

/** Non-flag tokens in `rest` (flag VALUES are excluded by name). */
function positionals(rest: string[], valueFlags: string[] = []): string[] {
  const skip = new Set<string>();
  for (const f of valueFlags) {
    const i = rest.indexOf(f);
    if (i >= 0) skip.add(rest[i + 1] ?? "");
  }
  return rest.filter((t) => !t.startsWith("-") && !skip.has(t));
}

/** `/harness list [-f] [--kind <kind>] [--scope <global|project|all>]
 *  [--audience <shared|model>]` (issue #31) — the read view: thin glue (flag
 *  parsing + one notify); every selection/rendering rule lives in the pure
 *  src/list.ts. Read-only: no store mutation, no durable writes. Invalid flag
 *  values AND unexpected arguments warn instead of silently falling back — a
 *  filter that quietly ignores its own argument would make the listing lie. */
async function handleList(ctx: ExtensionCommandContext, rest: string[]): Promise<void> {
  const full = rest.includes("-f");
  // Each value flag is read on its own, so a bad value names ITS flag.
  const kindFlag = readEnumFlag(
    rest,
    "--kind",
    KIND_ORDER,
    `/harness list: --kind expects one of ${KIND_ORDER.join("|")}.`,
  );
  const scopeFlag = readEnumFlag(
    rest,
    "--scope",
    LIST_SCOPE_VALUES,
    `/harness list: --scope expects ${LIST_SCOPE_VALUES.join("|")}.`,
  );
  const audienceFlag = readEnumFlag(
    rest,
    "--audience",
    LIST_AUDIENCE_VALUES,
    `/harness list: --audience expects ${LIST_AUDIENCE_VALUES.join("|")}.`,
  );
  const reads = [kindFlag, scopeFlag, audienceFlag];
  const invalid = reads.find((f): f is InvalidFlag => f.state === "invalid");
  if (invalid) {
    ctx.ui.notify(invalid.message, "warning");
    return;
  }
  // Unexpected arguments (unknown flags like --full, stray positionals,
  // repeated flags) warn too — the same no-silent-fallback rule as invalid
  // values. Anything but -f and the three value flags is refused; a value
  // token is claimed only by the flag it was read for.
  const consumed = new Set<number>();
  for (const f of reads) {
    if (f.state === "ok") {
      consumed.add(f.index);
      consumed.add(f.index + 1);
    }
  }
  const unexpected = rest.filter((t, idx) => t !== "-f" && !consumed.has(idx));
  if (unexpected.length > 0) {
    ctx.ui.notify(
      `/harness list: unexpected argument(s): ${unexpected.join(" ")} — expected -f, --kind <kind>, --scope <${LIST_SCOPE_VALUES.join("|")}>, --audience <${LIST_AUDIENCE_VALUES.join("|")}>.`,
      "warning",
    );
    return;
  }
  // The provenance.label gate rides along (the same knob that hides the
  // injected block's marker): label:false hides the list chips too. So do the
  // model groups (issue #51, part 2): while they are configured the header
  // names them and a -f row names an item's group.
  const { provenance, crossModel } = await loadConfig();
  ctx.ui.notify(
    renderListReport(getState().items, {
      ...(kindFlag.state === "ok" ? { kind: kindFlag.value } : {}),
      ...(scopeFlag.state === "ok" ? { scope: scopeFlag.value } : {}),
      ...(audienceFlag.state === "ok" ? { audience: audienceFlag.value } : {}),
      ...(full ? { full } : {}),
      slug: projectSlug(ctx.cwd),
      markUnverified: provenance?.label !== false,
      ...(crossModel?.modelGroups ? { groups: crossModel.modelGroups } : {}),
    }),
    "info",
  );
}

/** An invalid value flag of handleList's strict parser, with its warning. */
interface InvalidFlag {
  state: "invalid";
  message: string;
}

/** One `--flag <value>` read for handleList's strict parser. `absent`: the
 *  flag is not on the line. `ok`: the flag's index (so its two tokens can be
 *  marked consumed) and the parsed value. `invalid`: present, but its value is
 *  missing, looks like another flag, or is not one of `values` — the caller
 *  shows `message` and stops (no silent fallback to the default view). */
type EnumFlag<T extends string> =
  | { state: "absent" }
  | { state: "ok"; index: number; value: T }
  | InvalidFlag;

function readEnumFlag<T extends string>(
  rest: string[],
  flag: string,
  values: readonly T[],
  message: string,
): EnumFlag<T> {
  const index = rest.indexOf(flag);
  if (index < 0) return { state: "absent" };
  const raw = index + 1 < rest.length ? rest[index + 1] : undefined;
  const value =
    raw !== undefined && !raw.startsWith("-") ? values.find((v) => v === raw) : undefined;
  return value === undefined ? { state: "invalid", message } : { state: "ok", index, value };
}

async function handleImport(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const prune = rest.includes("--prune");
  const explicit = explicitPath(rest);
  ctx.ui.setStatus("harness", `Importing durable state${prune ? " (prune)" : ""}…`);
  try {
    let res: DurableImportResult;
    if (explicit) {
      // Single-file semantics; untagged items adopt the layer the path
      // represents (global file → global; project dir → that project). The
      // defaultScope used to be computed here and never threaded through —
      // every explicit-path import silently defaulted to global instead.
      res = await reconstructFromDurable(
        explicit,
        { prune, defaultScope: defaultScopeForPath(explicit) },
        makePersist(pi),
      ).then((r) => ({ ...r, path: explicit }));
      if (res.missingFile) {
        ctx.ui.notify(
          `No durable file at ${explicit}. Run /refine --commit or /harness export first.`,
          "warning",
        );
        return;
      }
    } else {
      // Layered: global always + the current project's file, merged in one
      // pass (project wins id collisions; --prune is union-scoped).
      res = await importDurableLayers(layerFilesFor(ctx.cwd), { prune }, makePersist(pi));
      if (res.missingFile) {
        ctx.ui.notify(
          `No durable files at ${DEFAULT_DURABLE_PATH} (or ${projectDurablePath(ctx.cwd)}). Run /refine --commit or /harness export first.`,
          "warning",
        );
        return;
      }
    }
    const bits = [`${res.created} created`, `${res.updated} updated`];
    if (prune) bits.push(`${res.pruned} pruned`);
    ctx.ui.notify(`Imported ${res.imported} item(s) (${bits.join(", ")}).`, "info");
  } catch (err) {
    ctx.ui.notify(`Harness import failed: ${(err as Error).message}`, "error");
  }
  ctx.ui.setStatus("harness", undefined);
}

async function handleExport(ctx: ExtensionCommandContext, rest: string[]): Promise<void> {
  ctx.ui.setStatus("harness", "Exporting durable state…");
  try {
    const explicit = explicitPath(rest);
    if (explicit) {
      // Full single-file snapshot (both scopes; project items tagged with a
      // `scope:` sub-line so the file round-trips from anywhere).
      const written = await exportDurable(explicit);
      const n = getState().items.filter((i) => i.active).length;
      ctx.ui.notify(`Exported ${n} active item(s) to ${written}`, "info");
    } else {
      // Layered: partition by each item's own scope.
      const written = await exportDurableLayers(defaultLayerPaths(), projectSlug(ctx.cwd));
      const n = getState().items.filter((i) => i.active).length;
      ctx.ui.notify(
        `Exported ${n} active item(s) to ${written.length} layer file(s): ${written.join(", ")}`,
        "info",
      );
    }
  } catch (err) {
    ctx.ui.notify(`Harness export failed: ${(err as Error).message}`, "error");
  }
  ctx.ui.setStatus("harness", undefined);
}

function toJsonl(rows: unknown[]): string {
  return rows.length > 0 ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
}

/** `/harness export-corpus [path]` — write the calibration corpora (contract
 *  §4) from THIS session branch's audit trail. Default dir:
 *  ./harness-corpus/<yyyy-mm-dd>/. Local file output only — contract invariant:
 *  nothing leaves the machine. */
async function handleExportCorpus(ctx: ExtensionCommandContext, rest: string[]): Promise<void> {
  const explicit = explicitPath(rest);
  const dir = explicit ?? join("harness-corpus", new Date().toISOString().slice(0, 10));
  ctx.ui.setStatus("harness", "Exporting calibration corpus…");
  try {
    // Config-aware citation classification: the outcome loop's bump is
    // configurable (default 0.03), so the classifier must not hardcode it.
    // The dedupe pool follows `crossModel.enabled` (issue #51) like the
    // planner itself: with the feature off a shared pair owned by two models
    // is no candidate, and must not become a calibration negative either.
    // The model groups ride along for the same reason (issue #51, part 2): the
    // members of a group are one dedupe pool, so they are compared here too.
    const { outcomeImportance, crossModel } = await loadConfig();
    const corpus = buildCorpus(ctx.sessionManager.getBranch() as Iterable<unknown>, {
      citeBump: outcomeImportance?.bump,
      crossModel: (crossModel ?? DEFAULT_CROSS_MODEL).enabled,
      ...(crossModel?.modelGroups ? { modelGroups: crossModel.modelGroups } : {}),
    });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "dedupe-pairs.jsonl"), toJsonl(corpus.pairs));
    await writeFile(join(dir, "lifecycle.jsonl"), toJsonl(corpus.lifecycle));
    ctx.ui.notify(
      `Calibration corpus → ${dir}: ${corpus.pairs.length} dedupe pair(s), ${corpus.lifecycle.length} lifecycle event(s). Local files only — nothing leaves the machine.`,
      "info",
    );
  } catch (err) {
    ctx.ui.notify(`/harness export-corpus failed: ${(err as Error).message}`, "error");
  }
  ctx.ui.setStatus("harness", undefined);
}

async function handlePrune(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const decay = positiveNumberFlagValue(rest, "--decay");
  if (decay === "invalid") {
    ctx.ui.notify("/harness prune: --decay expects a positive number of days.", "warning");
    return;
  }
  const decayAfterDays = decay;
  ctx.ui.setStatus("harness", "Pruning…");
  try {
    const options: { decayAfterDays?: number; decayStep?: number } = { decayStep: 0.1 };
    if (decayAfterDays !== undefined) options.decayAfterDays = decayAfterDays;
    const res = decayAndPrune(options, makePersist(pi));
    const bits = [`${res.pruned} pruned`];
    if (decayAfterDays !== undefined) bits.push(`${res.decayed} decayed (>${decayAfterDays}d)`);
    ctx.ui.notify(`Harness: ${bits.join(", ")}.`, "info");
  } catch (err) {
    ctx.ui.notify(`Harness prune failed: ${(err as Error).message}`, "error");
  }
  ctx.ui.setStatus("harness", undefined);
}

async function handleBump(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
  delta: number,
  label: string,
): Promise<void> {
  const args = positionals(rest);
  const id = args[0];
  if (!id) {
    ctx.ui.notify(
      `/harness ${label} requires an item id (see /harness status or harness_list).`,
      "warning",
    );
    return;
  }
  if (args.length > 1) {
    ctx.ui.notify(
      `/harness ${label}: unexpected argument(s): ${args.slice(1).join(" ")} — it takes exactly one item id.`,
      "warning",
    );
    return;
  }
  const item = bumpImportance(
    id,
    delta,
    makePersist(pi),
    // Record the human signal in the support counters (keep/drop).
    { support: label === "keep" ? "keep" : "drop" },
  );
  if (!item) {
    ctx.ui.notify(`No harness item with id ${id}.`, "warning");
    return;
  }
  ctx.ui.notify(
    `${label}: "${preview(item.content)}" → importance ${item.importance.toFixed(2)}`,
    "info",
  );
}

/** /harness move <id> <global|project> — flip an item's durable layer.
 *  Implemented as an audited update delta (no actor model: like keep/drop,
 *  this is cross-model user maintenance). "project" is stamped with the
 *  CURRENT session's slug so the item lands in this project's file. */
async function handleMove(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const args = positionals(rest);
  const id = args[0];
  const scope = args[1];
  if (!id || (scope !== "global" && scope !== "project")) {
    ctx.ui.notify(
      `/harness move requires: <id> <global|project> (ids via /harness status).`,
      "warning",
    );
    return;
  }
  if (args.length > 2) {
    ctx.ui.notify(
      `/harness move: unexpected argument(s): ${args.slice(2).join(" ")} — it takes <id> <global|project>.`,
      "warning",
    );
    return;
  }
  const delta: Delta =
    scope === "project"
      ? { op: "update", id, scope, project: projectSlug(ctx.cwd) }
      : { op: "update", id, scope };
  try {
    const [applied] = applyDeltas([delta], makePersist(pi));
    if (applied?.op === "update") {
      const target = scope === "project" ? `project "${applied.after.project ?? ""}"` : "global";
      ctx.ui.notify(
        `Moved ${id} → ${target}: "${preview(applied.after.content)}" (run /harness export to update the layer files).`,
        "info",
      );
    }
  } catch (err) {
    ctx.ui.notify(`/harness move failed: ${(err as Error).message}`, "error");
  }
}

// formatItemLines (the numbered item listing the split and adopt prompts
// render with) lives in src/list.ts, next to the other item renderers, so
// the propose-issue prompt (issues.ts) shares it too.

/** Compose the /harness split steering message: the agent classifies every
 *  active item global-vs-project and applies the classification as ONE
 *  harness_mutate batch of scope-only update deltas — visible in the
 *  transcript, audited, and /tree-rollback-able, exactly like push-mem. */
function buildSplitPrompt(items: HarnessItem[], slug: string, cwd: string): string {
  const lines = [
    `/harness split — classify ${items.length} Continual Harness item(s) into durable scopes`,
    "",
    `Current project: ${cwd} (slug "${slug}").`,
    "",
    "For EACH item below, decide its durable scope:",
    "- `project` — only useful when working in THIS project (deploy procedures, project architecture, local conventions, project-specific quirks).",
    "- `global` — useful in every project (model quirks, owner preferences, general engineering practices).",
    "",
    "Then apply the whole classification in ONE harness_mutate call: one update delta per item, changing ONLY the scope field, e.g.",
    '{ "op": "update", "id": "h_xxx", "scope": "project" }',
    `(the "project" slug is stamped server-side to "${slug}"; content/evidence/importance stay untouched). Give every item an explicit decision — skip nothing. If an item is project-specific only in part, choose "project" and leave generalizing it for a later /refine.`,
    "",
    "Items:",
    ...formatItemLines(items, "fixed"),
  ];
  return lines.join("\n");
}

async function handleSplit(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const items = getState().items.filter((i) => i.active);
  if (items.length === 0) {
    ctx.ui.notify("No active items to split (run /refine first).", "warning");
    return;
  }
  // deliverAs "followUp": queue behind any in-flight run (pi ≥ 1.2 busy window
  // starts at run start; a bare send would throw) rather than steering mid-task.
  pi.sendUserMessage(buildSplitPrompt(items, projectSlug(ctx.cwd), ctx.cwd), {
    deliverAs: "followUp",
  });
  ctx.ui.notify(
    `Steering agent to classify ${items.length} item(s) global vs project "${projectSlug(ctx.cwd)}".`,
    "info",
  );
}

/** Active items grouped by owning model key ("provider/id" → count). The
 *  adoption source pool — powers --from completion and the unknown-model
 *  diagnosis. Orphans (owner "") are excluded: they are adopted automatically
 *  on first contact, not via /harness adopt. */
function activeOwnerCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const i of getState().items) {
    if (i.active && i.ownerModel) counts.set(i.ownerModel, (counts.get(i.ownerModel) ?? 0) + 1);
  }
  return counts;
}

/** Upper bound on one adoption batch: harness_mutate's per-call delta cap
 *  (MAX_DELTAS in schemas.ts), derived rather than hand-synced, so the steered
 *  agent can land the WHOLE adoption in ONE audited, rollback-able batch —
 *  the property /tree rollback and the audit story rely on. */
export const ADOPT_BATCH_CAP = MAX_DELTAS;

/** Select a source model's active items for adoption: importance desc (ties
 *  keep store order — the same stable policy as injection selection), capped
 *  to ADOPT_BATCH_CAP. A huge source harness adopts its best items first; the
 *  notify/prompt surface the truncation so nothing is silently lost. */
export function selectAdoptSource(items: HarnessItem[]): HarnessItem[] {
  return items
    .filter((i) => i.active)
    .sort((a, b) => b.importance - a.importance)
    .slice(0, ADOPT_BATCH_CAP);
}

/** Compose the /harness adopt steering message (issue #21): the agent
 *  classifies each source item generalizes-vs-stays (unless --all) and applies
 *  the adoption as ONE harness_mutate batch of create deltas — copy, not move:
 *  the source model's harness stays untouched, and because ownerModel is not
 *  exposed to the model, the creates stamp to the ACTIVE model via the normal
 *  create-stamping path. Pure: (items, fromKey, opts) → string.
 *  `opts.group` (issue #51, part 2) is the adopter's model group: the prompt
 *  then says that the adopter's harness is the whole group. The exact-content
 *  pre-filter (handleAdopt) has already removed every verbatim copy a member
 *  holds, so the line asks for what a filter cannot see: a lesson the group
 *  already holds IN OTHER WORDS. Without that ask the group could still get
 *  a second, reworded copy of a sibling's lesson. */
export function buildAdoptPrompt(
  items: HarnessItem[],
  fromKey: string,
  opts: { all?: boolean; group?: { id: string; members: readonly string[] } } = {},
): string {
  const lines = [
    `/harness adopt${opts.all ? " --all" : ""} — ${items.length} item(s) up for adoption from ${fromKey}`,
    "",
  ];
  if (opts.all) {
    lines.push("`--all` skips the filter: adopt EVERY item below.", "");
  } else {
    lines.push(
      "For EACH item below, decide whether it transfers into YOUR harness:",
      "- `generalizes` — model-agnostic knowledge (engineering practices, user preferences, project facts): ADOPT it.",
      `- \`stays\` — specific to ${fromKey} (its quirks, formatting preferences, failure modes): SKIP it.`,
      "",
      "The filter decides WHETHER an item transfers — never rewrite its content (anti-collapse).",
      "",
    );
  }
  lines.push(
    "Apply the adoption in ONE harness_mutate call of create deltas ONLY (a create per adopted item), e.g.",
    `{ "op": "create", "kind": "memory", "content": "<source content, copied verbatim>", "evidence": "<source evidence> (adopted from ${fromKey})", "importance": <exact source importance> }`,
    "Rules:",
    "- This is COPY, not move — never update or delete the source items (they belong to " +
      fromKey +
      ").",
    "- Never set ownerModel — creates stamp to the active model automatically.",
    '- Copy content VERBATIM and carry over kind, importance (full precision, exactly as listed per item), and durable scope (a project item keeps { "scope": "project" }, stamped to THIS session\'s slug).',
    opts.group
      ? `- Your harness is the model group "${opts.group.id}" (${opts.group.members.join(", ")}): an item ANY of these models owns is already injected here. Verbatim copies were filtered out of the list below; still SKIP an item whose LESSON one of these models already holds in other words (harness_list shows this whole harness). The copies you create are stamped to the active model and inject under the whole group; other overlaps clean up later with \`/refine --proposer dedupe\`.`
      : "- Skip an item whose content you already own; overlaps clean up later with `/refine --proposer dedupe`.",
    opts.all
      ? opts.group
        ? "- Summarize at the end: adopted N item(s), skipped any your group already held."
        : "- Summarize at the end: adopted N item(s), skipped any you already owned."
      : "- Summarize at the end: adopted N, skipped M (stays) — with one short reason per skip.",
    "",
    "Items:",
    ...formatItemLines(items, "raw"),
  );
  return lines.join("\n");
}

/** `/harness adopt --from <provider/id> [--all]` (issue #21) — the reviewable
 *  path for carrying OWNED items across models (orphan adoption only covers
 *  unowned ones). Manual and explicit only: collect the source model's active
 *  items (importance-ordered, batch-capped), steer the agent to filter + copy
 *  them via harness_mutate creates stamped to the ACTIVE model. The command
 *  itself never mutates — the mutation it steers is audited and /tree-
 *  rollback-able, exactly like split and push-mem. */
async function handleAdopt(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const from = stringFlagValue(rest, "--from");
  if (from === "invalid") {
    ctx.ui.notify(
      "/harness adopt: --from expects a value (the source model, provider/id — values complete from the models in the store).",
      "warning",
    );
    return;
  }
  if (!from) {
    ctx.ui.notify(
      "/harness adopt requires --from <provider/id> (the source model; values complete from the models in the store).",
      "warning",
    );
    return;
  }
  const extra = positionals(rest, ["--from"]);
  if (extra.length > 0) {
    ctx.ui.notify(
      `/harness adopt: unexpected argument(s): ${extra.join(" ")} — it takes no positional arguments.`,
      "warning",
    );
    return;
  }
  // The adopter is the key creates will be stamped with: the RESOLVED binding
  // key (virtualBinding-aware), not the raw selection. Under "physical" a
  // router selection adopts as the routed model, so both the self-adopt guard
  // and the already-owned filter below must see the same key as
  // create-stamping (review #25). The cross-model switch rides along from
  // the same read: it decides whether the shared-source skip below applies.
  const { virtualBinding, crossModel } = await loadConfig();
  const active =
    resolveBindingKey(ctx.model, branchEntries(ctx), virtualBinding) ?? getActiveModelKey();
  if (from === active) {
    ctx.ui.notify(
      `${from} is already the active model's harness — adopt copies from ANOTHER model (see /harness status for the models in the store).`,
      "warning",
    );
    return;
  }
  // Model groups (issue #51, part 2): a source inside the adopter's GROUP
  // shares its harness. Every model-bound item of `from` is injected here
  // already, so a copy could only put the same lesson into the group twice.
  // Refused with the group named, like the self-adopt guard above. (The
  // loader keeps groups only while cross-model items are on; with the switch
  // off a sibling's items are NOT injected here and adopting is legitimate.)
  const groups = crossModel?.modelGroups;
  const adopterGroup = active === undefined ? undefined : groupOf(active, groups);
  if (
    active !== undefined &&
    adopterGroup !== undefined &&
    groupOf(from, groups) === adopterGroup
  ) {
    ctx.ui.notify(
      `${from} and the active model ${active} share model group "${adopterGroup}" — every model-bound item of ${from} is already injected here. Adopt from a model outside the group (see /harness status).`,
      "warning",
    );
    return;
  }
  const source = getState().items.filter((i) => i.active && i.ownerModel === from);
  if (source.length === 0) {
    const owners = activeOwnerCounts();
    ctx.ui.notify(
      owners.size === 0
        ? "No active items in the harness — nothing to adopt from."
        : `No active items owned by ${from}. Model(s) in the store: ${[...owners.entries()].map(([m, n]) => `${m} (${n})`).join(", ")}.`,
      "warning",
    );
    return;
  }
  // Shared source items are SKIPPED, never copied (issue #51): every model
  // is injected them already, so a copy would only add a model-bound
  // duplicate that no dedupe run can merge (a shared item and a model item
  // never pool). Like the two filters below, this runs before the cap.
  // ONLY while cross-model items are ON (review L2): with the switch off a
  // shared item is NOT injected for the adopter (every item reads as
  // model-bound), so the copy is the only way the adopter ever gets it.
  // Skipping it then would close the one path to that knowledge.
  const skipShared = (crossModel ?? DEFAULT_CROSS_MODEL).enabled;
  const unshared = source.filter((i) => !(skipShared && audienceOf(i) === "shared"));
  const alreadyShared = source.length - unshared.length;
  // Foreign-project items are SKIPPED, not re-stamped: adopting an item
  // scoped to project A from a session in project B would stamp the copy with
  // B's slug, silently moving A's project facts into B's durable layer. Adopt
  // them from a session in that project instead (review #25).
  const slug = projectSlug(ctx.cwd);
  const adoptable = unshared.filter((i) => i.scope !== "project" || i.project === slug);
  const foreign = unshared.length - adoptable.length;
  // Content the adopter's harness already holds (EXACT match, any active
  // state) is skipped BEFORE the cap — otherwise a >cap source re-selects the
  // same highest-ranked items forever and the prompt's "skip what you own"
  // never gets past them, stranding the rest of the source (review #25).
  // The harness is the adopter's GROUP when it is in one (issue #51, part 2):
  // a verbatim copy ANY member owns is already injected here, so a copy
  // through this member must be skipped exactly like the adopter's own.
  // Orphans (owner "") are in no group and match nothing here. A REWORDED
  // copy is not this filter's to catch: the prompt asks the agent to skip a
  // lesson the group already holds in other words, and whatever slips past
  // the agent merges at the next `/refine --proposer dedupe` (per group).
  const owned = new Set(
    getState()
      .items.filter((i) =>
        adopterGroup === undefined
          ? i.ownerModel === active
          : groupOf(i.ownerModel, groups) === adopterGroup,
      )
      .map((i) => i.content),
  );
  // The group as the prompt names it (id + members); undefined outside a
  // group. Both maps come from ONE normalizeModelGroups call, so a loader-
  // built block always has the entry; the lookup stays defensive anyway,
  // because ModelGroups is a public, hand-buildable shape.
  const groupInfo = adopterGroup === undefined ? undefined : groups?.groups.get(adopterGroup);
  const pool = adoptable.filter((i) => !owned.has(i.content));
  const ownedSkipped = adoptable.length - pool.length;
  const held =
    adopterGroup === undefined ? "already owned" : `already held by group "${adopterGroup}"`;
  if (pool.length === 0) {
    const reasons: string[] = [];
    if (ownedSkipped > 0) reasons.push(`${ownedSkipped} ${held} (identical content)`);
    if (foreign > 0) reasons.push(`${foreign} scoped to another project`);
    if (alreadyShared > 0)
      reasons.push(`${alreadyShared} already shared (injected under every model)`);
    ctx.ui.notify(
      `Nothing to adopt from ${from}: of ${source.length} active item(s), ${reasons.join(", ")}.`,
      "warning",
    );
    return;
  }
  const items = selectAdoptSource(pool);
  const bits: string[] = [];
  if (items.length < pool.length)
    bits.push(`capped to the ${items.length} highest-importance of ${pool.length}`);
  if (ownedSkipped > 0) bits.push(`${ownedSkipped} ${held}`);
  if (foreign > 0) bits.push(`${foreign} foreign-project skipped`);
  if (alreadyShared > 0) bits.push(`${alreadyShared} already shared skipped`);
  const suffix = bits.length > 0 ? ` (${bits.join("; ")})` : "";
  pi.sendUserMessage(
    buildAdoptPrompt(items, from, {
      all: rest.includes("--all"),
      ...(adopterGroup !== undefined && groupInfo
        ? { group: { id: adopterGroup, members: groupInfo.members } }
        : {}),
    }),
    { deliverAs: "followUp" },
  );
  ctx.ui.notify(
    `Steering agent to ${rest.includes("--all") ? "adopt" : "review for adoption"} ${items.length} item(s) from ${from}${suffix}.`,
    "info",
  );
}

// ---- /harness share (issue #51) -----------------------------------------------

/** Select the items `/harness share` classifies: every ACTIVE model-bound
 *  item, whatever owner or durable scope. Shared items are done and inactive
 *  ones inject nowhere, so neither is a candidate. Importance desc with ties
 *  keeping store order (the stable policy of injection selection and
 *  /harness adopt): the most valuable lessons lead. Pure. */
export function selectShareCandidates(items: HarnessItem[]): HarnessItem[] {
  return items
    .filter((i) => i.active && audienceOf(i) === "model")
    .sort((a, b) => b.importance - a.importance);
}

/** Compose the /harness share steering message (issue #51): the agent
 *  classifies each candidate `generalizes` vs `stays` and applies the
 *  classification as harness_mutate update deltas that change ONLY the
 *  audience — `--all` is the unfiltered direct-apply variant (handleShare).
 *  The audience decides WHERE an item injects, never what it says, so content
 *  is off limits (anti-collapse); and the copies /harness adopt left behind
 *  are resolved here, not shared several times over. Pure: (items, opts) →
 *  string.
 *  `opts.groups` (issue #51, part 2) is the resolved `crossModel.modelGroups`.
 *  Under groups a `model` item already injects under its owner's whole group,
 *  so the two sentences that define what `model` means say that instead, and
 *  one line lists the groups. Without groups every line is byte-identical to
 *  the pre-groups prompt. */
export function buildSharePrompt(
  items: HarnessItem[],
  opts: { groups?: ModelGroups | undefined } = {},
): string {
  const groups = opts.groups?.groups.size ? opts.groups : undefined;
  const listed = groups
    ? [...groups.groups].map(([id, g]) => `${id} = ${g.members.join(", ")}`).join("; ")
    : "";
  return [
    `/harness share — classify ${items.length} model-bound item(s) for cross-model injection`,
    "",
    groups
      ? `A \`model\` item injects under every model of its owner's group, or under that owner alone when it belongs to no group; a \`shared\` item injects under EVERY model. Model groups: ${listed}. Decide for EACH item below whether its lesson is model-agnostic.`
      : "A `model` item injects only under the model that owns it; a `shared` item injects under EVERY model. Decide for EACH item below whether its lesson is model-agnostic.",
    "",
    "For EACH item, choose ONE:",
    "- `generalizes` — holds for every model (toolchain, workflow, owner preferences, project facts): mark it shared with an update delta that changes ONLY the audience, e.g.",
    '{ "op": "update", "id": "h_xxx", "audience": "shared" }',
    groups
      ? "- `stays` — specific to its owner's group (its quirks, formatting habits, failure modes): no delta at all. It keeps injecting under that group."
      : "- `stays` — specific to its owner model (its quirks, formatting habits, failure modes): no delta at all.",
    "",
    "Duplicates: when several owners hold the same lesson, keep ONE copy as the shared item (the higher importance, or better support on a tie) and delete the others with the reason `superseded by h_xxx (shared)` (h_xxx = the kept item's id). Sharing every copy would inject one lesson several times over.",
    "",
    "Never rewrite an item's content (anti-collapse): this classifies, it does not edit.",
    "",
    `Apply the classification through harness_mutate: at most ${MAX_DELTAS} deltas per call (the tool's per-call cap), in as many calls as needed. Give every item an explicit decision — skip nothing.`,
    "",
    "End with a summary: shared N, kept M, deleted K.",
    "",
    "Items:",
    ...formatItemLines(items, "fixed"),
  ].join("\n");
}

/** `/harness share [--all]` (issue #51) — the reviewable path from per-model
 *  harnesses to shared knowledge. Without a flag it mutates nothing: it
 *  steers the agent to classify every active model-bound item (prompt above),
 *  and the harness_mutate calls it steers are audited and /tree-rollback-able
 *  like split and adopt. `--all` skips the filter and shares every candidate
 *  directly — as ONE batch, so ONE audited entry covers the whole switch
 *  (and `/tree` undoes it in one step). Candidates span every owner and every
 *  durable scope: a shared lesson is shared wherever it lives. */
async function handleShare(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const config = await loadConfig();
  // With cross-model items OFF a `shared` audience changes nothing (every
  // item reads as model-bound) and harness_mutate strips the field, so
  // neither mode could keep its promise — say so instead of reporting a
  // share that injects nowhere (the pre-0.26 isolation has no share).
  if (!(config.crossModel ?? DEFAULT_CROSS_MODEL).enabled) {
    ctx.ui.notify(`/harness share: ${CROSS_MODEL_DISABLED_MESSAGE}`, "warning");
    return;
  }
  const items = getState().items;
  if (items.length === 0) {
    ctx.ui.notify(
      "No harness items yet. Run /refine after a working session (or /harness import) — a lesson can only be marked shared once it is stored.",
      "warning",
    );
    return;
  }
  const candidates = selectShareCandidates(items);
  if (candidates.length === 0) {
    // Two different situations reach an empty candidate set (the
    // emptyListMessage lesson: never collapse them): everything active is
    // already shared, or nothing is active at all.
    const active = items.filter((i) => i.active).length;
    ctx.ui.notify(
      active === 0
        ? `No active items to share (${items.length} inactive) — reactivate one (harness_mutate update with active:true) or run /refine.`
        : `Nothing to share: ${active} active item(s) are already shared.`,
      "warning",
    );
    return;
  }
  if (rest.includes("--all")) {
    try {
      // No actor and no authoredBy: this is OWNER maintenance, like /harness
      // move — trust is untouched, and the store records the ops on the entry.
      applyDeltas(
        candidates.map((i): Delta => ({ op: "update", id: i.id, audience: "shared" })),
        makePersist(pi),
      );
    } catch (err) {
      // A bad delta, OR a snapshot the session cannot record, rolls the whole
      // batch back before applyDeltas rethrows — memory and version included,
      // not only the tree entry — so the share lands whole or not at all (the
      // contract /harness move relies on too).
      ctx.ui.notify(`/harness share failed: ${(err as Error).message}`, "error");
      return;
    }
    ctx.ui.notify(
      `Shared ${candidates.length} item(s) in one audited batch: every model now injects them. Run /harness export to update the layer files.`,
      "info",
    );
    return;
  }
  // deliverAs "followUp": queue behind any in-flight run (pi ≥ 1.2 busy
  // window starts at run start; a bare send would throw) — like split/adopt.
  // The prompt names the model groups when the config has any: under them a
  // `model` item already reaches its whole group, which changes what "stays"
  // means (issue #51, part 2).
  pi.sendUserMessage(buildSharePrompt(candidates, { groups: config.crossModel?.modelGroups }), {
    deliverAs: "followUp",
  });
  ctx.ui.notify(`Steering agent to classify ${candidates.length} item(s) shared vs model.`, "info");
}

/** Char cap for a push-mem memory title (pi-mem titles stay one line). */
const PUSH_MEM_TITLE_CHARS = 48;

/** Compose a steering message that asks the agent to persist the given active
 *  items to long-term memory via a memory tool (pi-mem's save_memory).
 *  Tool-agnostic: if no memory tool is present the agent says so; we never
 *  fabricate one. No dependency on pi-mem — soft-fail composition. */
function buildPushMemPrompt(items: HarnessItem[], scope: string): string {
  const lines = [
    `/harness push-mem — persist ${items.length} Continual Harness ${scope} to long-term memory`,
    "",
    "For EACH item below, call your memory tool (pi-mem exposes `save_memory`) once, mapping it as shown. This copies harness state into the semantic memory store so it is searchable across sessions.",
    "",
    "If you do NOT have a memory tool, do not fabricate one: tell the user to install pi-mem (`pi install npm:pi-mem`) and stop.",
    "",
  ];
  items.forEach((i, n) => {
    const title = `${i.id} ${i.content.slice(0, PUSH_MEM_TITLE_CHARS)}`;
    const text = `${i.content} (evidence: ${i.evidence})`;
    lines.push(
      `${n + 1}. [${i.id}] ${i.content}`,
      `   evidence: ${i.evidence}`,
      `   → save_memory({ title: ${JSON.stringify(title)}, text: ${JSON.stringify(text)}, concepts: ["${i.kind}", "continual-harness"] })`,
      "",
    );
  });
  return lines.join("\n");
}

async function handlePushMem(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const all = rest.includes("--all");
  // No silent fallbacks (the handleList rule): an invalid --kind/--model value
  // warns and aborts instead of quietly pushing a different scope than asked.
  const kind = enumFlagValue(rest, "--kind", KIND_ORDER);
  if (kind === "invalid") {
    ctx.ui.notify(`/harness push-mem: --kind expects one of ${KIND_ORDER.join("|")}.`, "warning");
    return;
  }
  // --model scopes the push to one owner model (default: every model). "active"
  // resolves to the model driving this command, so you don't have to name it.
  const model = stringFlagValue(rest, "--model");
  if (model === "invalid") {
    ctx.ui.notify(
      '/harness push-mem: --model expects a value (provider/id or "active").',
      "warning",
    );
    return;
  }
  const modelFilter =
    model === undefined ? undefined : model === "active" ? (modelKey(ctx.model) ?? "") : model;
  // Default: memory kind (the clean 1:1 mapping). --all or --kind override.
  const items = getState().items.filter(
    (i) =>
      i.active &&
      (all || (kind ? i.kind === kind : i.kind === "memory")) &&
      (modelFilter === undefined || i.ownerModel === modelFilter),
  );
  if (items.length === 0) {
    ctx.ui.notify(
      "No active items to push (default: memory kind; use --all, --kind <kind>, or --model <provider/id|active>).",
      "warning",
    );
    return;
  }
  const scope = all ? "item(s)" : `${kind ?? "memory"} item(s)`;
  const modelNote = modelFilter !== undefined ? ` [model ${modelFilter || "(orphan)"}]` : "";
  const msg = buildPushMemPrompt(items, scope);
  pi.sendUserMessage(msg, { deliverAs: "followUp" });
  ctx.ui.notify(
    `Steering agent to persist ${items.length} ${scope}${modelNote} to pi-mem.`,
    "info",
  );
}

/** `/harness propose-issue [id]` (0.25.0) — steer the agent to turn a
 *  cross-package finding into a GitHub issue draft on the right repository.
 *  The command itself never files anything and mutates nothing: it sends the
 *  ask-first prompt (src/issues.ts), and the steered agent shows a draft and
 *  waits for the user. With an id the user chose the item, cross-package or
 *  not; without one the candidate heuristic picks (every active item that
 *  references a path or package outside the cwd). Distinct empty states —
 *  the emptyListMessage lesson: an empty store, an all-inactive store, and
 *  "nothing looks cross-package" need different next steps. */
async function handleProposeIssue(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  // The grammar gate (ARG_SPECS) already bounded `rest` to at most one id.
  const id = rest[0];
  const items = getState().items;
  const refs = (item: HarnessItem): string[] =>
    crossPackageRefs(item, ctx.cwd, { home: homedir() });
  // KNOWN TARGETS for the prompt (harness.json). The block is optional on the
  // type because direct/legacy callers build a HarnessConfig by hand.
  const { issueProposer } = await loadConfig();
  const repos = issueProposer?.repos ?? {};
  if (id !== undefined) {
    // Case-tolerant like /harness check: ids are lowercase, hands are not.
    const item = items.find((i) => i.id === id || i.id === id.toLowerCase());
    if (!item) {
      ctx.ui.notify(`No harness item with id ${id} (ids via /harness list).`, "warning");
      return;
    }
    if (!item.active) {
      ctx.ui.notify(
        `[${item.id}] is inactive — reactivate it first (harness_mutate { "op": "update", "id": "${item.id}", "active": true }) or run /harness propose-issue without an id.`,
        "warning",
      );
      return;
    }
    pi.sendUserMessage(buildIssuePrompt([item], { cwd: ctx.cwd, repos, explicit: true }), {
      deliverAs: "followUp",
    });
    ctx.ui.notify(
      `Steering agent to draft a GitHub issue from [${item.id}] — nothing is filed without your confirmation.`,
      "info",
    );
    return;
  }
  if (items.length === 0) {
    ctx.ui.notify(
      "No harness items yet. Run /refine after a working session (or /harness import) — a lesson about another package can only be proposed once it is stored.",
      "info",
    );
    return;
  }
  const candidates = crossPackageCandidates(getState(), ctx.cwd, { home: homedir() });
  if (candidates.length === 0) {
    const active = items.filter((i) => i.active).length;
    ctx.ui.notify(
      active === 0
        ? `No active items (${items.length} inactive) — nothing to propose from. Reactivate one (harness_mutate update with active:true) or run /refine.`
        : `None of the ${active} active item(s) reference a path or package outside ${ctx.cwd}. To steer from one anyway: /harness propose-issue <id> (ids via /harness list).`,
      "info",
    );
    return;
  }
  pi.sendUserMessage(buildIssuePrompt(candidates, { cwd: ctx.cwd, repos }), {
    deliverAs: "followUp",
  });
  // The matched references ride along so the user can sanity-check the
  // heuristic before the agent asks them to confirm a target.
  const listed = candidates.map((i) => `[${i.id}] (${refs(i).join(", ")})`).join(", ");
  ctx.ui.notify(
    `Steering agent to draft GitHub issue(s) from ${candidates.length} cross-package candidate(s): ${listed}. Nothing is filed without your confirmation.`,
    "info",
  );
}

/** `/harness lessons` — print the exact evidence-gated digest the next /refine
 *  steers with (harnessing-level recursion, Harness² arXiv 2610.14224).
 *  Read-only; distinct empty state when nothing supportable exists yet. */
function handleLessons(ctx: ExtensionCommandContext): void {
  const digest = buildLessonsDigest(
    getState(),
    ctx.sessionManager.getBranch() as Iterable<unknown>,
  );
  if (!digest) {
    ctx.ui.notify(
      "No lessons yet — items need citations (outcome loop) or /harness keep|drop feedback, or past refine runs, before anything is evidence-gated.",
      "info",
    );
    return;
  }
  ctx.ui.notify(digest, "info");
}

/** `/harness profiles` — every model profile, the one in effect for the
 *  active model, and what it removes right now. Read-only: the write forms
 *  are `put <key> <json>` and `delete <key>` (handleProfileWrite). */
async function handleProfiles(ctx: ExtensionCommandContext): Promise<void> {
  try {
    ctx.ui.notify(await renderProfilesReport(), "info");
  } catch (err) {
    ctx.ui.notify(`/harness profiles: ${(err as Error).message}`, "error");
  }
}

const PROFILE_WRITE_USAGE =
  "Usage: /harness profiles put <key> <json>, /harness profiles delete <key>; /harness profiles lists.";

/** The tool params of a write form, read from the raw argument text (the
 *  token split would cut a JSON with spaces). The tool's validator does the
 *  rest: key, fields, lengths. */
function profileWriteParams(
  verb: "put" | "delete",
  args: string,
): { params: Record<string, unknown> } | { error: string } {
  const m = /^profiles\s+(?:put|delete)\s+(\S+)\s*([\s\S]*)$/i.exec(args.trim());
  if (!m) return { error: `put and delete take a key. ${PROFILE_WRITE_USAGE}` };
  const [, key = "", tail = ""] = m;
  if (verb === "delete") {
    return tail === ""
      ? { params: { action: "delete", key } }
      : { error: `delete takes a key only. ${PROFILE_WRITE_USAGE}` };
  }
  if (tail === "") return { error: `put takes a profile as JSON. ${PROFILE_WRITE_USAGE}` };
  try {
    return { params: { action: "put", key, profile: JSON.parse(tail) } };
  } catch (err) {
    return { error: `the profile is not JSON: ${(err as Error).message}` };
  }
}

/** `/harness profiles put <key> <json>` and `/harness profiles delete <key>`:
 *  the human form of the tool's write path (plan section 12, rule 2). A model
 *  without the tool, or one whose profile hides it, cannot write a profile;
 *  the owner can. The call goes through `executeModelProfile`, so the
 *  validator, the write, the source stamp ("tool") and the answer are the
 *  tool's. */
async function handleProfileWrite(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  verb: "put" | "delete",
  args: string,
): Promise<void> {
  const parsed = profileWriteParams(verb, args);
  if ("error" in parsed) {
    ctx.ui.notify(`/harness profiles: ${parsed.error}`, "error");
    return;
  }
  const result = await executeModelProfile(parsed.params, pi);
  // The tool's answer without its name: the human typed a command.
  const body = result.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n")
    .replace(/^model_profile: /, "");
  if (result.details?.result.error !== undefined) {
    ctx.ui.notify(`/harness profiles: ${body}`, "error");
    return;
  }
  ctx.ui.notify(body, "info");
}

/** Footer status key of the viewer. Its own, so another subcommand clearing
 *  the "harness" status does not wipe the URL of a running viewer. */
const VIEWER_STATUS_KEY = "harness-viewer";

/** `/harness serve [stop] [--port <n>] [--host <h>] [--no-open] [--durable]
 *  [--include-inactive] [--no-evidence]` (0.30.0) — the store viewer: a
 *  loopback-only HTTP server inside this session (src/serve.ts). Thin glue:
 *  flag parsing, the one-server-per-session rule, and the notify lines.
 *
 *  Invalid flags and values warn instead of silently falling back (the rule
 *  every subcommand follows). `--host` is validated but cannot widen
 *  anything: the viewer binds 127.0.0.1, period. pi gives extensions no
 *  hook that opens a browser, so the URL is only printed; `--no-open` is
 *  accepted so the documented command line stays stable.
 *
 *  A second `/harness serve` while one runs REUSES the running server and
 *  repeats its URL — the flags of the second call are ignored and the message
 *  says so. Reuse never leaves a half-closed socket or a tab pointing at a
 *  dead port behind; `/harness serve stop` comes first to change flags.
 *  That reuse also covers a second call that arrives while a first one is
 *  still awaiting its config: the check is repeated right before the start
 *  (issue #72). */
function notifyAlreadyRunning(ctx: ExtensionCommandContext, server: ViewerServer): void {
  ctx.ui.notify(
    `Store viewer already running at ${server.url} (started with: ${server.flags.join(" ") || "no flags"}). The flags of this call were ignored — run /harness serve stop first to change them.`,
    "warning",
  );
}

async function handleServe(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  rest: string[],
): Promise<void> {
  const positional = positionals(rest, ["--port", "--host"])[0];
  if (positional !== undefined && positional !== "stop") {
    ctx.ui.notify(
      `/harness serve: unexpected argument: ${positional} — the only positional is \`stop\`.`,
      "warning",
    );
    return;
  }
  const port = portFlagValue(rest, "--port");
  if (port === "invalid") {
    ctx.ui.notify(
      "/harness serve: --port expects a port number, 0-65535 (0 lets the OS pick).",
      "warning",
    );
    return;
  }
  const hostFlag = stringFlagValue(rest, "--host");
  if (hostFlag === "invalid") {
    ctx.ui.notify(
      `/harness serve: --host expects an address (${VIEWER_BIND_HOST} is the only one it binds).`,
      "warning",
    );
    return;
  }
  if (hostFlag !== undefined && hostFlag !== VIEWER_BIND_HOST) {
    ctx.ui.notify(
      `/harness serve: refusing to bind to "${hostFlag}" — the viewer binds the loopback address ${VIEWER_BIND_HOST} only, and no flag widens that.`,
      "warning",
    );
    return;
  }
  if (positional === "stop") {
    const stopped = await stopViewerServer();
    ctx.ui.setStatus(VIEWER_STATUS_KEY, undefined);
    ctx.ui.notify(
      stopped ? "Store viewer stopped." : "/harness serve stop: no viewer is running.",
      stopped ? "info" : "warning",
    );
    return;
  }
  // Issue #72: the check here and the start further down are up to two awaits
  // apart (`loadConfig`, `loadDurableLayers`). Two calls that both pass THIS
  // check before either reaches the start would both start a server; the
  // second then retires the first, whose URL was already printed. The check
  // is therefore repeated right before the start, below.
  const running = getViewerServer();
  if (running) {
    notifyAlreadyRunning(ctx, running);
    return;
  }
  ctx.ui.setStatus(VIEWER_STATUS_KEY, "Starting store viewer…");
  try {
    const config = await loadConfig();
    // Durable layers are read ONCE, here: the viewer shows what the files
    // hold at start. /harness export in any session changes them; restart
    // the viewer to see that.
    const durable = rest.includes("--durable")
      ? await loadDurableLayers(defaultLayerPaths())
      : undefined;
    // Second look (issue #72): another `/harness serve` may have finished while
    // this call was awaiting above. Its server is up and its URL was printed;
    // starting another one would retire it and leave that URL dead. Report the
    // running one instead and drop this call's flags, exactly like the early
    // check above does.
    const meanwhile = getViewerServer();
    if (meanwhile) {
      ctx.ui.setStatus(VIEWER_STATUS_KEY, undefined);
      notifyAlreadyRunning(ctx, meanwhile);
      return;
    }
    const server = await startViewerServer({
      persist: makePersist(pi),
      slug: projectSlug(ctx.cwd),
      ...(port !== undefined ? { port } : {}),
      includeInactive: rest.includes("--include-inactive"),
      includeEvidence: !rest.includes("--no-evidence"),
      ...(durable ? { durable } : {}),
      crossModelEnabled: (config.crossModel ?? DEFAULT_CROSS_MODEL).enabled,
      flags: rest,
      onError: (message) => ctx.ui.notify(message, "error"),
    });
    ctx.ui.setStatus(VIEWER_STATUS_KEY, `viewer ${server.url} (/harness serve stop)`);
    const lines = [
      `Store viewer: ${server.url} — open it in a browser (pi gives extensions no hook that opens one). Writes go through this session's store: audited, and /tree undoes them.`,
    ];
    if (server.flags.length > 0) lines.push(`Flags: ${server.flags.join(" ")}.`);
    if (durable && durable.layers.length > 0) {
      lines.push(
        `Durable layers (read-only rows, read at start): ${durable.layers.length} file(s).`,
      );
    }
    ctx.ui.notify(lines.join("\n"), "info");
    if (server.readErrors.length > 0) {
      ctx.ui.notify(
        `Store viewer: ${server.readErrors.length} durable layer file(s) could not be read and are not shown: ${server.readErrors.map((e) => `${e.path} (${e.error})`).join("; ")}.`,
        "warning",
      );
    }
  } catch (err) {
    ctx.ui.setStatus(VIEWER_STATUS_KEY, undefined);
    ctx.ui.notify(`/harness serve failed: ${(err as Error).message}`, "error");
  }
}

async function handleStatus(ctx: ExtensionCommandContext): Promise<void> {
  // Thin glue (issue #20): config + durable-layer stat() I/O here; every
  // derived band lives in the pure buildStatusReport (src/status.ts).
  const config = await loadConfig();
  // Key the per-model bands by the CONFIGURED binding policy (review #27):
  // under "physical" with a virtual selection, items are owned by the routed
  // physical model — modelKey(ctx.model) would look up the router id and
  // report zero for the active owner's events.
  const key = resolveBindingKey(ctx.model, branchEntries(ctx), config.virtualBinding);
  async function layerState(path: string): Promise<string> {
    try {
      const st = await stat(path);
      return `${path} (modified ${st.mtime.toISOString()})`;
    } catch {
      return `none at ${path}`;
    }
  }
  const durable =
    ` Durable: global ${await layerState(DEFAULT_DURABLE_PATH)};` +
    ` project ${await layerState(projectDurablePath(ctx.cwd))}.`;
  const injection = getInjectionStats();
  const report = buildStatusReport(
    getState(),
    ctx.sessionManager.getBranch() as Iterable<unknown>,
    {
      config,
      ...(key ? { modelKey: key } : {}),
      ...(injection ? { injection } : {}),
    },
  );
  const hint = nextHint(report.hints);
  ctx.ui.setStatus("harness", undefined);
  ctx.ui.notify(renderStatusReport(report, { durable, ...(hint ? { hint } : {}) }), "info");
}
