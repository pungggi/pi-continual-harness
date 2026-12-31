// /harness serve (0.30.0) — the viewer page: one HTML document, its CSS and
// its script as constants, and the render function that assembles them. The
// page holds NO item text: it fetches `/api/items` and builds every row with
// createElement + textContent. Only the run's meta (flags, project slug,
// start time) is embedded, as JSON inside a `<script type="application/json">`
// that is escaped so nothing in it can close the tag.
//
// The script is plain browser JavaScript inside String.raw: no template
// literal and no "${" may appear in it (both would end or interpolate the
// surrounding literal), and it must never use innerHTML, eval or Function —
// test/viewer.test.ts pins all of that and parses it.

import { AUDIENCE_VALUES, KIND_LABEL, KIND_ORDER } from "./types.js";
import { VIEWER_CSP_META, escapeHtml, toJsonSafe } from "./viewer.js";

/** What the page needs to know about this run. Item data is NOT here. */
export interface ViewerPageMeta {
  /** The session's project slug (labels the page). */
  slug: string;
  /** When the server started (ISO). */
  startedAt: string;
  includeInactive: boolean;
  includeEvidence: boolean;
  /** Durable layers were loaded (read-only rows exist). */
  durable: boolean;
  /** `crossModel.enabled`: with it off the page does not offer `move`. */
  crossModelEnabled: boolean;
  /** The store's content cap, for the edit textarea's maxlength. */
  maxContentChars: number;
}

export const VIEWER_STYLE = `
:root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 14px; }
body { margin: 1rem 1.25rem 3rem; }
h1 { font-size: 1.25rem; margin: 0 0 0.25rem; }
h1 .muted { font-weight: normal; font-size: 0.95rem; }
.muted { opacity: 0.75; }
.notice { border: 1px solid currentColor; border-radius: 6px; padding: 0.4rem 0.6rem; opacity: 0.85; }
#summary { margin: 0.5rem 0; }
.chips { display: flex; flex-wrap: wrap; gap: 0.3rem; align-items: center; margin: 0.4rem 0 0.8rem; }
.chip-label { opacity: 0.6; margin-left: 0.4rem; }
button { font: inherit; }
.chip { border: 1px solid currentColor; border-radius: 999px; background: transparent; color: inherit; padding: 0.05rem 0.55rem; cursor: pointer; max-width: 22rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip.on { background: Highlight; color: HighlightText; border-color: Highlight; }
.controls { display: flex; flex-wrap: wrap; gap: 0.5rem 0.9rem; align-items: end; margin: 0.6rem 0; }
.controls label { display: flex; flex-direction: column; font-size: 0.8rem; opacity: 0.9; }
.controls input, .controls select, .editor input, .editor select, .editor textarea { font: inherit; padding: 0.15rem 0.3rem; }
#q { min-width: 20rem; }
.message { min-height: 1.2rem; margin: 0.3rem 0; }
.message.error { color: #c0392b; font-weight: 600; }
.message.ok { color: #2e7d32; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: 0.2rem 0.45rem; border-bottom: 1px solid rgba(127, 127, 127, 0.25); }
th { position: sticky; top: 0; background: Canvas; white-space: nowrap; }
tr.item { cursor: pointer; }
tr.item:hover { background: rgba(127, 127, 127, 0.12); }
tr.inactive td { opacity: 0.6; }
tr.readonly td { font-style: italic; }
tr.group td { font-weight: 600; background: rgba(127, 127, 127, 0.18); }
tr.detail td { background: rgba(127, 127, 127, 0.08); cursor: pointer; }
.num { white-space: nowrap; }
.mono, code { font-family: ui-monospace, Consolas, monospace; font-size: 0.85rem; }
.content { min-width: 24rem; }
.bar { display: inline-block; width: 4rem; height: 0.5rem; border: 1px solid currentColor; border-radius: 3px; overflow: hidden; margin-left: 0.3rem; vertical-align: middle; }
.bar span { display: block; height: 100%; background: Highlight; }
.actions { white-space: nowrap; }
.actions button, .editor button, #reset { padding: 0.05rem 0.4rem; margin-right: 0.2rem; }
button:disabled { opacity: 0.4; cursor: not-allowed; }
button.danger { color: #c0392b; }
.detail .full { white-space: pre-wrap; margin: 0.2rem 0 0.6rem; }
.detail dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.1rem 0.8rem; margin: 0; }
.detail dt { font-weight: 600; }
.detail dd { margin: 0; white-space: pre-wrap; }
.editor { border: 1px solid currentColor; border-radius: 6px; padding: 0.5rem 0.7rem; margin: 0.4rem 0 0.8rem; }
.editor[hidden] { display: none; }
.editor #editor-fields { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; margin: 0.4rem 0; }
.editor textarea { width: 100%; min-height: 6rem; }
.editor label { display: flex; flex-direction: column; font-size: 0.8rem; }
`;

