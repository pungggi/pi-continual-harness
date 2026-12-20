# Roadmap — pi-continual-harness

Living implementation plan for the self-improvement loop. Phased so each phase
is independently shippable, fully tested, and low-risk before the next begins.

## Guiding constraints (do not regress)

- **Manual by default** — no autonomous mutation unless explicitly opt-in.
- **Structured, evidence-backed deltas** — every mutation is visible in the transcript.
- **Branch-local state + `/tree` rollback** is the safety net.
- **Compose, don't reinvent** — pi-reflect (offline), pi-mem (storage).

## Phase 0 — DONE (0.2.0)

Two-way durable seam: `parseDurable()` + `reconstructFromDurable()` +
`/harness import|export|status`. The pi-reflect round-trip closes:
`/refine --commit → harness-state.md → /reflect edits → /harness import → store`.

## Phase 1 — DONE (main; unreleased)

- **A. Prune** — `/harness prune [--decay <days>]`; `decayAndPrune()` first ages
  importance (−step for items older than N days) then drops below floor.
- **B (phase 1). Human signal** — `/harness keep|drop <id>` via `bumpImportance()`.

Shipped: store unit tests + `/harness` command smoke tests. **Effort:** ~70 lines. **Risk:** low.

## Phase 2 — DONE (main; unreleased)

- Config at `~/.pi/agent/harness.json` + a `loadConfig()` reader (`src/config.ts`).
- **F. Project-local durable path** — `durableScope: "global"|"project"`;
  `resolveDurablePath()` derives a stable slug from `cwd`.
- **C-reminder.** Opt-in `turn_end` reminder (`src/remind.ts`) every N turns —
  notify only, never mutates.

Shipped: config loader + slug derivation + reminder cadence tests (14 new). **Effort:** ~190 lines. **Risk:** low.

## Phase 3 — DONE (main; unreleased)

- **C auto-refine** — opt-in `turn_end` auto-refine (`src/auto-refine.ts`), behind
  `autoRefine: { enabled, everyTurns, commit }` in config (default off, 100).
  Reuses the exact `runRefine()` routine (extracted from `/refine`), so it
  inherits all safety props: audited `REFINE_ENTRY` tagged `source: "auto"`,
  branch-local snapshots, `/tree` rollback. Visible: notifies before firing.
  **Effort:** ~110 lines. **Risk:** medium (autonomy) — mitigated by opt-in +
  cadence + audit + visibility + rollback.

## Phase 4 — DONE (main; unreleased)

- **D. Pluggable proposer** — `DeltaProposer` interface + registry
  (`src/proposer.ts`). `runRefine()` is now proposer-driven: it resolves a
  proposer, calls `propose({ evidence, state, lookback })`, then either applies
  returned deltas directly (persisted via `harness-state` entries, so `/tree`
  rollback covers them) or sends a steering message. Two proposers shipped:
  `steering` (default, behavior-preserving) and `dedupe` (rule-based: drops
  near-duplicate active items by token Jaccard, keeping higher-importance).
  Selectable via `/refine --proposer <name>` or `proposer` in config; the
  registry is re-exported from the package entry (`registerProposer`).
  **Effort:** ~230 lines (proposer.ts + runRefine refactor + tests). **Risk:**
  medium — mitigated by keeping the default behavior-preserving and the
  hidden-model-spend variant out of scope (documented as a future decision).

## Phase 5 — DONE (main; unreleased)

- **E. pi-mem push** — `/harness push-mem [--all|--kind <kind>]` composes with
  pi-mem by **steering** the agent to call pi-mem's `save_memory` for each
  active item. No dependency on pi-mem — tool-agnostic and soft-fail (the agent
  says "install pi-mem" if no memory tool is present). Default scope is the
  memory kind (the clean 1:1 mapping); `--all` / `--kind` override. The harness
  store is read-only for a push. **Effort:** ~55 lines. **Risk:** low.
