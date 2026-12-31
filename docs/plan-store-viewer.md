# Store Viewer Plan (`pi-continual-harness`)

Planning only. Baseline: `4223134` (`v0.29.2`, branch `plan/store-viewer`). No runtime code changed.

## 1. Current facts: export, list, and durable-layer paths

`exportDurable` and `exportDurableLayers` live in `src/store.ts:844,871` (not `src/durable.ts`, which defines `defaultLayerPaths()` at `src/durable.ts:42` and calls `exportDurableLayers` at `src/durable.ts:289`).

**`/harness export [path]`** (`src/harness.ts:426,517,771-795`):

- **Explicit path**: calls `exportDurable(explicit)` (`src/harness.ts:778`, `src/store.ts:844`), writing one Markdown snapshot of all active items across both scopes with `scope: project (<slug>)` on project items.
- **No path**: calls `exportDurableLayers(defaultLayerPaths(), projectSlug(ctx.cwd))` (`src/harness.ts:783`, `src/store.ts:871-899`). Always writes `DEFAULT_DURABLE_PATH` (`~/.pi/agent/harness-state.md`, `src/store.ts:71`) for non-project items, plus `<PROJECT_DURABLE_DIR>/<slug>.md` (`~/.pi/agent/harness-state/<slug>.md`, `src/store.ts:73,891`) per slug with active items. Rewrites the current project's file when empty only if it already exists (`src/store.ts:894`); unvisited slugs are never created.
- **Format and fields** (`renderDurable`, `src/store.ts:752-782`): `# Continual Harness State`, then non-empty `## <KIND_LABEL>` sections in `KIND_ORDER` (`prompt`, `memory`, `skill`, `subagent`; `src/types.ts:17-24,307-312`). Per item: `- **[<id>]** (importance <0.00>) <content>` (`src/store.ts:759`), `  - evidence: <evidence>` (`src/store.ts:760`), plus optional sub-lines `check:`, `model:` (`ownerModel`), `audience: shared` (omitted for `model`), `scope: project (<slug>)` (omitted for `global`), `provenance: agent` (omitted for trusted), and `support:` (non-zero counters, `last-cited`, `last-check`, `last-check-ok`; `src/store.ts:763-780,788-802`). Empty exports write `_(no active items)_`.
- **Omitted**: `createdAt`, `updatedAt`, and `active` (inactive items excluded at `src/store.ts:845,875`).

**`/harness export-corpus [dir]`** (`src/harness.ts:429,804-836`) sets the local-only export precedent ("Local files only — nothing leaves the machine", `src/harness.ts:826`).

**`/harness list [-f] [--kind] [--scope] [--audience]`** (`src/harness.ts:468,628-690`, `src/list.ts`): strict parser (`readEnumFlag`, `src/harness.ts:709`) outside `ARG_SPECS` (`src/harness.ts:512-515`). Default scope is global + active project (`inScope`, `src/list.ts:139`), hiding foreign-project items behind a count note (`src/list.ts:317`). Sorts by importance descending (`selectListItems`, `src/list.ts:164`). Header shows counts, audience tally, and optional `groups:` (`src/list.ts:285-307`). Compact row: `[id] kind importance scope [shared] [(inactive)] [(unverified)] preview(60)` (`src/list.ts:180`); `-f` adds full content, `evidence:`, `check:`, `support:`, `model`, `group`, and trust label (`src/list.ts:212`). No dates, search, or topic grouping.

**Real store counts (read-only, 2026-12-30; no text copied)**:

