// /harness serve (0.30.0) — the store viewer's PURE half: the view model the
// page renders, topic and date derivation, the query language behind
// `GET /api/items` (filters, sort, group by), the shape validation behind
// `POST /api/action`, and the HTML/JSON escaping rules. No I/O lives here:
// src/serve.ts owns the loopback HTTP server and the store writes,
// src/viewer-page.ts the page itself.
//
// Design notes (docs/plan-store-viewer.md, sections 5 and 6):
//  - Topics are DERIVED, never stored: an item's project slug when it is
//    project-scoped, else the keyword rule with the most token hits. A stored
//    `topic` field would cost schema and prompt tokens for a read view.
//  - Dates are labelled by how they are known. The live store holds exact
//    timestamps; a durable layer does not, so a durable-only row shows the
//    creation time decoded from its id prefix (or the layer file's mtime) and
//    is never passed off as `updatedAt`.

import { audienceOf } from "./audience.js";
import { preview } from "./list.js";
import { MAX_CONTENT_CHARS } from "./schemas.js";
import { tokenize } from "./similarity.js";
import { AUDIENCE_VALUES, KEEP_DROP_BUMP, KIND_ORDER } from "./types.js";
import type {
  AppliedDelta,
  Audience,
  ComponentKind,
  Delta,
  HarnessItem,
  Provenance,
  SupportInfo,
} from "./types.js";
import { clamp, type ParsedItem, type ScopeInfo } from "./store.js";

/** Char cap of the evidence preview a row carries (the full text only on
 *  request — `includeEvidence`, off with `--no-evidence`). */
const EVIDENCE_PREVIEW_CHARS = 240;

/** Ids are short (`h_<base36 ms>_<rand>`); anything longer is not one of ours. */
const MAX_ID_CHARS = 200;

/** `provider/id` keys carry no whitespace and exactly one slash. */
const MODEL_KEY_RE = /^[^\s/]+\/[^\s/]+$/;

/** Why the viewer deletes an item (the delete delta's reason). */
export const VIEWER_DELETE_REASON = "deleted by the owner from the /harness serve viewer";

/** Hard cap of one request body (POST /api/action). Everything the page sends
 *  is far smaller; the cap bounds what a stray local process can push. */
export const MAX_ACTION_BODY_BYTES = 64 * 1024;

/** The Content-Security-Policy of the viewer page, sent as a header AND as a
 *  `<meta>`: nothing loads from anywhere, the one inline script and inline
 *  styles are allowed, and the page may talk to this origin only (the fetch
 *  to `/api/items` and `/api/action`). No `unsafe-eval`: the script never
 *  evaluates text. `frame-ancestors 'none'` keeps a foreign page from framing
 *  the viewer (its write buttons must not be clickable through an overlay). */
export const VIEWER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The same policy for the `<meta>`: `frame-ancestors` is header-only (a
 *  browser ignores it in a meta and logs a warning), so the meta leaves it out. */
export const VIEWER_CSP_META = VIEWER_CSP.replace("; frame-ancestors 'none'", "");

// ---- view model ---------------------------------------------------------------

export type ItemSource = "live" | "durable";
export type DateBasis = "exact" | "approx";
/** Where a row's date came from: the live `updatedAt`, the id prefix, or the
 *  durable layer file's mtime. */
export type DateSource = "updatedAt" | "id-prefix" | "file-mtime";
export type TopicSource = "project" | "keyword" | "default";

/** One row of the viewer, on the wire (`GET /api/items`, and `item` of a
 *  successful action). Item text is exactly the store's; the page renders it
 *  through `textContent` only. */