- **B (phase 2). Outcome loop** — opt-in `turn_end` reference-promotion hook
  (`src/outcome.ts`) behind `outcomeImportance: { enabled, bump }` in config
  (default off, 0.03). When the agent cites an active item by its `[h_xxxx]`
  tag, importance is bumped (+bump, clamped, persisted via the same
  `harness-state` entries → branch-local / `/tree` rollback) and `updatedAt` is
  touched (so promoted items survive time-based decay). This closes the outcome
  half of the fitness loop: useful items rise, ignored items keep decaying.
  **Hard scope cut:** CORRECTION/demotion from outcomes is genuinely fuzzy and
  high-false-positive, so it is intentionally NOT autonomized — demotion stays
  with the existing audited primitives (`/harness drop`, `prune --decay`, the
  `dedupe` proposer); a fuzzy `corrections` proposer is the natural future
  extension via the Phase 4 registry.
  **Effort:** ~95 lines. **Risk:** medium (autonomy) — mitigated by opt-in +
  promotion-only + persist/rollback + visibility.

## Phase 6 — DONE (main; unreleased)

- **Model binding (per-model isolation).** Every item now carries an
  `ownerModel` (`"provider/id"`), and an item is injected **only** for the
  exact model it belongs to — so switching to a brand-new model id starts from
  a blank harness and one model's notes never pollute another's context.
  Binding is at the exact id by design (a new version is a clean slate).
  - New items are stamped automatically: `before_agent_start` caches the active
    model (the model-facing tools have no `ctx` of their own), and
    `harness_mutate` / direct-apply proposers stamp creates from it.
  - **Orphan adoption** is the migration path: items with no owner (legacy
    snapshots, old durable files, created while the model was unknown) are
    adopted by the active model on first contact — persisted as a normal
    `harness-state` entry, so `/tree` rollback covers it.
  - The **durable round-trip preserves owner** (a `model:` line per item);
    `dedupe` no longer compares across models; the outcome loop only bumps the
    active model's cited items.
  - Manual commands (`export`/`import`/`keep`/`drop`/`prune`/`push-mem`/`status`)
    keep whole-store control; isolation is enforced only at the automatic
    context layer (injection, listing, create-stamping, outcome).

  **Effort:** ~370 lines across 8 source files (schema, store, inject bridge,
  tools, refine, outcome, proposer, harness) + docs + 19 new tests. **Risk:**
  medium (behavioural change to injection + a new persisted field + durable
  format) — mitigated by: backward-compatible schema (missing → orphan →
  adopted), strict turn-start caching (the active model is always known before
  any tool runs), and a full durable round-trip that degrades to the adopt
  policy if pi-reflect strips the tag.

## Phase 7 — DONE (main; unreleased)

