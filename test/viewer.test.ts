// /harness serve (0.30.0) — the viewer's pure half (src/viewer.ts): view
// model, topic and date derivation, the query language (filter / sort /
// group), the action-shape validation and delta building, and the escaping
// rules. The page is test/viewer-page.test.ts, the HTTP server test/serve.test.ts.

import { describe, expect, it } from "vitest";
import type { Delta, HarnessItem } from "../src/types.js";
import { getState, parseDurable, reconstruct } from "../src/store.js";
import {
  appliedForViewer,
  buildViewerItems,
  DEFAULT_TOPIC,
  deriveTopic,
  escapeHtml,
  escapeJson,
  extractIdTimestamp,
  groupViewerItems,
  listOwners,
  liveViewerItem,
  parseViewerAction,
  parseViewerQuery,
  resolveDurableScope,
  selectViewerItems,
  sortViewerItems,
  summarizeViewerItems,
  toJsonSafe,
  VIEWER_DELETE_REASON,
  ViewerActionError,
  ViewerQueryError,
  viewerDelta,
  type DurableLayer,
  type ViewerAction,
  type ViewerGroup,
  type ViewerItem,
  type ViewerQuery,
  type ViewerSort,
} from "../src/viewer.js";

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const MS_DAY = 86_400_000;