- Global `harness-state.md`: 420 lines, 165,965 bytes, 93 items (`prompt` 37, `memory` 51, `skill` 4, `subagent` 1); `evidence` 93, `model` 93, `audience: shared` 33 (60 omitted = `model`), `scope` 0, `provenance: agent` 93, `support` 0, `check` 2; mtime `2026-12-30T15:27:20Z`.
- Project dir `harness-state/`: 32 `.md` files, 216,257 bytes, 176 items (total: 269 items, ~382 KB).
- Global lengths: `content` min 204 / med 748 / p90 2,044 / max 5,640 (sum 99,998); `evidence` min 177 / med 482 / p90 1,105 / max 1,660 (sum 54,246).
- Lines with `<`, `>`, or `&`: 86 global, 106 project; `</script` hits: 0.
- All 269 IDs match `h_<base36-ms>_<rand>` (`src/store.ts:155`); global range `2026-12-05` to `2026-12-30`.

## 2. Data source comparison

| Candidate | Freshness | Offline (no pi)? | Drift risk |
|---|---|---|---|
| (a) Durable layers via `parseDurable()` (`src/store.ts:997`) | Last export, `--commit`, or `autoImport` turn-end (`src/durable.ts:289`) | Yes | Low (reuses parser); drops timestamps and inactive items |
| (b) `exportDurable()` snapshot (`src/store.ts:844`) | Last manual single-file export | Yes, if written | Higher; extra artifact lags live state and layers; same format as (a) |
| (c) Live `getState().items` (`src/store.ts:135`) | Live on current branch; exact timestamps + inactive flags | No | None for branch; misses foreign projects unless imported |

**Choice**: default to **(c)** inside `/harness export-html` (exact dates, inactive option); add **`--durable`** reading **(a)** global + `PROJECT_DURABLE_DIR/*.md` for offline all-project browsing. Ignore (b) as a primary source because it adds no fields over (a).

## 3. Design evaluation

| Criterion | A: Static HTML (`/harness export-html [path]`) | B: Local server (`/harness serve [port]`) | C: JSON + separate viewer / TUI |
|---|---|---|---|
| UX | Double-click opens offline; sort, filter, search, group, expand evidence. Re-run to refresh. | Same UI; F5 refreshes live. Requires running process and port. | `file://` CORS blocks `fetch()`, forcing a file picker. TUI truncates 748-char items poorly. |
| Size | **S** — pure `src/viewer.ts` + thin handler in `src/harness.ts`. | **M** — adds `node:http`, port binding, `Host` check, shutdown hook (`UNVERIFIED`). | **S–M** — split contract or cramped TUI. |
| New deps | None (inline CSS/JS) | None (`node:http`) | None |
| Maintenance | Low — deterministic render + escape tests | Medium — sockets, Windows port races, localhost surface | Medium — two artifacts to keep in sync |
| Privacy | Medium — ~180–220 KB (global) or ~450 KB (all) file with local paths/quotes; mitigated by `~/.pi/agent/` default, warning, `--no-evidence` | Low–Medium — no disk copy, but local processes/tabs can hit `127.0.0.1:<port>` while running | Same as A if JSON written to disk |

## 4. Recommendation

**Recommend Design A (`/harness export-html [path]`).** It covers ~95 % of B's use cases (browse, filter, search, sort, group, inspect evidence) with no port, process, shutdown bug, or localhost attack surface. Its only gap is auto-refresh; re-running the command takes ~1 s. Revisit B only if browser write-back (`keep`/`drop`/`move`/`share`) is later wanted.

## 5. Topic grouping and date semantics

**Topic**: `HarnessItem` has no `topic` field (`src/types.ts:142-197`).

- *New `topic?: string` field*: touches `HarnessItem`, `Delta`, durable format, `src/schemas.ts`, and `test/schemas.test.ts`. `harness_mutate` is already 712/730 estimated tokens (`README.md:151`). Too costly for a read-only viewer.
- *Manual collections file*: drifts on create/delete/merge.
- *Deterministic rules (MVP choice)*: `project` slug when `scope === "project"`; else ordered keyword rules over `tokenize(content)` (`src/similarity.ts:16`) mapping into ~7 buckets (`git-ci`, `testing-ui`, `shell-windows`, `types-schema`, `models-prompts`, `workflow-docs`, `other`). Zero schema or prompt-token cost.