export interface ViewerItem {
  /** The store id. Empty for an id-less bullet of a durable layer (a
   *  hand-written line): such a row is read-only and cannot be addressed. */
  id: string;
  kind: ComponentKind;
  content: string;
  /** Flattened, capped preview of the evidence. Empty when evidence is off. */
  evidencePreview: string;
  /** Full evidence. Absent with `--no-evidence`. */
  evidence?: string;
  evidenceTruncated: boolean;
  importance: number;
  active: boolean;
  ownerModel: string;
  audience: Audience;
  scope: "global" | "project";
  project?: string;
  /** Trust class of the current content. "owner" covers an absent field:
   *  owner-authored and legacy items are the trusted ones (types.ts). */
  provenance: Provenance;
  check?: string;
  support?: SupportInfo;
  topic: string;
  topicSource: TopicSource;
  createdAt?: number;
  /** Absent on durable-only rows: the layer file has no update time. */
  updatedAt?: number;
  /** The date the row is sorted and shown by. */
  dateValue: number;
  dateBasis: DateBasis;
  dateSource: DateSource;
  source: ItemSource;
  /** True for durable-only rows: the page offers no write action for them. */
  readOnly: boolean;
  /** Durable-only rows: the layer label ("global" or the project slug). */
  layer?: string;
}

/** What a durable layer contributes to the view: parsed items with their
 *  scope resolved against the layer default (see `resolveDurableScope`). */
export interface DurableLayer {
  /** "global", or the project slug the layer file is named after. */
  label: string;
  /** mtime of the layer file (ms): the date fallback for items whose id
   *  carries no timestamp. */
  mtimeMs: number;
  items: DurableParsedItem[];
}

export type DurableParsedItem = ParsedItem & ScopeInfo;

export interface ViewerSourceOptions {
  /** Inactive items too (default: active items only). */
  includeInactive?: boolean;
  /** Full evidence text in the payload (default true). */
  includeEvidence?: boolean;
}

function evidenceFields(
  evidence: string,
  include: boolean,
): Pick<ViewerItem, "evidencePreview" | "evidenceTruncated" | "evidence"> {
  if (!include) return { evidencePreview: "", evidenceTruncated: false };
  const flat = preview(evidence, EVIDENCE_PREVIEW_CHARS);
  return {
    evidencePreview: flat,
    // preview() appends "…" past the cap, so a longer string means truncated.
    evidenceTruncated: flat.length > EVIDENCE_PREVIEW_CHARS,
    evidence,
  };
}

function checkField(check: string | undefined): Pick<ViewerItem, "check"> {
  return check ? { check } : {};
}

function supportField(support: SupportInfo | undefined): Pick<ViewerItem, "support"> {
  return support !== undefined ? { support } : {};
}

/** The trust class as the page reads it: only an explicit "agent" is untrusted. */
function provenanceOf(p: Provenance | undefined): Provenance {
  return p === "agent" ? "agent" : "owner";
}

/** The viewer row of a LIVE store item: exact timestamps, writable. */
export function liveViewerItem(item: HarnessItem, opts: ViewerSourceOptions = {}): ViewerItem {
  const topic = deriveTopic(item);
  return {
    id: item.id,
    kind: item.kind,
    content: item.content,
    ...evidenceFields(item.evidence, opts.includeEvidence !== false),
    importance: item.importance,
    active: item.active,
    ownerModel: item.ownerModel,
    audience: audienceOf(item),
    scope: item.scope === "project" ? "project" : "global",
    ...(item.project !== undefined ? { project: item.project } : {}),
    provenance: provenanceOf(item.provenance),
    ...checkField(item.check),
    ...supportField(item.support),
    topic: topic.topic,
    topicSource: topic.source,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    dateValue: item.updatedAt,
    dateBasis: "exact",
    dateSource: "updatedAt",
    source: "live",
    readOnly: false,
  };
}

/** The viewer row of a durable-only item: no update time exists in a layer
 *  file, so the row carries an APPROXIMATE creation date and is read-only. */