function item(
  over: Partial<HarnessItem> & Pick<HarnessItem, "id" | "kind" | "content">,
): HarnessItem {
  return {
    evidence: "evidence text",
    importance: 0.5,
    active: true,
    ownerModel: "test/main",
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

const id = (ms: number) => `h_${ms.toString(36)}_abc12`;

/** A durable layer of one file, read the way a layered import reads it. */
function layer(
  text: string,
  opts: { label?: string; mtimeMs?: number; project?: string } = {},
): DurableLayer {
  const def = opts.project
    ? { scope: "project" as const, project: opts.project }
    : { scope: "global" as const };
  return {
    label: opts.label ?? "global",
    mtimeMs: opts.mtimeMs ?? NOW,
    items: parseDurable(text).map((p) => resolveDurableScope(p, def)),
  };
}

/** Assert that `fn` throws the viewer's own refusal (an Error with status 400). */
function expectRefusal(fn: () => unknown, instance: typeof ViewerQueryError): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(instance);
  expect((caught as Error).message).not.toBe("");
  expect((caught as { status: number }).status).toBe(400);
}

describe("extractIdTimestamp", () => {
  it("decodes the base36 milliseconds of a store id", () => {
    expect(extractIdTimestamp(id(NOW))).toBe(NOW);
    expect(extractIdTimestamp(id(1))).toBe(1);
  });

  it("is undefined for anything that is not an h_<base36>_<rand> id", () => {
    expect(extractIdTimestamp("abc")).toBeUndefined();
    expect(extractIdTimestamp("h_zz")).toBeUndefined();
    expect(extractIdTimestamp("h_0_x")).toBeUndefined();
    expect(extractIdTimestamp("h_zzzzzzzzzzzzzz_x")).toBeUndefined(); // beyond the safe range
    expect(extractIdTimestamp("")).toBeUndefined();
  });

  // Review of #67, finding 1: a safe integer can still lie beyond what a JS
  // Date holds. Such an id reached `new Date(ms)` and threw RangeError, which
  // 500ed `/api/items?group=date-day` and broke the page's dayOf().
  it("is undefined for a safe integer beyond the Date range (no RangeError downstream)", () => {
    const MAX_DATE_MS = 8_640_000_000_000_000;
    const beyond = (MAX_DATE_MS + 1).toString(36);
    expect(extractIdTimestamp(`h_${beyond}_x`)).toBeUndefined();
    // The boundary itself is still a date.
    expect(extractIdTimestamp(`h_${MAX_DATE_MS.toString(36)}_x`)).toBe(MAX_DATE_MS);
    // And the consumer never sees an invalid Date: a durable row built from
    // such an id carries the layer mtime (0 here) instead.
    const crafted = `h_${beyond}_abc12`;
    const rows = buildViewerItems(
      [],
      [
        layer(
          ["## Memory facts", "", `- **[${crafted}]** (importance 0.4) c`, "  - evidence: e"].join(
            "\n",
          ),
          { mtimeMs: 0 },
        ),
      ],
    );
    expect(rows[0]!.dateValue).toBe(0);
    expect(() => new Date(rows[0]!.dateValue).toISOString()).not.toThrow();
  });
});

describe("deriveTopic", () => {
  it("names the project slug of a project-scoped item, whatever its words", () => {
    expect(deriveTopic({ scope: "project", project: "app", content: "git commit" })).toEqual({
      topic: "app",
      source: "project",
    });
  });

  it("ignores a project scope without a slug and falls back to the keywords", () => {
    expect(deriveTopic({ scope: "project", content: "rebase the branch" })).toEqual({
      topic: "git-ci",
      source: "keyword",
    });
  });

  it("picks the rule with the most token hits, not the first rule that matches", () => {
    // One shell-windows hit (quoting) against two models-prompts hits.
    expect(deriveTopic({ content: "Quoting aside, the model's prompt is long" }).topic).toBe(
      "models-prompts",
    );
  });

  it("breaks a tie towards the earlier rule", () => {
    expect(deriveTopic({ content: "run the tests before you commit" })).toEqual({
      topic: "git-ci",
      source: "keyword",
    });
  });

  it("counts a token once however many keywords it matches", () => {
    // "typescript" matches the keywords "typescript" and "type": still one hit.
    expect(deriveTopic({ content: "TypeScript" })).toEqual({
      topic: "types-schema",
      source: "keyword",
    });
  });

  it("matches a keyword of four or more characters as a prefix", () => {
    expect(deriveTopic({ content: "committing branches" }).topic).toBe("git-ci");
    expect(deriveTopic({ content: "the schema declares generics" }).topic).toBe("types-schema");
  });

  it("keeps short keywords exact", () => {
    expect(deriveTopic({ content: "the ui widget" }).topic).toBe("testing-ui");
    expect(deriveTopic({ content: "uix gito prs" }).topic).toBe("git-ci"); // "prs" is exact
    expect(deriveTopic({ content: "uix gito" }).topic).toBe(DEFAULT_TOPIC);
  });

  it("falls back to other, with the default source", () => {
    expect(deriveTopic({ content: "a plain note about nothing in particular" })).toEqual({
      topic: DEFAULT_TOPIC,
      source: "default",
    });
    expect(DEFAULT_TOPIC).toBe("other");
  });
});

describe("the view model", () => {
  const base = item({ id: id(NOW - 1000), kind: "memory", content: "note" });

  it("maps a live item field by field, with exact dates and write access", () => {
    const v = liveViewerItem({
      ...base,
      audience: "shared",
      check: "npm test",
      support: { keeps: 2, lastCitedAt: NOW },
      provenance: "agent",
      importance: 0.7,
    });
    expect(v).toEqual({
      id: base.id,
      kind: "memory",
      content: "note",
      evidencePreview: "evidence text",
      evidence: "evidence text",
      evidenceTruncated: false,
      importance: 0.7,
      active: true,
      ownerModel: "test/main",
      audience: "shared",
      scope: "global",
      provenance: "agent",
      check: "npm test",
      support: { keeps: 2, lastCitedAt: NOW },
      topic: "other",
      topicSource: "default",
      createdAt: NOW,
      updatedAt: NOW,
      dateValue: NOW,
      dateBasis: "exact",
      dateSource: "updatedAt",
      source: "live",
      readOnly: false,
    });
  });

  it("reads an absent audience as model and an absent provenance as owner", () => {
    const v = liveViewerItem(base);
    expect(v.audience).toBe("model");
    expect(v.provenance).toBe("owner");
    expect(v).not.toHaveProperty("check");
    expect(v).not.toHaveProperty("support");
    expect(v).not.toHaveProperty("project");
  });

  it("keeps the project slug of a project item and labels the topic with it", () => {
    const v = liveViewerItem({ ...base, scope: "project", project: "app" });
    expect(v.scope).toBe("project");
    expect(v.project).toBe("app");
    expect(v.topic).toBe("app");
  });

  it("caps the evidence preview at 240 characters and flags the cut", () => {
    const long = `${"word ".repeat(60)}end`;
    const v = liveViewerItem({ ...base, evidence: `  ${long}  ` });
    expect(v.evidencePreview.length).toBe(241);
    expect(v.evidencePreview.endsWith("…")).toBe(true);
    expect(v.evidenceTruncated).toBe(true);
    expect(v.evidence).toBe(`  ${long}  `);
    // Exactly at the cap is not a cut.
    const edge = liveViewerItem({ ...base, evidence: "x".repeat(240) });
    expect(edge.evidenceTruncated).toBe(false);
    expect(edge.evidencePreview).toHaveLength(240);
  });

  it("withholds the evidence with --no-evidence, preview included", () => {
    const v = liveViewerItem({ ...base, evidence: "secret quote" }, { includeEvidence: false });
    expect(v.evidencePreview).toBe("");
    expect(v.evidenceTruncated).toBe(false);
    expect(v).not.toHaveProperty("evidence");
    expect(v.content).toBe("note");
  });

  it("buildViewerItems hides inactive items unless asked", () => {
    const live = [base, item({ ...base, id: "h_off_1", content: "off", active: false })];
    expect(buildViewerItems(live).map((i) => i.id)).toEqual([base.id]);
    expect(buildViewerItems(live, [], { includeInactive: true }).map((i) => i.id)).toEqual([
      base.id,
      "h_off_1",
    ]);
  });

  it("adds durable-only rows as read-only with approximate id-prefix dates", () => {
    const durableOnly = id(NOW - MS_DAY);
    const layers = [
      layer(
        [
          "## Memory facts",
          "",
          `- **[${base.id}]** (importance 0.90) the durable copy of a live item`,
          "  - evidence: durable evidence",
          "",
          `- **[${durableOnly}]** (importance 0.40) only in the layer file`,
          "  - evidence: e",
          "  - audience: shared",
          "  - model: other/model",
          "  - provenance: agent",
          "  - check: echo ok",
          "  - support: keeps=2",
          "",
        ].join("\n"),
        { mtimeMs: NOW },
      ),
    ];
    const rows = buildViewerItems([base], layers);
    expect(rows.map((r) => r.id)).toEqual([base.id, durableOnly]);
    const live = rows[0]!;
    expect(live.source).toBe("live");
    expect(live.readOnly).toBe(false); // the live copy wins over its durable copy
    const d = rows[1]!;
    expect(d).toMatchObject({
      source: "durable",
      readOnly: true,
      layer: "global",
      active: true,
      importance: 0.4,
      audience: "shared",
      ownerModel: "other/model",
      provenance: "agent",
      check: "echo ok",
      support: { keeps: 2 },
      createdAt: NOW - MS_DAY,
      dateValue: NOW - MS_DAY,
      dateBasis: "approx",
      dateSource: "id-prefix",
    });
    expect(d).not.toHaveProperty("updatedAt"); // never a fabricated update time
  });

  // Review of #67, finding 6: a durable layer file is hand-editable. An
  // importance outside [0,1] reached the page as `style="width:999999900%"`
  // and skewed every importance sort. The live store clamps; the viewer now
  // applies the same clamp to what it reads from disk.
  it("clamps an out-of-range importance from a layer file to [0,1]", () => {
    const over = `h_${(NOW - 2 * MS_DAY).toString(36)}_over1`;
    // A negative is not parsed as an importance at all (the bullet regex reads
    // `[\d.]+`), so it arrives as the default 0.5, never as a negative score.
    const negative = `h_${(NOW - 3 * MS_DAY).toString(36)}_neg`;
    const rows = buildViewerItems(
      [],
      [
        layer(
          [
            "## Memory facts",
            "",
            `- **[${over}]** (importance 9999999) far too high`,
            "  - evidence: e",
            "",
            `- **[${negative}]** (importance -5) negative`,
            "  - evidence: e",
          ].join("\n"),
          { mtimeMs: NOW },
        ),
      ],
    );
    expect(rows[0]!.importance).toBe(1);
    expect(rows[1]!.importance).toBe(0.5);
  });

  it("falls back to the layer file's mtime when an id carries no timestamp", () => {
    const layers = [
      layer("## Memory facts\n\n- **[legacy-id]** (importance 0.50) old\n  - evidence: e\n", {
        mtimeMs: NOW - 5000,
      }),
    ];
    const [v] = buildViewerItems([], layers);
    expect(v).toMatchObject({
      id: "legacy-id",
      createdAt: NOW - 5000,
      dateValue: NOW - 5000,
      dateBasis: "approx",
      dateSource: "file-mtime",
    });
  });

  it("shows an id-less durable bullet with an empty id (it cannot be addressed)", () => {
    const [v] = buildViewerItems([], [layer("## Memory facts\n\n- a hand-written line\n")]);
    expect(v).toMatchObject({ id: "", content: "a hand-written line", readOnly: true });
    expect(v?.evidence).toBe("");
  });

  it("shows a durable item once when two layers name it (the first layer wins)", () => {
    const dup = id(NOW - 2000);
    const text = (content: string) =>
      `## Memory facts\n\n- **[${dup}]** (importance 0.50) ${content}\n  - evidence: e\n`;
    const rows = buildViewerItems(
      [],
      [
        layer(text("from global"), { label: "global" }),
        layer(text("from app"), { label: "app", project: "app" }),
      ],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.layer).toBe("global");
    expect(rows[0]!.content).toBe("from global");
  });
});

describe("resolveDurableScope", () => {
  const bullet = (sub: string) =>
    parseDurable(
      `## Memory facts\n\n- **[h_x_y]** (importance 0.50) c\n  - evidence: e\n${sub}`,
    )[0]!;

  it("takes the layer default for an untagged item", () => {
    expect(resolveDurableScope(bullet(""), { scope: "project", project: "app" })).toMatchObject({
      scope: "project",
      project: "app",
    });
    expect(resolveDurableScope(bullet(""), { scope: "global" })).toMatchObject({ scope: "global" });
  });

  it("keeps an explicit scope, filling the slug from the layer", () => {
    const tagged = bullet("  - scope: project\n");
    expect(resolveDurableScope(tagged, { scope: "project", project: "app" })).toMatchObject({
      scope: "project",
      project: "app",
    });
    // A project tag without any resolvable slug degrades to global.
    expect(resolveDurableScope(tagged, { scope: "global" })).toMatchObject({ scope: "global" });
    expect(
      resolveDurableScope(bullet("  - scope: global\n"), { scope: "project", project: "app" }),
    ).toMatchObject({ scope: "global" });
    expect(
      resolveDurableScope(bullet("  - scope: project (explicit)\n"), { scope: "global" }),
    ).toEqual(expect.objectContaining({ scope: "project", project: "explicit" }));
  });
});

describe("parseViewerQuery", () => {
  const parse = (s: string) => parseViewerQuery(new URLSearchParams(s));

  it("defaults to newest first in one ungrouped list", () => {
    expect(parse("")).toEqual({ sort: "date-desc", group: "none" });
  });

  it("reads every parameter", () => {
    expect(
      parse(
        "q=Keep&kind=memory&scope=project&project=app&audience=shared&owner=test%2Fmain&provenance=agent&active=false&source=durable&topic=git-ci&sort=id&group=date-day",
      ),
    ).toEqual({
      sort: "id",
      group: "date-day",
      q: "Keep",
      kind: "memory",
      scope: "project",
      project: "app",
      audience: "shared",
      owner: "test/main",
      provenance: "agent",
      active: false,
      source: "durable",
      topic: "git-ci",
    });
    expect(parse("owner=")).toMatchObject({ owner: "" }); // the orphans
    expect(parse("active=true")).toMatchObject({ active: true });
    expect(parse("topic=")).toMatchObject({ topic: "" });
    expect(parse("project=")).toMatchObject({ project: "" });
  });

  it("refuses an unknown parameter and a value outside its enum", () => {
    expect(() => parse("bogus=1")).toThrow(/unknown query parameter: bogus/);
    for (const bad of [
      "sort=nope",
      "group=",
      "group=day",
      "kind=note",
      "scope=all",
      "audience=both",
      "provenance=legacy",
      "active=yes",
      "source=file",
    ]) {
      expectRefusal(() => parse(bad), ViewerQueryError);
    }
    expect(() => parse("sort=nope")).toThrow(/sort expects one of/);
    expect(() => parse("kind=note")).toThrow(/kind expects one of/);
  });
});

describe("selectViewerItems", () => {
  const rows = buildViewerItems(
    [
      item({
        id: "h_a1_x",
        kind: "memory",
        content: "alpha note about git",
        updatedAt: NOW,
        importance: 0.9,
      }),
      item({
        id: "h_b2_x",
        kind: "prompt",
        content: "beta",
        evidence: "quoted failure",
        ownerModel: "other/model",
        audience: "shared",
        provenance: "agent",
        check: "npm run build",
        active: false,
        scope: "project",
        project: "app",
        updatedAt: NOW - 10,
      }),
      item({ id: "h_c3_x", kind: "memory", content: "gamma", ownerModel: "", updatedAt: NOW - 20 }),
    ],
    [],
    { includeInactive: true },
  );

  const ids = (query: Partial<ViewerQuery>) =>
    selectViewerItems(rows, { sort: "date-desc", group: "none", ...query }).map((r) => r.id);

  it("applies every filter, alone and combined", () => {
    expect(ids({})).toEqual(["h_a1_x", "h_b2_x", "h_c3_x"]);
    expect(ids({ kind: "prompt" })).toEqual(["h_b2_x"]);
    expect(ids({ scope: "project" })).toEqual(["h_b2_x"]);
    expect(ids({ scope: "global" })).toEqual(["h_a1_x", "h_c3_x"]);
    expect(ids({ project: "app" })).toEqual(["h_b2_x"]);
    expect(ids({ audience: "shared" })).toEqual(["h_b2_x"]);
    expect(ids({ audience: "model" })).toEqual(["h_a1_x", "h_c3_x"]);
    expect(ids({ owner: "other/model" })).toEqual(["h_b2_x"]);
    expect(ids({ owner: "" })).toEqual(["h_c3_x"]);
    expect(ids({ provenance: "agent" })).toEqual(["h_b2_x"]);
    expect(ids({ provenance: "owner" })).toEqual(["h_a1_x", "h_c3_x"]);
    expect(ids({ active: false })).toEqual(["h_b2_x"]);
    expect(ids({ active: true })).toEqual(["h_a1_x", "h_c3_x"]);
    expect(ids({ source: "live" })).toEqual(["h_a1_x", "h_b2_x", "h_c3_x"]);
    expect(ids({ source: "durable" })).toEqual([]);
    expect(ids({ topic: "git-ci" })).toEqual(["h_a1_x"]);
    expect(ids({ kind: "memory", audience: "model" })).toEqual(["h_a1_x", "h_c3_x"]);
    expect(ids({ active: true, kind: "prompt" })).toEqual([]);
  });

  it("searches id, content, evidence, owner, project, check and topic, case-insensitively", () => {
    expect(ids({ q: "A1" })).toEqual(["h_a1_x"]);
    expect(ids({ q: "beta" })).toEqual(["h_b2_x"]);
    expect(ids({ q: "quoted failure" })).toEqual(["h_b2_x"]);
    expect(ids({ q: "other/model" })).toEqual(["h_b2_x"]);
    expect(ids({ q: "app" })).toEqual(["h_b2_x"]);
    expect(ids({ q: "build" })).toEqual(["h_b2_x"]);
    expect(ids({ q: "GIT-CI" })).toEqual(["h_a1_x"]);
    expect(ids({ q: "  git  " })).toEqual(["h_a1_x"]);
    expect(ids({ q: "nothing matches" })).toEqual([]);
  });

  it("does not search evidence the page was not given", () => {
    const hidden = buildViewerItems(
      [item({ id: "h_d4_x", kind: "memory", content: "delta", evidence: "quoted failure" })],
      [],
      { includeEvidence: false },
    );
    expect(selectViewerItems(hidden, { q: "quoted", sort: "date-desc", group: "none" })).toEqual(
      [],
    );
  });
});

describe("sortViewerItems", () => {
  const rows: ViewerItem[] = buildViewerItems([
    item({ id: "h_b_x", kind: "memory", content: "b", importance: 0.5, updatedAt: NOW - 10 }),
    item({ id: "h_a_x", kind: "prompt", content: "a", importance: 0.9, updatedAt: NOW }),
    item({ id: "h_c_x", kind: "memory", content: "c", importance: 0.5, updatedAt: NOW - 10 }),
  ]);
  const sorted = (sort: ViewerSort) => sortViewerItems(rows, sort).map((r) => r.id);

  it("orders by every sort key, newest-first by default, without touching the input", () => {
    expect(sortViewerItems(rows).map((r) => r.id)).toEqual(["h_a_x", "h_b_x", "h_c_x"]);
    expect(sorted("date-asc")).toEqual(["h_b_x", "h_c_x", "h_a_x"]);
    expect(sorted("importance-desc")).toEqual(["h_a_x", "h_b_x", "h_c_x"]);
    expect(sorted("importance-asc")).toEqual(["h_b_x", "h_c_x", "h_a_x"]);
    expect(sorted("id")).toEqual(["h_a_x", "h_b_x", "h_c_x"]);
    expect(rows.map((r) => r.id)).toEqual(["h_b_x", "h_a_x", "h_c_x"]); // the input order survives
  });

  it("orders kinds by the canonical kind order, then by importance", () => {
    expect(sorted("kind")).toEqual(["h_a_x", "h_b_x", "h_c_x"]); // prompt, then the memories
    const mixed = buildViewerItems([
      item({ id: "h_m1_x", kind: "memory", content: "m1", importance: 0.3 }),
      item({ id: "h_p1_x", kind: "prompt", content: "p1", importance: 0.1 }),
      item({ id: "h_s1_x", kind: "skill", content: "s1", importance: 0.9 }),
      item({ id: "h_m2_x", kind: "memory", content: "m2", importance: 0.8 }),
    ]);
    expect(sortViewerItems(mixed, "kind").map((r) => r.id)).toEqual([
      "h_p1_x",
      "h_m2_x",
      "h_m1_x",
      "h_s1_x",
    ]);
  });

  it("breaks date ties by importance, descending", () => {
    const tie = buildViewerItems([
      item({ id: "h_lo_x", kind: "memory", content: "lo", importance: 0.2, updatedAt: NOW }),
      item({ id: "h_hi_x", kind: "memory", content: "hi", importance: 0.8, updatedAt: NOW }),
    ]);
    expect(sortViewerItems(tie, "date-asc").map((r) => r.id)).toEqual(["h_hi_x", "h_lo_x"]);
    expect(sortViewerItems(tie, "date-desc").map((r) => r.id)).toEqual(["h_hi_x", "h_lo_x"]);
  });
});

describe("groupViewerItems", () => {
  // Importance-desc: h_1 (0.9), h_2 and h_3 (0.5, input order), h_4 (0.3).
  const rows = sortViewerItems(
    buildViewerItems([
      item({ id: "h_1_x", kind: "memory", content: "git one", updatedAt: NOW, importance: 0.9 }),
      item({ id: "h_2_x", kind: "memory", content: "git two", ownerModel: "", updatedAt: NOW - 1 }),
      item({
        id: "h_3_x",
        kind: "prompt",
        content: "plain",
        scope: "project",
        project: "app",
        audience: "shared",
        updatedAt: NOW - 2,
      }),
      item({
        id: "h_4_x",
        kind: "prompt",
        content: "also plain",
        updatedAt: NOW - MS_DAY,
        importance: 0.3,
      }),
    ]),
    "importance-desc",
  );
  const keys = (group: ViewerGroup) =>
    groupViewerItems(rows, group).map((g) => `${g.key}:${g.count}`);

  it("yields one unnamed group for none, in sort order", () => {
    expect(groupViewerItems(rows, "none")).toEqual([
      { key: "", count: 4, items: [rows[0], rows[1], rows[2], rows[3]] },
    ]);
  });

  it("groups by topic, kind, scope, model and audience, largest group first, ties by key", () => {
    expect(keys("topic")).toEqual(["git-ci:2", "app:1", "other:1"]);
    expect(keys("kind")).toEqual(["memory:2", "prompt:2"]);
    expect(keys("scope")).toEqual(["global:3", "project app:1"]);
    expect(keys("model")).toEqual(["test/main:3", "(orphan):1"]);
    expect(keys("audience")).toEqual(["model:3", "shared:1"]);
  });

  it("groups by UTC day, newest first, each group in sort order", () => {
    const groups = groupViewerItems(rows, "date-day");
    expect(groups.map((g) => g.key)).toEqual([
      new Date(NOW).toISOString().slice(0, 10),
      new Date(NOW - MS_DAY).toISOString().slice(0, 10),
    ]);
    expect(groups[0]!.items.map((i) => i.id)).toEqual(["h_1_x", "h_2_x", "h_3_x"]);
    expect(groupViewerItems(rows, "topic")[0]!.items.map((i) => i.id)).toEqual(["h_1_x", "h_2_x"]);
  });

  // Review of #67, finding 1: a durable id whose base36 ms is a safe integer
  // but not a valid Date threw RangeError right here (HTTP 500 on
  // /api/items?group=date-day). The id now decodes to undefined and the row
  // falls back to the layer mtime.
  it("date-day grouping survives a crafted id beyond the Date range", () => {
    const beyond = (8_640_000_000_000_000 + 1).toString(36);
    const crafted = buildViewerItems(
      [],
      [
        layer(
          [
            "## Memory facts",
            "",
            `- **[h_${beyond}_abc12]** (importance 0.4) crafted`,
            "  - evidence: e",
          ].join("\n"),
          { mtimeMs: NOW },
        ),
      ],
    );
    expect(() => groupViewerItems(crafted, "date-day")).not.toThrow();
    expect(groupViewerItems(crafted, "date-day")[0]!.key).toBe(
      new Date(NOW).toISOString().slice(0, 10),
    );
  });

  // Issue #71, the LIVE side of the same bug: a snapshot timestamp beyond the
  // Date range (1e300, still finite) reached `new Date(ms).toISOString()` and
  // threw RangeError -> 500 on /api/items?group=date-day. normalizeItem bounds
  // such a value before it becomes a store item, and no other write path takes
  // a caller-supplied time (every store write uses Date.now()). So the viewer
  // only ever sees sane times. This test goes THROUGH the store to prove it.
  it("date-day grouping never sees an out-of-range time from a live item", () => {
    reconstruct([
      {
        type: "custom",
        customType: "harness-state",
        data: {
          state: {
            items: [
              {
                id: "h_live_71",
                kind: "memory",
                content: "huge time",
                evidence: "e",
                importance: 0.5,
                active: true,
                createdAt: 1e300,
                updatedAt: 1e300,
              },
            ],
          },
        },
      },
    ]);
    const live = getState().items.find((i) => i.id === "h_live_71")!;
    const rows = buildViewerItems([live], []);
    expect(() => groupViewerItems(rows, "date-day")).not.toThrow();
    expect(() => new Date(rows[0]!.dateValue).toISOString()).not.toThrow();
    // This file shares one store module: leave it as this test found it.
    reconstruct([]);
  });

  it("accepts an empty listing", () => {
    expect(groupViewerItems([], "kind")).toEqual([]);
    expect(groupViewerItems([], "none")).toEqual([{ key: "", count: 0, items: [] }]);
  });
});

describe("summary counts and owners", () => {
  const rows = buildViewerItems([
    item({ id: "h_1_x", kind: "memory", content: "git one", ownerModel: "a/m" }),
    item({
      id: "h_2_x",
      kind: "memory",
      content: "git two",
      ownerModel: "a/m",
      audience: "shared",
    }),
    item({ id: "h_3_x", kind: "prompt", content: "plain", ownerModel: "" }),
    item({
      id: "h_4_x",
      kind: "skill",
      content: "a test",
      ownerModel: "b/m",
      scope: "project",
      project: "app",
    }),
  ]);

  it("counts kinds in canonical order, audiences, and topics largest-first", () => {
    expect(summarizeViewerItems(rows)).toEqual({
      total: 4,
      kind: [
        ["prompt", 1],
        ["memory", 2],
        ["skill", 1],
      ],
      audience: [
        ["shared", 1],
        ["model", 3],
      ],
      topic: [
        ["git-ci", 2],
        ["app", 1],
        ["other", 1],
      ],
    });
  });

  it("counts an empty listing", () => {
    expect(summarizeViewerItems([])).toEqual({ total: 0, kind: [], audience: [], topic: [] });
  });

  it("lists the owners once each, orphans excluded", () => {
    expect(listOwners(rows)).toEqual(["a/m", "b/m"]);
    expect(listOwners([])).toEqual([]);
  });
});

describe("parseViewerAction", () => {
  it("accepts the five actions", () => {
    const actions: ViewerAction[] = [
      { action: "keep", id: "h_a" },
      { action: "drop", id: "h_a" },
      { action: "delete", id: "h_a" },
      { action: "edit", id: "h_a", content: "new text" },
      { action: "move", id: "h_a", audience: "shared" },
      { action: "move", id: "h_a", audience: "model", model: "provider/id" },
    ];
    expect(actions.map((a) => parseViewerAction(a))).toEqual(actions);
  });

  it("trims what it stores and accepts the full content cap", () => {
    expect(parseViewerAction({ action: "edit", id: " h_a ", content: "  text \n" })).toEqual({
      action: "edit",
      id: "h_a",
      content: "text",
    });
    expect(
      parseViewerAction({ action: "move", id: "h_a", audience: "model", model: " p/id " }),
    ).toEqual({ action: "move", id: "h_a", audience: "model", model: "p/id" });
    expect(
      parseViewerAction({ action: "edit", id: "h_a", content: "x".repeat(8000) }),
    ).toMatchObject({ content: "x".repeat(8000) });
  });

  it.each([
    ["a non-object", "[]"],
    ["a string body", '"keep"'],
    ["a missing action", "{}"],
    ["an unknown action", '{"action":"create","id":"h_a"}'],
    ["an unknown field", '{"action":"keep","id":"h_a","content":"x"}'],
    ["an edit without content", '{"action":"edit","id":"h_a"}'],
    ["a move without audience", '{"action":"move","id":"h_a"}'],
    ["a move with a bad audience", '{"action":"move","id":"h_a","audience":"both"}'],
    [
      "a move with a bad model",
      '{"action":"move","id":"h_a","audience":"shared","model":"no slash"}',
    ],
    [
      "a move with a whitespace model",
      '{"action":"move","id":"h_a","audience":"shared","model":"a b/c"}',
    ],
    // Review of #67, finding 5: the old `/^\S+\/\S+$/` let a key with two
    // slashes through although its comment promised exactly one.
    [
      "a move with a two-slash model",
      '{"action":"move","id":"h_a","audience":"shared","model":"a/b/c"}',
    ],
    [
      "a move with an empty provider",
      '{"action":"move","id":"h_a","audience":"shared","model":"/id"}',
    ],
    [
      "a move with a non-string model",
      '{"action":"move","id":"h_a","audience":"shared","model":7}',
    ],
    [
      "a move with an over-long model",
      `{"action":"move","id":"h_a","audience":"shared","model":"${"p".repeat(201)}/m"}`,
    ],
    ["a missing id", '{"action":"keep"}'],
    ["a non-string id", '{"action":"keep","id":7}'],
    ["an empty id", '{"action":"keep","id":"   "}'],
    ["an over-long id", `{"action":"keep","id":"${"h".repeat(201)}"}`],
    ["an empty content", '{"action":"edit","id":"h_a","content":"  \\n"}'],
    ["an over-long content", `{"action":"edit","id":"h_a","content":"${"x".repeat(8001)}"}`],
    ["a non-string content", '{"action":"edit","id":"h_a","content":1}'],
    ["a delete with a reason", '{"action":"delete","id":"h_a","reason":"because"}'],
  ])("refuses %s with a 400", (_label, json) => {
    expectRefusal(() => parseViewerAction(JSON.parse(json)), ViewerActionError);
    expect(() => parseViewerAction(JSON.parse(json))).toThrow(ViewerActionError);
  });
});

describe("viewerDelta", () => {
  const current = item({
    id: "h_a",
    kind: "memory",
    content: "old",
    importance: 0.5,
    support: { keeps: 1, citations: 3 },
  });

  it("keep and drop nudge the importance and record the signal in support", () => {
    const keep = viewerDelta({ action: "keep", id: "h_a" }, current);
    expect(keep).toEqual({
      op: "update",
      id: "h_a",
      importance: 0.6,
      support: { keeps: 2, citations: 3 },
    });
    expect(viewerDelta({ action: "drop", id: "h_a" }, current)).toEqual({
      op: "update",
      id: "h_a",
      importance: 0.4,
      support: { keeps: 1, citations: 3, drops: 1 },
    });
    // A support-less item starts its counters.
    expect(viewerDelta({ action: "keep", id: "h_a" }, { ...current, support: undefined })).toEqual({
      op: "update",
      id: "h_a",
      importance: 0.6,
      support: { keeps: 1 },
    });
    // The item's own record is not mutated.
    expect(current.support).toEqual({ keeps: 1, citations: 3 });
  });

  it("edit rewrites the content and nothing else", () => {
    const delta: Delta = viewerDelta({ action: "edit", id: "h_a", content: "new" }, current);
    expect(delta).toEqual({ op: "update", id: "h_a", content: "new" });
  });

  it("move switches the audience, with or without an owner reassignment", () => {
    expect(viewerDelta({ action: "move", id: "h_a", audience: "shared" }, current)).toEqual({
      op: "update",
      id: "h_a",
      audience: "shared",
    });
    expect(
      viewerDelta({ action: "move", id: "h_a", audience: "model", model: "x/y" }, current),
    ).toEqual({ op: "update", id: "h_a", audience: "model", ownerModel: "x/y" });
  });

  it("delete carries the viewer's reason", () => {
    expect(viewerDelta({ action: "delete", id: "h_a" }, current)).toEqual({
      op: "delete",
      id: "h_a",
      reason: VIEWER_DELETE_REASON,
    });
  });
});

describe("escaping", () => {
  it("escapeHtml neutralizes every markup character", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
    expect(escapeHtml("plain")).toBe("plain");
  });

  it("escapeJson turns <, >, &, U+2028 and U+2029 into code points", () => {
    expect(escapeJson('{"a":"</script>\u2028\u2029&>"}')).toBe(
      '{"a":"\\u003c/script\\u003e\\u2028\\u2029\\u0026\\u003e"}',
    );
    expect(escapeJson("nothing to do")).toBe("nothing to do");
  });

  it("toJsonSafe always parses back to the original value", () => {
    const value = { s: "</script><script>alert(1)</script>", n: 1, b: true, u: null };
    const text = toJsonSafe(value);
    expect(text).not.toContain("<");
    expect(text).not.toContain(">");
    expect(JSON.parse(text)).toEqual(value);
    expect(toJsonSafe(undefined)).toBe("");
  });
});

describe("appliedForViewer", () => {
  const before = item({ id: "h_a", kind: "memory", content: "old", evidence: "secret" });
  const after = { ...before, content: "new", importance: 0.9 };

  it("reports an update as two rows, a delete as its reason, a create as its id", () => {
    expect(appliedForViewer({ op: "update", before, after }, {})).toEqual({
      op: "update",
      id: "h_a",
      before: liveViewerItem(before),
      after: liveViewerItem(after),
    });
    expect(appliedForViewer({ op: "delete", id: "h_a", reason: "r" }, {})).toEqual({
      op: "delete",
      id: "h_a",
      reason: "r",
    });
    expect(appliedForViewer({ op: "create", item: after }, {})).toEqual({
      op: "create",
      id: "h_a",
    });
  });

  it("withholds the evidence of before and after when the server does", () => {
    const view = appliedForViewer({ op: "update", before, after }, { includeEvidence: false });
    expect(view.op).toBe("update");
    const v = view as Extract<ReturnType<typeof appliedForViewer>, { op: "update" }>;
    expect(v.before).not.toHaveProperty("evidence");
    expect(v.after).not.toHaveProperty("evidence");
    expect(v.after.content).toBe("new");
  });
});