**Date**: `HarnessItem` stores `createdAt` (`src/types.ts:195`, set at `src/store.ts:222`, reset on import create at `src/store.ts:1250`) and `updatedAt` (`src/types.ts:196`, bumped at `src/store.ts:1221`, preserved on audience-only updates at `src/store.ts:255` and migration at `src/store.ts:725`). Optional `support.lastCitedAt`/`lastCheckAt` (`src/types.ts:114-137`) are absent in the current global file. Durable Markdown omits both timestamps (`src/store.ts:752-782`).

- **Live source**: show `updatedAt` (default sort) and `createdAt`, labeled `exact`.
- **Durable source**: decode `h_<base36-ms>_<rand>` (`src/store.ts:155`, 269/269 current IDs match) as `id-prefix (approx)` created date; fall back to file `mtime`. Never label inferred dates `updatedAt`.

## 6. MVP specification

- **Command**: `/harness export-html [path] [--durable] [--include-inactive] [--no-evidence]`
- **Default path**: `~/.pi/agent/harness-viewer.html` (outside repo cwd), written with `writeFileAtomic` (`src/atomic-write.ts:41`).
- **CSP**: `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">`. No external URLs or network calls.
- **Structure**:
  1. *Header*: title, source, ISO UTC timestamp, date-basis badge (`exact`/`approx`), privacy notice, counts.
  2. *Controls*: debounced substring search (`id`, `content`, `evidence`, `ownerModel`, `project`, `check`, `topic`); filters (`kind`, `scope`/`project`, `audience`, `ownerModel`, `provenance`, `active`); `group by` (`none|topic|kind|scope|model|audience|date-day`); `sort by` (`date-desc|date-asc|importance-desc|importance-asc|kind|id`); Reset.
  3. *Summary chips*: clickable kind/audience/topic filter counts.
  4. *Table*: `ID` (copy button), `Kind`, `Topic`, `Imp.` (`0.00` + bar), `Scope`, `Audience`, `Model`, `Trust`, `Date` (`YYYY-MM-DD`, ISO tooltip), `Status`, `Content` (240-char preview; click expands full text, evidence, check, support, timestamps).
- **Embedded data**: `<script id="harness-data" type="application/json">` parsed via `JSON.parse`; escapes `<`→`\u003c`, `>`→`\u003e`, `&`→`\u0026`, `\u2028`, `\u2029`. DOM uses `createElement` + `textContent` only (never `innerHTML` with item text).
- **View-model fields**: `id`, `kind`, `content`, `evidencePreview` (max 240 chars), `evidence` (omitted with `--no-evidence`), `evidenceTruncated`, `importance`, `active`, `ownerModel`, `audience` (`audienceOf()`), `scope`, `project`, `provenance`, `check`, `support`, `topic`, `topicSource`, `createdAt`, `updatedAt`, `dateValue`, `dateBasis`.
- **Excluded**: inactive items by default (`--include-inactive` opts in; absent under `--durable`), tombstones (`src/tombstones.ts:36`), model profiles (`README.md:682`), expanded full evidence on load, write actions.

## 7. Repository rules and constraints

From `.github/ai-review-instructions.md` and `C:\Users\Alessandro\source\pi\packages\AGENTS.md`:

- No `any` or new `as never` (`.github/ai-review-instructions.md:14`, Biome `noExplicitAny: "error"`).
- Startup budget (#36): no runtime `typebox`/`pi-ai` imports in `src/schemas.ts` or `src/entry.ts` (`.github/ai-review-instructions.md:16`); import `src/viewer.ts` only from lazy `src/harness.ts` (`src/entry.ts:133`).
- Register `export-html` in `ARG_SPECS` (`src/harness.ts:515`) so bad flags warn (`.github/ai-review-instructions.md:21`).
- No silent errors; report I/O errors via `ctx.ui.notify` (`.github/ai-review-instructions.md:19`).
- Preserve snapshot format, `peerDependencies` (`>=1.2.0`), and public API (`.github/ai-review-instructions.md:20,22`, `AGENTS.md:8-11`).
- No secrets in code or tests (`.github/ai-review-instructions.md:13`).
- Coverage: 95 % global statements (`vitest.config.ts:17`); target 100 % on pure `src/viewer.ts` (`.github/ai-review-instructions.md:15`).
- Add `CHANGELOG.md` `[Unreleased]` entry and keep `README.md` matching code; release via PR + `v*.*.*` tag (`AGENTS.md:17-55`).
- **Observed discrepancies**: `.github/ai-review-instructions.md:8` says `dist/` is committed, yet `.gitignore:3` ignores it and `git ls-files dist` is `0` (`package.json:69` builds in `prepack`) — run `npm run build` to verify, do not force-add `dist/`. `src/*.ts` has 0 `SPDX-License-Identifier` headers (MIT in `package.json:16`). `docs/MANUAL.md:220` still claims no build step.

## 8. Test plan

In `test/viewer.test.ts` (temp `HOME`/`USERPROFILE` via `test/setup.ts:25-29`):

1. **`toViewerItems`**: defaults, 240-char `evidencePreview`, `--no-evidence`, inactive opt-in.
2. **`deriveTopic` / `extractIdTimestamp`**: slug wins over keywords, fallback `"other"`, valid `h_<base36>` decode vs `file-mtime` fallback.
3. **Filter/sort helpers**: all filters, search, stable sorts.
4. **Escaping & completeness**: assert HTML contains every active id, omits inactive ids by default, escapes `<`, `>`, `&` (including `</script><script>alert(1)</script>`), emits strict CSP with no external URLs, and inline JS parses via `new Function`.
5. **Command wiring**: atomic write to default/explicit path, `checkRest` rejects `--unknown`/extras, `--durable` reads temp layers, empty store renders cleanly.
6. **Manual browser check (`UNVERIFIED` until run)**: open via `file://` headless; assert zero errors and working controls.

## 9. Risks and open questions

| # | Question / Risk | Proposed default ("ok" to accept) |
|---|---|---|
| 1 | Default source? | Live `getState().items`; `--durable` reads all layers (269 items) |
| 2 | Default output path? | `~/.pi/agent/harness-viewer.html` (outside repo cwd) |
| 3 | Evidence embedded? | Yes, 240-char preview + collapsed full text; `--no-evidence` omits |
| 4 | Topics? | Deterministic keywords + project slug; no schema change |
| 5 | Durable dates? | Decode `h_<base36>` (`approx`); fallback file `mtime` |
| 6 | Inactive items? | Excluded by default; `--include-inactive` opts in |
| 7 | Tombstones / profiles? | Out of scope for MVP |
| 8 | Privacy leak on share | HTML warning banner + notify note + `--no-evidence` |
| 9 | Broken inline JS | `new Function` test + headless browser check |

## 10. Estimate and MVP file list

**MVP (Design A)**: ~0.5–1 day (S).

- New: `src/viewer.ts`, `test/viewer.test.ts`.
- Edit: `src/harness.ts` (`SUBCOMMANDS`, `FLAGS`, `ARG_SPECS`, `case "export-html":`, `handleExportHtml`), `src/command-meta.ts`, `vitest.config.ts` (`100%` on `src/viewer.ts`), `CHANGELOG.md`, `README.md`.
- Untouched: `src/entry.ts`, `src/schemas.ts`, `src/types.ts`, `src/store.ts`, `package.json`.

**Follow-ups**: manual `viewer-topics.json` map (**S**); `--format json` export (**S**); optional `topic?: string` field if rules miss (**M**); Design B `/harness serve` only for browser write-back (**M–L**).