function durableViewerItem(
  p: DurableParsedItem,
  layer: DurableLayer,
  opts: ViewerSourceOptions,
): ViewerItem {
  const fromId = p.id ? extractIdTimestamp(p.id) : undefined;
  // Both date sources are bounds-checked: a layer file's mtime is a real
  // clock value, but a crafted one must not reach `new Date(ms)` either.
  const createdAt =
    fromId ?? (layer.mtimeMs > 0 && layer.mtimeMs <= MAX_DATE_MS ? layer.mtimeMs : 0);
  return {
    id: p.id ?? "",
    kind: p.kind,
    content: p.content,
    ...evidenceFields(p.evidence, opts.includeEvidence !== false),
    // The durable layer file is hand-editable: its importance gets the live
    // store's [0,1] clamp instead of trust (review of #67).
    importance: clamp(p.importance),
    // Durable layers hold active items only.
    active: true,
    ownerModel: p.ownerModel ?? "",
    audience: p.audience ?? "model",
    scope: p.scope,
    ...(p.project !== undefined ? { project: p.project } : {}),
    provenance: provenanceOf(p.provenance),
    ...checkField(p.check),
    ...supportField(p.support),
    ...topicFields({ scope: p.scope, project: p.project, content: p.content }),
    createdAt,
    dateValue: createdAt,
    dateBasis: "approx",
    dateSource: fromId === undefined ? "file-mtime" : "id-prefix",
    source: "durable",
    readOnly: true,
    layer: layer.label,
  };
}

/** Every row the viewer shows: the live store (writable), then each durable
 *  layer's items that are NOT live (read-only, approximate dates). A live
 *  item always wins over its durable copy, and the first layer over a later
 *  one — the same precedence a layered import applies. */
export function buildViewerItems(
  live: readonly HarnessItem[],
  layers: readonly DurableLayer[] = [],
  opts: ViewerSourceOptions = {},
): ViewerItem[] {
  const liveIds = new Set(live.map((i) => i.id));
  const includeInactive = opts.includeInactive === true;
  const out: ViewerItem[] = [];
  for (const item of live) {
    if (item.active || includeInactive) out.push(liveViewerItem(item, opts));
  }
  const seen = new Set<string>();
  for (const layer of layers) {
    for (const p of layer.items) {
      if (p.id) {
        if (liveIds.has(p.id) || seen.has(p.id)) continue;
        seen.add(p.id);
      }
      out.push(durableViewerItem(p, layer, opts));
    }
  }
  return out;
}

// ---- dates --------------------------------------------------------------------

/** The largest time a JS `Date` can hold (±8,640,000,000,000,000 ms, about
 *  ±273,790 years). A base36 id that decodes beyond this is not a timestamp
 *  but a crafted value; `new Date(ms).toISOString()` would throw on it. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Decode the creation time a store id carries: `h_<base36 ms>_<rand>`.
 *  Undefined for anything else (a foreign or id-less bullet), and for a value
 *  outside the `Date` range (review of #67: a crafted durable id must not
 *  reach `new Date(ms)`, which throws `RangeError`). */
export function extractIdTimestamp(id: string): number | undefined {
  const m = /^h_([0-9a-z]+)_/.exec(id);
  if (!m) return undefined;
  const ms = Number.parseInt(m[1]!, 36);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_DATE_MS ? ms : undefined;
}

/** Resolve a parsed item's scope against the layer default it was read from
 *  (the global file → global, a project file → that slug): an explicit
 *  `scope: project` without any slug degrades to global, the invariant the
 *  import path keeps (a slugless project item fits no layer file). */
export function resolveDurableScope(p: ParsedItem, def: ScopeInfo): DurableParsedItem {
  if (p.scope === "project") {
    const project = p.project ?? def.project;
    return project ? { ...p, scope: "project", project } : { ...p, scope: "global" };
  }
  if (p.scope === "global") return { ...p, scope: "global" };
  return { ...p, ...def };
}

// ---- topics -------------------------------------------------------------------

interface TopicRule {
  readonly topic: string;
  readonly keywords: readonly string[];
}

/** A keyword matches a token exactly, or as its prefix when it is four
 *  characters or longer ("test" also takes "tests", "commit" takes
 *  "committing"). Shorter keywords are exact so a two-letter stem cannot
 *  grab unrelated words. */
const KEYWORD_PREFIX_MIN = 4;