- **Bounded injection (selection on by default).** The harness accumulates
  notes, but the system prompt is finite — so `src/select.ts` now decides WHICH
  active items for the active model get surfaced each turn, and in what order.
  The store is unchanged; only what is *surfaced* changes.
  - Policy (pure, deterministic, unit-tested): filter to active + owner-model
    items (per-model isolation, unchanged); order by importance desc (stable on
    store index); cap via `maxPerKind` (balanced sections) then `maxTokens`
    (total budget, filled round-robin across kinds by importance rank; an item
    that doesn't fit is skipped, not a hard stop).
  - **ON BY DEFAULT** with generous defaults (`maxTokens: 1500`, `maxPerKind:
    10`) that are a no-op for small stores and protective for large ones. Opt
    out with `injection.enabled: false` → legacy "all items, in store order".
  - **Transparency footer** when items are dropped; **public API**
    (`selectForInjection`, `normalizeInjection`, `estimateTokens`,
    `DEFAULT_INJECTION`, types) re-exported for companions/tests.
  **Effort:** ~170 lines (`select.ts` + `inject.ts`/`config.ts` wiring + docs)
  + 25 tests. **Risk:** medium (a new default for injected content) — mitigated
  by: the store is never changed by selection (nothing lost), `/tree` rollback
  and the durable round-trip are untouched, defaults trim nothing for small
  stores, and a one-key opt-out restores the pre-0.8 block exactly.

## Phase 8 — DONE (0.10.0)

- **Merge-capable dedupe (the "fuzzy corrections" take 1).** The `dedupe`
  proposer now **merges** instead of blind-deleting: two active items sharing
  the key fields (kind, owner model, **durable layer** — scope + project slug)
  with token overlap ≥ a configurable threshold merge into the higher-
  importance keeper — the keeper's content stays verbatim (ACE anti-collapse;
  injection is content-only, so the prompt block is untouched), its `evidence`
  becomes the line-wise union (capped), applied as ONE audited `update` +
  `delete` pair; identical evidence degenerates to a plain delete. Pure planner
  (`planDedupe(state, opts)`, exported) + wrapper reading new config keys
  `dedupe: { threshold, merge }` (bad values coerced); `/refine --threshold`
  overrides for one run; `ProposeInput.config` threads the loaded config to any
  proposer. `merge: false` restores delete-only. Spec + research grounding
  (incl. the Cactus/Needle papers behind the future hooks — threshold
  auto-tuning, semantic similarity via the `DedupeOptions.similarity` seam,
  token-aware tokenization, calibrated two-band gating):
  [PLAN-dedupe-merge.md](PLAN-dedupe-merge.md).
  **Effort:** ~180 lines (proposer/config/refine) + 25 tests. **Risk:** low —
  no schema change (existing `update`+`delete` ops), atomic batches with
  rollback, everything audited and `/tree`-rollbackable.

## Phase 9 — DONE (0.12.0) — pi 0.87/0.99 adoption

Adopted the pi 0.87/0.99 extension APIs across the package (peer dep
**≥ 0.99.0**). Five upgrades:

- **Live re-injection** (`context_with_system`): the block renders on EVERY
  provider request, so a mid-run `harness_mutate` lands on the next request;
  `before_agent_start` is now only the binding bridge (key cache + adoption).
- **Virtual-model binding policy** (`virtualBinding: virtual|physical`):
  routers no longer silently split the harness; `physical` keys by the routed
  model behind the latest successful response. Pure `vmodel.ts` helpers
  exported.
- **Classifier integration** (`classifier.model`, pi ≥ 0.99
  `modelRegistry.classify()`): a minimal structural `ClassifyFn` seam in
  `ProposeInput` powering (a) classifier-confirmed dedupe — recall-widened
  candidates confirmed by ONE batched yes/no call (≤20 pairs), errors fall
  back to the rule-based plan — and (b) the auto-refine `gate`, which skips a
  cadenced refine when the trajectory holds no durable correction.
- **Structured tool results**: `outputSchema` + `structuredContent` on both
  tools for codemode / `ctx.executeTool()` programmatic use.
- **Boundary delivery for auto-refine** (pi ≥ 0.87 actionable `turn_end`):
  steering prompt persisted as a structural `harness.auto-refine-request`
  entry with `{ entries, continue: true }` instead of a synthetic user message
  (`sendUserMessage` fallback when the boundary can't continue; manual
  `/refine` still steers).

**Effort:** ~450 lines (src) + 3 new test files. **Risk:** low — every path
config-gated or behavior-identical without a classifier; the render move is
covered by the existing injection-selection tests re-driven through
`context_with_system`.

## Phase 10 — DONE (0.13.0) — stale-draft hygiene

Closed the follow-up from Phase 9: boundary-delivered auto-refine drafts
accumulated in model context forever (each one carries the full steering
prompt). Now every boundary also appends `context_edit` drafts (pi ≥ 0.87
`ContextEditEntry`, `replacement: null`) omitting each LIVE prior
`harness.auto-refine-request`, giving the invariant **at most one auto-refine
request is ever model-visible**. Idempotent via the projection (already-
omitted drafts surface with empty `messages` and are skipped); raw history,
usage, and UI history untouched. Kill-switch `autoRefine.omitStaleDrafts:
false`. `buildOmissionDrafts` exported.

