# pi-continual-harness

Online self-improvement layer for the [pi](https://pi.dev) coding agent.

This package owns **only the online optimizer layer**: a unified, in-trajectory
harness-state store (prompt notes, memory, skill descriptions, sub-agent specs)
plus a manual `/refine` that proposes **evidence-backed structured CRUD deltas**.

It deliberately does **not** reinvent storage or offline refinement. It composes
with:

- **[pi-reflect](https://github.com/jo-inc/pi-reflect)** — offline transcript
  → behavioral-file refinement (the "deep" path).
- **pi-mem / pi-memory** — durable memory storage.

The durable markdown layers are the composition seam — the shared
`~/.pi/agent/harness-state.md` plus per-project files under
`~/.pi/agent/harness-state/<slug>.md` — and they are **two-way**:
`/refine --commit` and `/harness export` write them; `/harness import` parses
them back and merges into the live store (offline edits win on conflict), so
refinements pi-reflect makes flow back online. `/harness push-mem`
pushes active items into pi-mem's semantic store (see
[Composing with pi-mem](#composing-with-pi-mem)).

## Why

Grounded in two lines of research:

- **Continual Harness** (arXiv [2605.09998](https://arxiv.org/abs/2605.09998)) —
  reset-free online CRUD over prompt / sub-agents / skills / memory drawn from
  the trajectory. Distinct from prompt-optimization methods that need episode
  resets.
- **ACE — Agentic Context Engineering** (arXiv
  [2510.04618](https://arxiv.org/abs/2510.04618)) — context as an evolving
  playbook. Key design lesson applied here: the optimizer emits **structured,
  itemized deltas**, never prose prompt rewrites, to prevent context collapse
  and brevity bias.

Prime Intellect's Prime Agent ships a Continual Harness built on pi; this
package is a minimal, package-shaped take on the same idea — **online only**,
leaving offline and storage to the packages that already do them well.

## Install

```
pi install npm:pi-continual-harness
```

The npm package ships **precompiled** (`dist/`): pi loads a thin entry
(`dist/entry.js`) that registers hooks, commands, and tool schemas in
milliseconds, then dynamic-imports each feature module only when its event
first fires. Measured marginal startup cost: **~30ms** (was ~0.8s when pi
had to jiti-transpile the whole TypeScript graph every launch — issue #36).

From a source checkout instead:

```
npm run build
pi -e ./dist/entry.js
```

## Usage

```
/refine              # review last 25 turns, propose deltas
/refine 50           # review last 50 turns
/refine 25 --commit  # also export durable state (global + project layers)
/refine --proposer dedupe  # run the rule-based dedupe proposer instead of steering
/refine --proposer dedupe --threshold 0.75  # dedupe with a one-shot threshold
```

Durable I/O (round-trip with pi-reflect):

```
/harness status                  # counts + durable layer presence/mtime
/harness list [-f] [--kind <kind>] [--scope <global|project|all>] [--audience <shared|model>]
                                  # read items — compact rows, -f = full text + evidence
/harness serve [--port <n>] [--host <addr>] [--durable] [--include-inactive] [--no-evidence] [--no-open]
                                  # store viewer in the browser: read + keep/drop/edit/move/delete (127.0.0.1 only)
/harness serve stop              # shut the viewer down
/harness export [path]           # layered export (or full snapshot to a path)
/harness export-corpus [path]    # calibration corpus JSONL for pi-reflex (local-only; dedupe pairs + lifecycle)
/harness import [--prune] [path] # layered import (or single file from a path)
/harness prune [--decay <days>]  # drop items below the importance floor
/harness keep <id>               # nudge importance up (+0.1)
/harness drop <id>               # nudge importance down (−0.1)
/harness move <id> global|project  # move an item between durable layers
/harness split                   # steer the agent to classify every item's scope
/harness adopt --from <provider/id> [--all]  # steer the agent to copy another model's items here
/harness share [--all]           # share model-bound lessons with every model (--all skips the review)
/harness push-mem [--all|--kind <kind>|--model <provider/id|active>]  # persist active items to pi-mem (save_memory)
/harness setup [--preset <quiet|recommended|power>] [--yes]  # guided config wizard
/harness propose-issue [id]       # steer the agent to draft a GitHub issue for ANOTHER package (asks before filing)
```

Subcommands, flags (`-f` included), `--kind`/`--model`/`--from`/`--scope`/
`--audience` values, `move` scopes, `serve stop`, and
`keep`/`drop`/`move`/`propose-issue` item ids all autocomplete in the TUI as
you type after `/harness `.

**Durable layers.** Every item carries its own durable scope: `global`
(the shared `~/.pi/agent/harness-state.md`) or `project`
(`~/.pi/agent/harness-state/<slug>.md`, slug derived from the session `cwd`).
`/harness export` without a path partitions items by their scope into the
layer files; `/harness import` without a path merges the global file always,
plus the current project's file (the project layer wins id collisions;
`--prune` drops only items absent from **every** layer). An explicit path keeps
the classic single-file semantics. Move items between layers with
`/harness move`, or classify the whole store at once with `/harness split`
(the agent proposes scope-only `harness_mutate` updates — visible in the
transcript, `/tree`-rollback-able).

`import` reconciles the file(s) into the live store: items whose id matches an
existing entry are updated (offline edits win on content, evidence,
importance and owner; an item's audience changes only through an explicit
`audience:` line), new entries are created. By default nothing is deleted.
`--prune` also drops active items whose id is no longer in the file(s)
(inactive items are always preserved). Point pi-reflect at either layer to
refine it offline:

```
/reflect ~/.pi/agent/harness-state.md
/reflect ~/.pi/agent/harness-state/<project-slug>.md
```

The model-facing tools:

- `harness_list({ kind?, model? })`: read current state. `model` selects a
  **view**, the `shared` items plus the items of one model. Omitted, it is the
  active model's view (what can be injected this turn); `"*"` returns every
  item, and an explicit `"provider/id"` that model's view. Shared rows carry
  a `shared` marker, and a trailing `Tally:` line counts every item per
  owner and audience. Empty results are **diagnostic**: the message
  distinguishes a genuinely empty store (with zero-state guidance) from items
  hidden by the model or kind filter (with a tally and a `model: "*"`
  pointer), so an empty list never reads as "broken".
- `harness_mutate { deltas: [...] }` — apply a batch of `create` / `update` /
- `model_profile { action, key, profile? }` — list, get, put or delete a per-model profile: appended system text, hidden context files, shown or hidden skills, allowed or denied tools, MCP servers to enable or disable, and a thinking level. It applies at session start, on a model change, and at the next run after a put.
  `delete` deltas. Every `create` requires `evidence`. New items are stamped
  automatically with the active model (see [Model binding](#model-binding-per-model-isolation)).
  `create`/`update` deltas also accept `scope: "global" | "project"` (the
  project slug is stamped server-side from the session cwd — used by
  `/harness split`; normally managed via `/harness move`) and `audience`:
  `"shared"` on a `create` or `update` opens the item to every model. Any
  model may update, deactivate or delete any item; when the batch touched
  another model's item, the result names the owner.

In **codemode** (pi ≥ 1.2), these tools' input constraints render as `@`
tags on property comments — `importance` shows `@minimum 0 @maximum 1`, the
batch cap shows `@maxItems 20` — because the tool schemas already declare
them. Scripts see the limits without the descriptions repeating them.

Both declarations have a **prompt-cost budget**: Pi sends the name,
description and parameter schema of every active tool on every request, so
the text is paid on each turn. `harness_mutate` is capped at 730 estimated
tokens and `harness_list` at 130 (pinned in `test/schemas.test.ts`; measured
712 and 124). `npm run build && node scripts/measure-tool-schema.mjs` prints
the current numbers, including Pi's codemode line (739 and 146).

Active items are injected into the system prompt each turn as a structured
block, appended to (never replacing) the base prompt.

### Store viewer (`/harness serve`)

```
/harness serve                                   # free port, URL printed
/harness serve --port 8765 --durable             # fixed port; every project's layer files, read-only
/harness serve --include-inactive --no-evidence  # inactive items in, evidence text out
/harness serve stop                              # shut it down
```

`/harness serve` starts a small HTTP server inside the running pi session
and prints its URL, `http://127.0.0.1:<port>`. Open it in a browser: pi
offers extensions no hook that opens one, and `--no-open` is accepted only
to keep the command line stable. The page lists the store with search,
filters (kind, scope, project, audience, model, trust, status, source,
topic), six sort orders, grouping, and a detail row per item (full text,
evidence, check, support, timestamps). Reload shows the live store.

**Writes go through the store, never around it.** Every action is one
`applyDeltas` batch over the session's own persistence, exactly like a slash
command: it lands on the session branch as an audited `harness-state` entry
and `/tree` undoes it. That is what keeps the viewer from becoming a second,
untracked way to change state.

- **Keep / Drop**: importance ±0.1, counted in the item's `keeps` / `drops`
  (the same effect as `/harness keep|drop`).
- **Edit**: rewrites the content. The evidence stays, and so does the trust
  class: a trusted item stays trusted, an agent-authored one stays
  unverified.
- **Move** (with `crossModel.enabled: true`): switches the audience to
  `shared` or `model`, and optionally the owner model. With the feature off
  the action is refused with the message `/harness share` shows.
- **Delete**: agent-authored items only. An owner-authored item is refused
  with a note to drop it from a session, so a stray click in a browser tab
  cannot remove a trusted note.

Safety rules, each pinned by `test/serve.test.ts`:

- **Loopback only**: the server binds `127.0.0.1`; `--host` accepts no other
  value.
- **Host check**: every request must name `127.0.0.1`, `localhost` or
  `[::1]` with the server's port. This blocks DNS rebinding.
- **POST checks**: a write needs `Content-Type: application/json` and a
  same-origin (or absent) `Origin`, at most 64 KiB, and no unknown field.
- **Read-only GET**: no GET mutates, and the page's CSP is
  `default-src 'none'` plus the inline script, inline styles and
  `connect-src 'self'`.

`--durable` adds read-only rows for items that exist only in the durable
layer files (other projects, or not yet imported): they carry approximate
dates decoded from the id and answer 405 to every write. The layer files are
read once at start, so run `/harness serve stop` and `serve` again after a
`/harness export`. A second `/harness serve` while one runs reuses the
server and repeats its URL; the new flags are ignored. The server also stops
when the session ends.

## Composing with pi-mem

`/harness push-mem` copies active harness items into
[pi-mem](https://github.com/georgebashi/pi-mem)'s semantic memory store, so they
become searchable across sessions. It works by **steering** the agent to call
pi-mem's `save_memory` tool — there is **no dependency** on pi-mem: it is a
soft-fail composition. If pi-mem (or any memory tool) is not installed, the
agent tells you so rather than fabricating one.

```
pi install npm:pi-mem        # optional companion
```

By default only **memory**-kind items are pushed (the clean 1:1 mapping); use
`--all` for every active item, `--kind prompt|skill|subagent` for a specific
kind, or `--model <provider/id|active>` to scope the push to one model's items
(`--model active` = the model driving the command). The harness store itself is
unchanged by a push — pi-mem gets a separate copy.

## Configuration

**First-run setup:** instead of hand-editing the JSON below, run
`/harness setup`. It is a guided wizard:

1. Shows the **current effective config** (your file merged over the shipped
   defaults) plus the durable-layer paths.
2. Offers three **presets**: `quiet` (pin every opt-in to the shipped
   defaults), `recommended` (`autoImport` + import reminders on), `power`
   (`recommended` + `autoRefine`). Each preset is shown as a declarative diff
   before anything is applied.
3. Confirms **each delta** with a one-line rationale. Autonomous switches
   get their own explicit "this lets the agent mutate state on a cadence"
   confirmation regardless of preset.
4. Writes via one reviewed path: backs up the existing file
   (`harness.json.bak-<timestamp>`), atomically writes the merged result,
   then reloads and prints the effective config exactly as pi will read it.

For scripted setups: `/harness setup --preset recommended --yes` (the `--yes`
flag is the scripted form of the confirmations, so it enables autonomous
features without prompts). Nothing is written on unknown input, a cancelled
preset menu, or a declined final write; declining an individual feature only
skips that feature (the accepted deltas still apply). The wizard never
touches harness state, only the config file.

Optional config at `~/.pi/agent/harness.json` (missing → defaults; malformed → defaults plus a once-per-session warning, so a typo can't silently reset your settings). The **full key-by-key reference lives in [docs/CONFIG.md](docs/CONFIG.md)**; the shape:

```json
{
  "$schema": "https://raw.githubusercontent.com/pungggi/pi-continual-harness/main/harness.schema.json",
  "autoImport": false,
  "importRemind": { "enabled": true, "everyTurns": 25 },
  "proposer": "steering",
  "dedupe": { "threshold": 0.6, "merge": true },
  "injection": { "enabled": true, "maxTokens": 1500, "maxPerKind": 10, "charsPerToken": 4 },
  "provenance": { "label": true, "priority": true },
  "remindRefine": { "enabled": true, "everyTurns": 25, "detailEvery": 4 },
  "autoRefine": { "enabled": false, "everyTurns": 100, "commit": false, "gate": false, "refineNoOpSkip": 3 },
  "outcomeImportance": { "enabled": false, "bump": 0.03 },
  "trialDecay": { "enabled": false, "everyTurns": 20, "afterDays": 14, "step": 0.05 },
  "checks": { "enabled": false, "timeoutMs": 20000, "maxPerRun": 10 },
  "issueProposer": { "repos": {}, "refineHint": true },
  "classifier": { "model": "github-copilot/microsoft-decision-1", "auto": true },
  "crossModel": { "enabled": true, "defaultAudience": "model" },
  "virtualBinding": "virtual"
}
```

**Editor validation**: add `"$schema":
"https://raw.githubusercontent.com/pungggi/pi-continual-harness/main/harness.schema.json"`
to the file for completion and validation in editors that support JSON
schemas (the same pattern pi ≥ 1.2 ships for its own `settings.json` /
`models.json`). The loader ignores unknown keys — `$schema` included — and a
`/harness setup` rewrite preserves it.

| Key | Default | What it controls |
|---|---|---|
| `autoImport` | `false` | Opt-in durable sync: session_start layered auto-import + turn_end auto-export — `/refine` output survives into new sessions. |
| `importRemind` | on, every 25 turns | Awareness reminders for the sync (what arrived; bounded re-surfacings). Effective only with `autoImport`. |
| `injection` | on, 1500 tokens / 10 per kind | The per-turn prompt selection policy ([below](#injection-selection-on-by-default)). |
| `provenance` | on, both gates | Trust boundary: label agent-authored items unverified + let trusted items win budget contention ([below](#provenance-and-trust-boundary)). Stamping always happens; the gates only affect presentation. |
| `proposer` | `"steering"` | Which delta proposer `/refine` uses ([below](#proposers)). |
| `dedupe` | threshold 0.6, merge on | The rule-based dedupe proposer's policy. |
| `remindRefine` | on, every 25 turns | The notify-only `/refine` activation nudge; every 4th one is a detailed educational guide. |
| `autoRefine` | off, every 100 turns | Opt-in autonomous `/refine` on a cadence; `gate` adds the classifier question, `refineNoOpSkip` the free history gate. |
| `outcomeImportance` | off, bump 0.03 | Opt-in promotion of items you cite by `[h_xxxx]` tag. Promotion only — never deletes. |
| `trialDecay` | off, every 20 turns / 14 days / step 0.05 | Opt-in trial expiry: stale **unverified** items with no support decay toward the importance floor and are deleted below it ([below](#trial-decay-for-unverified-items)). Owner-authored items are never touched. |
| `checks` | off, 20s / 10 per run | Opt-in deterministic checks: at `/refine`, run **trusted** items' `check` commands and record pass/fail as support ([below](#deterministic-checks-prose--code-graduation)). Agent-authored checks never auto-run — `/harness check [id]` runs any item explicitly. |
| `issueProposer` | no known targets, hint on | Cross-package issue proposer: `repos` maps package names to GitHub `owner/repo` for `/harness propose-issue`; `refineHint` adds the cross-package section to the `/refine` prompt ([below](#cross-package-issue-proposer-ask-first)). Asking before filing is the invariant, not a setting. |
| `classifier` | `model` unset, `auto: true` | Classifier enabling classifier-confirmed dedupe + the auto-refine gate. With `auto` (default), an unset `model` auto-resolves the hosted `github-copilot/microsoft-decision-1` on pi ≥ 1.5.1 with Copilot auth; set `model` to pin any classifier, or `auto: false` to require it. |
| `crossModel` | on, default audience `"model"`, no groups | Cross-model items (0.26.0): `shared` items inject under every model and any model can maintain any item, audited. `enabled: false` restores strict per-model isolation; `defaultAudience` is the audience of a create that omits it ([below](#model-binding-per-model-isolation)). `modelGroups` lets models share one harness of `model` items ([Model groups](#model-groups)). |
| `virtualBinding` | `"virtual"` | Model-binding key for router (virtual) models; `"physical"` keys by the routed model. |

The package's autonomous paths (`autoImport`, `autoRefine`, `outcomeImportance`,
`trialDecay`, `checks`) are all opt-in and off by default; everything else is
notify-only or human-triggered. Removed keys: the store-wide `durableScope` (0.9.0) — items
carry their own scope (`/harness move`, `/harness split`); see
[docs/CONFIG.md](docs/CONFIG.md) for the migration note.

## Lessons and support signals (harnessing-level recursion)

Harness²'s second loop: the improvement process should learn from what past
improvement actually yielded, and keep a lesson only when execution evidence
supports it. Four pieces implement this without any extra model calls:

- **Support counters.** Every item accumulates `support` signals: `citations`
  (the outcome loop saw the agent cite the item's `[h_xxxx]` tag), `keeps` and
  `drops` (`/harness keep|drop`), `passes`/`fails` (deterministic checks,
  [below](#deterministic-checks-prose--code-graduation)), and `recreates`
  (the [recreate detector](#recreate-detection-graduation-nudge) saw this
  correction come back after being removed). Dedupe merges carry the counters
  onto the keeper, and durable export/import round-trips them (`support:`
  sub-line), so feedback survives restarts. See them with `/harness list -f`.
- **Lessons digest.** `/refine` steers with a compact, evidence-gated digest:
  items proven useful (cited, kept, or check-passing), rejected signals
  (drops or failing checks that outweigh any later use — a drop followed by
  re-citations is contested, not rejected), recurring corrections (the
  graduation nudge, below), and how productive recent refine runs were.
  Never-cited items are NOT named: no signal is not a negative signal. The
  digest is **scoped to what the active model is injected**: its own items
  plus the `shared` ones. The audience rule applies to what the improver is
  told, not just what it is shown. `/harness lessons` prints it over the
  whole store. Why: the improver starts from what worked instead of
  re-deriving it, and stops re-creating rejected notes.
- **Scoped proposals.** The `/refine` steering prompt classifies every create
  as **invariant** (cross-domain agentic behavior → `scope: "global"`) or
  **domain-specific** (this project's knowledge → `scope: "project"`).
  Harness²'s ablation shows this scoping is load-bearing; here it also keeps
  the global layer free of project noise.
- **Audience rule.** Since 0.26.0 the same prompt carries one rule about who
  a lesson is for: set `"audience": "shared"` on a create that holds for
  every model (toolchain, workflow, owner preferences), and leave it out for
  a note about this model's own quirks. Why: creates default to `model`, so
  a general lesson would stay local whenever the improver forgets to
  declare it. With `crossModel.enabled: false` the rule is omitted, because
  the tool would ignore the field.
- **History gate.** Auto-refine skips a cadenced run when the last
  `refineNoOpSkip` refine runs all produced nothing durable, **bounded to one
  consecutive skip** so later evidence always gets a chance (see
  `autoRefine` in [Configuration](#configuration)).

## Deterministic checks (prose → code graduation)

A correction stored as prose must be re-read and re-trusted every turn, and
nothing verifies it still holds. A **check command** turns the correction
into a falsifiable claim:

- **`check` field.** Any item can carry `check`: one shell line whose exit
  code verifies the claim (`npm run typecheck`, `grep -q useCallback
  src/hooks.ts`, a test selector). Set it through `harness_mutate` deltas or
  by hand-editing the durable file (`  - check: <command>` sub-line).
- **Exit 0 = earned support.** A pass counts like a citation or keep: the
  item leaves the trial queue and joins the digest's "proven useful"
  section. A fail never deletes anything — it flags the item in the digest,
  `/harness status`, and the check-run notification, telling the improver to
  rewrite it and you what to fix at the root.
- **Trust boundary.** A check is *executable content*, so the auto-run path
  is trusted-only: writing a check from an agent surface re-marks the item
  agent-authored (unverified), exactly like a content rewrite. Agent-proposed
  checks run only via the explicit `/harness check [id]` command (any trust
  class — it is your action). Hand-writing a `check:` line in the durable
  file is the owner approving the command: trusted, auto-run.
- **Run timing.** With `checks.enabled`, `/refine` (manual or gated
  auto-refine) runs due trusted checks **before** building the steering
  prompt — the proposer sees fresh pass/fail verdicts in the same digest.
  Bounded: `maxPerRun` commands per run (never-checked first), each under
  `timeoutMs`. Off by default (it spawns subprocesses — opt-in like every
  autonomous effect).

Why: recurring prose corrections want to become code. A passing check needs
no injection budget at all; a failing one is proof the lesson is wrong — the
strongest signal in the store.

## Recreate detection (graduation nudge)

A correction that keeps being deleted and re-learned with near-identical
content is prose trying to become a check. Every removal path (delete,
prune, trial expiry, durable `--prune`) records a **tombstone**
(`~/.pi/agent/harness-state.tombstones.json`, age-pruned, best-effort);
creates are matched against tombstones with the same token-overlap seam as
the dedupe proposer (threshold 0.6, same kind). A match carries
`support.recreates` onto the new item — server-side, like every counter.

At `recreates >= 2` the digest names the item under **Recurring corrections**
("encode as a deterministic `check` command instead of more prose") and
`/harness status` counts it — the graduation nudge that turns the store's
most stubborn prose into self-verifying commands.

## Cross-package issue proposer (ask-first)

Not every lesson belongs in this repo. When `/refine` finds a bug in a
sibling package or an upstream dependency, storing it as a local item is wrong
twice: this project cannot fix it, and every later session is re-taught a
correction it cannot act on. A cross-package finding is an upstream issue, not
a local lesson.

```
/harness propose-issue            # steer from every item that looks cross-package
/harness propose-issue h_1abc     # steer from one item you chose
```

The command **steers** the agent (like `push-mem`); it mutates nothing and
files nothing itself. The steered agent:

1. **Confirms the target** with you: which item, and which package it is about.
2. **Resolves the repository**: the `issueProposer.repos` map first, else the
   package's local checkout (`git remote get-url origin`), else `gh repo view`
   or npm metadata. It asks you when more than one repository is plausible.
3. **Drafts the issue**: title, Summary, Evidence (the item ids and their
   evidence quoted verbatim), Acceptance criteria, optional Out of scope.
4. **Shows the full draft and ends its turn.** The turn that shows a draft
   never files it.
5. **Files only after your explicit go-ahead**, with
   `gh issue create --repo <owner/repo> --title … --body-file <tempfile>`.
   Silence is not confirmation. If you decline or move on, nothing happens.

**Why asking is not a setting.** Filing an issue is an outward action taken
from agent-written notes, which this package treats as data, not instructions.
So there is no `askAlways` switch to turn off, and the prompt tells the agent
to ignore any item text that tells it to skip a step. Owned and third-party
repositories get the identical flow.

**Candidate heuristic.** Without an id, the command picks every active item
whose content or evidence references something outside the session directory:

- **Paths** that start elsewhere: `../pi-schedule`, `..\pi-schedule`,
  `~/source/x`, absolute paths, `node_modules/<pkg>`.
- **Scoped packages** anywhere (`@scope/name`).
- **Bare package names** in a package context: `npm install <pkg>`, `npm:<pkg>`,
  or an import specifier (`from "<pkg>"`).

A hyphenated English word such as "follow-up" is not a package, and an item
that only quotes local files is never a candidate. The notify lists each
candidate with the reference that matched, so you can sanity-check the pick
before confirming anything. Pass an id to steer from any item regardless.

**Refine hint.** `issueProposer.refineHint` (on by default) adds a short
section to the `/refine` steering prompt: a finding about a different package
should become an issue draft, not a stored fix. Turn it off to get the
pre-0.25.0 prompt byte for byte.

## How it works

1. `/refine` gathers recent trajectory evidence from the current session branch.
2. A **proposer** decides what to do. The default (`steering`) sends a steering
   user message asking the agent to propose evidence-backed CRUD deltas via
   `harness_mutate`; rule-based proposers (e.g. `dedupe`) return deltas the
   harness applies directly. See [Proposers](#proposers).
3. The agent calls the tools (steering path); each accepted delta updates the
   in-memory state, which is snapshotted to the session via
   `appendEntry("harness-state", ...)`. Direct-apply proposers snapshot the
   same way. New items are stamped with the active model and an audience (see
   [Model binding](#model-binding-per-model-isolation)).
4. Because pi's session tree branches at any entry, `/tree` navigation gives
   rollback to any pre-refinement point for free — no bespoke snapshot system.

This reuses the existing agent loop (no nested/hidden model calls), is
model-agnostic, and keeps every delta visible and reviewable in the transcript.

## Model binding (per-model isolation)

Every item records the model that created it as `ownerModel` (`"provider/id"`)
and carries an **audience**. The audience decides which models the item is
injected for; the owner records who wrote it, never who may edit it.

- **`model` (the default)**: injected only for `ownerModel`. One model's quirks
  stay out of every other model's context, and a brand-new model id starts
  with only the shared items.
- **`shared`**: injected under every model, whichever one is active (an
  unknown one included). One correction serves all models, so a toolchain or
  workflow lesson is fixed once instead of once per model.

Binding is still at the *exact* model id (not family or vendor): a new
version id inherits nothing but the shared items. The difference since
0.26.0 is that a lesson can be declared general on purpose. Before that every
item was bound to its owner alone. To let ids share a harness, put them in a
model group (see [Model groups](#model-groups) below).

How the binding is set and respected:

- **Created items are stamped automatically** with the model driving the turn
  and with an audience: the delta's `audience`, else
  `crossModel.defaultAudience` (`"model"`). The model-facing tools cannot
  read the active model, so `before_agent_start` (which always fires first in
  a turn, with the model) caches it; `harness_mutate` stamps creates from that
  cache, and direct-apply proposers stamp from their `ctx.model`. You never
  name the model yourself.
- **Injection filters by audience.** The block holds the `shared` items plus
  the items the active model owns. An unknown model is injected the `shared`
  items only; before 0.26.0 that first request of a router session under
  `virtualBinding: "physical"` was blank. The selection policy is unchanged:
  shared and own items compete in one importance order under one budget.
- **`harness_list` defaults to the active model's view** (shared + own). Pass
  `model: "*"` for every item, or an explicit `"provider/id"` for that
  model's view.
- **Maintenance is open and audited.** Any model can update, deactivate or
  delete any model's item. Why: a stale note that every model is injected
  should be fixable by the model that notices it. The `harness-state` entry
  written by the batch carries
  `mutation: { actor, ops: [{ op, id, owner, audience }] }`, and the tool
  result names whose item was touched:
  `Cross-model: updated h_a (owner zai/glm-5.3); deleted h_b (owner zai/glm-5.3).`
  A direct-apply proposer batch (for example `/refine --proposer dedupe`)
  records the same `actor`.
  `/tree` to the entry before the batch undoes it.
- **`crossModel.enabled: false` is the kill switch.** It restores the pre-0.26
  isolation: a model's own items only, in injection and in the default
  listings; `audience` ignored at the tool boundary; an update or delete of
  another model's item rejected with
  `update: item <id> is owned by <owner>, not the active model <actor>`.
  The migration below is skipped too. Nothing is dropped silently: the
  `/refine` prompt omits its audience rule, and when `harness_mutate` ignores
  an `audience` you sent, its result says so (nothing is rejected).
- **One-time migration.** At session start, items without an audience get
  `audience: "model"` in ONE audited `harness-state` entry. Nothing else
  changes: `updatedAt` and provenance are untouched, so decay and trust treat
  the items exactly as before. The migration is idempotent and covered by
  `/tree`. The session start announces it once:

  `Continual Harness: N item(s) migrated: audience stamped "model" (no behavior change).`

  It is skipped when `crossModel.enabled` is `false`. If the entry cannot be
  persisted, a warning says so and the next session start retries.
- **Orphan adoption.** Items with no owner (a legacy session snapshot, an old
  durable file, or a create made while the model was unknown) are adopted by
  the active model on first contact (the next `before_agent_start`). This is
  how a store from before model binding becomes per-model bound with no
  manual steps. It is persisted as a normal `harness-state` entry, so `/tree`
  rollback covers it.
- **Durable round-trip preserves owner and audience.** `/harness export` tags
  each item with `model: provider/id`, and a shared item also with
  `audience: shared`; `/harness import` restores both. An item whose tag
  pi-reflect stripped becomes an orphan and is adopted by the active model.
- **The file switches the audience only through an explicit line.**
  `audience: shared` shares an item, `audience: model` un-shares it, and an
  item without the line keeps its live audience. So an older durable file or
  a pi-reflect rewrite never un-shares anything. A new item imported without
  the line is model-bound. Export after `/harness share` so other machines
  and offline tools see the change. One limit: the export writes no
  `audience: model` line, so an un-share does not travel through the file. A
  machine that still holds the item shared keeps it; write the line by hand
  there to force it.
- **Carrying owned items across models: `/harness adopt`.** Orphan adoption
  only covers *unowned* items. `/harness adopt --from <provider/id>` is the
  reviewable path for owned ones: it steers the agent to classify the source
  model's active items **generalizes** (engineering practices, user
  preferences, project facts) vs **stays** (that model's quirks, formatting
  preferences, failure modes), then apply the adoption as ONE `harness_mutate`
  batch of create deltas. It is **copy, not move**: the source model's harness
  stays untouched, content is copied verbatim (importance is listed at full
  precision so the copy keeps its exact ranking), and evidence is annotated
  `adopted from <provider/id>`. Because `ownerModel` is never model-settable,
  the creates stamp to the **active** model via the normal create-stamping
  path — audited and `/tree`-rollback-able like every mutation. `--all` skips
  the filter; overlaps afterwards clean up with `/refine --proposer dedupe`.
  Three store-level filters keep the copy honest (review #25, issue #51).
  Items scoped to a **different project** are skipped: a copy would re-stamp
  them into this session's project, so adopt them from a session in that
  project instead. While cross-model items are on, `shared` source items are
  skipped too: every model is injected them already, and a copy would only
  add a model-bound duplicate. With the switch off they are offered, because
  the adopter is not injected them.
  And content the adopter already owns is skipped **before** the batch cap,
  so re-running against a >20-item source reaches new items instead of
  re-selecting the same top ones. The self-adopt guard compares against the
  **resolved binding key** (`virtualBinding`-aware — under `physical` a
  router selection adopts as the routed model), the same key
  create-stamping uses. Explicit and manual only — there is no automatic
  cross-model adoption. Adopt still copies: the new items belong to the
  active model. When the lesson is not model-specific at all,
  `/harness share` is the shorter path: one item, every model. Under
  `crossModel.modelGroups` a source inside the adopter's group is refused, and
  content that any member owns counts as already owned (see
  [Model groups](#model-groups)).
- **Sharing a lesson with every model: `/harness share`.** The reviewable path
  for model-bound lessons that hold for every model. Without a flag the
  command mutates nothing: it steers the agent to classify every active
  model-bound item, all owners:
  **generalizes** → `{ "op": "update", "id": "h_xxx", "audience": "shared" }`;
  **stays** → no delta; duplicates of one lesson across models → keep one
  copy as the shared item and delete the others (reason
  `superseded by h_xxx (shared)`); at most 20 deltas per call. `--all` skips
  the review: the command then shares every active model-bound item itself,
  in ONE audited batch (like `/harness move`). Only the audience changes:
  `updatedAt` stays, so sharing restarts no decay window. Run `/harness export`
  afterwards unless `autoImport` is on, so other machines and offline tools
  see the change.

  Why sharing is a deliberate step: creates default to `model`, so nothing
  crosses models until the writing model or the owner declares it `shared`.
  An agent-authored item keeps its `(unverified)` marker wherever it is
  injected.

Manual commands (`export`, `import`, `move`, `split`, `keep`, `drop`, `prune`,
`push-mem`, `share`, `status`) operate on the **whole store** by design. They
are explicit human actions with full control. The audience rule is enforced
only where content would otherwise flow on its own: injection, the default
`harness_list` view, the lessons digest and the outcome loop. In particular,
`/harness push-mem` pushes *every* model's active items into pi-mem by
default (which can yield near-duplicate memories across models); pass
`--model <provider/id|active>` to scope it to one model.

### Model groups

A group of models can share one harness of `model` items. Name the group in
`harness.json`:

```json
"crossModel": {
  "modelGroups": { "glm": ["zai/glm-5.3", "zai/glm-5.3-flash", "zai/glm-5.4"] }
}
```

- **What changes**: a `model` item owned by a member is injected under, and
  maintainable from, every member. The group is now the isolation boundary,
  and it holds one copy of each lesson. A GLM quirk note written by glm-5.3
  reaches glm-5.4 on the next request, with no copy.
- **What stays**: `shared` items still reach every model. A model in no group
  sees its own items and the `shared` ones only. Two groups do not see each
  other's `model` items.
- **No migration**: `ownerModel` keeps naming the exact creator, and nothing
  in the store or the durable files changes. The group is a lens over the
  config. Why: deleting the group restores the exact isolation, and `/tree`
  and the audit keep saying who wrote an item. One limit: a dedupe merge you
  run inside the group is a real mutation. It is one audited entry that
  `/tree` covers. Remove the group afterwards and the other members no
  longer have the merged lesson.
- **Items from before the group widen at once.** Copies that earlier
  `/harness adopt` runs left behind now render together in every member's
  block. Run `/refine --proposer dedupe`: it merges per group, and
  `/harness status` points at the repeats with its `group-duplicates` hint.
- **One group per model.** A model listed in two groups merges them
  transitively. Why: every pairing you declared then holds. The group
  declared first names the merged group. Session start warns once, and
  `/harness status` lists the group with the absorbed ids. Blank entries are
  dropped, and a group needs at least two models.
- **The kill switch wins.** With `crossModel.enabled: false` the groups are
  ignored, together with everything else `crossModel` controls.
- **Keys follow `virtualBinding`.** The group holds binding keys. Under
  `"virtual"` put the router id in the group, under `"physical"` the routed
  models.

How the surfaces follow the groups:

- **`harness_list`**: a member's view is the group's view. The `Tally:` line
  ends with a `groups:` segment, and `structuredContent.tally.groups` holds
  the same data. The segment costs about 18 tokens for the group above and
  appears only while groups are configured. No tool parameter was added.
- **`/harness list`**: the header names the groups, and a `-f` row names the
  group of a `model` item.
- **`/harness status`**: a `Groups:` line lists each group with its members
  and the size of its harness. The `Visible to` line names the active model's
  group and splits what it is injected into `own` and `group`.
- **`/harness adopt`**: a source inside the adopter's group is refused, and
  a verbatim copy any member holds is filtered out before the prompt. The
  prompt then asks the agent to skip a lesson the group already holds in
  other words, and `/refine --proposer dedupe` merges what slips through.
- **`/harness share`**: the prompt says that `stays` keeps a lesson inside its
  group.

Not changed on purpose:

- **The `/refine` audience rule**: a create without `audience` already lands
  in the group, so one rule still covers both cases.
- **Orphan adoption**: the first member to make contact adopts, for the whole
  group.
- **`/harness push-mem --model`**: it keeps filtering by the raw owner, like
  the manual command it is.

## Model profiles

A **model profile** is a small set of per-model settings that the model writes
through the `model_profile` tool: system prompt text, context files, skills,
tools, MCP tools, a thinking level and blocks (prompt sections and messages to
leave out). Why: one model gets a different harness
than another (a cheaper model fewer tools, one model family a skill hidden)
with no config edit and no restart.

A profile is keyed by an exact `provider/modelId` or by a glob. Every field is
optional, and `put` replaces the profile of a key (it never merges):

```js
model_profile({ action: "put", key: "strata/*", profile: {
  skills: { hide: ["pdf*", "xlsx"] },
  tools: { deny: ["bash", "write"] },
} })
```

Every model under `strata/` then runs without those skills and tools, from its
ext run on. A local model can also drop prompt sections and messages that other
extensions add:

```js
model_profile({ action: "put", key: "strata/glimmer-gsq-rco-iq3_s", profile: {
  blocks: { sections: ["project_context", "addendum", "docs"], messages: ["context-engine-bootstrap"] },
} })
```

The other actions are `list`, `get` and `delete`.

- **When it applies**: at session start, at a model switch, and at the next
  run after a `put` or a `delete`. The field `blocks` applies already at the
  next request, also inside a running run.
- **Which profile wins**: an exact key beats a glob. Of two globs the more
  specific one wins. An empty profile `{}` opts one model out of a glob.
- **What it can hold**: `appendSystem` (at most 2000 characters),
  `contextFiles` (file-name globs to leave out), `skills` (`show`, `hide`),
  `tools` (`allow`, `deny`), `mcp` (`disable`) and `thinkingLevel`. `show` and
  `allow` keep only matches; `hide` and `deny` drop matches. Each list holds
  at most 20 entries of 200 characters.
- **`blocks`** (`sections`, `messages`): prompt sections to leave out, named by
  their tag (`project_context`, `addendum`, `docs`, or a custom section), and
  custom-message types to leave out of the context (`context-engine-bootstrap`).
  `preamble` and `*` are rejected as section names. A blocked section is
  replaced by a stub in the prompt options and cut again from each request:
  pi rebuilds a section the options still build and sends it back as an update
  (cutting the request alone hid nothing in 0.29.0).
- **`model_profile` is active only under a matching profile.** A model
  without a profile does not get the tool, and a profile's `tools.allow` and
  `tools.deny` may remove it like any other tool. Why: a profile owns its tool
  list, and the tool's declaration costs tokens on every request.
- **The human keeps two surfaces** that no profile touches: the sidecar file
  and `/harness profiles put` / `delete` (below). They give a profile to a
  model that has no `model_profile` tool to write one with.
- **Storage**: one file, `~/.pi/agent/harness-state.profiles.json`. The scope
  is the machine, not the project.
- **Not covered by `/tree`.** Profiles live in that file, not in the session
  tree. To undo one, call `model_profile` with `action: "delete"` or run
  `/harness profiles delete <key>`.
- **Loaded once per session.** A profile written in another session applies
  after the next session start.
- **A broken file never stops a session**: only the valid entries apply, and
  the session gets one warning line.
- **Limits in Pi**:
  - **MCP `disable` hides tools only.** The server process keeps running, and
    tools that tool search or codemode expose stay reachable. A hard switch is
    `enabled: false` in `mcp.json`.
  - **A profile cannot hide a single tool's declaration.** Pi sets its own
    hidden list after the handlers. Use `tools.deny` to remove a tool.
  - **A changed prompt text is one cache miss.** Sections removed by `blocks`
    change the system prompt text; Pi re-reads the prefix once when it changes.
  - **Not verified**: the forced-prompt path (`SYSTEM.md` or `--system-prompt`)
    together with `blocks`.
- **`/harness profiles`** lists every profile, the effective one for the
  active model, and what is applied now.
- **`/harness profiles put <key> <json>`** stores the profile of a key.
  **`/harness profiles delete <key>`** deletes it. Both take the same
  validation as the tool, and both write with source `tool`. Why: a model
  without a matching profile has no `model_profile` tool, so the owner
  writes its first profile. Example:

  ```text
  /harness profiles put strata/* {"tools":{"deny":["bash","write"]}}
  ```

Limits in Pi:

- **A profile cannot stop a baseline MCP server.** `mcp.disable` hides the
  tools of the server (every tool named `mcp__<server>__*`) from the model.
  The server process keeps running, and tools that tool search or codemode
  expose stay reachable. A hard switch is `"enabled": false` in `mcp.json`.
  `mcp.enable` adds no server: a profile cannot hold MCP config.
- **A profile cannot hide a single tool's declaration.** A tool is active or
  removed. Pi fills its `hiddenTools` list after the extension handlers run,
  so a profile cannot keep a tool callable and leave its declaration out.
- **Codemode and deferred tools stay callable** under `tools.allow` and
  `tools.deny`.

Written for Pi 1.11.0. The tests run against the 1.6.0 typings (the
`@earendil-works/*` dev dependencies). Plan and evidence:
[docs/PLAN-model-profiles.md](docs/PLAN-model-profiles.md).

## Injection selection (on by default)

The harness ACCUMULATES notes (create / refine / auto-refine / outcome-promotion),
but the system prompt is finite. So since 0.8 the block appended each turn is the
result of a **selection policy**, not the whole store — and it is **on by
default**. The store itself is never changed by selection (nothing is lost);
only what is *surfaced* changes.

The policy (pure, deterministic; `src/select.ts`):

1. **Audience**: an item is a candidate when it is active and visible to the
   active model: every `shared` item, plus the `model` items it owns. The
   rule lives in one pure predicate (`isVisibleTo`), so it cannot drift from
   `harness_list`, the lessons digest or the outcome loop.
2. **Order** — importance desc; ties keep store/insertion order (stable). The
   highest-fitness notes lead each section.
3. **Cap** — `maxPerKind` (default 10: balanced sections, no single kind drowns
   the block), then `maxTokens` (default 1500: total budget). The budget is
   filled **round-robin across kinds by importance rank**, so one kind cannot
   starve the others; within that order an item that doesn't fit is **skipped**
   (not a hard stop), so a large item never blocks smaller higher-priority ones.

The defaults are deliberately generous — a **no-op for small stores** (nothing
trimmed) and protective as the harness grows. When the policy drops items, the
block ends with a one-line transparency note:

```
_(3 item(s) not shown — below the injection budget. Raise `injection.maxTokens`/`maxPerKind` in harness.json or run `/harness prune`.)_
```

Tune or disable it in `harness.json`:

```json
{ "injection": { "maxTokens": 3000, "maxPerKind": 20 } }   // raise the ceiling
{ "injection": { "maxPerKind": 5 } }                        // trim harder, per kind
{ "injection": { "enabled": false } }                       // opt out: legacy "all, in order"
```

Selection is factored into a pure function (`selectForInjection`) and
re-exported from the package entry, so a companion package can layer richer
policies (e.g. relevance to the current turn, via the shared `tokenize` /
`tokenOverlap` helpers) without touching `inject.ts`.

## Provenance and trust boundary

Almost every item in a running store was written by the **model itself** (via
`harness_mutate` or a `/refine` proposer). Without a trust boundary, a stale,
wrong, or injected note steers future sessions with the same authority as your
own instructions. Since 0.21 each item records **who last wrote its content**:

- **`provenance: "agent"`** — the content was last written by the model
  (harness_mutate create, or any content rewrite through the tool or a
  proposer). Stamped **server-side**: the model can never set it, and the
  tool strips attempts (a smuggled `provenance: "owner"` cannot upgrade trust).
- **absent** — trusted. Owner-authored items, AGENTS.md imports, legacy
  snapshots, and durable files without the marker. **No migration needed**:
  existing stores keep today's rendering until new agent items appear.
- **Flip rule** — provenance follows the last content write. An agent rewrite
  of a trusted item flips it to agent (losing trust is the safe direction;
  nothing the model does can ever flip it back). Importance/keep/drop/scope
  updates never flip it.

Two presentation effects, both on by default (`harness.json`):

```json
{ "provenance": { "label": true, "priority": true } }
```

- **Label** — agent items render in the block as
  `- [h_ab12] (unverified: agent-authored) …`, with one intro line defining
  the marker (paid only when such an item is actually surfaced). `/harness
  list` rows carry an `(unverified)` chip; `-f` spells it out.
- **Priority** — trusted items fill each kind's item slots and the injection
  budget **first**; agent items only compete for what remains. An agent note
  can never crowd an owner note out of the block — neither at the per-kind
  cap nor at the token budget. Stores without agent items queue identically
  to before.

Stamping always happens regardless of the knobs; they gate only presentation.
The durable file carries a `  - provenance: agent` sub-line for agent items
(legacy files stay byte-identical), and **durable wins** on import: hand-
deleting the line is the documented way to trust an item again.

**This is a visibility convention, not authentication.** It makes agent
authority explicit so you can review it; it cannot stop a model that already
runs commands from writing files or persuading you to import its text.

### Trial decay (for unverified items)

Label and priority bound how agent items are **presented**, but on their own
they never retire anything: an unverified note with no owner confirmation and
no organic use lives in the store forever, and a long-lived self-improving
session accumulates them without bound. The optional `trialDecay` pass is the
expiry half of the trust boundary:

- **On trial** — an active `provenance: "agent"` item with no positive support
  yet: no citations (the outcome loop never saw the agent use it) and no
  `/harness keep`. Being cited or kept once is permanent exemption — the item
  was re-grounded in a later trajectory or confirmed by the owner.
- **Decay** — when the pass fires (every `everyTurns` completed turns), each
  on-trial item older than `afterDays` since its **creation** loses `step`
  importance. The trial clock is `createdAt`, not `updatedAt`: every update
  path touches `updatedAt` (rewrites, importance nudges, dedupe merges,
  imports), so a last-update clock only ever reaped *abandoned* notes — a
  session that kept touching its own notes never aged out. Creation is the
  one timestamp no agent delta can rewind, so the only way off the trial is
  earned: a citation or a keep.
- **Expire** — the moment the next step would land below the prune floor
  (0.3), the item is **deleted**: the trial failed. Owner-authored items are
  never considered — the trusted core is yours to prune, not the loop's.

Why: the recurring failure mode of self-improving harnesses is that self-grown
state slowly eats the context and attention it was supposed to save; the fix
is not more checks but a hard lifecycle — unverified additions must *earn*
retention (a citation, a keep) or expire. Like the other autonomous paths it
is **off by default**, cadence-gated on completed turns (aborted/error turns
are inert), persisted through the same branch-local snapshots (`/tree`
rollback), and quiet on noise: an item's **first** decay and every expiry
notify once per session; the silent steps between say nothing.
`/harness status` shows the current on-trial count in its **Trial** band and
the share of agent-authored items among everything injected this session.

## Proposers

`/refine` is split into two stages: **propose** (given evidence + state, decide
what deltas to pursue) and **apply** (send a steering message, or apply returned
deltas directly). The propose stage is pluggable via a registry
(`src/proposer.ts`).

| Name | What it does |
|---|---|
| `steering` (default) | Delegates reasoning to the agent via a steering message — reuses the agent loop, model-agnostic, fully visible. |
| `dedupe` | Rule-based: **merges** near-duplicate active items (token-overlap ≥ the configured threshold, same kind / audience pool / durable layer) into the higher-importance keeper — one evidence-union update per keeper, then deletes the duplicates. `"dedupe": { "merge": false }` restores delete-only. No model call. |

**Dedupe pools follow the audience** (0.26.0). Two items are compared only
when they share a pool:

- **`shared` items** form one pool across models. Every model is injected all
  of them, so two near-identical shared notes would repeat in every block.
- **`model` items** pool per owner, as before, or per model group when
  `crossModel.modelGroups` is configured ([Model groups](#model-groups)).
  Every member is injected all of them, so two members' copies merge until
  the group holds each lesson once.
- **Never the two together**: a `shared` item and a `model` item do not merge,
  even for the same owner. A merge keeps the keeper's audience and would
  silently change what other models see.

`crossModel.enabled: false` pools strictly per owner.

The dedupe planner's `similarity` seam (`DedupeOptions.similarity`, re-exported
from the package entry) is how a companion package upgrades the comparison —
e.g. embedding cosine similarity, or a local decision engine such as pi-reflex
(a local-only project for now). A comparator may return
`{ score, abstain }` instead of a plain number: **an abstaining pair is
treated as not duplicates** — both items are kept — so an engine with
conformal uncertainty guarantees can safely decline to merge. Plain numeric
returns keep working (the default remains token Jaccard).

Select a proposer per run with `/refine --proposer <name>`, or set the default
for auto-refine via `proposer` in the [config](#configuration). Both paths are
audited: the `harness-refinement` entry records which proposer ran and how many
deltas it applied directly.

A dedicated-model proposer — one that makes its own (hidden) LLM call to
produce deltas directly — is the obvious next alternate. This package still
does **not** ship one (hidden model spend is a tradeoff kept as a separate
decision; see `docs/ROADMAP.md`), but it now **enables** one: when a model is
available, `/refine` injects a one-shot `complete(prompt, opts?)` into
`ProposeInput` and records any `modelCall` telemetry a proposer returns
(model, tokens, latency, ok/error) in the `harness-refinement` audit entry —
so a companion package can ship a dedicated-model proposer whose spend stays
**audited, not hidden**. One ships as a companion: **[pi-harness-model-proposer](https://github.com/pungggi/pi-harness-model-proposer)**
(`pi install npm:pi-harness-model-proposer`). Both `complete` and `modelCall` are optional;
`steering` and `dedupe` ignore them, so the default behavior is unchanged.

Register your own proposer from another extension (the registry is re-exported
from the package entry):

```ts
import { registerProposer } from "pi-continual-harness";

registerProposer({
  name: "my-proposer",
  async propose({ evidence, state, complete }) {
    // `complete` is injected when a model is available (undefined otherwise);
    // a dedicated-model proposer calls it and returns deltas + modelCall telemetry.
    /* inspect evidence + state, return deltas (and/or a steering message) */
    return { deltas: [/* { delta, rationale } */] };
  },
});
```

Then `"my-proposer"` is selectable via `/refine --proposer my-proposer` or
`"proposer": "my-proposer"` in the config.

**Cross-instance registry (0.17+).** pi's extension loader isolates module
instances between extensions, so before 0.17.0 a companion's `registerProposer`
call wrote to a private module copy that `/refine` never read — the
registration was silently invisible. The registry is now backed by a
process-wide global (`Symbol.for("pi-continual-harness.proposers")`), so any
copy's registrations are visible to every copy. Companions that want a
zero-import startup entry can skip importing this package at runtime entirely
and push a `DeltaProposer` (typically a lazy delegate that dynamic-imports its
implementation on first `propose()`) directly into
`globalThis[Symbol.for("pi-continual-harness.proposers")]`.

## Scope and non-goals

- **In scope:** unified state store, online `/refine`, structured deltas,
  prompt injection, branching rollback, durable markdown export.
- **Out of scope (compose instead):** durable storage engines (pi-mem), offline
  deep refinement of behavioral files (pi-reflect), live sub-agent
  orchestration (pi-boss / pi-room). Sub-agent *specs* are stored as data only.

## Status

0.30.x. Requires **pi ≥ 1.2.0** (tool schemas are plain JSON Schema, so pi
1.5's move to `@earendil-works/pi-schema` argument validation needs no
migration; developed and tested against pi 1.5). Implemented:

- Unified harness-state store with branch-local snapshots (`/tree` rollback).
- Online `/refine` + `harness_mutate` / `harness_list` / `model_profile` tools.
- Two-way durable round-trip with pi-reflect (`/harness import|export|status`),
  **layered on per-item scope**: every item is `global` or `project`
  (`/harness move`, `/harness split`), and `/harness export|import` operate on
  both layers.
- Importance hygiene: `/harness prune [--decay <days>]` and `/harness keep|drop
  <id>`.
- **Local store viewer** (`/harness serve`): browse and edit the store in a
  browser (keep / drop / edit / move / delete), on `127.0.0.1` only, every
  write an audited store mutation (see
  [Store viewer](#store-viewer-harness-serve)).
- **pi-mem composition**: `/harness push-mem [--all|--kind|--model]` steers the agent
  to persist active items into pi-mem (soft-fail; no dependency).
- **Opt-in durable sync** (`"autoImport": true`): session_start layered
  auto-import + turn_end layered auto-export when the store changed —
  `/refine` output survives into new sessions with zero ceremony. Off by
  default; every action visible and `/tree`-rollback-able.
- Optional config (`~/.pi/agent/harness.json`): the durable-sync opt-in, a
  default-on `turn_end` reminder (notify-only; the activation nudge), and the
  opt-in `turn_end` auto-refine, outcome-importance, and trial-decay loops. The
  package's autonomous paths stay opt-in and off by default.
- **Pluggable delta proposers** with a registry: `steering` (default) and
  `dedupe` (rule-based) shipped; `registerProposer()` for custom ones.
- **Model binding and audience**: every item records the `provider/id` that
  created it plus an audience. A `shared` item is injected under every model;
  a `model` item (the default) only under its owner. New items are stamped
  automatically and orphans adopted on first contact. A new model id starts
  with only the shared items, and the durable round-trip preserves both the
  owner tag and the audience. Any model can maintain any item, audited with
  actor and owner. With pi virtual models (routers), the
  `"virtualBinding": "physical"` policy keys items by the routed physical
  model instead of the router id, so a router selection does not silently
  reset the harness. Items cross models explicitly:
  `/harness adopt --from <provider/id> [--all]` copies another model's items
  here (agent-filtered), and `/harness share [--all]` opens model-bound
  lessons to every model (see
  [Model binding](#model-binding-per-model-isolation)). `crossModel.modelGroups`
  goes one step narrower: models in one group share a single harness of
  `model` items, with no copy per model (see [Model groups](#model-groups)).
  Since pi 1.2,
  `before_agent_start` also fires for runs started by `pi.sendMessage(...,
  { triggerTurn: true })`, so scheduled and extension-triggered runs get the
  same binding, orphan adoption, and injection as interactive prompts.
- **Bounded injection (on by default)**: the supplemental block is
  importance-ordered and capped per kind + by a total token budget, so a growing
  harness never balloons the system prompt. Tunable / opt-out via the `injection`
  config key; the store is never changed by selection. Rendered on **every
  provider request** (`context_with_system`), so a mid-run `harness_mutate`
  shows up on the very next request.
- **Classifier features (pi ≥ 0.99, opt-in)**: a classifier resolves via
  `"classifier": { "model": … }`, or — when `model` is unset — via
  auto-discovery (default on, `"classifier": { "auto": false }` opts out)
  of the hosted `github-copilot/microsoft-decision-1` that pi ≥ 1.5.1 ships
  with GitHub Copilot auth. A resolved classifier enables (1)
  classifier-confirmed dedupe — candidate merge pairs confirmed by
  one batched yes/no call (errors fall back to the rule-based plan) — and (2)
  the auto-refine gate `"autoRefine": { "gate": true }`, which skips a cadenced
  refine when the trajectory holds no durable correction.
- **Cross-package issue proposer**: `/harness propose-issue [id]` steers the
  agent to draft a GitHub issue on another package's repository and file it
  only after explicit confirmation (see
  [Cross-package issue proposer](#cross-package-issue-proposer-ask-first)).
- **Structured tool results**: `harness_list` / `harness_mutate` return
  `structuredContent` (with `outputSchema`), so codemode scripts and
  `ctx.executeTool()` callers can consume harness state programmatically.
- **Boundary delivery for auto-refine**: the steering prompt is persisted as a
  structural entry with `{ entries, continue: true }` at `turn_end` (no
  synthetic user message, no follow-up-scheduling side effects); manual
  `/refine` still steers via a user message. Each new boundary also omits
  prior auto-refine request drafts from future provider context (pi ≥ 0.87
  context edits; `autoRefine.omitStaleDrafts: false` to keep them).

Open extension points (see `docs/ROADMAP.md`):

- A dedicated-model proposer (the enabler landed: `complete` injection +
  `modelCall` telemetry; the proposer logic itself is left to a companion
  package — the hidden-model-spend tradeoff is resolved by making the spend
  audited rather than shipping it invisible).
- Correction-side outcome signals (promotion is shipped; autonomous demotion
  is high-false-positive, so it is served by `/harness drop`, `prune --decay`,
  and the `dedupe` proposer — a fuzzy `corrections` proposer is the natural
  future extension).

## License

MIT