/** Ordered keyword rules. A rule scores one point per DISTINCT token of the
 *  content that matches one of its keywords; the highest score names the
 *  topic and a tie goes to the earlier rule. The order runs from the most
 *  specific vocabulary to the most generic, so a note about PowerShell that
 *  mentions a test run lands in `shell-windows`, not in `testing-ui`.
 *
 *  Deliberately absent: the harness's own vocabulary that would swallow
 *  half the store ("item", "store", "session", "snapshot", "component",
 *  "context", "version", "path"). */
const TOPIC_RULES: readonly TopicRule[] = [
  {
    topic: "shell-windows",
    keywords: [
      "powershell",
      "pwsh",
      "cmdlet",
      "cmd",
      "windows",
      "window",
      "crlf",
      "pty",
      "terminal",
      "console",
      "encod",
      "newline",
      "backtick",
      "wildcard",
      "escap",
      "quote",
      "quoti",
      "stdin",
      "stdout",
      "delimiter",
      "ps1",
    ],
  },
  {
    topic: "git-ci",
    keywords: [
      "git",
      "github",
      "commit",
      "branch",
      "merge",
      "push",
      "pull",
      "rebase",
      "tag",
      "tags",
      "tagged",
      "tagging",
      "release",
      "ci",
      "workflow",
      "pipeline",
      "deploy",
      "publish",
      "semver",
      "oidc",
      "diff",
      "patch",
      "stash",
      "worktree",
      "repo",
      "pr",
      "prs",
      "cherrypick",
    ],
  },
  {
    topic: "testing-ui",
    keywords: [
      "test",
      "vitest",
      "jest",
      "coverage",
      "mock",
      "assert",
      "fixture",
      "svelte",
      "css",
      "dom",
      "html",
      "browser",
      "playwright",
      "widget",
      "tui",
      "ui",
      "regression",
    ],
  },
  {
    topic: "types-schema",
    keywords: [
      "typescript",
      "tsconfig",
      "typebox",
      "zod",
      "schema",
      "interface",
      "generic",
      "enum",
      "infer",
      "declaration",
      "ts",
      "type",
      "typing",
      "overload",
    ],
  },
  {
    topic: "models-prompts",
    keywords: [
      "model",
      "prompt",
      "llm",
      "llms",
      "gpt",
      "claude",
      "gemini",
      "glm",
      "kimi",
      "deepseek",
      "mistral",
      "qwen",
      "api",
      "apis",
      "token",
      "provider",
      "temperature",
      "completion",
      "inference",
      "embedding",
      "reasoning",
      "thinking",
    ],
  },
  {
    topic: "workflow-docs",
    keywords: [
      "readme",
      "changelog",
      "markdown",
      "docs",
      "doc",
      "document",
      "manual",
      "guide",
      "checklist",
      "brief",
      "delegat",
      "review",
      "plan",
      "issue",
      "skill",
    ],
  },
];

/** The bucket of last resort. */
export const DEFAULT_TOPIC = "other";

function tokenMatches(token: string, keywords: readonly string[]): boolean {
  for (const kw of keywords) {
    if (token === kw) return true;
    if (kw.length >= KEYWORD_PREFIX_MIN && token.startsWith(kw)) return true;
  }
  return false;
}

function ruleScore(tokens: ReadonlySet<string>, rule: TopicRule): number {
  let score = 0;
  for (const token of tokens) {
    if (tokenMatches(token, rule.keywords)) score += 1;
  }
  return score;
}

type TopicInput = Pick<HarnessItem, "content"> & {
  scope?: "global" | "project" | undefined;
  project?: string | undefined;
};

/** The derived topic of one item and how it was found: the project slug for a
 *  project-scoped item, else the best keyword rule, else `other`. Pure. */
