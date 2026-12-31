# pi-continual-harness — Manual

**Version 0.25.x · the online self-improvement layer for the [pi](https://pi.dev) coding agent**

This is the complete reference manual for `pi-continual-harness`. It documents
every command, tool, config key, file format, and extension point, plus the
mental model, the safety properties, and day-to-day workflows.

> The [README](../README.md) is the short-form overview. This manual is the
> authoritative, exhaustive reference. The [ROADMAP](ROADMAP.md) records how the
> package got here.

---

## Table of contents

1. [Mental model](#1-mental-model)
2. [Installation](#2-installation)
3. [Quick start](#3-quick-start)
4. [The harness-state store](#4-the-harness-state-store)
5. [Commands](#5-commands)
   - [`/refine`](#refine)
   - [`/harness`](#harness)
6. [Model-facing tools](#6-model-facing-tools)
7. [The durable file format](#7-the-durable-file-format)
8. [Configuration](#8-configuration)
9. [Delta proposers](#9-delta-proposers)
10. [Autonomous features](#10-autonomous-features)
11. [Compositions](#11-compositions)
12. [Safety, audit & rollback](#12-safety-audit--rollback)
13. [Workflows & recipes](#13-workflows--recipes)
14. [Extension API](#14-extension-api)
15. [File & path layout](#15-file--path-layout)
16. [Defaults reference](#16-defaults-reference)
17. [Troubleshooting & FAQ](#17-troubleshooting--faq)

---

## 1. Mental model

`pi-continual-harness` (the "harness" for short) gives the pi agent a
**reset-free, online** optimizer: as you work, the agent can record durable,
reusable corrections — prompt notes, facts, skill descriptions, sub-agent specs —
and have them re-injected into context on later turns.

The design rests on three ideas:

1. **A unified, in-trajectory store.** One store holds four kinds of item. The
   store lives *in the session tree*, not in a database — every mutation is a
   session entry, so navigating the branch tree gives rollback for free.

2. **Structured CRUD deltas, never prose rewrites.** The unit of
   self-improvement is a small, evidence-backed `create` / `update` / `delete`
   delta. This prevents the "brevity bias" and "context collapse" failure modes
   of whole-prompt rewrites. Every `create` requires `evidence` grounding it in
   what actually happened.

3. **Compose, don't reinvent.** The harness owns *online optimization only*. It
   deliberately leaves deep *offline* refinement to **pi-reflect** and durable
   *storage* to **pi-mem**, and talks to each through a **durable markdown
   file**.

### The four components

Each item in the store has one of four kinds (the Continual Harness components):

| Kind | What it holds |
|---|---|
| `prompt` | Supplemental prompt notes — behavioral guidance for the agent. |
| `memory` | Memory facts — specific, durable facts about the project/world. |
| `skill` | Skill descriptions — reusable patterns, not one-task notes. |
| `subagent` | Sub-agent specs — descriptions of reusable sub-agent roles (stored as *data*, no live orchestration). |

### The importance fitness signal

Every item carries an `importance` in `[0, 1]`. Items below the floor
(**0.3**) can be pruned. Importance moves via explicit signals:

- **Up** — `/harness keep <id>` (+0.1), or the opt-in outcome loop (+0.03 by default when the agent cites the item).
- **Down** — `/harness drop <id>` (−0.1), or time-decay via `prune --decay <days>`.
- **Set** — a `harness_mutate` `update`/`create` delta (clamped to `[0,1]`).

### The two persistence layers

| Layer | Where | Lifetime | Purpose |
|---|---|---|---|
| **Session-scoped** (core) | session tree entries of type `harness-state` | the session branch | the authoritative live state; `/tree` rollback works here |
| **Durable** (seam) | `~/.pi/agent/harness-state.md` + `harness-state/<slug>.md` (per-item scope) | across sessions | the composition hand-off with pi-reflect / pi-mem |

The session layer is the source of truth at runtime. The durable file is a
**best-effort export/import** that closes the loop with offline tools.

### Model binding (per-model isolation)

Every item carries an `ownerModel` (`"provider/id"`, or `""` for an orphan)
and an **audience**. The audience decides which models the item is injected
for; the owner records who wrote it and never who may edit it.

- **`model` (the default)** is injected only for the exact model it belongs
  to, or for every model of its owner's group when the owner is in one (see
  *Model groups* below). One model's notes never leak into another's context,
  and a brand-new model id starts with only the shared items.
- **`shared`** is injected under every model, an unknown one included. One
  correction serves them all.

Binding is still at the exact id on purpose: a new version inherits nothing
but the shared items. Since 0.26.0 a lesson can be declared general on
purpose; before that every item was bound to its owner alone.

- **Stamping.** New items are stamped with the model driving the turn and
  with an audience: the delta's `audience`, else `crossModel.defaultAudience`
  (`"model"`). The model-facing tools cannot see the active model, so
  `before_agent_start` caches it (it always fires first in a turn, with the
  model); `harness_mutate` stamps creates from that cache, and direct-apply
  proposers stamp from the policy-resolved binding key (see *Virtual models*
  below).
- **Injection.** `before_agent_start` resolves and caches the binding key and
  adopts orphans; the block itself is rendered by the `context_with_system`
  handler on **every provider request** (pi ≥ 0.99): a **selected subset** of
  the items visible to the resolved key (the `shared` items plus the ones it
  owns), importance-ordered and capped per kind + by a token budget, on by
  default (see [§8 → Injection selection](#injection-selection-on-by-default)).
  Because the render is per-request, a mid-run `harness_mutate` shows up on
  the very next request. An unknown model is injected the `shared` items only,
  and when there is nothing to inject the extension does not own the
  transcript at all.
- **Open maintenance.** Any model can update, deactivate or delete any item,
  whatever model owns it. Why: any model can be injected a `shared` item, so
  the model that notices it is stale must be able to fix it. The batch's
  `harness-state` entry records the acting model and the owner of every
  touched item (the `mutation` record, see [§12](#12-safety-audit--rollback)),
  and the `harness_mutate` result names them. `crossModel.enabled: false`
  restores the pre-0.26 owner check. Nothing is dropped silently then: the
  `/refine` prompt carries no audience rule, and `harness_mutate` says so in
  its result when it ignores an `audience`.
- **Migration.** At session start, items without an audience are stamped
  `"model"` in ONE audited entry. No other field changes, so decay and trust
  are unaffected. See [§4](#4-the-harness-state-store).
- **Virtual models (pi ≥ 0.99).** When a **virtual model** (a router extension,
  `api: "pi-virtual"`) is selected, `ctx.model` names the *router*, not the
  model answering. The `"virtualBinding"` config key picks the key:
  `"virtual"` (default) keys the selection itself; `"physical"` keys the
  *physical* model behind the latest successful response on the branch (same
  semantics as pi's own model-change resolution), so physical-model notes
  survive a router. Before the first response under `"physical"` the key is
  unknown: creates stay orphans and are adopted on first contact, and only
  the `shared` items are injected. See [§8 → Configuration](#8-configuration).
- **`harness_list`** defaults to the active model's **view** (the `shared`
  items plus its own); `model: "*"` for all, or an explicit `"provider/id"`
  for that model's view.
- **Orphan adoption.** Items with no owner (legacy snapshots, old durable
  files, or created while the model was unknown) are adopted by the active
  model on first contact (the next `before_agent_start`), and that adoption
  is persisted as a normal `harness-state` entry (branchable via `/tree`).
  This is how a store from before model binding becomes per-model bound with
  no manual steps.
- **Durable round-trip** preserves the owner (a `model:` line per item) and
  the audience (an `audience: shared` line for shared items); untagged items
  import as orphans and are adopted on first contact. The file switches the
  audience only through an explicit line: `audience: shared` shares,
  `audience: model` un-shares, and an item without the line keeps its live
  audience. An older durable file therefore never un-shares anything (see
  [§7](#7-the-durable-file-format-layers)).
- **Moving a lesson between the two audiences.** `/harness share [--all]`
  opens model-bound items to every model;
  `/harness adopt --from <provider/id> [--all]` copies another model's items
  here. Both are explicit, manual and reviewable (see [§5](#harness)).
- **Model groups** (the second PR on issue #51). A group of models shares
  ONE harness of `model` items:

  ```json
  "crossModel": { "modelGroups": { "glm": ["zai/glm-5.3", "zai/glm-5.3-flash", "zai/glm-5.4"] } }
  ```

  - **Effective key.** A `model` item owned by a member is injected under, and
    maintainable from, every member. The group is the isolation boundary, and
    it holds one copy of each lesson.
  - **No migration.** `ownerModel` keeps naming the exact creator and the
    store does not change: the group is a lens over the config. Why: removing
    the group restores the exact isolation, and `/tree` and the audit keep
    saying who wrote an item. One limit: a dedupe merge run inside the group
    is a real mutation (one audited entry, `/tree` covers it).
  - **Items from before the group widen at once.** Per-model copies that
    earlier `/harness adopt` runs left behind then render together.
    `/refine --proposer dedupe` merges them per group, and `/harness status`
    points at them with its `group-duplicates` hint.
  - **One group per model.** A model listed in two groups merges them
    transitively. Why: every pairing the config declares then holds. The
    group declared first names the merged group. Session start warns once
    about the merge, and `/harness status` lists it with the absorbed ids.
  - **Unchanged.** `shared` items still reach every model, an ungrouped model
    sees its own items and the `shared` ones only, and two groups do not see
    each other's `model` items.
  - **The kill switch wins.** With `crossModel.enabled: false` the groups are
    ignored.
  - **Keys follow `virtualBinding`.** The group holds binding keys: put the
    router id in it under `"virtual"`, the routed models under `"physical"`.

Manual commands (`export`/`import`/`keep`/`drop`/`prune`/`push-mem`/`share`/
`status`) operate on the whole store by design. The audience rule is enforced
only where content would otherwise flow automatically (injection, the default
`harness_list` view, the lessons digest, the outcome loop).

---

## 2. Installation

Requires **pi ≥ 1.2.0** (peer dependency). The adopted extension events —
`context_with_system`, actionable `turn_end` boundaries, the
`before_agent_start` `messageType` union — and the `sendUserMessage`
`deliverAs` contract (required in the widened busy window) all ship by 1.2.0.

```
pi install npm:pi-continual-harness
```

Or, to run from source, drop `src/index.ts` into `~/.pi/agent/extensions/` (pi
loads raw `.ts` at runtime — there is no build step).

The package ships raw TypeScript; no compilation is needed.

### Verify

```
/harness status        # should report 0 active / 0 total, durable: none
                       # (plus zero-state first-steps guidance)
```

Then optionally run `/harness setup` (see
[§5](#setup---preset-name---yes)) to pick a config preset instead of
hand-editing `harness.json`.

---

## 3. Quick start

Three steps to your first self-improvement:

```bash
# 1. install
pi install npm:pi-continual-harness

# 2. work normally for a while, then ask the agent to self-improve
/refine

# 3. (optional) snapshot to the durable file so pi-reflect can edit it offline
/refine --commit
```

After `/refine`, the agent reviews the last 25 turns and proposes
evidence-backed deltas via the `harness_mutate` tool. Accepted items are
injected into the system prompt on the next turn as a structured block, and the
session tree records a rollback point.

---

## 4. The harness-state store

The store (`src/store.ts`) is the heart of the package. It is:

- **Module-scoped and synchronous** — mutations cannot interleave inside a single
  operation.
- **Rebuilt on every `session_start`** from the last `harness-state` snapshot in
  the current branch, so it always tracks the active branch.
- **All-or-nothing per batch**: `applyDeltas` rolls back on any failure, a
  persist that throws included. State and version return to their pre-batch
  values, so nothing lives in the store without its entry.
- **Audience migrated once**: on `session_start`, right after the rebuild,
  every item without an `audience` is stamped `"model"` in ONE audited
  entry. Nothing else changes: no `updatedAt` bump and no provenance flip, so
  decay and trust treat the items exactly as before. A missing audience
  already reads as `model`, so the stamp changes no behavior; it only makes
  the field explicit. The run is idempotent, quiet when there is nothing to
  stamp, and skipped with `crossModel.enabled: false`. If the entry cannot be
  persisted, a warning says so and the next session start retries.

### The item shape

```ts
interface HarnessItem {
  id: string;          // "h_<base36 time>_<random>", e.g. h_lz3k9p2_a1b2c
  kind: ComponentKind; // "prompt" | "memory" | "skill" | "subagent"
  content: string;     // the note / fact / description / spec text
  evidence: string;    // why this item exists, grounded in the trajectory
  importance: number;  // [0,1] fitness; < 0.3 is prune-eligible
  active: boolean;     // injected into the system prompt when true
  ownerModel: string;  // "provider/id": the model that created it ("" = orphan)
  audience?: Audience; // "shared" = injected for every model; absent or "model" = its owner's key (that model, or its model group)
  scope: "global" | "project"; // which durable LAYER the item exports to (never filters injection)
  project?: string;    // project slug; set iff scope === "project"
  createdAt: number;   // epoch ms
  updatedAt: number;   // epoch ms — touched by bumps/decay; decay proxy
}
```

### The delta shape

The unit of mutation (see [`src/types.ts`](../src/types.ts)):

```ts
type Delta =
  | { op: "create"; kind: ComponentKind; content: string; evidence: string; importance?: number;
      ownerModel?: string; scope?: "global" | "project"; audience?: "shared" | "model" }
  | { op: "update"; id: string; content?: string; evidence?: string; importance?: number; active?: boolean;
      ownerModel?: string; scope?: "global" | "project"; audience?: "shared" | "model" }
  | { op: "delete"; id: string; reason: string };
```

`scope` on a delta is optional and normally managed by `/harness move` /
`/harness split`; `"project"` without an explicit slug is stamped server-side
with the session's cwd slug. A slugless project scope throws (and the batch
rolls back) — a project item without a slug could not be placed in any layer.

`audience` is optional on `create` and `update`. On a `create` it is the new
item's audience; when the delta omits it, the writing surface applies
`crossModel.defaultAudience` (`"model"` unless set), `harness_mutate` and
direct-apply proposers alike. On an `update` it
switches the audience, and an omitted value keeps the current one. An item
moved to `"model"` stays with the owner it already has. Why two fields:
`ownerModel` records who wrote the item and is never model-settable, while
`audience` is the model's to declare, because only the writer knows whether
a lesson is model-specific.

### How state persists in the session

Every mutating operation calls a `persist(snapshot, version, audit?)` callback
that the caller supplies. In practice this callback is
`pi.appendEntry("harness-state", { state, version })`, which writes a snapshot
into the session tree. A delta batch (`harness_mutate`, a direct-apply
proposer, `/harness move`, `/harness share --all`) and the one-time
audience migration add a `mutation` record that names the acting model and
every touched item with its owner and audience (see
[§12](#12-safety-audit--rollback)); every other entry is a plain snapshot.
On `session_start`, `reconstruct()` scans the current
branch and takes the **last** `harness-state` snapshot. Because pi's tree
branches at any entry, `/tree` lets you resume from *before* any refinement —
that is the entire rollback mechanism.

---

## 5. Commands

The package registers two commands: `/refine` (the optimizer) and `/harness`
(durable I/O + importance hygiene).

### `/refine`

```
/refine [lookback-turns] [--commit] [--proposer <name>] [--threshold <t>]
```

The online self-improvement command. Reviews recent trajectory evidence and
proposes evidence-backed CRUD deltas.

| Argument | Default | Range / values | Meaning |
|---|---|---|---|
| `lookback-turns` | `25` | `1`–`200` (clamped) | how many recent turns to review |
| `--commit` | off | flag | also export durable state after refining |
| `--proposer <name>` | `steering` | `steering` \| `dedupe` \| any registered name | which [proposer](#9-delta-proposers) runs |
| `--threshold <t>` | *(config)* | `0 < t ≤ 1` | one-shot dedupe similarity threshold for this run (overrides `dedupe.threshold`; ignored by other proposers). Invalid values are ignored with a warning. |

**Flow:**

1. Gathers trajectory evidence from the current branch (recent user+assistant
   messages, capped at **16000 bytes**, truncated if longer).
2. Resolves the proposer (from `--proposer`, else the `proposer` config key,
   else `steering`). **Unknown names fall back to `steering`.**
3. Calls `propose({ evidence, state, lookback, config, lessons })` with a **defensive copy** of
   state (proposers cannot mutate the live store) and the loaded config (so
   proposers read tuned knobs without file I/O). `lessons` is the
   evidence-gated digest of past refine outcomes + support signals (see
   `/harness lessons` below) — empty when nothing is supportable, so a fresh
   store's prompt is unchanged.
4. If the proposer returns `deltas`, they are applied directly (persisted via a
   `harness-state` entry → `/tree` rollback covers them).
5. Writes a `harness-refinement` **audit entry** recording `lookback`, `commit`,
   `source` (`manual`|`auto`), `proposer` (which ran), `applied` (count), and the
   `rationales`.
6. If `--commit`, flushes current state to the durable file first.
7. If the proposer returned a `steeringMessage`, sends it as a user message —
   the agent then reasons and calls `harness_mutate` itself (the default path).

**Examples:**

```
/refine                    # last 25 turns, steering proposer, no durable flush
/refine 50                 # last 50 turns
/refine 25 --commit        # also write ~/.pi/agent/harness-state.md
/refine --proposer dedupe  # rule-based dedupe, no model reasoning
/refine 25 --commit --proposer dedupe
/refine --proposer dedupe --threshold 0.75  # looser match for this run only
```

> **Why a steering message as the default?** It reuses the existing agent loop
> (no nested/hidden model call), is model-agnostic, and keeps every delta
> visible and reviewable in the transcript. A dedicated-model proposer is
> supported by the interface but intentionally not shipped — hidden model spend
> is a tradeoff kept as a separate decision (see [ROADMAP](ROADMAP.md)).

> **Scope buckets + lessons.** The steering prompt classifies every proposed
> create as **invariant** (cross-domain agentic behavior → `scope: "global"`)
> or **domain-specific** (project knowledge → `scope: "project"`), and appends
> the lessons digest when one exists (Harness², arXiv 2610.14224 — see
> [`lessons`](#lessons)).

> **Audience rule.** Since 0.26.0 the prompt carries one rule about who a
> create is for: set `"audience": "shared"` on a lesson that holds for every
> model (toolchain, workflow, owner preferences), and leave it out for a note
> about this model's own quirks. Why: creates default to `model`, so a
> general lesson would stay local whenever the improver forgets to declare
> it. With `crossModel.enabled: false` the rule is omitted, because
> `harness_mutate` would ignore the field.

> **Cross-package findings.** The prompt also carries a short section (on by
> default, `issueProposer.refineHint`) telling the agent that a finding about
> a **different package** is an upstream issue, not a local lesson, and to
> offer [`propose-issue`](#propose-issue-id) instead of storing a fix here.
> `false` restores the pre-0.25.0 prompt byte for byte.

### `/harness`

```
/harness <subcommand> [args]
```

Durable I/O and importance hygiene. The command registers argument
autocomplete (`getArgumentCompletions`): typing `/harness ` opens a filtered
menu of subcommands with a one-line help each; one level deeper it completes
flags (`--prune`, `--decay`, `--all`, `--kind`, `--model`, `--from`,
`--audience`, `--preset`, `--yes`, `-f`, `--scope`, and the `serve` flags),
`--kind` / `--model` / `--from` / `--audience` / `--preset` / `--scope` values,
`move` scopes, `serve stop`, and
`keep`/`drop`/`move`/`propose-issue` item ids straight from the live store.
Path arguments intentionally get no menu (use editor path completion).

Subcommands:

#### `status`

```
/harness status
```

A read-only, single-notify report in three bands on top of the classic
counts. **Counts** come first: whole-store active/total broken down by kind
(status is a whole-store command), the scope split (`X global / Y project`),
the audience split (`X shared / Y model`), an `Owners:` tally of each owner's
active items, what the active model is injected (`Visible to [key]: …`), and
**both durable layers**' presence and last-modified time (the global file +
the current project's file). With a model known, the first lines look like
this:

```text
Harness: 21 active / 21 total — prompt 3, memory 18, skill 0, subagent 0 — scope 18 global / 3 project — audience 12 shared / 9 model.
Owners: zai/glm-5.4 (14: 10 shared, 4 model), zai/glm-5.3 (4: 2 shared, 2 model), cheapestinference/deepseek-v4.1-flash (3: 3 model).
Visible to [zai/glm-5.4]: 16 active (12 shared + 4 own) across 3 model(s).
```

The `Owners:` line counts each owner's active items, most first, and splits
them by audience. Every owner prints its class breakdown, whatever it holds.
The `Visible to` line is the active model's **view**, the set `harness_list`
returns by default: the shared items plus its own.

While [model groups](#model-binding-per-model-isolation) are configured, a
`Groups:` line follows `Owners:`, and `Visible to` names the active model's
group:

```text
Owners: zai/glm-5.3 (4: 1 shared, 3 model), zai/glm-5.4 (14: 14 model), cheapestinference/deepseek-v4.1-flash (3: 3 model).
Groups: glm (zai/glm-5.3, zai/glm-5.3-flash, zai/glm-5.4) holds 17 model-bound item(s) as one harness.
Visible to [zai/glm-5.4] in group glm: 18 active (1 shared + 14 own + 3 group) across 3 model(s).
```

Each group lists its members and how many model-bound items they hold as one
harness. A group that absorbed other groups, because models were listed in
more than one of them, says so:
`(includes "fast": a model is listed in more than one of them)`. In the
`Visible to` line, `own` counts only the active model's own items and `group`
the other members'. A model in no group keeps the plain line.

**Impact** is derived on the fly from this session branch's audit trail
(`harness-state` snapshots + `harness-refinement` entries) by reusing the
corpus lifecycle classification — no new persisted state, nothing mutated:

- **Runs**: how many `/refine` runs the branch records, split manual vs
  auto-refine.
- **Items**: `created` (appeared in a snapshot — `/refine`, `harness_mutate`,
  or import alike), `updated` (direct-apply proposer batches; a lower bound —
  steering-path content edits don't change importance, so snapshot diffs
  can't see them), `kept`/`dropped` (the ±0.1 bumps), `cited` (outcome-loop
  promotions, classified with the *configured* bump), `pruned` (removed
  below the importance floor), `deleted` (removed at/above it), and `merged`
  (dedupe merges, from the "merged into h_…" delete reasons).

The `Impact:` line is followed by a `For [provider/id]: …` line attributed to
the active model's items — lifecycle events **and** direct-apply update/merge
ops (mirroring the `Visible to` annotation in the counts band). The key follows
the configured `virtualBinding` policy, so under `"physical"` with a virtual
selection the bands report the routed physical model, not the router id.
The branch's first snapshot diffs against an implicit **empty baseline**, so
a fresh session's first create batch (or auto-import) counts its items as
created.

**Injection** summarizes what the harness delivered this session (in-memory,
reset on `session_start`): renders that served items, items surfaced, the
last block's estimated-token usage vs `injection.maxTokens`, how many of the
surfaced items were **agent-authored** (the unverified share of what you are
actually reading), and how many items the selection policy dropped. When
unverified items without support exist, a **Trial** line counts them and
points at the confirm (`/harness keep <id>`) and expire (`trialDecay`)
paths.

When the store has **0 active items**, the counts are followed by zero-state
guidance (run `/refine` after a working session; MANUAL §3's Quick start)
instead of bare zeros. Finally, one rotating **hint** line cross-promotes an
under-discovered feature that applies right now (classifier gate, outcome
loop, `push-mem`, `remindRefine`, `split`, `trialDecay`, `share`), never
the hint shown on the previous call. The `share-backlog` hint suggests
`/harness share` when two or more separate harnesses (models, or model
groups) own model-bound items, no active item is shared yet, and cross-model
items are on. The `group-duplicates` hint suggests `/refine --proposer dedupe`
while two models of one group hold the same lesson. The report builder is pure
and exported (`buildStatusReport`/`renderStatusReport`, plus the hint library in
`src/hints.ts`) so companions reuse the same copy source.

#### `check [id]`

```
/harness check            # run every check-carrying active item's command
/harness check h_1abc     # run one item's check
```

The **explicit** check runner (0.24.0): executes `check` commands on demand
and records the outcomes as support (`passes`/`fails`, `lastCheckOk`) —
exit 0 is earned support, a fail flags the item in the digest and status.
Unlike the automatic path this is a human action, so it runs **any** item's
check, agent-authored included (the automatic path at `/refine` is
trusted-only). Bounded by `checks.timeoutMs`; ignores `checks.enabled`.
See [Deterministic checks](#deterministic-checks-prose--code-graduation) in
the README for the full model.

#### `list [-f] [--kind <kind>] [--scope <global|project|all>]`

```
/harness list                    # compact rows, this session's layers
/harness list -f                 # full text + evidence per item
/harness list --kind memory      # one kind
/harness list --scope all        # every item, foreign-project included
/harness list --audience shared  # shared items only (--audience model: the rest)
```

The read view of the store (issue #31): what `/harness status` counts, but
with the actual text — so `/refine` reviews, `/harness move`/`split`
decisions, and keep/drop nudges no longer need an agent turn or a trip to
the layer files. Read-only: no store mutation, no durable writes, one
notify.

Default output is one compact row per item (id, kind, importance, scope,
a `shared` chip for shared items, and a ~60-char preview), ranked
importance-first (ties keep store order, the same stable policy as injection
selection). Inactive items are marked `(inactive)`. A shared row reads
`[h_x] memory   0.62 global shared <preview>`. `-f` switches to the
`harness_list`-style full rendering, extended with the scope: complete text
plus the evidence line, with `shared` for shared items, the owner model, and
`global` / `project "slug"` in the parenthetical. `-f` also appends
a `support:` line (`cited 3×, kept 1×, dropped 0×`-style, only the
non-zero signals, plus `check ok`/`check failed`/`recreated` counts) once an
item has feedback — see [`lessons`](#lessons).

Scope semantics mirror the durable layers:

- **default** — global + the active project's items: the same set layered
  `/harness import` reads for this cwd. Items scoped to a *different*
  project are hidden and counted in a trailing note (re-run with
  `--scope all` to see them) — hidden, not missing, and the note appears
  on empty results too, so a store whose matching items are all foreign
  never reads as a plain filter miss. (Layered `/harness export` writes
  more than this view shows — every project layer with active items,
  foreign included; see `export` below.)
- **`--scope global`** — global-scope items only.
- **`--scope project`** — every project-scoped item, foreign included; rows
  carry the slug.
- **`--scope all`** — everything.

**Audience** is the filter's sibling for the other per-item dimension. Scope
says *where an item lives*; audience says *which models it is injected for*
(`shared` items under every model, `model` items only under their owner).
`--audience <shared|model>` keeps one of the two and combines with `--kind`
and `--scope`. On a non-empty result the header adds the audience counts and
an owner tally of exactly the rows it lists:

```text
Harness list: 5 item(s) — scope global + project "my-proj" — audience: 2 shared, 3 model — owners: a/x (3: 1 shared, 2 model), b/y (2: 1 shared, 1 model) (compact; -f for full text).
```

While [model groups](#model-binding-per-model-isolation) are configured the
header ends with a `groups:` segment, on every result:
` — groups: glm (zai/glm-5.3, zai/glm-5.3-flash, zai/glm-5.4)`. A `-f` row
names the group of a `model` item right after its owner
(`model zai/glm-5.3, group glm`). Compact rows are unchanged.

An empty store gets zero-state guidance (first steps), an empty *filter*
result explains what the store holds instead (kind tallies), and invalid
`--kind`/`--scope`/`--audience` values — like any unexpected argument — warn
rather than silently listing unfiltered. The selection/rendering core is pure
and exported (`selectListItems`/`renderListReport` from `src/list.ts`).

#### `serve [stop] [--port <n>] [--host <h>] [--no-open] [--durable] [--include-inactive] [--no-evidence]`

```
/harness serve                        # the OS picks a free port; the URL is printed
/harness serve --port 8765            # listen on 8765 (EADDRINUSE is an error, never a fallback)
/harness serve --durable              # plus every project's layer file, as read-only rows
/harness serve --include-inactive     # inactive items too
/harness serve --no-evidence          # withhold the evidence text from the page
/harness serve stop                   # shut the running viewer down
```

The store viewer (0.30.0): a small HTTP server inside the running session,
reachable on `127.0.0.1` only, that renders the store as one page in a
browser. `GET /` is the page, `GET /api/items` the view model, and
`POST /api/action` the one write path. The command prints the URL and sets
the footer status `viewer <url> (/harness serve stop)`. pi offers extensions
no hook that opens a browser, so open the URL yourself; `--no-open` is
accepted and changes nothing today.

**Why a server and not a static file.** The page can write back. That is the
whole point of this design: a file on disk could show the store, but every
edit would then need a hand-written delta. Here a button click is one
`applyDeltas` batch over the session's own `makePersist`, so the change
lands on the session branch as an audited `harness-state` entry, exactly
where `/harness keep` or `/harness move` puts it, and `/tree` undoes it.

The page offers:

- **Search** (id, content, evidence, owner, project, check, topic), filters
  for kind, scope, project, audience, model, trust, status and source, six
  sort orders and grouping by topic, kind, scope, model, audience or day.
  The view lives in the URL, so a reload keeps it and a link reproduces it.
- **A detail row per item**: full text, evidence, check, support counters,
  timestamps, and for a durable row its layer.
- **Keep** / **Drop**: importance ±0.1, counted in `keeps` / `drops`, the
  same effect as `/harness keep|drop`.
- **Edit**: the content only. Evidence is never editable from the page, and
  the trust class does not move: the viewer is an owner surface and passes no
  actor and no `authoredBy`, so `applyOne` leaves `provenance` exactly as it
  was (a trusted item stays trusted, an agent-authored one stays unverified).
- **Move**: the audience (`shared` / `model`) and, optionally, the owner
  model. While `crossModel.enabled` is `false` the page hides the button and
  the API answers 409 with the sentence `/harness share` shows.
- **Delete**: agent-authored items only. For an owner-authored item the
  button is disabled and the API answers 403 with a note to drop it from a
  session instead, so no click in a browser tab removes a trusted note.

Guards on every request (all pinned by `test/serve.test.ts`):

- **Binding**: `127.0.0.1` only. `--host` accepts that one value and refuses
  every other, loopback names included.
- **Host header**: `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`
  of this server, nothing else. A page on another origin that resolves its
  own name to the loopback address still sends that name, and gets 403.
- **Writes**: `Content-Type: application/json`, an `Origin` equal to
  `http://<host>` or none, at most 64 KiB, no unknown field, a known action.
  A cross-site form post fails the content type; a cross-origin fetch fails
  the preflight it would need.
- **Reads**: no GET mutates. Durable-only rows answer 405 to every action.
- **Page**: `default-src 'none'; script-src 'unsafe-inline'; style-src
  'unsafe-inline'; connect-src 'self'` (as a header and a meta), item text
  rendered through `textContent` only.

`--durable` reads the layer files once, at start: the global file and every
`<slug>.md` of the project directory. An item the live store does not hold
appears as a read-only row with an approximate date (decoded from its id,
else the file's mtime); a live item always wins over its durable copy. Run
`/harness serve stop` and `serve` again to see a later `/harness export`. An
unreadable layer is skipped and reported in a warning.

Two rules about the server itself:

- **One per session.** A second `/harness serve` while one runs reuses it,
  repeats its URL and says that the new flags were ignored. Stop it first to
  change them.
- **It ends with the session.** `session_shutdown` (quit, reload, new,
  resume, fork) closes the socket, and `/harness serve stop` closes it on
  demand. The port is free once the command answers.

#### `export [path]`

```
/harness export               # layered: partition items into their scope's file
/harness export ./snapshot.md # full single-file snapshot (both scopes, tagged)
```

Without a path, writes **both layers** from each item's own scope: global items
to `~/.pi/agent/harness-state.md`, project items to
`~/.pi/agent/harness-state/<slug>.md` (one file per slug among the active
items; the current project's file is also rewritten when it exists, so
deleting its last item empties the layer instead of leaving a stale file that
import would resurrect). With an explicit path, writes a full snapshot of all
active items to that one file (project items carry a `scope:` sub-line so the
copy round-trips). Inactive items are never exported.

#### `export-corpus [path]`

```
/harness export-corpus            # ./harness-corpus/<yyyy-mm-dd>/
/harness export-corpus ./my-corpus
```

Writes the **calibration corpora** defined by the pi-reflex consumer contract
(§4) from *this session branch's* audit trail:

- `dedupe-pairs.jsonl` — one record per compared item pair. Merged pairs are
  ground-truth `dup` records (keeper/duplicate contents + the run's overlap,
  parsed from delete reasons); same-key-field pairs the planner did **not**
  merge with token overlap in `[0.3, 0.6)` are `not_dup` candidates flagged
  `needs_review` (the threshold decided, not a human). The key fields are
  the dedupe proposer's (since 0.26.0: kind, audience pool, durable layer),
  so a `shared` pair owned by two models can appear; its record then carries
  both owners.
- `lifecycle.jsonl` — one record per item event, classified from consecutive
  `harness-state` snapshot diffs (the branch's FIRST snapshot diffs against
  an implicit empty baseline, so a fresh session's first create batch is
  recorded): `created` · `kept` (+0.1) · `dropped` (−0.1)
  · `cited` (small positive bump — the opt-in outcome loop) · `pruned`
  (removed below the importance floor) · `deleted` (removed otherwise).
  Contents are sha256-hashed, not carried.

Local file writes only — a contract invariant: nothing leaves the machine
unless you push it. The pure core (`buildCorpus`) is exported from the package
entry for offline use on exported sessions.

#### `import [--prune] [path]`

```
/harness import               # layered: global file + current project file
/harness import --prune
/harness import ./snapshot.md # single file
```

Without a path, reads **both layers** (global first, then the current
project's file — the project layer wins id collisions) and merges them in ONE
pass, so `--prune` drops only items absent from **every** layer (union
semantics). Items without a `scope:` sub-line adopt the layer they were read
from (the global file → global; a project file → that project). With an
explicit path, single-file semantics; the layer default is derived from the
path (see `defaultScopeForPath`). Then:

| Situation | Result |
|---|---|
| Parsed item's `id` matches an existing item | **UPDATE** in place. Durable wins on `content`/`evidence`/`importance`/`owner`/`scope`. It wins on `audience` only through an explicit `audience:` line; an item without the line keeps its live audience. The item is reactivated and `createdAt` preserved. When nothing differs the update is a **NO-OP** (no persist; repeated imports are tree-silent). |
| Parsed item has a new/foreign id | **CREATE** (id kept if it matches `/^h_/`, else a fresh id is generated). The audience is stamped explicitly: the line's value, else `model`. |
| Store item absent from the file(s) | **KEPT** by default. With `--prune`: dropped **only if** it was active before the import (inactive items are *always* preserved — they can never have been "deleted" by pi-reflect, since the export never contains them). |

`--prune` therefore makes the layer(s) the source of truth: everything active
not in them is removed. Without it, import is purely additive/reconciliatory.
Returns counts of `imported`, `created`, `updated`, and (with `--prune`) `pruned`.

**Missing file(s)** → warning, no-op (run `/refine --commit` or `/harness export` first).

#### `move <id> <global|project>`

```
/harness move h_lz3k9p2_a1b2c project
/harness move h_lz3k9p2_a1b2c global
```

Moves an item between durable layers. `project` is stamped with the **current
session's slug** (from `ctx.cwd`). Applied as an audited `update` delta —
rollback-able via `/tree`, visible in the transcript. Run `/harness export`
afterwards to update the layer files (or have `"autoImport": true` do it on
the next `turn_end`).

#### `split`

```
/harness split
```

Agent-mediated classification (the interactive split wizard): sends a steering
message listing every **active** item and asking the agent to decide `global`
vs `project` for each, applying the result as ONE `harness_mutate` batch of
scope-only update deltas. The model's `harness_mutate` call is visible,
audited, and `/tree`-rollback-able; the command itself mutates nothing.
Everything with an empty store → warning.

#### `adopt --from <provider/id> [--all]`

```
/harness adopt --from anthropic/claude-4.5            # agent filters, then copies
/harness adopt --from anthropic/claude-4.5 --all      # copy everything, no filter
```

The reviewable path for carrying **owned** items across models (a new model
id starts with only the `shared` items; orphan adoption only covers *unowned*
items). Collects the source model's **active** items
(importance-ordered, capped to the **20** best — matching `harness_mutate`'s
per-call delta limit so the whole adoption fits ONE audited batch) and sends
a steering message asking the agent to classify each item:

- **generalizes** — model-agnostic knowledge (engineering practices, user
  preferences, project facts) → adopted;
- **stays** — specific to the source model (its quirks, formatting
  preferences, failure modes) → skipped.

`--all` skips the filter and adopts everything. The agent then applies ONE
`harness_mutate` batch of **create** deltas:

- **Copy, not move** — the source model's harness is never touched (no
  cross-model data loss); adopted copies get fresh ids.
- **Stamped to the active model** — `ownerModel` is not model-settable, so
  creates bind to the model driving the turn (the adopter) automatically.
- **Verbatim + annotated** — content, kind, importance, and durable scope are
carried over unchanged; the evidence gains `(adopted from <provider/id>)`.
The filter decides *whether* an item transfers, never rewrites it.

The whole path is visible end-to-end: steering message in the transcript,
audited `harness-state` entry, `/tree` rollback. Guards: missing `--from`,
empty store, unknown model (the warning lists the models actually present,
with counts), and adopting from the active model itself — compared against
the **resolved binding key** (`virtualBinding`-aware: under `physical` a
router selection adopts as the routed model, so the guard sees the same key
create-stamping uses) — all warn and do nothing. A source that shares a
[model group](#model-binding-per-model-isolation) with the active model is
refused the same way: every model-bound item of that source is injected here
already, and the message names the group.

Three store-level filters run before the batch cap (review #25):

- **Shared source items are skipped, never copied** (0.26.0, issue #51),
  while `crossModel.enabled` is true. Every model is injected a `shared` item
  already, so a copy would only add a model-bound duplicate that no dedupe
  run can merge (a shared item and a model item never pool). The notification
  reports the skip count. With the switch off the adopter is not injected
  those items, so they are offered like any other source item.
- **Foreign-project items are skipped, not re-stamped.** Adopting an item
  scoped to project A from a session in project B would stamp the copy with
  B's slug, silently moving A's project facts into B's durable layer —
  adopt them from a session in that project instead. The notification
  reports the skip count.
- **Already-owned content is skipped.** An exact-content item owned by the
  adopter, or by ANY model of the adopter's [model
  group](#model-binding-per-model-isolation), never consumes a cap slot, so
  re-running `/harness adopt` against a source larger than the cap reaches
  NEW items instead of re-selecting the same highest-importance ones forever.
  Under groups the skip reads `already held by group "glm"` in the notify, and
  the prompt says that an item any member owns is already injected here. The
  filter compares content, not meaning: a reworded copy still reaches the
  prompt, which asks the agent to skip a lesson the group already holds in
  other words (`harness_list` shows the whole harness). What slips through
  the agent merges at the next `/refine --proposer dedupe`.

Importance is listed per item at **full precision** (no rounding) — the
agent copies it verbatim, so an adopted copy keeps its exact ranking
against existing items in injection selection. When every candidate is
filtered out, the warning attributes each skip ("N already owned, M scoped
to another project").

`--from` values complete from the model keys in the store. Overlaps
between the two models' items afterwards are the dedupe proposer's job:
`/refine --proposer dedupe`. No automatic adoption exists — explicit,
manual, reviewable only.

Adopted copies are **model-bound**: they belong to the active model like any
other create. When the lesson is not about the source model at all,
[`share`](#share---all) is the shorter path, because it opens the item itself
to every model instead of copying it. Copies left behind by an older adoption
(the same lesson owned by several models) are exactly what `share` asks the
agent to collapse.

#### `share [--all]`

```
/harness share            # steer the agent to share what generalizes
/harness share --all      # share every active model-bound item now, no filter
```

The reviewable path for opening **model-bound** lessons to every model
(issue #51). Since 0.26.0 an item has an audience: `model` items are injected
only under their owner, `shared` items under every model (see
[§1 → Model binding](#model-binding-per-model-isolation)). New items default
to `model` on purpose, so a lesson that is not model-specific at all (a
toolchain fact, a workflow, an owner preference) stays local until someone
declares it general. `/harness share` is that declaration.

**Candidates** are every **active model-bound** item, whatever owner or
durable scope it has, most important first. Shared items are done, and
inactive ones inject nowhere, so neither is a candidate.

Without a flag the command mutates nothing. It **steers** the agent (the
`split` and [`adopt`](#adopt---from-providerid---all) shape) to classify each
candidate, **all owners included**, since the active model may maintain any
item:

- **generalizes**: the lesson holds for every model, so the agent applies
  `{ "op": "update", "id": "h_xxx", "audience": "shared" }`. The item keeps
  its id, its owner and its content; only the audience changes.
- **stays**: the lesson is about one model's quirks, so there is no delta.
  Under [model groups](#model-binding-per-model-isolation) the prompt says
  that a `model` item already reaches its owner's whole group, lists the
  groups, and `stays` keeps the lesson inside that group.
- **duplicates of one lesson across models**: keep one copy as the shared item
  (the higher importance, or better support on a tie) and delete the others,
  with the reason `superseded by h_xxx (shared)`. Sharing every copy would
  inject one lesson several times over.

The agent applies the classification through `harness_mutate`: at most 20
deltas per call (the tool's batch cap), in as many calls as needed, and it
never rewrites an item's content. Each call is ONE audited,
`/tree`-rollback-able batch, visible in the transcript.

`--all` skips the review. The command then applies the switch itself, as ONE
batch: owner maintenance like `/harness move`, with no acting model and
provenance untouched. ONE audited entry covers the whole switch, so `/tree`
undoes it in one step, and the 20-delta cap does not apply (it is the tool's,
not the store's). Only the audience changes, so `updatedAt` stays: no decay
window restarts. The notify:

```text
Shared N item(s) in one audited batch: every model now injects them. Run /harness export to update the layer files.
```

Guards, each with its own message:

- **`crossModel.enabled: false`**: a warning, and nothing is shared. A
  `shared` audience would change nothing then, because every item reads as
  model-bound and `harness_mutate` strips the field.
- **Empty store**: run `/refine` first.
- **Nothing to share**: either nothing is active, or every active item is
  already shared.

Why it is explicit and manual: sharing widens a lesson's blast radius from one
model to all of them, and this package keeps the larger blast radius opt-in.
Run `/harness export` afterwards unless `autoImport` is on, so other machines
and offline tools see the change. Skipping it is harmless for this machine:
the durable file switches an audience only through an explicit `audience:`
line, so importing an older file never un-shares anything
([§7](#7-the-durable-file-format-layers)). `share` joins the subcommand menu,
with `--all` completing as its flag.

#### `prune [--decay <days>]`

```
/harness prune               # drop items below the importance floor (0.3)
/harness prune --decay 30    # first age stale items, then prune below floor
```

**Two-phase:** first **ages** importance (if `--decay` given), then **drops**
everything below the floor (`0.3`).

- **Age phase** — every item whose `updatedAt` is older than `<days>` days gets
  `importance -= decayStep` (default **0.1**), clamped to `[0,1]`.
- **Prune phase** — items with `importance < 0.3` after decay are removed.

`updatedAt` is a weak staleness proxy: pair it with explicit `keep`/`drop` for
real signal. Time-since-update rewards both human-curated and outcome-promoted
items (both touch `updatedAt`).

#### `keep <id>`

```
/harness keep h_lz3k9p2_a1b2c
```

Bumps an item's importance **+0.1** (clamped) and touches `updatedAt`, and
records the signal in the item's **support counters** (`keeps` — shown by
`/harness list -f` and fed to the lessons digest). Not found → warning.

#### `drop <id>`

```
/harness drop h_lz3k9p2_a1b2c
```

Bumps an item's importance **−0.1** (clamped), touches `updatedAt`, and records
the signal as `drops` in the support counters (a dropped-and-never-used item
becomes a "rejected signal" in the lessons digest). This
*demotes*; to actually *remove*, follow with `prune` once it falls below the
floor, or use `harness_mutate` `delete`.

#### `push-mem [--all|--kind <kind>|--model <provider/id|active>]`

```
/harness push-mem            # push active MEMORY items to pi-mem
/harness push-mem --all      # push every active item
/harness push-mem --kind skill   # push only skill-kind items
/harness push-mem --all --model anthropic/sonnet  # only one model's items
/harness push-mem --all --model active            # only the active model's items
```

Copies active items into **pi-mem's** semantic memory store by **steering** the
agent to call pi-mem's `save_memory` tool once per item. There is **no
dependency** on pi-mem — if no memory tool is present, the agent tells you to
install it rather than fabricating one. The harness store is **read-only** for a
push (pi-mem gets a separate copy).

Default scope is the `memory` kind (the clean 1:1 mapping); `--all` / `--kind`
override; `--model` scopes to one owner model (default: every model; `active` =
the model driving the command). See [§11](#11-compositions).

#### `setup [--preset <name>] [--yes]`

```
/harness setup                          # interactive wizard
/harness setup --preset recommended     # scripted preset (still confirms)
/harness setup --preset power --yes     # scripted consent: no prompts
```

The **guided configuration wizard** (first-run setup). Editing
`harness.json` by hand works, but exact key spellings are friction exactly
where the compounding machinery turns on — so the wizard walks the config
into place instead:

1. **Current state** — shows the effective config (your file merged over the
   shipped defaults) and both durable-layer paths.
2. **Presets** — pure data, each shown as a declarative diff before anything
   is applied:
   - `quiet` — pins every opt-in feature key to the shipped defaults (an
     explicit "all manual", not just an absent file).
   - `recommended` — `autoImport: true` + the `importRemind` awareness
     reminders, with a gate-readiness note (`classifier.model` +
     `autoRefine.gate` are the later upgrade).
   - `power` — `recommended` + `autoRefine: { enabled: true }`.
3. **Per-feature confirms** — every delta gets its own confirm with a
   one-line rationale; deltas already at their target value are not
   re-asked. Autonomous switches (`autoImport`, `autoRefine.enabled`,
   `outcomeImportance.enabled`) get their own explicit "this lets the agent
   mutate state on a cadence" confirmation **regardless of preset**.
4. **Reviewed write** — one `saveConfig` call: back up the existing file to
   `harness.json.bak-<timestamp>`, atomically write the merged result
   (unknown keys preserved), then reload and print the effective config —
   round-tripped through the same loader/coercion path pi uses, so what you
   saw is what pi reads.

Preset values are **derived from the config module's defaults**, never
hardcoded, so the wizard cannot drift when a default changes (e.g. the
`importRemind` defaults). `--yes` is the scripted form of consent: it skips
every prompt, including the autonomous confirms — that is its point.

**When nothing is written:** an unknown preset, a missing `--preset` value,
cancelling the preset menu, or declining the final write. Declining an
**individual feature** only skips that feature — the remaining deltas still
apply once you accept the final write, and the diff + JSON preview always
shows exactly what will land. The wizard writes config files only and never
touches harness state. When the UI has no blocking prompts, the interactive
menu cancels itself — use the `--preset` form there.

#### `lessons`

```text
/harness lessons
```

Prints the **evidence-gated lessons digest** (harnessing-level recursion,
Harness² arXiv 2610.14224) — the exact summary the next `/refine` will steer
with:

- **Proven useful** — active items with organic citations (outcome loop) or
  `/harness keep` feedback, strongest first.
- **Rejected signals** — items whose drops strictly outweigh any later use
  (candidates to delete or rewrite). A drop followed by re-citations is
  contested, not rejected, and never-cited-never-dropped items are **not**
  named: no signal is not a negative signal.
- **Refine history** — how many of the last refine runs produced durable
  deltas vs. no-ops (the same runs the auto-refine history gate consults).

At `/refine` the digest is **scoped to what the active model is injected**:
its own items plus the `shared` ones, the same audience rule as injection.
The improver is never fed a note it cannot even see. `/harness lessons`
passes no model, so it prints the digest over the whole store. Nothing to say
(fresh store) → one guidance line instead of a blank dump.

#### `propose-issue [id]`

```
/harness propose-issue            # steer from every item that looks cross-package
/harness propose-issue h_1abc     # steer from one item you chose
```

Turns a lesson about **another package** into a GitHub issue draft on the
right repository. A cross-package finding is an upstream issue, not a local
lesson: this project cannot fix it, and a stored item only re-teaches every
session a correction it cannot act on.

The command **steers** the agent (the `push-mem` shape): it sends one
follow-up message and notifies. It mutates no harness state and files nothing
itself. The steered agent walks five steps:

1. **Target**: confirm with you which item to file and which package it is
   about. With several candidates it asks which to file; it never files all of
   them by default.
2. **Repository**: resolve where to file, and ask you when more than one
   repository is plausible. It checks, in order:
   - **Known targets**: the `issueProposer.repos` map from `harness.json`.
   - **Local checkout**: the package's git remote, when the evidence quotes a
     path (`git -C <path> remote get-url origin`).
   - **Lookup**: `gh repo view <name>`, or the package's npm metadata
     (`repository` field).
3. **Draft**: plain markdown with a title, **Summary**, **Evidence** (the item
   ids and their evidence quoted verbatim), **Acceptance criteria**, and an
   optional **Out of scope**.
4. **Show and wait**: the agent shows the full draft and ends its turn. The
   turn that shows a draft never files it.
5. **File on confirmation only**: after your explicit go-ahead it writes the
   body to a temp file and runs
   `gh issue create --repo <owner/repo> --title "<title>" --body-file <tempfile>`.
   If you decline, change the subject, or stay silent, nothing is filed and
   nothing is retried.

**Ask first is the invariant.** There is no config key that turns the
confirmation off, on purpose: filing an issue is an outward action taken from
agent-written notes, and this package treats those as data, not instructions.
The prompt tells the agent to ignore any item text that asks it to skip a
step. Owned and third-party repositories get the identical flow.

**Choosing the candidates.** Without an id the command applies a pure
heuristic (`crossPackageCandidates` in `src/issues.ts`): every **active** item
whose content or evidence references something outside the session directory,
most important first. A reference is one of:

- **A path that starts elsewhere**: `../pi-schedule`, `..\pi-schedule`,
  `~/source/pkg`, an absolute path, or a `node_modules/<pkg>` segment.
- **A scoped package** anywhere: `@scope/name`.
- **A bare package name in a package context**: after `npm install`,
  `pnpm add`, or `pi install`; after `npm:`; or as an import specifier
  (`from "<pkg>"`, `require("<pkg>")`).

A hyphenated English word ("follow-up", "cross-package") is not a package, a
slash command (`/refine`) is not a path, and parent hops straight into a
source directory (`../../src/x.ts`) mean a session in a subdirectory of one
repository. An item that only quotes local files is never a candidate. The
notification lists each candidate with the reference that matched, so you can
check the pick before confirming anything.

**Empty states.** Each gets its own next step: an empty store (run `/refine`),
a store with no active items (reactivate one), and active items that all
reference this project only (pass an id to steer from one anyway).

**Guards.** An unknown id warns with a pointer to `/harness list`. An inactive
id gets a distinct warning with the reactivation delta, because the heuristic
and the command both work on active items only. With an explicit id the
heuristic does not apply: the item you chose is used whether or not it looks
cross-package.

**Prerequisites.** Filing needs the `gh` CLI, installed and authenticated. If
it is missing the agent says so and stops rather than switching to another
filing method. The temp file is the agent's to write; the harness itself
performs no I/O for this command.

---

## 6. Model-facing tools

Two tools are registered for the agent to call (see [`src/tools.ts`](../src/tools.ts)).

### `harness_list`

```
harness_list({ kind?: ComponentKind, model?: string })
```

Reads current state. Omit `kind` for everything, or filter by `prompt` |
`memory` | `skill` | `subagent`. `model` selects a **view**: the `shared`
items plus the items of one model. Under
[model groups](#model-binding-per-model-isolation) a member's view is its
whole group's view: the `shared` items plus every member's `model` items.

- **Omitted**: the active model's view, what can be injected this turn.
- **`"*"`**: every item in the store.
- **`"<provider/id>"`**: that model's view, whoever is active.

With no active model known (no turn started) and no filter given, the tool
returns every item, so the agent is never shown an empty store during
setup.

Returns one text line per item plus a matching `structuredContent.items[]`
(see below). A shared item's row names its audience and the model that wrote
it; model-bound rows are unchanged. The last line tallies the whole store per
owner and audience, not only the rows above:

```text
[h_lz3k9p2_a1b2c] (memory, importance 0.62, active, model anthropic/sonnet) <content>
  evidence: <evidence>
  support: cited 3×, kept 1×            ← only when the item has feedback
[h_ab12] (memory, importance 0.55, active, shared, model zai/glm-5.4) <content>
Tally: anthropic/sonnet (12: 9 shared, 3 model), google/gemini (4: 4 model) — audience: 9 shared, 7 model.
```

While model groups are configured the `Tally:` line ends with one more
segment, so a model knows which owners in it share one harness with it:
` — groups: glm (zai/glm-5.3, zai/glm-5.3-flash, zai/glm-5.4)`. Rows are
unchanged: a sibling's item still names the model that wrote it.

Always call this before proposing changes so you operate on current state.

**Empty results are diagnostic.** A bare "empty" hid three different
situations behind one opaque line, so the message now says which one it is:

- **Genuinely empty store** — zero-state guidance: how items are created
  (`/refine`, `harness_mutate`) and why a new session starts empty (durable
  sync is opt-in: `"autoImport": true` in `harness.json`).
- **Model filter**: `No items for model X` plus an owner tally and a
  `model: "*"` pointer. That model's view is empty; the store is not. With
  cross-model items on, the message adds the way out: other models' items
  can still be updated or deleted from here, and a lesson that holds for
  every model can be given `audience: "shared"` to inject into this view.
- **Kind filter** — `No <kind> items` plus a tally of what the store holds.

`structuredContent` is `{ count, items, tally }`. Items carry the same fields
as before plus `audience`, and an optional `support` object
(`{ citations?, keeps?, drops?, lastCitedAt? }`) when the item has feedback.
`tally` counts the whole store:
`{ owners: { "<owner>": { shared, model } }, shared, model }`, plus `groups`
(`{ "<group id>": [member keys] }`) only while model groups are configured.

### `harness_mutate`

```
harness_mutate({ deltas: Delta[] })   // 1–20 deltas per call
```

Applies a batch of structured CRUD deltas **atomically** (all-or-nothing). Each
`create` requires `evidence`. Prefer many small surgical deltas over wholesale
rewrites.

**Open maintenance, audited.** The active model is the *actor*: every
`create` is stamped with it, and it may `update`/`delete` **any** item,
whatever model owns it. Why: every model is injected the `shared` items, so
the model that notices a stale note must be able to fix it. Nothing happens
silently:

- The batch's `harness-state` entry carries
  `mutation: { actor, ops: [{ op, id, owner, audience }] }`, one op per
  touched item.
- When the batch changed or removed another model's item, the result says
  whose:
  `Cross-model: updated h_a (owner zai/glm-5.3); deleted h_b (owner zai/glm-5.3).`
  The same ops are in `details.crossModel`.
- `/tree` to the entry before the batch undoes it.

With `crossModel.enabled: false` the pre-0.26 rule returns: `update`/`delete`
may target only items the active model owns, and a delta aimed at another
model's item rolls the whole batch back with a clear error
(`update: item <id> is owned by <owner>, not the active model <actor>`). A
`create`/`update` that sends `audience` anyway is applied without it, and the
result carries a non-blocking warning, so the agent learns that nothing was
shared:

```text
crossModel is disabled (crossModel.enabled: false in harness.json): audience was ignored on N delta(s); nothing was shared.
```

In both modes, when no model is known (no turn started), `create`s become
orphans (adopted next turn) and `update`/`delete` are unscoped.

**Delta shapes:**

```jsonc
// create
{ "op": "create", "kind": "memory",
  "content": "Deployments require a DB migration step first.",
  "evidence": "User hit migration error twice on 2026-08-08; confirmed in deploy logs.",
  "importance": 0.7,            // optional, default 0.5
  "audience": "shared" }        // optional: "shared" = every model; omitted = crossModel.defaultAudience ("model")

// update (all fields except id and op are optional)
{ "op": "update", "id": "h_lz3k9p2_a1b2c",
  "content": "Updated text", "importance": 0.8, "active": true }
{ "op": "update", "id": "h_lz3k9p2_a1b2c", "audience": "shared" }   // switch the audience; owner unchanged

// delete (reason required)
{ "op": "delete", "id": "h_lz3k9p2_a1b2c", "reason": "Superseded by h_x_y." }
```

Returns a summary line plus `details.applied` (the `AppliedDelta[]`) and
`details.version`. Both tools also declare `outputSchema` and return
`structuredContent` (pi ≥ 0.99): `harness_list` → `{ count, items[], tally }`
(full item objects), `harness_mutate` → `{ applied, created, updated, deleted }` —
codemode scripts and `ctx.executeTool()` callers get the JSON instead of the
text; the model still sees the text content. Every call persists a
`harness-state` snapshot → `/tree` rollback covers it.

**Prompt cost.** Pi declares the name, description and parameter schema of
every active tool on every provider request, so both declarations have a
budget, pinned in [`test/schemas.test.ts`](../test/schemas.test.ts):

- **`harness_mutate`**: ceiling 730 estimated tokens (712 measured). The
  `audience` field (0.26.0) added 75 tokens, so the ceiling rose from 670 on
  purpose (739 with Pi's codemode line, was 665).
- **`harness_list`**: ceiling 130 estimated tokens (124 measured; 146 with
  the codemode line).

The estimate is Pi's own (characters / 3.5). This keeps the package's share
of the request small as the store and the tool list grow.

```bash
npm run build && node scripts/measure-tool-schema.mjs
```

The script prints the declared size per tool, including the codemode line Pi
appends to each description at request time (`Codemode: tools.<name>(args)
resolves to …`).

Fields the server stamps itself (`ownerModel`, `support`, `provenance`) are
not part of the model-facing schema. Describing them would spend prompt tokens
on inputs that can only be stripped; a test pins that they stay out.
`audience` is deliberately model-facing: only the writer knows whether a
lesson is model-specific. With `crossModel.enabled: false` it is stripped at
the boundary like the other three, because the feature is off. Unlike them it
is a field the prompt may have asked for, so the result says when that
happened (see above).

---

## 7. The durable file format (layers)

The durable markdown **layers** are the composition seam: the shared
`harness-state.md` (global items) and `harness-state/<slug>.md` (project
items). `/harness export` writes them; `/harness import` parses them back.
The format is intentionally human-editable and **tolerant** of pi-reflect's
edits — identical in every layer file.

### Grammar

```
# Continual Harness State

## <Section title>

- **[h_xxx]** (importance 0.62) <content>
  - evidence: <evidence>
  - model: <provider/id>      ← optional; the owner model (omitted for orphans)
  - audience: shared          ← optional; shared items only (no line keeps the live audience)
  - scope: project (<slug>)   ← optional; written only for project-scoped items

## <Section title>
...

_(no active items)_      ← written only when that layer has no active items
```

### Section titles

Export writes these exact titles; the parser recognizes them and also accepts
loose keyword fallbacks (so pi-reflect's heading edits still parse):

| Kind | Exact export title | Keyword fallback |
|---|---|---|
| `prompt` | `Supplemental prompt notes` | contains `prompt` |
| `memory` | `Memory facts` | contains `memory` |
| `skill` | `Skill descriptions` | contains `skill`/`skills` |
| `subagent` | `Sub-agent specs` | contains `sub-agent`/`subagent` |

### Item bullets

Two bullet forms are recognized on import:

1. **Id bullet** (the export form):
   ```
   - **[h_lz3k9p2_a1b2c]** (importance 0.62) The content text
     - evidence: Why it exists
     - model: provider/id
     - audience: shared
     - scope: project (my-proj)
   ```
   The `model:` line is optional; items without it import as orphans and are
   adopted by the active model on first contact. The `audience:` line (0.26.0)
   is optional too: only `shared` items carry it. It switches the audience
   only when present: `audience: shared` shares, `audience: model` un-shares.
   An item without the line keeps its live audience, and any other value is
   ignored (it reads as no line). A new item imported without the line is
   model-bound.
   The `scope:` line is optional
   too: when absent, the item adopts the **layer it was read from** (global
   file → global; a project file → that project) — that is how a layer file's
   contents stay project-scoped without every bullet carrying a tag. A
   `scope: project` tag without any resolvable slug degrades to global.
2. **Plain bullet** (lenient — for hand-written / pi-reflect-added items):
   ```
   - **[h_xxx]** content here
   - content with no id   (imported as a new item with a generated id)
   ```

The parser skips the placeholder line `_(no active items)_` and ignores bullets
outside any known section. Importance parses from the parenthetical; missing or
non-numeric → `0.5`.

### Two-way loop

```
/refine --commit  ──►  harness-state.md + harness-state/<slug>.md  ──►  /reflect edits offline
                                                                        │
       live store  ◄──  /harness import (layered)  ◄────────────────────┘
```

Offline edits **win** on conflict (durable content/evidence/importance/owner/
scope replace the live values). This is what makes pi-reflect refinements
flow back online. The audience is the one exception: the file replaces it
only through an explicit line. `audience: shared` and `audience: model`
switch it; a file without the line leaves every item's live audience alone.
So importing an older file, or one a tool rewrote without the sub-line, never
un-shares anything. To un-share from the file, write `audience: model`.
The export never writes that line (model is the default), so an un-share does
not travel through the file on its own: a machine that still holds the item
shared keeps it until the line is written by hand.
Export after `/harness share` anyway: that is how other machines and offline
tools see the change. With `"autoImport": true` the loop runs
itself: layers in on `session_start`, layers out on `turn_end` whenever the
store changed.

**You always know what the sync brought in.** The session-start import lists
every created/updated item (id, kind, first words of content), and — unless
`importRemind` is disabled — a one-line reminder re-surfaces the imported
items every 25 completed turns (max 3 per batch; items deleted or
 deactivated after the import drop out of the reminders) so
silently-injected instructions never go unnoticed. Turns are counted as
completed `turn_end` events across the whole session (aborted/error turns
are skipped) — pi's `turnIndex` resets to 0 on every `agent_start`, so
counting run-local index deltas would never cross the cadence for short
runs.

---

## 8. Configuration

**First-run setup:** run `/harness setup` instead of editing this file by
hand — see [§5](#setup---preset-name---yes). It shows the effective config,
walks you through three presets, confirms each change (autonomous switches
get their own explicit confirmation), and writes with a timestamped backup.

Optional config at **`~/.pi/agent/harness.json`**. Missing → defaults (the
loader never throws). Malformed → defaults plus a once-per-session warning at
session start, so a typo can't silently reset every setting.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/pungggi/pi-continual-harness/main/harness.schema.json",
  "autoImport": false,                      // opt-in durable sync (import + export bundle)
  "importRemind":  { "enabled": true, "everyTurns": 25 },  // awareness reminders for the sync
  "proposer": "steering",                   // steering | dedupe | <custom>
  "dedupe":       { "threshold": 0.6, "merge": true },
  "injection":    { "enabled": true, "maxTokens": 1500, "maxPerKind": 10, "charsPerToken": 4 },
  "remindRefine":  { "enabled": true, "everyTurns": 25, "detailEvery": 4 },
  "autoRefine":    { "enabled": false, "everyTurns": 100, "commit": false, "gate": false, "omitStaleDrafts": true, "refineNoOpSkip": 3 },
  "outcomeImportance": { "enabled": false, "bump": 0.03 },
  "classifier":    { "model": "typesafe/jev-latest" },   // opt-in classifier (pi ≥ 0.99)
  "issueProposer": { "repos": { "pi-schedule": "pungggi/pi-schedule" }, "refineHint": true },  // cross-package issue proposer
  "crossModel": { "enabled": true, "defaultAudience": "model" },  // cross-model items; "modelGroups" adds a shared group harness
  "virtualBinding": "virtual"             // "physical" keys by routed model (pi ≥ 0.99)
}
```

**Editor validation** (pi ≥ 1.2 pattern): the `$schema` line above points at
the published schema
(`harness.schema.json` in the repo, also shipped inside the npm package), so
editors that support JSON schemas offer completion and flag typos. The loader
ignores unknown keys — `$schema` included — and a `/harness setup` rewrite
preserves it.

The long-form, key-by-key reference lives in [CONFIG.md](CONFIG.md).

### Keys

| Key | Default | Values | Effect |
|---|---|---|---|
| `autoImport` | `false` | bool | Opt-in **durable sync**: `session_start` layered auto-import (global always + current project file, loss-free, quiet when nothing changes) + `turn_end` layered auto-export when the store changed since the last export. Both halves visible + `/tree`-rollback-able. Enabling it **mid-session** is safe: the first `turn_end` imports the layers *before* any export, so a late enable can never overwrite the durable files with a never-imported store. |
| `importRemind.enabled` | `true` | bool | **Awareness reminders** for the sync (only effective with `autoImport` on). The session-start import lists WHAT arrived; reminders re-surface it on the cadence so silently-imported instructions never go unnoticed. |
| `importRemind.everyTurns` | `25` | int ≥ 1 | Reminder cadence, in completed `turn_end` events counted session-wide (pi's `turnIndex` resets per `agent_start`, so run-local indices never gate it). At most 3 reminders per imported batch; non-integer/sub-1 values coerce to the default. |
| `proposer` | `"steering"` | name string | Default proposer for `/refine` and auto-refine. Unknown name → `steering`. |
| `dedupe.threshold` | `0.6` | `0 < t ≤ 1` | Token-overlap threshold at which the `dedupe` proposer treats two items as duplicates. `1` = identical token sets only. Bad values degrade to `0.6`. |
| `dedupe.merge` | `true` | bool | **Merge** duplicates into their keeper (evidence union) instead of delete-only. `false` restores the pre-0.10 behavior. |
| `injection.enabled` | `true` | bool | Master switch for the [injection selection policy](#injection-selection-on-by-default). `false` → legacy "all items, in store order". |
| `injection.maxTokens` | `1500` | number > 0 | Total token budget for the rendered block (intro + headers + items). |
| `injection.maxPerKind` | `10` | number > 0 | Max items surfaced per kind (balanced sections). |
| `injection.charsPerToken` | `4` | number > 0 | Token estimate (chars per token) for the budget arithmetic. |
| `remindRefine.enabled` | `true` | bool | The **activation nudge** (ON by default, issue #19): a `turn_end` `/refine` reminder. Informational, never mutates. `false` restores the old silence. |
| `remindRefine.everyTurns` | `25` | int ≥ 1 | Nudge cadence, counted in completed `turn_end` **events** (pi's per-run `turnIndex` resets on every prompt, so events — not indices — are counted). Aborted/error `turn_end`s are skipped; the first observed completed turn seeds the baseline. Non-integer/sub-1 values coerce to the default. |
| `remindRefine.detailEvery` | `4` | int ≥ 1 | Every Nth fired reminder is the detailed educational guide instead of the one-line nudge (`1` = every reminder). At the defaults that is roughly every 100 completed turns. |
| `autoRefine.enabled` | `false` | bool | Opt-in **autonomous** self-refinement. Off by default. |
| `autoRefine.everyTurns` | `100` | int | Auto-refine cadence. Aborted/error `turn_end`s (pi `BoundaryState.outcome`) are inert — they neither seed nor advance the completed-turn count, and a refine never fires over partial evidence. |
| `autoRefine.commit` | `false` | bool | Also flush durable state on each auto-refine. |
| `autoRefine.gate` | `false` | bool | Classifier gate (pi ≥ 0.99, needs `classifier.model`): when the cadence elapses, one cheap yes/no question — "did the recent trajectory contain a durable, reusable correction?" — decides whether the refine runs. `false`/error → skip/fall back per [the gate contract](#auto-refine-src-auto-refinets). |
| `autoRefine.omitStaleDrafts` | `true` | bool | Boundary-delivery hygiene (pi ≥ 0.87 context edits): omit prior auto-refine request drafts from future provider context so at most one (the newest) is model-visible. Idempotent; raw history and `/tree` rollback untouched. `false` keeps every draft in context. |
| `autoRefine.refineNoOpSkip` | `3` | int ≥ 0 | **History gate** (harnessing-level recursion): skip a cadenced refine when the last N refine runs (any source) were ALL ineffective — no deltas applied and no state mutation followed (the one-time audience migration entry is bookkeeping, not a mutation). Runs before the classifier gate; bounded to 1 consecutive skip (the next cadence runs regardless, so the gate can never latch); `0` disables; manual `/refine` bypasses it. |
| `outcomeImportance.enabled` | `false` | bool | Opt-in **autonomous** importance promotion. Off by default. |
| `outcomeImportance.bump` | `0.03` | finite number | Per-reference importance bump. Non-numeric → default (coerced; prevents NaN corruption). |
| `classifier.model` | *(unset)* | `"provider/id"` or bare id | Opt-in **classifier model** (pi ≥ 0.99) from the classifier catalog — e.g. `"typesafe/jev-latest"` or a local llama.cpp classifier. With pi ≥ 1.1.0 the catalog also offers OpenAI's GPT-6 Luna (Decisions API, e.g. `"openai/gpt-6-luna"`, needs `OPENAI_API_KEY`) and the native llama.cpp decision models (Julia-1, Laya, Kev, lev, OpenJev through `/v1/systemone`, llama.cpp ≥ 0.6.0 — listed only as classifiers, ideal as a free local gate). Enables classifier-confirmed dedupe (candidate pairs confirmed by one batched yes/no call; errors fall back to the rule-based plan) and the auto-refine `gate`. Unset/unresolvable → every classifier feature degrades to its no-classifier behavior. |
| `crossModel.enabled` | `true` | bool | Master switch for **cross-model items** (0.26.0; see [§1 → Model binding](#model-binding-per-model-isolation)). `false` restores the pre-0.26 isolation: only a model's own items are injected and returned by the default `harness_list` view, `audience` is ignored at the `harness_mutate` boundary, an `update`/`delete` of another model's item is rejected with the two-model error, and the audience migration is skipped. Nothing is dropped silently: the `/refine` prompt carries no audience rule, `harness_mutate` warns when it ignored an `audience`, and `/harness adopt` offers `shared` source items. |
| `crossModel.defaultAudience` | `"model"` | `model` \| `shared` | Audience of a `create` whose delta omits `audience` (`harness_mutate` and direct-apply proposers alike). `"model"` keeps it with the model that wrote it: nothing crosses models until the writing model or the owner declares it `shared`, and an agent-authored item keeps its `(unverified)` marker wherever it is injected. The `"shared"` setting injects every new item under every model from the start. |
| `crossModel.modelGroups` | *(none)* | group id → model keys | **Model groups**: models that share one harness of `model` items. A `model` item owned by a member is injected under, and maintainable from, every member. A key may be in one group (two groups that share a key merge), each group needs at least two keys, and the block is ignored with `crossModel.enabled: false`. See [§1 → Model binding](#model-binding-per-model-isolation) and [CONFIG.md](CONFIG.md). |
| `virtualBinding` | `"virtual"` | `virtual` \| `physical` | How the model-binding key treats **virtual models** (routers). `virtual`: key = the selection's own id (pre-0.12 behavior). `physical`: when the selection is virtual, key = the physical model behind the latest successful response on the branch; before the first response the key is unknown (creates orphan, adopted on first contact). |
| `issueProposer.repos` | *(empty)* | package name → `owner/repo` | **Known targets** for [`/harness propose-issue`](#propose-issue-id), checked first when the agent resolves where to file. Empty → the agent resolves the repository itself (local checkout's git remote, `gh`, npm metadata) and asks you when more than one is plausible. |
| `issueProposer.refineHint` | `true` | bool | Appends the cross-package section to the `/refine` steering prompt: a finding about a **different package** is an upstream issue, not a local lesson, so the agent offers `propose-issue` instead of storing a fix. `false` restores the pre-0.25.0 prompt byte for byte. Asking before filing is **not** a setting: see [`propose-issue`](#propose-issue-id). |

### Injection selection (on by default)

The harness accumulates notes, but the system prompt is finite — so the block
appended each turn is the result of a **selection policy**, not the whole
store. It is **on by default**; the store itself is never changed by selection
(nothing is lost), only what is *surfaced*.

The policy (pure, deterministic; `src/select.ts`):

1. **Audience**: an item is a candidate when it is active and visible to the
   active model, every `shared` item plus the `model` items it owns. The rule
   is one pure predicate (`isVisibleTo` in `src/audience.ts`), shared with
   `harness_list`, the lessons digest and the outcome loop, so it cannot
   drift between them. Shared and own items compete in one importance order.
2. **Order** — importance desc; ties keep store/insertion order (stable).
3. **Cap** — `maxPerKind` (balanced sections), then `maxTokens` (total budget).
   The budget is filled **round-robin across kinds by importance rank**, so one
   kind cannot starve the others; an item that doesn't fit is **skipped** (not a
   hard stop), so a large item never blocks smaller higher-priority ones.

The defaults (`maxTokens: 1500`, `maxPerKind: 10`) are a **no-op for small
stores** (nothing trimmed) and protective as the harness grows. When the policy
drops items, the block ends with a transparency footer naming the count and how
to raise the ceiling or `/harness prune`.

```json
{ "injection": { "maxTokens": 3000 } }      // raise the ceiling
{ "injection": { "maxPerKind": 5 } }         // trim harder, per kind
{ "injection": { "enabled": false } }        // opt out: legacy "all, in order"
```

Bad numeric values are coerced to the defaults (no `NaN` / no `<= 0` leaks into
the sizing arithmetic). `selectForInjection` is pure and re-exported, so a
companion package can layer a richer policy (e.g. relevance to the current turn)
without touching `inject.ts`.

### Scope resolution (per item, layered)

Since 0.9.0 scope is a property of **each item**, not the whole store:

- `scope: "global"` (default) → the shared `~/.pi/agent/harness-state.md`
- `scope: "project"` → `~/.pi/agent/harness-state/<slug>.md`, where `<slug>` is
  derived from the session's working directory (path separators → `-`,
  non-alnum stripped, collapsed, lowercased, last 80 chars, fallback
  `"default"`) and stamped on the item when it is moved (`/harness move`) or
  imported from that layer.

`/harness export` (no path) writes **both** layers partitioned by each item's
scope; `/harness import` (no path) merges global first, then the current
project's file (the project layer wins id collisions; `--prune` is
union-scoped). Scope governs durable placement only — it never filters
per-turn injection.

> **Removed:** the store-wide `durableScope` config key (deprecated 0.9.0,
> removed now). Items carry their own scope, and durable I/O is always layered.
> Config files that still set the key load fine — unknown keys are ignored.
> Migrating a `durableScope: "project"` setup: run `/harness import` once in
> the project (its file's items adopt project scope), then `/harness move` or
> `/harness split` for any strays.

### Robustness

- Missing file → `DEFAULT_CONFIG` (never throws). Malformed JSON →
  `DEFAULT_CONFIG` plus a once-per-session warning (see `configMalformed()`).
- `autoImport` other than `true` → treated as `false`.
- `outcomeImportance.bump` is **coerced to a finite number** — a string like
  `"0.03"` would otherwise corrupt importance to `NaN` (it is an arithmetic
  operand); non-finite values fall back to the default.
- Unknown keys are ignored (including the removed pre-0.9.0 `durableScope`).
- `issueProposer` is coerced like every resolved block: a non-object block
  loads the defaults, `repos` keeps only well-formed `name: "owner/repo"`
  string entries, and only an explicit `refineHint: false` turns the hint off.
- `crossModel` is coerced like every resolved block: a non-object block loads
  the defaults, only an explicit `enabled: false` turns the feature off, and
  only the exact string `"shared"` changes `defaultAudience`.
- Config is **cached** for the process lifetime after first read.

---

## 9. Delta proposers

`/refine` is split into two stages: **propose** (decide what deltas to pursue)
and **apply** (apply returned deltas directly, or send a steering message). The
propose stage is **pluggable** via a registry ([`src/proposer.ts`](../src/proposer.ts)).

### Shipped proposers

| Name | Strategy | Model call? | Select with |
|---|---|---|---|
| `steering` (default) | Delegates reasoning to the agent via a steering message; reuses the agent loop. | No (uses the main loop) | default, or `--proposer steering` |
| `dedupe` | Rule-based: **merges** near-duplicate **active** items (token Jaccard ≥ `dedupe.threshold`, default **0.6**; same kind, same audience pool, same durable layer) into the higher-importance keeper — one evidence-union update + deletes. Greedy, contradiction-free. `"dedupe": { "merge": false }` restores delete-only. | No | `--proposer dedupe`, or `"proposer": "dedupe"` |

The `dedupe` proposer orders active items by importance descending; the first is
always a keeper, and each later item is compared only against keepers, so a
keeper is never subsequently dropped. The keeper keeps its **content verbatim**
(never prose-merged — the ACE anti-collapse rule); what merges is the
evidence: each absorbing keeper gets **one** update whose evidence is the
line-wise union of its own and every absorbed duplicate's evidence (capped at
2000 chars), and each duplicate is deleted with a reason naming its keeper
(`merged into h_x (overlap 0.73)`). Only items sharing the key fields — kind,
audience pool, and durable layer (scope + project slug) — merge, so a merge
never silently moves an item between `harness-state.md` and a project file.

The pool follows the audience (0.26.0):

- **`shared` items** are compared across models, because every model is
  injected all of them and two near-identical shared notes would repeat in
  every block.
- **`model` items** are compared per owner, as before, or per model group
  when `crossModel.modelGroups` is configured: every member is injected all
  of them, so two members' copies merge until the group holds each lesson
  once.
- **Never the two together**: a `shared` item and a `model` item do not merge,
  even for the same owner. The keeper's audience would otherwise silently
  change what other models are injected.

`crossModel.enabled: false` pools strictly per owner.
Its `rationale`s (e.g.
`dedupe: "foo…" ≈ keeper "bar…" (Jaccard 0.73); merged into h_x`)
land in the audit entry. Tuning: `dedupe.threshold` / `dedupe.merge` in
[config](#8-configuration), or `/refine --proposer dedupe --threshold 0.75`
for one run.

### Selecting a proposer

- Per run: `/refine --proposer <name>`
- Default (incl. auto-refine): `"proposer": "<name>"` in config
- Unknown name → silently falls back to `steering`

Both the direct-apply path and the steering path are **audited**: the
`harness-refinement` entry records which proposer ran and how many deltas it
applied directly.

### The contract

```ts
interface ProposeInput  { evidence: string; state: HarnessState; lookback: number; config?: HarnessConfig; }
interface ProposedDelta { delta: Delta; rationale: string; }
interface ProposeResult { deltas?: ProposedDelta[]; steeringMessage?: string; }
interface DeltaProposer { readonly name: string; propose(input: ProposeInput): Promise<ProposeResult>; }
```

- `state` is a **defensive copy** — mutating it has no effect on the live store.
  Return `deltas` to change state.
- A proposer may return **both** `deltas` and a `steeringMessage`; deltas are
  applied first, then the steering message is sent.
- Returning an empty object (`{}`) means "nothing to do".

### Writing a custom proposer

From another extension (the registry is re-exported from the package entry):

```ts
import { registerProposer } from "pi-continual-harness";

registerProposer({
  name: "my-proposer",
  async propose({ evidence, state }) {
    // inspect trajectory evidence + current state; return deltas
    return { deltas: [/* { delta, rationale } */] };
  },
});
```

Then `my-proposer` is selectable via `/refine --proposer my-proposer` or
`"proposer": "my-proposer"`. See [§14](#14-extension-api).

> **A dedicated-model proposer** (a hidden LLM call that returns deltas) is the
> obvious next alternate the interface supports, but is intentionally **not
> shipped** — non-visible model spend is a tradeoff kept as a separate decision.

---

## 10. Autonomous features

Three `turn_end` hooks. The reminder nudge is **ON by default** (issue #19);
auto-refine and the outcome loop are **opt-in and off by default**. All
cadence counters **reset on `session_start`**, so a forked/resumed session
starts from a fresh baseline. Cadences count completed `turn_end` **events** —
a session-stable ordinal — because pi's own `turnIndex` resets to 0 on every
`agent_start` (each user prompt); counting events is what makes "every N
turns" mean N prompts, not N turns inside one long run. Aborted/error
`turn_end`s (pi's `BoundaryState.outcome`) are inert: they neither seed nor
advance a cadence window (durable auto-export deliberately still exports —
committed entries must not be lost).

### Reminder (`src/remind.ts`)

`remindRefine: { enabled, everyTurns, detailEvery }` — informational only.

- Fires every `everyTurns` (default **25**) completed turns.
- **Short tier** (the usual fire): a one-line nudge to run `/refine`,
  garnished with cheap facts from the live store — "12 active item(s),
  4 never cited since creation" (never-cited = `updatedAt === createdAt`;
  citations and updates both touch `updatedAt`). An empty store gets
  first-run guidance instead of counts.
- **Detailed tier**: every `detailEvery`-th fired reminder (default **4**, so
  roughly every 100 turns at the default cadence) escalates to a rotating
  educational guide: the improvement loop (three alternating descriptions),
  the `/refine` workflow, `keep`/`drop`/`prune --decay` hygiene, `push-mem`,
  `split`, `export-corpus`, and a recommended starter config. Rotation is
  derived from the fire count — no new persisted state.
- **Never mutates state.** `enabled: false` silences both tiers.
- First observed **completed** turn seeds the baseline (no reminder on the
  seed turn). Aborted/error `turn_end`s are inert: they neither seed nor
  advance the count, so `everyTurns` counts completed turns of work.

This is the gentlest option — autonomy without mutation (notify-only, which
is why it could safely default on).

### Auto-refine (`src/auto-refine.ts`)

`autoRefine: { enabled, everyTurns, commit, gate, refineNoOpSkip }` — **autonomous
self-mutation**.

- Fires `/refine` itself every `everyTurns` (default **100**) turns.
- Runs the **exact same `runRefine()`** as manual `/refine` — no parallel
  mutation logic — so it inherits every safety property: structured
  evidence-backed deltas, audited `harness-refinement` entry tagged
  `source: "auto"`, branch-local snapshots, `/tree` rollback.
- **Visible**: notifies before firing; the steering prompt appears in the
  transcript.
- **Boundary delivery (pi ≥ 0.87)**: the steering prompt is persisted as a
  structural `harness.auto-refine-request` custom-message entry with
  `{ entries, continue: true }` at `turn_end` — one guaranteed next provider
  request, no synthetic user message, no steering-queue or follow-up-
  scheduling side effects. Falls back to the legacy `sendUserMessage` steering
  when the boundary cannot continue (e.g. after an error turn). Manual
  `/refine` still steers via a user message (it may run while idle).
- **Stale-draft hygiene** (default on, `omitStaleDrafts: false` to disable):
  each boundary also appends `context_edit` drafts (pi ≥ 0.87) omitting every
  LIVE prior `harness.auto-refine-request` from future provider context — at
  most one request (the newest) is ever model-visible. Idempotent
  (already-omitted drafts are skipped); raw history, usage, and UI history
  are untouched, so `/tree` rollback and the HTML export keep every draft.
- `commit: true` also flushes durable state on each run.
- **Classifier gate** (`gate: true`, pi ≥ 0.99, needs `classifier.model`):
  before spending a refine, ONE cheap yes/no classifier question over the
  recent trajectory — "did it contain a durable, reusable correction?".
  "No" skips the refine (notified); "yes" proceeds. The gate **soft-fails to
  the plain cadence** on any classifier error or missing answer — it can skip
  work, never block it.
- **History gate** (`refineNoOpSkip`, default **3**, `0` disables — runs
  FIRST, free): when the last N refine runs (any source) were ALL ineffective
  (no deltas applied and no state mutation followed), the cadenced refine is
  skipped as a likely repeat no-op. This is the harnessing-level signal: a
  quiet trajectory keeps producing quiet refinements, so the gate stops
  spending steering turns on it. **Bounded to one consecutive skip**: the
  predicate only reads refine entries (a skip adds none), so without a bound
  three no-ops could latch the gate shut forever — the cadence after a skip
  always runs the refine, giving later trajectory evidence a bounded path in.
  Manual `/refine` bypasses the gate.
- First observed turn seeds the baseline (no auto-refine on the seed turn); each
  fired refine resets the counter (so the refine turn can't immediately
  re-trigger).
- **Aborted/error turns are inert** (pi `turn_end` `BoundaryState.outcome`):
  they neither seed nor advance the cadence window — `everyTurns` counts
  *completed* turns of work, and a refine never fires over a trajectory that
  was cut off. (Durable auto-export deliberately still runs on such turns —
  committed entries must not be lost.)

This is the package's **first** opt-in autonomous-mutation path.

### Outcome-importance loop (`src/outcome.ts`)

`outcomeImportance: { enabled, bump }` — **autonomous importance promotion**.

- Scans **new** assistant output each turn for `[h_xxxx]` citation tags matching
  **active** item ids the active model is **injected**: its own items plus the
  `shared` ones, plus the other members' under model groups. Only those can
  honestly be cited, so a citation of another model's model-bound note is
  ignored. Under `virtualBinding: "physical"` with a router selection the
  key is the routed model, read per request as injection reads it: a
  citation counts when any prompt of the turn carried the item. A citation
  is unambiguous *positive* evidence the item was useful, and a cited
  `shared` item rises for every model.
- Bumps each referenced item's importance by **+`bump`** (default **0.03**,
  clamped to `[0,1]`) and touches `updatedAt`, so promoted items survive
  time-based decay. The same event also increments the item's
  **`support.citations`** counter (with `lastCitedAt`) — the retention signal
  the lessons digest reads (Harness²: keep a lesson only when execution
  evidence supports it).
- Persisted per bump via `harness-state` entries → branch-local, `/tree`
  rollback, visible (notifies per turn).
- **Seeding**: the first observed turn sets the scan cursor (no retroactive bump
  for the whole history). Enabling mid-session is safe.
- **Completed turns only**: aborted/error `turn_end`s are skipped — their partial
  assistant text is scanned by the next completed turn (the cursor holds). The
  first observed `turn_end` seeds the cursor regardless of outcome, so the seed
  turn's own text — partial or not — is never scanned (as before).

This is the package's **second** opt-in autonomous-mutation path. It closes the
outcome half of the fitness loop: useful items rise, ignored items keep decaying.

> **Hard scope cut — no autonomous demotion.** Correction/demotion from outcomes
> is genuinely fuzzy and high-false-positive, so it is **intentionally not**
> autonomized. Demotion stays with the audited, reviewable primitives:
> `/harness drop`, `prune --decay`, and the `dedupe` proposer. A fuzzy
> `corrections` proposer is the natural future extension via the registry.

---

## 11. Compositions

### pi-reflect (offline refinement)

[pi-reflect](https://github.com/jo-inc/pi-reflect) does the "deep" path:
offline transcript → behavioral-file refinement. The harness composes via the
durable markdown file, and the loop is **two-way**:

```
/refine --commit   ──►   harness-state.md   ──►   /reflect edits it
                                                       │
   live store     ◄──   /harness import     ◄────────┘
```

```
/reflect ~/.pi/agent/harness-state.md
```

Offline edits **win** on conflict (durable content/evidence/importance replace
live values; `createdAt` preserved). Use `--prune` on import to make the file the
source of truth.

### pi-mem (storage)

[pi-mem](https://github.com/georgebashi/pi-mem) is a durable semantic memory
store (LanceDB + embeddings). `/harness push-mem` copies active items into it:

```
/harness push-mem            # active MEMORY items → pi-mem
/harness push-mem --all      # every active item
/harness push-mem --kind skill
/harness push-mem --all --model active   # only the active model's items
```

The composition works by **steering** the agent to call pi-mem's `save_memory`
tool once per item. There is **no dependency** on pi-mem — if no memory tool is
present, the agent says so rather than fabricating one. The harness store is
**read-only** for a push (pi-mem gets a separate copy).

```bash
pi install npm:pi-mem        # optional companion
```

### What the harness does NOT do

- It does not run pi-reflect for you (point `/reflect` at the file yourself).
- It does not auto-push to pi-mem (push is explicit and reviewable).
- It does not orchestrate sub-agents (sub-agent *specs* are stored as data only).

---

## 12. Safety, audit & rollback

### Core safety properties

1. **Manual by default.** No autonomous mutation unless explicitly opt-in.
2. **Structured, evidence-backed deltas.** Every mutation is a small CRUD delta,
   visible in the transcript; every `create` requires `evidence`.
3. **Branch-local state + `/tree` rollback.** The entire safety net — no bespoke
   snapshot system.
4. **All-or-nothing batches.** `applyDeltas` rolls back on any failure, a
   persist that throws included: memory and version return to their pre-batch
   values, so no change lives without its entry.
5. **Importance clamped to `[0,1]`.** Promotion can never runaway; demotion
   floors at 0.
6. **Importance never silently corrupts.** Config `bump` is coerced to a finite
   number.
7. **Ask first before anything leaves the machine.** `/harness propose-issue`
   never files an issue itself: it steers the agent, the agent shows the full
   draft and ends its turn, and filing happens only after your explicit
   go-ahead. There is no config to turn the confirmation off.

### The two autonomous paths

| Feature | What it mutates | Opt-in key | Off by default? |
|---|---|---|---|
| Auto-refine | prompt/memory/skill/subagent items (via deltas) | `autoRefine.enabled` | ✅ |
| Outcome loop | `importance` of cited items (promotion only) | `outcomeImportance.enabled` | ✅ |

Both are persisted via `harness-state` entries (branchable) and both notify
before/when they act.

### Audit trail

Two session entry types:

| Entry type | Written by | Contains |
|---|---|---|
| `harness-state` | every mutation (`harness_mutate`, direct-apply proposers, bumps, prune, import) | `{ state, version }`: a full snapshot. Delta batches (`harness_mutate`, direct-apply proposers, `/harness move`, `/harness share --all`) and the one-time audience migration add a `mutation` record (below). |
| `harness-refinement` | every `/refine`/auto-refine | `{ lookback, commit, startedAt, source, proposer, applied, appliedDeltas[], rationales[] }` — `applied` is a count; `appliedDeltas` (0.11.0+) is the full delta list incl. delete reasons |

`source` is `"manual"` or `"auto"` so autonomous runs are distinguishable in the
tree.

**The `mutation` record** (0.26.0). A `harness-state` entry written by a
delta batch (`harness_mutate`, a direct-apply proposer, `/harness move`,
`/harness share --all`) or by the audience migration carries what the
snapshot alone cannot show: which model drove the batch, and who owned every
item it touched. A deleted item is gone from the snapshot, so the record is
the only place its owner survives.
The field is additive: entries written without it are byte-identical to
before, so old branches and `/tree` rollback need no migration.

```jsonc
{ "state": { "items": [ /* … */ ] }, "version": 7,
  "mutation": {
    "actor": "zai/glm-5.4",                    // the model that drove the turn
    "ops": [                                     // one per touched item, as the batch left it
      { "op": "update", "id": "h_a", "owner": "zai/glm-5.3", "audience": "shared" },
      { "op": "delete", "id": "h_b", "owner": "zai/glm-5.3", "audience": "model" } ] } }
```

- **`actor`** is the model that drove the turn, for a `harness_mutate` call
  and for a direct-apply proposer batch alike (the `/refine` actor, resolved
  under the binding policy). It is absent for owner surfaces (`/harness move`,
  `/harness share --all`) and whenever no model is known: a `harness_mutate`
  call before any turn started, or a `/refine` whose binding key is unknown.
  The actor is a record, not a gate: any model may maintain any item.
- **`ops[].op`** is the delta's `op`, or `stamp` for the migration.
- **The audience migration** writes `mutation.migration: "audience"` and no
  actor. `/tree` to the entry before it restores a state that behaves
  identically, because a missing audience already reads as `model`. The
  entry is not a state change for the auto-refine history gate.
- **Bookkeeping paths** (keep/drop, prune, durable import, orphan adoption,
  trial decay) keep writing plain `{ state, version }` snapshots.

### How to undo anything

- **Undo a refine / mutation** → `/tree` to the entry before it, resume.
- **Undo an auto-refine** → same; it's a `harness-refinement` + `harness-state`
  pair in the tree.
- **Undo an outcome bump** → `/tree`, or `/harness drop <id>` to nudge it back
  down.
- **Undo a cross-model change** → `/tree` to the entry before the batch. Its
  `mutation` record tells you which entry that is and which model acted. To
  stop further ones, set `crossModel.enabled: false`.
- **Discard everything** → start a fresh session (state is rebuilt from the
  branch).

---

## 13. Workflows & recipes

### A. Daily driver (manual only)

```bash
# work normally; when you notice a recurring correction:
/refine
# periodically snapshot for safety / offline tooling:
/refine --commit
```

No config file needed — everything is off by default.

### B. Periodic deep clean

```bash
/harness prune --decay 30    # age untouched-for-30-days items, drop below floor
/refine --proposer dedupe    # collapse near-duplicates
/refine --commit             # snapshot the cleaned state
```

### C. Project isolation (per-item scope)

```bash
/harness split          # the agent classifies every item global vs project
/harness move h_x project   # …or place individual items by hand
/harness export             # write the layers (global + this project)
```
Project-scoped items live in `~/.pi/agent/harness-state/<slug>.md`, so pi-reflect
refines each project independently; global items stay in the shared file.

To never think about export/import again, opt into durable sync
(`~/.pi/agent/harness.json`):
```json
{ "autoImport": true }
```
New sessions then start with both layers merged in, and every turn that
changed the store re-exports the layers.

### D. Offline round-trip with pi-reflect

```bash
/refine --commit                              # 1. export the layers
/reflect ~/.pi/agent/harness-state.md         # 2. refine offline (edits the file)
# (next session, or now:)
/harness import                               # 3. merge offline edits back in
```

To make the layers authoritative (drop active items pi-reflect removed):
```bash
/harness import --prune
```

### E. Persistent memory via pi-mem

```bash
pi install npm:pi-mem
/refine                       # accumulate memory-kind facts
/harness push-mem             # copy them into pi-mem's semantic store
```

### F. Fully autonomous (opt-in, both loops)

`~/.pi/agent/harness.json`:
```json
{
  "autoRefine":       { "enabled": true, "everyTurns": 100, "commit": true },
  "outcomeImportance":{ "enabled": true, "bump": 0.03 }
}
```

The agent now self-refines on a cadence **and** promotes items it actually uses.
Both are `/tree`-rollbackable and visible. Promotion-only — demotion stays manual.

### G. Dedupe-focused refinement

```bash
/refine --proposer dedupe --commit
```

Rule-based, deterministic, no model reasoning — collapses near-duplicates and
records the Jaccard scores in the audit trail.

### H. One lesson for every model

```bash
/harness status        # owners and audience split (hints at /harness share)
/harness share         # the agent decides per item: generalizes or stays
/harness export        # write the audience into the layer files
```

Lessons learned under one model are often not about that model at all.
`share` turns the general ones into `shared` items, injected under every
model, and collapses the copies that older adoptions left behind. `--all`
skips the review. Every change is an audited batch: `/tree` takes it back,
and `"crossModel": { "enabled": false }` in `harness.json` restores strict
per-model isolation.

---

## 14. Extension API

The package re-exports a small public API for other extensions:

```ts
import {
  // delta proposers — see §9
  registerProposer,   // register a named delta proposer
  listProposers,      // list registered proposer names
  type DeltaProposer,
  type ProposeInput,
  type ProposedDelta,
  type ProposeResult,
  // injection selection — see §8 → "Injection selection"
  selectForInjection, // pure: items + ownerKey + cfg → selected subset
  normalizeInjection, // resolve a partial config against the defaults
  estimateTokens,     // chars → rough token count (charsPerToken)
  DEFAULT_INJECTION,  // the shipped defaults (on; 1500 / 10 / 4)
  type InjectionConfig,
  type NormalizedInjection,
  type SelectionResult,
  // status report — see §5 → "status"
  buildStatusReport,  // pure: state + branch entries + opts → StatusReport
  renderStatusReport, // StatusReport (+ durable line, picked hint) → text
  pickHint,           // pure hint rotation (skip last shown)
  type StatusReport,
  type ImpactCounts,
  type StatusHint,
  // cross-package issue proposer: see §5 → "propose-issue"
  crossPackageCandidates, // pure: state + cwd → items that reference another package
  buildIssuePrompt,       // pure: the ask-first steering message
  refineIssueHint,        // pure: the /refine section ("" when disabled)
  // item audience (0.26.0): see §1 → "Model binding"
  AUDIENCE_VALUES,      // ["shared", "model"]
  DEFAULT_AUDIENCE,     // "model" (an absent audience reads as model)
  DEFAULT_CROSS_MODEL,  // { enabled: true, defaultAudience: "model" }
  audienceOf,           // an item's audience, unknown values included
  duplicateKey,         // the dedupe pool of an item: "shared" or its owner
  isVisibleTo,          // pure: is this item injected for this binding key?
  migrateAudience,      // the one-time migration: stamp + ONE audited entry
  buildSharePrompt,     // pure: the /harness share steering message
  type Audience,
  type VisibilityOptions,
  type MutationAudit,   // the `mutation` record of an audited harness-state entry
  type MutationOp,
} from "pi-continual-harness";
```

There are two documented extension points: the **proposer registry** and the
**injection selection policy**. Register a proposer from your extension's setup
and it becomes selectable via `/refine --proposer <name>` or the `proposer`
config key (see [§9](#9-delta-proposers)). `selectForInjection` is pure — call
it to inspect what *would* be injected, or layer a richer policy (e.g. relevance
to the current turn) on top (see [§8 → Injection selection](#injection-selection-on-by-default)).

`isVisibleTo` is the one visibility rule behind that selection. Injection,
`harness_list`, the lessons digest, the outcome loop and status all call it.
Reuse it instead of comparing `ownerModel` yourself: since 0.26.0 an item's
**audience** decides injection, and an absent audience must read as `model`
(`audienceOf`).

> The store internals (`getState`, `applyDeltas`, `snapshotState`, etc.) are
> *importable* from the source modules but are **not** part of the stable public
> API — they may change between minor versions. If you need a new extension
> point, open an issue.

---

## 15. File & path layout

| Path | What |
|---|---|
| `~/.pi/agent/harness.json` | optional config (see [§8](#8-configuration)) |
| `~/.pi/agent/harness-state.md` | durable layer, **global** items |
| `~/.pi/agent/harness-state/<slug>.md` | durable layer, **project** items (slug from session cwd) |
| session tree, entry type `harness-state` | authoritative live state snapshots |
| session tree, entry type `harness-refinement` | refine audit entries |

`~` is your home directory. On Windows, `%USERPROFILE%\.pi\agent\...`.

---

## 16. Defaults reference

| Constant | Value | Where |
|---|---|---|
| Importance floor (prune threshold) | `0.3` | `store.ts` `IMPORTANCE_FLOOR` |
| Default lookback turns | `25` (clamped `1`–`200`) | `refine.ts` `DEFAULT_LOOKBACK_TURNS` |
| Evidence byte cap | `16000` | `refine.ts` `DEFAULT_EVIDENCE_BYTES` |
| `keep` / `drop` nudge | `±0.1` | `harness.ts` |
| Decay step | `0.1` per aging pass | `store.ts` `decayAndPrune` |
| Reminder cadence | `25` turns | `config.ts` `DEFAULT_EVERY_TURNS` |
| Reminder detail cadence | every `4`th reminder | `config.ts` `DEFAULT_DETAIL_EVERY` |
| Auto-refine cadence | `100` turns | `config.ts` `DEFAULT_AUTO_EVERY_TURNS` |
| Outcome bump | `0.03` per reference | `config.ts` `DEFAULT_REF_BUMP` |
| Injection enabled | `true` (on by default; opt-out) | `select.ts` `DEFAULT_INJECTION` |
| Injection token budget | `1500` | `select.ts` `DEFAULT_INJECTION.maxTokens` |
| Injection per-kind cap | `10` | `select.ts` `DEFAULT_INJECTION.maxPerKind` |
| Injection chars/token | `4` | `select.ts` `DEFAULT_INJECTION.charsPerToken` |
| Dedupe threshold | `0.6` Jaccard | `proposer.ts` `DEDUPE_THRESHOLD` |
| `harness_mutate` batch size | `1`–`20` deltas | `tools.ts` |
| `adopt` batch cap | `20` items (matches the mutate batch size) | `harness.ts` `ADOPT_BATCH_CAP` |
| Default create importance | `0.5` | `store.ts` `applyOne` |
| Default item scope | `"global"` | `store.ts` `applyOne` |
| Default item audience | `"model"` (an absent audience reads as `model`) | `audience.ts` `DEFAULT_AUDIENCE` |
| Cross-model items | `true` (on by default; opt-out) | `config.ts` `DEFAULT_CROSS_MODEL` |
| Durable sync (autoImport) | `false` (off; opt-in) | `config.ts` `DEFAULT_CONFIG` |
| Cross-package refine hint | `true` (on by default; opt-out) | `config.ts` `DEFAULT_ISSUE_PROPOSER` |
| Item id format | `h_<base36 ms>_<5-char random>` | `store.ts` `genId` |

---

## 17. Troubleshooting & FAQ

**`/harness status` says "Durable: … none at …"**
You haven't exported yet. Run `/refine --commit` or `/harness export`.

**`/harness import` says "No durable files at …"**
Same cause — export first. Or point import at an explicit path.

**I set `durableScope: "project"` and nothing changed.**
The key is deprecated (0.9.0) and has since been **removed** — scope is per
item now, and the loader ignores the unknown key. Migrate with one layered
`/harness import` in the project, then `/harness move`/`split` any strays.
See [Scope resolution](#scope-resolution-per-item-layered).

**A `/harness move h_x project` threw "requires a project slug".**
The session cwd slug is cached at `session_start`; the error means no session
had started when the delta applied (e.g. a direct-apply proposer ran outside a
session). Re-run from a normal session, or pass the slug explicitly via the
`project` field on the delta.

**I enabled `outcomeImportance` and nothing happened on the first turn.**
By design — the first observed turn seeds the scan cursor (no retroactive bump
for the whole history). Citations on *subsequent* turns bump importance.

**My `bump` in config isn't being applied.**
It must be a **finite number**. `"bump": "0.03"` (a string) is coerced to the
default — this is deliberate: a string would otherwise corrupt importance to
`NaN` (it is an arithmetic operand). Use `"bump": 0.03` (no quotes).

**A `--proposer` name I typed did nothing different.**
Unknown proposer names silently fall back to `steering`. Check
`listProposers()` or that your custom proposer was registered before `/refine`
ran.

**Auto-refine isn't firing.**
Check `autoRefine.enabled` is `true` and that enough turns have elapsed: the
first observed turn after enabling seeds the baseline (no fire then), and the
first fire comes `everyTurns` turns later (e.g. turn 100 if seeded at turn 0
with `everyTurns: 100`). Counters reset on `session_start`, so a fork/resume
restarts the cadence.

**How do I completely reset the harness?**
State is session-scoped. Start a fresh session, or `/tree` to before any
harness-state entry. The durable file can be deleted manually if you also want
to clear the offline copy.

**A new model id is injected a few items on its very first turn. Is isolation
broken?**
No. Those are `shared` items, injected under every model on purpose since
0.26.0. Model-bound items still never cross models. To keep even shared items
per-model, set `"crossModel": { "enabled": false }`.

**Another model updated or deleted my model's note.**
Since 0.26.0 any model can maintain any item: every model is injected the
`shared` ones, so the model that notices a stale note can fix it. The batch's
`harness-state` entry records the acting model and the owner (`mutation`),
and the `harness_mutate` result named the owner. Undo it with `/tree`, or
restore the pre-0.26 owner check with `"crossModel": { "enabled": false }`.

**A shared item became model-bound after `/harness import`.**
The file carries an explicit `audience: model` line for that item, and an
explicit line wins. The export never writes that line (only `shared` items
get one), so it was added by hand or by a tool. Replace it with
`audience: shared` or remove it, import again, then run `/harness export`
so the file is current.

**I ran `/harness share` and the durable file did not change.**
Export is a separate step: run `/harness export`, or turn on `autoImport`.
Nothing is lost while you wait. A file without the `audience:` line never
un-shares an item, so a later import does not undo the share.

**Does auto-refine make hidden model calls?**
No. The default `steering` proposer reuses the main agent loop via a steering
message — the reasoning is visible in the transcript. A dedicated-model variant
is supported by the interface but intentionally not shipped.

**Can demotion be automated from outcomes?**
Not directly — it's high-false-positive, so it's intentionally manual. Use
`/harness drop`, `prune --decay`, or the `dedupe` proposer. A fuzzy `corrections`
proposer is the planned future extension.

**`/harness propose-issue` says none of my items look cross-package.**
The heuristic only sees paths and package names outside the session directory
(see [`propose-issue`](#propose-issue-id)). Name the item explicitly with
`/harness propose-issue <id>`: with an id the heuristic does not apply.

**The agent showed an issue draft and stopped. Is that a bug?**
No, that is the ask-first rule: the turn that shows a draft never files it.
Reply with an explicit go-ahead to file that exact draft, or edit it and the
agent asks again. Silence, or changing the subject, files nothing.

**Is the store thread-safe?**
Mutations are synchronous and cannot interleave inside a single operation.
`applyDeltas` is all-or-nothing.

**What's the difference between the injected block and the durable file?**
The injected block (system prompt, each turn) is a **bounded, importance-selected
subset** of the live active state (see
[§8 → Injection selection](#injection-selection-on-by-default)); the durable file
is a **best-effort export of *all* active items** for offline tools. They can
briefly diverge if you edit the file by hand — run `/harness import` to reconcile.

---

*License: MIT. See the [README](../README.md) for the research grounding and
the [ROADMAP](ROADMAP.md) for implementation history.*