**Effort:** ~60 lines + 5 tests. **Risk:** low — opt-in path only (auto-refine),
rollback-able, config kill-switch.

## Phase 11 — DONE (0.14.0) — aborted/error turns are inert

pi's `turn_end` `BoundaryState.outcome` (`"completed" | "aborted" | "error"`,
present since 0.99 — surfaced by pi 1.1.0's aborted-vs-finished theme) is now
consumed everywhere it matters: an aborted or errored turn neither seeds nor
advances the auto-refine / reminder cadence windows, and the outcome loop
defers scanning its partial assistant text to the next completed turn — a
refine can no longer fire (nor the classifier gate judge) a trajectory that
was cut off. Missing outcome = completed (synthetic events, earliest 0.99.x).
Durable auto-export deliberately still exports on such turns. Pure
`turnEndedBadly()` exported. The pi 1.1.0 classifier catalog (GPT-6 Luna,
llama.cpp native decision models) is documented for `classifier.model` —
config only, no code. Run-granularity `agent_settled.aborted` is deliberately
NOT adopted: it would force a peer bump to ≥ 1.1.0; revisit when a
settlement-level hook is actually needed.

**Effort:** ~60 lines (src) + 6 tests. **Risk:** low — a behavior guard on
opt-in paths only (auto-refine, reminder, outcome), plus docs.

## Phase 12 — DONE (main; unreleased) — cross-model adoption

- **`/harness adopt --from <provider/id> [--all]`** (issue #21) — the
  audited, agent-filtered path for carrying **owned** items across models.
  Phase 6 binds items to the exact owning model id (rightly — model quirks
  don't transfer), which left every model switch on a blank harness with no
  reviewable bridge; orphan adoption only covered *unowned* items. Adopt is
  that bridge, following the established steering pattern (`split`,
  `push-mem`): collect the source model's active items, steer the agent to
  classify each **generalizes** vs **stays** (`--all` skips the filter), then
  apply ONE `harness_mutate` batch of create deltas stamped to the ACTIVE
  model via the existing create-stamping path.
  - **Copy, not move** — the source harness is never touched; adopted copies
    get fresh ids, content is copied verbatim (ACE anti-collapse), evidence is
    annotated `adopted from <provider/id>`, kind/importance/scope carry over.
  - **Batch-capped to 20** (the issue suggested "e.g. 50", but
    `harness_mutate` caps one call at 20 deltas — the cap is sized so the
    whole adoption fits ONE audited, `/tree`-rollback-able batch); keeps the
    highest-importance items first and says so when it truncates.
  - Guards: missing `--from`, empty store, unknown model (warning lists the
    owners actually present), self-adopt — compared against the **resolved
    binding key** (`virtualBinding`-aware, the same key create-stamping
    uses). `--from` completes from the store's owner keys. Composes with
    `/refine --proposer dedupe` as the overlap cleanup. No automatic
    adoption — explicit, manual, reviewable only.
  - Review #25 hardening: foreign-project source items are skipped, not
    re-stamped into the current session's project layer (adopt them from a
    session in that project); content the adopter already owns is skipped
    BEFORE the cap, so repeated adoption of a >20-item source progresses
    instead of re-selecting the same top items; importance is listed at
    full precision so the copy keeps its exact ranking.
  - Public API: `buildAdoptPrompt` / `selectAdoptSource` /
    `ADOPT_BATCH_CAP` re-exported from the package entry.

**Effort:** ~150 lines + 21 tests. **Risk:** low-medium — the mutation is
agent-applied, but inside the same audited, rollback-able envelope as
`split`, and the source model's harness is structurally out of reach (create
deltas only).

## Phase 13 — DONE (0.20.0) — Harness²: harnessing-level recursion