export function deriveTopic(item: TopicInput): { topic: string; source: TopicSource } {
  if (item.scope === "project" && item.project) {
    return { topic: item.project, source: "project" };
  }
  const tokens = new Set(tokenize(item.content));
  let best: TopicRule | undefined;
  let bestScore = 0;
  for (const rule of TOPIC_RULES) {
    const score = ruleScore(tokens, rule);
    if (score > bestScore) {
      best = rule;
      bestScore = score;
    }
  }
  return best
    ? { topic: best.topic, source: "keyword" }
    : { topic: DEFAULT_TOPIC, source: "default" };
}

function topicFields(item: TopicInput): Pick<ViewerItem, "topic" | "topicSource"> {
  const t = deriveTopic(item);
  return { topic: t.topic, topicSource: t.source };
}

// ---- query: filter, sort, group ------------------------------------------------

export type ViewerSort =
  | "date-desc"
  | "date-asc"
  | "importance-desc"
  | "importance-asc"
  | "kind"
  | "id";

export type ViewerGroup = "none" | "topic" | "kind" | "scope" | "model" | "audience" | "date-day";

export const VIEWER_SORTS: readonly ViewerSort[] = [
  "date-desc",
  "date-asc",
  "importance-desc",
  "importance-asc",
  "kind",
  "id",
];

export const VIEWER_GROUPS: readonly ViewerGroup[] = [
  "none",
  "topic",
  "kind",
  "scope",
  "model",
  "audience",
  "date-day",
];

export interface ViewerQuery {
  /** Case-insensitive substring over id, content, evidence, owner, project,
   *  check and topic. */
  q?: string;
  kind?: ComponentKind;
  scope?: "global" | "project";
  project?: string;
  audience?: Audience;
  /** Exact `ownerModel`. An empty string selects the orphans. */
  owner?: string;
  provenance?: Provenance;
  active?: boolean;
  source?: ItemSource;
  topic?: string;
  sort: ViewerSort;
  group: ViewerGroup;
}

/** A query the API refuses (unknown or malformed parameter). `status` is the
 *  HTTP status the server answers with. */
export class ViewerQueryError extends Error {
  readonly status = 400;
}

/** The value of an enum parameter: `fallback` when the parameter is absent,
 *  an error when it is present but outside `values` (an empty value included). */
function oneOf<T extends string>(
  params: URLSearchParams,
  key: string,
  values: readonly T[],
  fallback: T,
): T {
  const raw = params.get(key);
  if (raw === null) return fallback; // absent: a present key always has a string value
  const value = values.find((v) => v === raw);
  if (value === undefined) {
    throw new ViewerQueryError(`${key} expects one of: ${values.join(", ")} (got "${raw}")`);
  }
  return value;
}

const QUERY_KEYS: readonly string[] = [
  "q",
  "kind",
  "scope",
  "project",
  "audience",
  "owner",
  "provenance",
  "active",
  "source",
  "topic",
  "sort",
  "group",
];

/** Parse the query string of `GET /api/items`. Strict: an unknown parameter
 *  or a value outside its enum is an error, never a silent fallback to the
 *  default view (the same rule every `/harness` flag follows). */
export function parseViewerQuery(params: URLSearchParams): ViewerQuery {
  for (const key of params.keys()) {
    if (!QUERY_KEYS.includes(key)) throw new ViewerQueryError(`unknown query parameter: ${key}`);
  }
  const query: ViewerQuery = {
    sort: oneOf(params, "sort", VIEWER_SORTS, "date-desc"),
    group: oneOf(params, "group", VIEWER_GROUPS, "none"),
  };
  const q = params.get("q");
  if (q !== null) query.q = q;
  if (params.has("kind")) query.kind = oneOf(params, "kind", KIND_ORDER, "prompt");
  if (params.has("scope")) query.scope = oneOf(params, "scope", ["global", "project"], "global");
  const project = params.get("project");
  if (project !== null) query.project = project;
  if (params.has("audience")) {
    query.audience = oneOf(params, "audience", AUDIENCE_VALUES, "model");
  }
  // `owner=` (present, empty) selects the orphans; absent means every owner.
  const owner = params.get("owner");
  if (owner !== null) query.owner = owner;
  if (params.has("provenance")) {
    query.provenance = oneOf(params, "provenance", ["agent", "owner"], "agent");
  }
  if (params.has("active")) {
    query.active = oneOf(params, "active", ["true", "false"], "true") === "true";
  }
  if (params.has("source")) {
    query.source = oneOf(params, "source", ["live", "durable"], "live");
  }
  const topic = params.get("topic");
  if (topic !== null) query.topic = topic;
  return query;
}

