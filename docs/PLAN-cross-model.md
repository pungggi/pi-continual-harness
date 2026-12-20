# Plan — cross-model harness items (issue #51)

Plan for [#51](https://github.com/pungggi/pi-continual-harness/issues/51).
**Locked by the owner on 2026-12-20; implemented, PR pending.** Format
follows [PLAN-dedupe-merge.md](PLAN-dedupe-merge.md). Target release: 0.26.0
(minor).

## 0. Locked decisions

1. **Default audience for new creates: `model`** (`crossModel.defaultAudience`),
   with the three mitigations: the `/refine` rule, the status hint and
   `/harness share`.
2. **Foreign items: allowed and audited.** Any model can update, deactivate
   and delete items of any owner; the entry records actor and owner; `/tree`
   and `crossModel.enabled: false` are the undo. No mandatory owner echo. The
   two-model error exists only while `crossModel.enabled` is false.
3. **Prompt budget:** the pinned `harness_mutate` ceiling rises to about 730
   tokens for the `audience` field. Every other text stays as lean as 0.25.1.
4. **Scope:** `/harness share` ships in this PR; model groups go to PR 2.

## 1. Decision: Option C, a per-item audience

- **`shared`** injects under every model and is maintainable from every model:
  one correction, one item.
- **`model`** (default) injects only for its `ownerModel`, as today. New: it is
  maintainable from every model.
- **Why C**: A (one harness) cannot keep a quirk local; B (groups) still
  needs one copy per group. `ownerModel` stays the exact creator, so this is
  one added field.

## 2. Data model

- **Item**: `HarnessItem.audience?: "shared" | "model"`. Absent means `model`,
  so old snapshots and durable files behave as before.
- **Delta and durable file**: `create.audience?`, `update.audience?`, and an
  `audience: shared` sub-line written only when shared. On import the file
  switches the audience only through an explicit line: `audience: shared`
  shares, `audience: model` un-shares, and an item without the line keeps its
  live audience. An older durable file or a pi-reflect rewrite therefore
  never un-shares anything (review fix M1). A new item imported without the
  line is model-bound, with the field stamped explicitly.
- **New pure `src/audience.ts`**: `isVisibleTo(item, key, opts?)`, plus
  `audienceOf` and `duplicateKey`. The one predicate for injection,
  `harness_list`, lessons, outcome and status. Held at 100 % coverage.

## 3. Migration: one audited entry

- **What**: `migrateAudience(persist)` runs in `onSessionStart` after
  `reconstruct`. It stamps `audience: "model"` on items that lack it and
  persists ONE `harness-state` entry. No `updatedAt` bump, no provenance flip,
  and no entry when there is nothing to stamp. `/tree` to the entry before it
  restores a state that behaves identically.
- **Why `model`**: a blanket `shared` migration would push stale notes and
  per-model copies into every prompt. `/harness share` is the reviewable path.

## 4. Injection and audit

- **Visible** = active AND (`shared` OR owner equals the resolved binding key).
  The selection policy is unchanged, and shared items also render under an
  unknown key. Dedupe pools `shared` items across owners: otherwise adopt
  copies marked shared duplicate in every block.
- **Audit**: `PersistFn` gains an optional third argument. `applyDeltas` passes
  `{ actor, ops: [{ op, id, owner, audience }] }`, stored as `mutation` on the
  entry. Before, the actor was recorded nowhere. The field is additive.

## 5. Tools and commands

| Surface | Change |
|---|---|
| `harness_mutate` | `audience` on create and update. Any model can update, deactivate or delete any item; the result names the owner. |
| `harness_list` | Default is the active model's view (shared + own). `model: "*"` lists all. Rows show `shared`; a trailing line tallies per owner. |
| `/harness status` | `audience N shared / M model`, per-owner tally, `visible to [key]: V`. |
| `/harness list` | `shared` chip, `--audience <shared\|model>` filter, owner tally. |
| `/harness share` (new) | Steers the agent: `generalizes` → `shared`, `stays` → keep, superseded copies → delete. `--all` applies directly in ONE entry. |
| `/refine` prompt | One audience rule for creates. |

## 6. Error wording

- **Decided**: no mandatory owner echo. By default there is no ownership
  rejection at all.
- **`crossModel.enabled: false`** brings the 0.25 check back unchanged:
  `update: item <id> is owned by <owner>, not the active model <actor>`. The
  acceptance test pins it there.

## 7. Config and the default for new creates

```json
"crossModel": { "enabled": true, "defaultAudience": "model" }
```

- **`enabled`** (default `true`): `false` restores 0.25 isolation fully.
- **`defaultAudience`** (default `model`): audience of a create that omits the
  field.
- **Recommendation: `model`.** Nothing crosses models until the writing model
  or the owner declares it `shared`, and an agent-authored item keeps its
  `(unverified)` marker wherever it is injected. This
  matches the package rule that a larger blast radius is opt-in.
- **Trade-off**: a lesson stays local when the agent forgets `shared` (the
  `/refine` rule and a status hint limit that). A `shared` default fixes split
  knowledge for free, but leaks quirks: one wrong note reaches every model.
- **Prompt cost (owner decision)**: `harness_mutate` is at 637 of 670 pinned
  tokens. `audience` adds 58 to 75 (measured), so the ceiling must rise to
  about 730.

## 8. Model groups: second PR

`crossModel.modelGroups: { "glm": ["zai/glm-5.3", "zai/glm-5.3-flash", "zai/glm-5.4"] }`
makes a `model` item inject for its whole group. No data migration is needed.
Deferred: it also changes `/harness adopt` and the dedupe key.

## 9. Test plan

Four new test files, all on temp config and durable paths. The plan named a
single `test/cross-model.test.ts`; the suite was split by concern.

- **`test/audience.test.ts`**: the pure predicates (`audienceOf`,
  `isVisibleTo`, `duplicateKey`).
- **`test/cross-model-store.test.ts`**: stamping, the ownership gate, the
  mutation audit, the one-time migration at session start, the
  `harness_mutate` boundary and the durable round trip of the `audience:`
  sub-line.
- **`test/cross-model-inject.test.ts`**: the inject acceptance test below.
- **`test/cross-model-tools.test.ts`**: `harness_list`, `/harness status`,
  `/harness list`, `/harness share` and the `/refine` and corpus
  pass-throughs.

Acceptance list:

- **Maintain**: from `zai/glm-5.4`, update, deactivate and delete an item of
  `zai/glm-5.3`: owner unchanged, rollback atomic, `mutation` holds actor and
  owner.
- **Error path**: `enabled: false` rejects both with the two-model message.
- **Inject**: one shared item renders under `zai/glm-5.3`,
  `zai/glm-5.3-flash`, `zai/glm-5.4` and
  `cheapestinference/deepseek-v4.1-flash`.
- **List and status**: audience per item, per-owner tally, `model: "*"`.
- **Migration**: an old snapshot (mixed owners, orphan, project scope, support,
  provenance, check) keeps every field, gets one entry, and reconstructs
  identically from the entries before it.
- **Rewritten on purpose**: the existing tests that pin strict isolation.

## 10. Rollout

1. PR, CI, independent review, merge, tag `v0.26.0` (owner).
2. First start: one migration entry, no behavior change. Then
   `/harness share` and `/harness status`.
3. Undo: `/tree` for one batch, `enabled: false` for the feature.

Docs: README "Model binding" (heading kept), MANUAL, CONFIG.md, ROADMAP Phase
15, CHANGELOG `[Unreleased]`, `harness.schema.json`.