export const VIEWER_SCRIPT = String.raw`"use strict";
(() => {
  const meta = JSON.parse(document.getElementById("harness-meta").textContent);
  const FILTERS = ["kind", "scope", "project", "audience", "owner", "provenance", "active", "source", "topic"];
  const ORPHAN = "(orphan)";
  const CONTENT_PREVIEW = 240;
  const SEARCH_DEBOUNCE_MS = 150;
  const expanded = new Set();
  // Values of the saved view (location.search) not yet applied to a control.
  const pending = new URLSearchParams(location.search);
  let lastData = null;
  let loadSeq = 0;
  let searchTimer = null;
  // The open editor: { kind: "edit" | "move", item }.
  let editor = null;

  const $ = (id) => document.getElementById(id);

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key === "disabled") node.disabled = Boolean(value);
        else if (key === "value") node.value = value;
        else if (key.slice(0, 2) === "on") node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value);
      }
    }
    if (children) {
      for (const child of children) {
        if (!child) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  const hasOption = (select, value) => Array.from(select.options).some((o) => o.value === value);
  const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
  const flat = (text) => text.replace(/\s+/g, " ").trim();
  const clip = (text, max) => {
    const f = flat(text);
    return f.length > max ? f.slice(0, max) + "\u2026" : f;
  };
  const importance = (n) => n.toFixed(2);

  function setStatus(text, kind) {
    const node = $("message");
    node.textContent = text;
    node.className = "message" + (kind ? " " + kind : "");
  }

  // ---- view state: controls <-> URL -----------------------------------------

  function currentParams() {
    const params = new URLSearchParams();
    for (const id of FILTERS) {
      const raw = $(id).value;
      if (id === "owner") {
        // "(orphan)" is sent as an empty value: the server reads owner= as the orphans.
        if (raw !== "") params.set("owner", raw === ORPHAN ? "" : raw);
        continue;
      }
      if (id === "project" && $("scope").value !== "project") continue;
      if (raw !== "") params.set(id, raw);
    }
    const q = $("q").value.trim();
    if (q !== "") params.set("q", q);
    if ($("group").value !== "none") params.set("group", $("group").value);
    if ($("sort").value !== "date-desc") params.set("sort", $("sort").value);
    return params;
  }

  function syncUrl() {
    const text = currentParams().toString();
    history.replaceState(null, "", text === "" ? location.pathname : "?" + text);
  }

  /** Apply a saved value to a control of STATIC options. */
  function restoreStatic(id) {
    if (!pending.has(id)) return;
    const value = pending.get(id) ?? "";
    pending.delete(id);
    const control = $(id);
    if (control.tagName === "SELECT") {
      if (hasOption(control, value)) control.value = value;
    } else {
      control.value = value;
    }
  }

  /** Rebuild a select whose options come with the data. Returns true when a
   *  selected value no longer exists and was dropped. */
  function fillSelect(id, entries) {
    const select = $(id);
    const current = select.value;
    select.replaceChildren(
      new Option("all", ""),
      ...entries.map((e) => new Option(e.label, e.value)),
    );
    let next = null;
    if (current !== "" && hasOption(select, current)) next = current;
    else if (pending.has(id)) {
      const saved = pending.get(id) ?? "";
      pending.delete(id);
      const value = saved === "" && id === "owner" ? ORPHAN : saved;
      if (hasOption(select, value)) next = value;
    }
    if (next !== null) {
      select.value = next;
      return false;
    }
    if (current === "") return false;
    select.value = "";
    return true;
  }

  function updateDisabled() {
    $("project").disabled = $("scope").value !== "project";
    $("active").disabled = !meta.includeInactive;
    $("source").disabled = !meta.durable;
  }

  // ---- loading ---------------------------------------------------------------

  async function load(first) {
    const query = first ? new URLSearchParams(location.search) : currentParams();
    const text = query.toString();
    const seq = ++loadSeq;
    let res;
    try {
      res = await fetch("/api/items" + (text === "" ? "" : "?" + text), {
        headers: { Accept: "application/json" },
      });
    } catch (err) {
      setStatus("could not reach the viewer server: " + err.message, "error");
      return;
    }
    const data = await res.json().catch(() => null);
    if (seq !== loadSeq) return;
    if (!res.ok || !data || !data.ok) {
      const error = data && data.error ? data.error : res.status + " " + res.statusText;
      if (first) {
        // A stale saved view must not leave a broken page: drop it, load the default view.
        history.replaceState(null, "", location.pathname);
        setStatus("ignored the saved view (" + error + ")", "error");
        await load(false);
        return;
      }
      setStatus("load failed: " + error, "error");
      return;
    }
    lastData = data;
    render(data);
  }

  // ---- rendering -------------------------------------------------------------

  function render(data) {
    const projectDropped = fillSelect("project", data.projects.map((p) => ({ value: p, label: p })));
    const ownerDropped = fillSelect(
      "owner",
      data.owners.map((o) => ({ value: o, label: o })).concat([{ value: ORPHAN, label: ORPHAN }]),
    );
    const topicDropped = fillSelect(
      "topic",
      data.counts.topic.map((pair) => ({ value: pair[0], label: pair[0] })),
    );
    updateDisabled();
    if (projectDropped || ownerDropped || topicDropped) {
      // A filter value went away (its item was deleted): reload without it.
      syncUrl();
      load(false);
      return;
    }
    syncUrl();
    const shown = data.groups.reduce((n, g) => n + g.items.length, 0);
    const bits = [shown + " of " + data.total + " item(s) shown", "generated " + data.generatedAt];
    if (meta.durable) {
      bits.push(data.durableCount + " read-only item(s) from " + data.durableLayers + " durable layer file(s)");
    }
    if (!meta.includeInactive) bits.push("inactive items hidden");
    if (!meta.includeEvidence) bits.push("evidence hidden");
    $("summary").textContent = bits.join(" · ");
    renderChips(data.counts);
    renderGroups(data);
    $("owner-list").replaceChildren(
      ...data.owners.map((o) => el("option", { value: o })),
    );
  }

  function toggleFilter(filter, value) {
    const control = $(filter);
    control.value = control.value === value ? "" : value;
    if (filter === "scope") updateDisabled();
    syncUrl();
    load(false);
  }

  function chip(filter, value, count) {
    return el("button", {
      type: "button",
      class: "chip" + ($(filter).value === value ? " on" : ""),
      text: value + " (" + count + ")",
      title: "filter: " + filter + " = " + value,
      onclick: () => toggleFilter(filter, value),
    });
  }

  function renderChips(counts) {
    const frag = document.createDocumentFragment();
    for (const [filter, label] of [["kind", "kind"], ["audience", "audience"], ["topic", "topic"]]) {
      frag.appendChild(el("span", { class: "chip-label", text: label }));
      for (const pair of counts[filter]) frag.appendChild(chip(filter, pair[0], pair[1]));
    }
    $("chips").replaceChildren(frag);
  }

  const keyOf = (item, index) =>
    item.id ? item.source + ":" + item.id : item.layer + "#" + index;

  function renderGroups(data) {
    const frag = document.createDocumentFragment();
    const grouped = $("group").value !== "none";
    for (const group of data.groups) {
      if (grouped) {
        frag.appendChild(
          el("tr", { class: "group" }, [
            el("td", { colspan: "12", text: $("group").value + ": " + group.key + " (" + group.count + ")" }),
          ]),
        );
      }
      group.items.forEach((item, index) => {
        const key = keyOf(item, index);
        frag.appendChild(rowFor(item, key));
        if (expanded.has(key)) frag.appendChild(detailRow(item, key));
      });
    }
    $("rows").replaceChildren(frag);
  }

  function rowFor(item, key) {
    const row = el(
      "tr",
      {
        class: "item" + (item.active ? "" : " inactive") + (item.readOnly ? " readonly" : ""),
        "data-key": key,
      },
      [
        el("td", {}, [
          el("code", { text: item.id || "(no id)" }),
          " ",
          item.id
            ? el("button", {
                type: "button",
                text: "copy",
                title: "copy the id",
                onclick: () => copyId(item.id),
              })
            : null,
        ]),
        el("td", { text: item.kind }),
        el("td", { text: item.topic, title: "topic source: " + item.topicSource }),
        el("td", { class: "num" }, [
          el("span", { text: importance(item.importance) }),
          el("span", { class: "bar" }, [el("span", { style: "width:" + Math.round(item.importance * 100) + "%" })]),
        ]),
        el("td", { text: item.scope === "project" ? "project " + (item.project || "?") : "global" }),
        el("td", { text: item.audience }),
        el("td", { class: "mono", text: item.ownerModel || ORPHAN }),
        el("td", {
          text: item.provenance === "agent" ? "unverified" : "owner",
          title: item.provenance === "agent" ? "agent-authored (unverified)" : "owner-authored (trusted)",
        }),
        el("td", {
          text: dayOf(item.dateValue) + (item.dateBasis === "approx" ? " ~" : ""),
          title:
            new Date(item.dateValue).toISOString() +
            " (" +
            item.dateBasis +
            ", " +
            item.dateSource +
            ")",
        }),
        el("td", {
          text: item.readOnly ? "read-only" : item.active ? "active" : "inactive",
          title: item.readOnly ? "from durable layer " + item.layer + ": not in this session's store" : "",
        }),
        el("td", { class: "content", text: clip(item.content, CONTENT_PREVIEW) }),
        actionsCell(item),
      ],
    );
    row.addEventListener("click", (event) => {
      if (event.target.closest("button, input, select, textarea, a")) return;
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      if (lastData) renderGroups(lastData);
    });
    return row;
  }

  async function copyId(id) {
    try {
      await navigator.clipboard.writeText(id);
      setStatus("copied " + id, "ok");
    } catch (err) {
      setStatus("could not copy the id: " + err.message, "error");
    }
  }

  function supportText(support) {
    if (!support) return "none yet";
    const parts = [];
    const counters = [
      ["cited", support.citations],
      ["kept", support.keeps],
      ["dropped", support.drops],
      ["check ok", support.passes],
      ["check failed", support.fails],
      ["recreated", support.recreates],
    ];
    for (const [label, n] of counters) if (n) parts.push(label + " " + n + "\u00d7");
    if (support.lastCitedAt) parts.push("last cited " + new Date(support.lastCitedAt).toISOString());
    if (support.lastCheckAt) {
      parts.push(
        "last check " +
          new Date(support.lastCheckAt).toISOString() +
          (support.lastCheckOk === undefined ? "" : support.lastCheckOk ? " (ok)" : " (failed)"),
      );
    }
    return parts.join(", ") || "none yet";
  }

  function field(term, value) {
    return el("div", { class: "field" }, [el("dt", { text: term }), el("dd", { text: value })]);
  }

  function detailRow(item, key) {
    const when = (label, ms) =>
      ms === undefined ? label + " unknown" : label + " " + new Date(ms).toISOString();
    const fields = [
      field("evidence", item.evidence !== undefined ? item.evidence : "(hidden: the server runs with --no-evidence)"),
    ];
    if (item.check) fields.push(field("check", item.check));
    fields.push(field("support", supportText(item.support)));
    fields.push(field("dates", (item.dateBasis === "approx" ? "approximate, " : "exact, ") + item.dateSource));
    fields.push(field("created", when("created", item.createdAt)));
    fields.push(field("updated", when("updated", item.updatedAt)));
    if (item.layer) fields.push(field("durable layer", item.layer + " (read-only here)"));
    const row = el("tr", { class: "detail" }, [
      el("td", { colspan: "12" }, [
        el("div", { class: "full", text: item.content }),
        el("dl", {}, fields),
      ]),
    ]);
    // Clicking the open detail closes it, like clicking the item row again.
    row.addEventListener("click", () => {
      expanded.delete(key);
      if (lastData) renderGroups(lastData);
    });
    return row;
  }

  // ---- write actions -----------------------------------------------------------

  function actionsCell(item) {
    if (item.readOnly) {
      return el("td", { class: "actions", text: "read-only" });
    }
    const buttons = [
      el("button", {
        type: "button",
        text: "Keep",
        title: "importance +0.1, recorded as a keep (like /harness keep)",
        onclick: () =>
          act({ action: "keep", id: item.id }, (d) => "kept " + d.item.id + " \u2192 importance " + importance(d.item.importance)),
      }),
      el("button", {
        type: "button",
        text: "Drop",
        title: "importance \u22120.1, recorded as a drop (like /harness drop)",
        onclick: () =>
          act({ action: "drop", id: item.id }, (d) => "dropped " + d.item.id + " \u2192 importance " + importance(d.item.importance)),
      }),
      el("button", {
        type: "button",
        text: "Edit",
        title: "rewrite the content (the evidence stays as it is)",
        onclick: () => openEditor("edit", item),
      }),
    ];
    if (meta.crossModelEnabled) {
      buttons.push(
        el("button", {
          type: "button",
          text: "Move\u2026",
          title: "switch the audience (shared / model) or the owner model",
          onclick: () => openEditor("move", item),
        }),
      );
    }
    buttons.push(
      el("button", {
        type: "button",
        class: "danger",
        text: "Delete",
        disabled: item.provenance !== "agent",
        title:
          item.provenance === "agent"
            ? "delete this agent-authored item from the session store"
            : "owner-authored: the viewer cannot delete it; drop it in a session instead",
        onclick: () => deleteItem(item),
      }),
    );
    return el("td", { class: "actions" }, buttons);
  }

  async function act(body, describe) {
    let res;
    try {
      res = await fetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      setStatus("request failed: " + err.message, "error");
      return;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      const error = data && data.error ? data.error : res.status + " " + res.statusText;
      setStatus("refused (" + res.status + "): " + error, "error");
      return;
    }
    setStatus(describe(data), "ok");
    closeEditor();
    await load(false);
  }

  function deleteItem(item) {
    const question =
      "Delete " +
      item.id +
      "? It leaves this session's store (the removal is on the branch; /tree undoes it).";
    if (!window.confirm(question)) return;
    act({ action: "delete", id: item.id }, () => "deleted " + item.id);
  }

  function openEditor(kind, item) {
    editor = { kind, item };
    const fields = $("editor-fields");
    const save = $("editor-save");
    if (kind === "edit") {
      $("editor-title").textContent = "Edit " + item.id + " (" + item.kind + ", evidence unchanged)";
      fields.replaceChildren(
        el("label", {}, [
          "content",
          el("textarea", { id: "edit-content", maxlength: String(meta.maxContentChars), value: item.content }),
        ]),
      );
      save.textContent = "Save";
    } else {
      $("editor-title").textContent = "Move " + item.id + " to another audience or owner model";
      fields.replaceChildren(
        el("label", {}, [
          "audience",
          el(
            "select",
            { id: "move-audience" },
            [new Option("shared (every model)", "shared"), new Option("model (its owner only)", "model")],
          ),
        ]),
        el("label", {}, [
          "owner model (optional, provider/id)",
          el("input", { id: "move-model", list: "owner-list", placeholder: item.ownerModel || "provider/id", value: "" }),
        ]),
      );
      $("move-audience").value = item.audience;
      save.textContent = "Apply";
    }
    $("editor").hidden = false;
    const first = fields.querySelector("textarea, select");
    if (first) first.focus();
  }

  function closeEditor() {
    editor = null;
    $("editor").hidden = true;
    $("editor-fields").replaceChildren();
  }

  function saveEditor() {
    if (!editor) return;
    const item = editor.item;
    if (editor.kind === "edit") {
      const content = $("edit-content").value;
      if (flat(content) === "") {
        setStatus("content must not be empty", "error");
        return;
      }
      act({ action: "edit", id: item.id, content }, (d) => "edited " + d.item.id);
    } else {
      const body = { action: "move", id: item.id, audience: $("move-audience").value };
      const model = $("move-model").value.trim();
      if (model !== "") body.model = model;
      act(body, (d) => "moved " + d.item.id + " \u2192 " + d.item.audience + (d.item.ownerModel ? ", " + d.item.ownerModel : ""));
    }
  }

  // ---- wiring ------------------------------------------------------------------

  function reset() {
    for (const id of FILTERS.concat(["q"])) $(id).value = "";
    $("group").value = "none";
    $("sort").value = "date-desc";
    updateDisabled();
    syncUrl();
    load(false);
  }

  for (const id of FILTERS.filter((f) => f !== "project" && f !== "owner" && f !== "topic").concat(["group", "sort"])) {
    restoreStatic(id);
  }
  if (pending.has("q")) $("q").value = pending.get("q") ?? "";
  pending.delete("q");

  for (const id of FILTERS.concat(["group", "sort"])) {
    $(id).addEventListener("change", () => {
      updateDisabled();
      syncUrl();
      load(false);
    });
  }
  $("q").addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      syncUrl();
      load(false);
    }, SEARCH_DEBOUNCE_MS);
  });
  $("reset").addEventListener("click", reset);
  $("editor-save").addEventListener("click", saveEditor);
  $("editor-cancel").addEventListener("click", closeEditor);
  updateDisabled();
  load(true);
})();
`;