function matchesSearch(item: ViewerItem, q: string): boolean {
  const hay = [
    item.id,
    item.content,
    item.evidence ?? "",
    item.ownerModel,
    item.project ?? "",
    item.check ?? "",
    item.topic,
  ]
    .join("\n")
    .toLowerCase();
  return hay.includes(q);
}

/** Apply every filter of a query. Pure; the order of `items` is kept. */
export function selectViewerItems(items: readonly ViewerItem[], query: ViewerQuery): ViewerItem[] {
  const q = query.q?.trim().toLowerCase() ?? "";
  return items.filter(
    (i) =>
      (query.kind === undefined || i.kind === query.kind) &&
      (query.scope === undefined || i.scope === query.scope) &&
      (query.project === undefined || i.project === query.project) &&
      (query.audience === undefined || i.audience === query.audience) &&
      (query.owner === undefined || i.ownerModel === query.owner) &&
      (query.provenance === undefined || i.provenance === query.provenance) &&
      (query.active === undefined || i.active === query.active) &&
      (query.source === undefined || i.source === query.source) &&
      (query.topic === undefined || i.topic === query.topic) &&
      (q === "" || matchesSearch(i, q)),
  );
}

type Comparator = (a: ViewerItem, b: ViewerItem) => number;

const byImportance: Comparator = (a, b) => b.importance - a.importance;

/** Each sort order, with importance descending as the tie-break (the ranking
 *  policy every read surface of the harness shares). `id` is the total order. */