Inspired by **Harness² — Recursive Agent Harnessing** (arXiv
[2610.14224](https://arxiv.org/abs/2610.14224)): beyond refining the harness
for the current task, the improvement process itself learns from what past
improvement yielded, and a lesson is retained only when execution evidence
supports it. Implemented with zero extra model calls, from signals the branch
already carries:

- **Support counters** (`SupportInfo` on every item): citations from the
  outcome loop, keeps/drops from `/harness keep|drop`. Dedupe merges carry
  them onto the keeper; durable files round-trip them (`support:` sub-line);
  `/harness list -f` and `harness_list` display them.
- **Lessons digest** (`src/lessons.ts`, pure): an evidence-gated summary
  injected into the `/refine` steering prompt — proven-useful items, rejected
  signals (drops with no use since; never-cited items are NOT named), and
  recent refine-run productivity. `/harness lessons` prints it on demand.
- **Scoped proposals**: the steering prompt classifies every create as
  invariant (cross-domain agentic behavior → `scope: "global"`) or
  domain-specific (project knowledge → `scope: "project"`). The paper's
  ablation shows scoping is load-bearing; here it also protects the global
  layer from project noise.
- **History gate**: `autoRefine.refineNoOpSkip` (default 3) skips a cadenced
  auto-refine when the last N refine runs were all ineffective — a free gate
  that runs before the classifier gate, bounded to one consecutive skip so it
  can never latch shut against later trajectory evidence. Manual `/refine`
  bypasses it.

Deferred by design: Harness²'s true probe step (re-execute under a candidate
harness and contrast behavior) needs task re-execution infrastructure this
package intentionally does not own — a candidate companion package.

## Phase 14 — DONE (main; unreleased) — trial decay + lean metrics (the self-grown-state bound)

Grounded in the failure modes observed in recursive self-improving harnesses
(the "self-grown checklist ate the time it saved" lesson): unverified state
that nothing ever retires slowly eats the context and attention it was
supposed to save. Three scoped additions:

- **Trial decay** (`src/decay.ts`, opt-in `trialDecay` config): the expiry
  half of the 0.21 provenance boundary. On-trial = active + `provenance:
  "agent"` + no positive support (citations/keeps exempt permanently — the
  "re-grounded in later trajectories" signal this package already records).
  A cadenced turn_end pass steps stale items down (`afterDays` 14 measured
  from CREATION — `createdAt`, the one timestamp no agent delta can rewind;
  an `updatedAt` clock would only ever reap abandoned notes — and DELETES
  below the prune floor (the trial failed). Owner-authored items never
  considered; pure planner (`planTrialDecay`) held at 100% statement
  coverage; chain order pinned (outcome → trial-decay, so same-tick citations
  exempt — also pinned behaviorally in decay.test.ts); notifications once
  per item per session (first decay) plus every expiry.
- **Lean metrics in `/harness status`**: a `Trial:` band (on-trial count)
  plus `agentSurfaced` in the session injection stats — how much of the
  served block is agent-authored — and a `trial-decay` hint when on-trial
  items exist and the pass is off. The self-grown share of the store is now
  visible, not just bounded.
- **Evidence grounding warning** (`groundingWarning`, non-blocking): create
  evidence that reads as self-reported success ("worked perfectly") with no
  trajectory artifact (quote/path/command/code span) draws a warning line in
  the `harness_mutate` result, and the steering prompt now demands verbatim
  trajectory grounding. The hidden-grader lesson: outcomes must rest on
  observable signal, not the agent's own satisfaction.

Cache-stability lesson from the same source was already covered by the 0.22.0
determinism contract (unchanged store + config → byte-identical block; all
mutations are turn-boundary or model-initiated) — no change needed.

**Effort:** ~340 lines (src) + 4 new/extended test files (+13 tests).
**Risk:** low-medium — the new autonomous path is opt-in, cadence-gated,
rollback-able, and notify-visible; the warning never blocks a write.

## Phase 15 — DONE (main; unreleased) — cross-model harness items (issue #51)

Phase 6 bound every item to the exact model id that created it. That kept a
model's quirks local, but it also kept its general lessons local: the same
user re-learned a toolchain fact under every model, a new model id started
blank, and the active model could not fix or delete another model's stale
note. Every item now carries an **audience** next to its owner
([PLAN-cross-model.md](PLAN-cross-model.md), locked 2026-12-20):

- **Audience** (`shared` | `model`; absent reads as `model`, so old
  snapshots and durable files behave as before). A `shared` item is injected
  under every model, a `model` item only under its owner. `ownerModel` stays
  the exact creator. The one visibility rule is the pure `src/audience.ts`
  (`isVisibleTo`, `audienceOf`, `duplicateKey`, 100 % statement coverage),
  and every surface calls it: injection, `harness_list`, the lessons digest,
  the outcome loop, status.
- **Open maintenance, audited.** Any model can update, deactivate or delete
  any item. The batch's `harness-state` entry carries
  `mutation: { actor, ops: [{ op, id, owner, audience }] }` (before, the
  acting model was recorded nowhere), and the tool result names the owner of
  a foreign item. `/tree` and the kill switch are the undo.
- **Default audience `model`** (`crossModel.defaultAudience`). Nothing
  crosses models until the writing model or the owner declares it `shared`,
  and an agent-authored item keeps its `(unverified)` marker wherever it is
  injected. Three mitigations keep general
  lessons from staying local by accident: one audience rule in the `/refine`
  prompt, the `share-backlog` status hint, and `/harness share`.
- **Kill switch** `crossModel.enabled: false`: the pre-0.26 isolation, whole.
  Own items only in injection and the default listings, the two-model
  ownership error, `audience` stripped at the tool boundary, migration
  skipped. Nothing is dropped silently: the `/refine` prompt omits its
  audience rule, the `harness_mutate` result warns when it ignored an
  `audience`, and `/harness adopt` offers `shared` source items (the adopter
  is not injected them then).
- **One-time migration** at session start: ONE audited entry stamps
  `audience: "model"` on un-migrated items. No `updatedAt` or provenance
  change, so decay and trust are untouched. Idempotent, soft-failing, and not
  counted as a state change by the auto-refine history gate.
- **Injection by audience.** Shared and own items compete in one importance
  order under one budget; the policy and the determinism contract are
  unchanged. Shared items also render under an unknown model key, which ends
  the blank first request of a router session under
  `virtualBinding: "physical"`.
- **Dedupe pools by audience**: `shared` items pool across owners, `model`
  items per owner, never the two together. The calibration corpus export
  compares `not_dup` candidates in the same pools.
- **Surfaces**: `harness_list` views (default: shared + own) with a `Tally:`
  line and `structuredContent.tally`; `/harness status` with the audience
  split, an `Owners:` tally and a `Visible to [key]` line; `/harness list`
  with a `shared` chip and `--audience <shared|model>`; the new
  `/harness share [--all]` (a steered classification, or `--all`: one direct
  audited batch); the `audience:` durable sub-line (the file switches the
  audience only through an explicit line); `audience` in the tool
  schemas (`harness_mutate` ceiling 670 → 730 tokens).
- Side fix: `npm test` no longer overwrites the developer's real
  `~/.pi/agent/harness-state.md` (`test/setup.ts` points `HOME` and
  `USERPROFILE` at a temp dir).
- Public API: `AUDIENCE_VALUES`, `Audience`, `DEFAULT_AUDIENCE`, `audienceOf`,
  `isVisibleTo`, `VisibilityOptions`, `duplicateKey`, `MutationAudit`,
  `MutationOp`, `migrateAudience`, `DEFAULT_CROSS_MODEL`, `buildSharePrompt`,
  `selectShareCandidates`, `tallyAudience`, `AudienceCount`, `AudienceTally`,
  `SteeringPromptOptions`.
- Review fixes (independent review before merge): a durable file switches the
  audience only through an explicit `audience:` line, so an older file never
  un-shares; a failing persist rolls `applyDeltas` back in memory too; an
  update that changes only the audience keeps `updatedAt`; a direct-apply
  proposer batch records its actor; `harness_list`'s `model` parameter says it
  selects a view (124 tokens, ceiling 130).

**Effort:** ~1400 lines of `src` across 19 files (new `src/audience.ts`) +
~3700 lines of tests (four new test files) + docs and `harness.schema.json`.
**Risk:** medium: a new persisted field, a new durable sub-line, and open
cross-model maintenance. Mitigations: absent = `model` (old state behaves as
before), a migration that changes no behavior, a one-key kill switch, actor
and owner on every audited batch, and `/tree` rollback for every change.

## Future extensions (not on the phase plan)

Two items were flagged during the phases as deferred decisions. Neither needs
core changes — both are reachable through the already-public **proposer
registry** (`registerProposer()`). Recorded here so they're not lost in phase
prose.

- **Dedicated-model proposer.** A `DeltaProposer` that makes its own (hidden)
  LLM call to produce deltas directly, instead of delegating to the agent via a
  steering message. **The enabler landed on main:** `/refine` now injects a
  one-shot `complete(prompt, opts?)` into `ProposeInput` (built from
  `ctx.modelRegistry` + `ctx.model`, honoring `ctx.signal` and a per-call token
  budget) and records any `modelCall` telemetry a proposer returns in the
  `harness-refinement` audit entry. What remains is the proposer *logic*
  (prompt → JSON deltas → parse → validate → sanitize → telemetry), which is a
  companion-package decision: the tradeoff it introduces (non-visible model
  spend) is resolved by making the spend **audited** (model/tokens/latency in
  the branchable audit entry) rather than shipping it invisible in-core.
- **Fuzzy `corrections` proposer.** A rule/heuristic proposer that demotes
  importance from outcome signals (items the agent corrected or contradicted).
  Phase 5 made the autonomous outcome loop **promotion-only** because
  correction-side signals are high-false-positive; demotion-from-outcomes is
  the natural future extension, and it belongs in the proposer registry
  (auditable, selectable, reviewable) rather than as a silent `turn_end`
  mutation. The **merge/dedupe half** of this extension shipped as Phase 8
  (threshold + key-field merge); what remains open is the correction-side
  signal itself.

These are open backlog, not commitments. The broader composition space
(auto-push to pi-mem on a cadence, bi-directional pi-mem sync) is similarly
open-ended exploration, not a near-term plan.

A third, narrower future extension opened up by Phase 7:

- **Relevance-aware injection.** Phase 7 ships importance + budget selection;
  the natural next step is to fold in *relevance to the current user turn* —
  blending the importance score with a keyword-overlap score against the latest
  user message (reusing the `tokenize` / `tokenOverlap` helpers already in
  `proposer.ts`). `selectForInjection` is pure and takes the candidate set, so a
  relevance scorer can be layered in without touching `inject.ts`; the tradeoff
  to resolve is whether to apply it always or only as a tiebreaker within the
  budget (so a high-importance note is never bumped out by a keyword match).

A fourth, opened by Phase 15 (cross-model items) and since shipped (the
second PR on #51; see `crossModel.modelGroups` in the CONFIG reference):

- **Model groups.** `crossModel.modelGroups: { "glm": ["zai/glm-5.3",
  "zai/glm-5.3-flash", "zai/glm-5.4"] }` makes a `model` item inject for its
  whole group instead of one exact id. No data migration was needed.
  `/harness adopt` and the dedupe pool work per group, so a group owns its
  items jointly and holds each lesson once. Decisions:
  [PLAN-cross-model.md §11](PLAN-cross-model.md#11-pr-2-model-groups-option-b).

## Out of scope (compose instead)

Durable storage engines (pi-mem), offline deep refinement (pi-reflect),
live sub-agent orchestration (pi-boss / pi-room).