/** The viewer page. The only dynamic text is the project slug (HTML-escaped)
 *  and the JSON meta (code-point escaped); item text never comes through
 *  here. */
export function renderViewerPage(meta: ViewerPageMeta): string {
  // The enum options of the static filters come from the one kind/audience
  // lists every other surface reads, so the page cannot drift from them.
  const kindOptions = KIND_ORDER.map(
    (k) => `<option value="${k}">${KIND_LABEL[k].toLowerCase()}</option>`,
  ).join("");
  const audienceOptions = AUDIENCE_VALUES.map((a) => `<option value="${a}">${a}</option>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${VIEWER_CSP_META}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Harness store viewer</title>
<style>${VIEWER_STYLE}</style>
</head>
<body>
<header>
<h1>Harness store viewer <span class="muted">· project <span id="slug">${escapeHtml(meta.slug)}</span></span></h1>
<p class="notice">Served by the running pi session, reachable on 127.0.0.1 only. Every write goes through the session's store exactly like a slash command does (audited, <code>/tree</code> undoes it). The viewer itself writes nothing to disk. Other local processes can reach the port while it runs.</p>
<p id="summary" class="muted"></p>
<div id="chips" class="chips"></div>
</header>
<section class="controls">
<label>Search <input id="q" type="search" placeholder="id, content, evidence, model, project, check, topic" autocomplete="off"></label>
<label>Kind <select id="kind"><option value="">all</option>${kindOptions}</select></label>
<label>Scope <select id="scope"><option value="">all</option><option value="global">global</option><option value="project">project</option></select></label>
<label>Project <select id="project"><option value="">all</option></select></label>
<label>Audience <select id="audience"><option value="">all</option>${audienceOptions}</select></label>
<label>Model <select id="owner"><option value="">all</option></select></label>
<label>Trust <select id="provenance"><option value="">all</option><option value="agent">unverified (agent)</option><option value="owner">trusted (owner)</option></select></label>
<label>Status <select id="active"><option value="">all</option><option value="true">active</option><option value="false">inactive</option></select></label>
<label>Source <select id="source"><option value="">all</option><option value="live">session store</option><option value="durable">durable layer</option></select></label>
<label>Topic <select id="topic"><option value="">all</option></select></label>
<label>Group by <select id="group"><option value="none">none</option><option value="topic">topic</option><option value="kind">kind</option><option value="scope">scope</option><option value="model">model</option><option value="audience">audience</option><option value="date-day">day</option></select></label>
<label>Sort by <select id="sort"><option value="date-desc">newest first</option><option value="date-asc">oldest first</option><option value="importance-desc">importance high → low</option><option value="importance-asc">importance low → high</option><option value="kind">kind</option><option value="id">id</option></select></label>
<button id="reset" type="button">Reset</button>
</section>
<p id="message" class="message" role="status"></p>
<section id="editor" class="editor" hidden>
<p id="editor-title"></p>
<div id="editor-fields"></div>
<button id="editor-save" type="button">Save</button>
<button id="editor-cancel" type="button">Cancel</button>
</section>
<div class="table-wrap">
<table>
<thead><tr><th>ID</th><th>Kind</th><th>Topic</th><th>Imp.</th><th>Scope</th><th>Audience</th><th>Model</th><th>Trust</th><th>Date</th><th>Status</th><th>Content</th><th>Actions</th></tr></thead>
<tbody id="rows"></tbody>
</table>
</div>
<datalist id="owner-list"></datalist>
<script id="harness-meta" type="application/json">${toJsonSafe(meta)}</script>
<script>${VIEWER_SCRIPT}</script>
</body>
</html>
`;
}