const SORTERS: Record<ViewerSort, Comparator> = {
  "date-desc": (a, b) => b.dateValue - a.dateValue || byImportance(a, b),
  "date-asc": (a, b) => a.dateValue - b.dateValue || byImportance(a, b),
  "importance-desc": byImportance,
  "importance-asc": (a, b) => a.importance - b.importance,
  kind: (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || byImportance(a, b),
  id: (a, b) => a.id.localeCompare(b.id),
};

/** A sorted copy (stable; ties keep the input order). */
export function sortViewerItems(
  items: readonly ViewerItem[],
  sort: ViewerSort = "date-desc",
): ViewerItem[] {
  return [...items].sort(SORTERS[sort]);
}

/** One group of a grouped listing: its key, its size and its sorted rows. */
export interface ViewerGroupData {
  key: string;
  count: number;
  items: ViewerItem[];
}

const GROUP_KEYS: Record<Exclude<ViewerGroup, "none">, (i: ViewerItem) => string> = {
  topic: (i) => i.topic,
  kind: (i) => i.kind,
  scope: (i) => (i.scope === "project" ? `project ${i.project ?? "?"}` : "global"),
  model: (i) => i.ownerModel || "(orphan)",
  audience: (i) => i.audience,
  // UTC day, so the key sorts lexically.
  "date-day": (i) => new Date(i.dateValue).toISOString().slice(0, 10),
};

/** Group SORTED items by a key, keeping each group's rows in their sort order.
 *  Day groups run newest first; every other grouping runs largest group first,
 *  ties by key. `none` yields a single unnamed group. */
export function groupViewerItems(
  items: readonly ViewerItem[],
  group: ViewerGroup = "none",
): ViewerGroupData[] {
  if (group === "none") return [{ key: "", count: items.length, items: [...items] }];
  const keyOf = GROUP_KEYS[group];
  const byKey = new Map<string, ViewerItem[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = byKey.get(key);
    if (list) list.push(item);
    else byKey.set(key, [item]);
  }
  const groups = [...byKey].map(([key, list]) => ({ key, count: list.length, items: list }));
  return groups.sort(
    group === "date-day"
      ? (a, b) => b.key.localeCompare(a.key)
      : (a, b) => b.count - a.count || a.key.localeCompare(b.key),
  );
}

/** The store totals the page's chips show, over the WHOLE candidate set (they
 *  describe the store, not the filtered view): key–count pairs, non-zero
 *  entries only. */
export interface ViewerCounts {
  total: number;
  /** In the canonical kind order. */
  kind: Array<[string, number]>;
  /** Shared first, then model. */
  audience: Array<[string, number]>;
  /** Largest first, ties by name. */
  topic: Array<[string, number]>;
}

function orderedCounts(
  counts: ReadonlyMap<string, number>,
  order: readonly string[],
): Array<[string, number]> {
  const pairs: Array<[string, number]> = [];
  for (const key of order) {
    const n = counts.get(key);
    if (n !== undefined) pairs.push([key, n]);
  }
  return pairs;
}

export function summarizeViewerItems(items: readonly ViewerItem[]): ViewerCounts {
  const kind = new Map<string, number>();
  const audience = new Map<string, number>();
  const topic = new Map<string, number>();
  for (const i of items) {
    kind.set(i.kind, (kind.get(i.kind) ?? 0) + 1);
    audience.set(i.audience, (audience.get(i.audience) ?? 0) + 1);
    topic.set(i.topic, (topic.get(i.topic) ?? 0) + 1);
  }
  return {
    total: items.length,
    kind: orderedCounts(kind, KIND_ORDER),
    audience: orderedCounts(audience, AUDIENCE_VALUES),
    topic: [...topic].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  };
}

/** The distinct owner keys of a listing (for the page's owner filter and the
 *  move dialog), in first-appearance order, orphans excluded. */
export function listOwners(items: readonly ViewerItem[]): string[] {
  const owners = new Set<string>();
  for (const i of items) {
    if (i.ownerModel) owners.add(i.ownerModel);
  }
  return [...owners];
}

// ---- actions ------------------------------------------------------------------

export type ViewerAction =
  | { action: "keep" | "drop"; id: string }
  | { action: "edit"; id: string; content: string }
  | { action: "move"; id: string; audience: Audience; model?: string }
  | { action: "delete"; id: string };

export const VIEWER_ACTIONS = ["keep", "drop", "edit", "move", "delete"] as const;
type ViewerActionName = (typeof VIEWER_ACTIONS)[number];

/** The fields each action accepts besides `action` and `id`. */
const ACTION_FIELDS: Record<ViewerActionName, readonly string[]> = {
  keep: [],
  drop: [],
  edit: ["content"],
  move: ["audience", "model"],
  delete: [],
};

/** A request body the API refuses. `status` is the HTTP status (always 400). */
export class ViewerActionError extends Error {
  readonly status = 400;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readString(body: Record<string, unknown>, field: string): string {
  const v = body[field];
  if (typeof v !== "string") throw new ViewerActionError(`${field} must be a string`);
  return v;
}

/** Validate the JSON body of `POST /api/action`: a known action, no field it
 *  does not name, a usable id, and sound per-action values. Throws
 *  `ViewerActionError` on the first violation. The trimmed `content` of an
 *  edit is what gets stored. */
export function parseViewerAction(body: unknown): ViewerAction {
  if (!isRecord(body)) throw new ViewerActionError("body must be a JSON object");
  const name = body.action;
  if (typeof name !== "string" || !(VIEWER_ACTIONS as readonly string[]).includes(name)) {
    throw new ViewerActionError(`action must be one of: ${VIEWER_ACTIONS.join(", ")}`);
  }
  const allowed = ["action", "id", ...ACTION_FIELDS[name as ViewerActionName]];
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new ViewerActionError(`unknown field(s) for ${name}: ${unknown.join(", ")}`);
  }
  const id = readString(body, "id").trim();
  if (id === "" || id.length > MAX_ID_CHARS) {
    throw new ViewerActionError("id must be a non-empty item id");
  }
  switch (name) {
    case "keep":
    case "drop":
    case "delete":
      return { action: name, id };
    case "edit": {
      const content = readString(body, "content").trim();
      if (content === "" || content.length > MAX_CONTENT_CHARS) {
        throw new ViewerActionError(`content must be 1 to ${MAX_CONTENT_CHARS} characters`);
      }
      return { action: "edit", id, content };
    }
    default: {
      const audience = body.audience;
      if (audience !== "shared" && audience !== "model") {
        throw new ViewerActionError("audience must be shared or model");
      }
      const action: Extract<ViewerAction, { action: "move" }> = { action: "move", id, audience };
      if (body.model !== undefined) {
        const model = readString(body, "model").trim();
        if (model.length > MAX_ID_CHARS || !MODEL_KEY_RE.test(model)) {
          throw new ViewerActionError("model must be a provider/id key");
        }
        action.model = model;
      }
      return action;
    }
  }
}

/** The delta an action applies, built from the item's CURRENT state.
 *
 *  `keep`/`drop` reproduce `/harness keep|drop` (`bumpImportance`): the
 *  importance moves by ±0.1 (clamped to [0,1] by the store) and the human
 *  signal lands in the support counters (`keeps` / `drops`). Going through a
 *  delta instead of `bumpImportance` is what makes the write AUDITED: one
 *  `applyDeltas` batch is one `harness-state` entry with its `MutationAudit`.
 *  `move` is the audience switch of `/harness share --all` plus an optional
 *  owner reassignment; `delete` only ever reaches an agent-authored item (the
 *  server enforces that before calling). */
export function viewerDelta(action: ViewerAction, item: HarnessItem): Delta {
  switch (action.action) {
    case "keep":
    case "drop": {
      const support: SupportInfo = { ...(item.support ?? {}) };
      if (action.action === "keep") support.keeps = (support.keeps ?? 0) + 1;
      else support.drops = (support.drops ?? 0) + 1;
      return {
        op: "update",
        id: item.id,
        importance: item.importance + (action.action === "keep" ? KEEP_DROP_BUMP : -KEEP_DROP_BUMP),
        support,
      };
    }
    case "edit":
      return { op: "update", id: item.id, content: action.content };
    case "move":
      return {
        op: "update",
        id: item.id,
        audience: action.audience,
        ...(action.model !== undefined ? { ownerModel: action.model } : {}),
      };
    case "delete":
      return { op: "delete", id: item.id, reason: VIEWER_DELETE_REASON };
  }
}

// ---- escaping -----------------------------------------------------------------

/** Escape text for an HTML text node or a double-quoted attribute. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Make a JSON text safe to inline into HTML or return as a body that must
 *  never be read as markup: `<`, `>` and `&` become code-point escapes, and
 *  the two line separators JSON allows raw (U+2028, U+2029) are escaped so
 *  the text is also valid JavaScript. A JSON parser decodes all of it back. */
export function escapeJson(json: string): string {
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** `JSON.stringify`, escaped for inline or transport use (see `escapeJson`).
 *  `undefined` (not JSON-representable) yields an empty string. */
export function toJsonSafe(value: unknown): string {
  const json = JSON.stringify(value);
  return json === undefined ? "" : escapeJson(json);
}

/** An applied delta as the action response reports it: ids instead of whole
 *  store items, so no path hands the page more than its rows already hold
 *  (`--no-evidence` withholds the evidence text). */
export type AppliedView =
  | { op: "create"; id: string }
  | { op: "update"; id: string; before: ViewerItem; after: ViewerItem }
  | { op: "delete"; id: string; reason: string };

export function appliedForViewer(applied: AppliedDelta, opts: ViewerSourceOptions): AppliedView {
  switch (applied.op) {
    case "create":
      return { op: "create", id: applied.item.id };
    case "update":
      return {
        op: "update",
        id: applied.after.id,
        before: liveViewerItem(applied.before, opts),
        after: liveViewerItem(applied.after, opts),
      };
    case "delete":
      return { op: "delete", id: applied.id, reason: applied.reason };
  }
}
