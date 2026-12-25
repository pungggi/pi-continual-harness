# Plan — model profiles

Status: **in progress, 2026-12-24** (branch `work/model-profiles`). Format
follows [PLAN-cross-model.md](PLAN-cross-model.md). Sections 0 to 7 are
decided and researched. Section 11 lists what is not built yet.

## 0. Locked decisions (owner, through the manager, 2026-12-24)

1. **Profiles live in this package.** Scope: system prompt, tools, skills,
   MCP. Everything is configurable through one model-facing tool.
2. **MCP `disable` hides tools.** `mcp.disable: ["x"]` removes every tool
   named `mcp__x__*` from the active tools. `mcp.enable` cannot add a server.
3. **No MCP config inside a profile.** A model could register an arbitrary
   stdio command that runs at the next session start.
4. **Storage is one global sidecar.** `~/.pi/agent/harness-state.profiles.json`:
   loaded at every `session_start`, written atomically on every put and
   delete. Scope is the machine, not the project. Profiles are not
   `/tree`-rollback-able.
5. **No `tools.hidden` field.** Pi discards it (section 7).
6. **`model_profile` stays active under every profile.** It is the only write
   surface, so an allow list without it would lock the model out.
   Superseded 2026-12-25 by section 12.1: two rules, and a human write form.

## 1. Goal

One model gets a different harness than another: a cheaper model fewer tools,
one family a skill hidden, a router model extra prompt text. Today that needs
a config edit and a restart. A profile is written by the model through a tool
call and applies at the next run or model switch.

## 2. Data model

A profile is keyed by an exact `provider/modelId` or by a glob (`strata/*`).
Every field is optional.

| Field | Shape | Cap |
|---|---|---|
| `appendSystem` | text | 2000 characters |
| `contextFiles` | globs on file names to leave out | 20 × 200 |
| `skills` | `{ show, hide }`, globs on skill names | 20 × 200 each |
| `tools` | `{ allow, deny }`, globs on tool names | 20 × 200 each |
| `mcp` | `{ enable, disable }`, server names | 20 × 200 each |
| `blocks` | `{ sections, messages }`, section tag names and `customType` globs | 20 × 200 each |
| `thinkingLevel` | `off` … `max` (7 values) | |

- **Stored with the fields:** `key`, `source` (`"tool"`, stamped server-side),
  `createdAt`, `updatedAt`.
- **An empty profile `{}` counts.** An exact key shadows a glob, so `{}` is
  how one model opts out of a family profile.
- **`put` replaces.** It never merges. `delete` removes exactly that key.
- **Glob rule:** the rule Pi uses for `--tools`. `*` matches any characters,
  anchored (`mcp.md`, "tool name pattern").

## 3. Key rule

Exact keys beat globs. Of two globs the more specific one wins: more literal
characters, then the longer pattern, then lexical order. The result never
depends on file order (`outranks`, `resolveProfile` in `src/profiles.ts`).

## 4. Storage

- **File:** `{ "version": 1, "profiles": [...] }`, listing order, fixed field
  order. An unchanged store rewrites a byte-identical file.
- **Atomic write:** temp file with `wx`, then rename (the `tombstones.ts`
  discipline).
- **Missing file:** no profiles, no warning. **Unparsable or wrong shape:** no
  profiles plus ONE warning line. Invalid entries are dropped and counted in
  that line. Nothing crashes a session.
- **Loaded once per session.** A profile written in another session shows up
  after the next session start.

## 5. Tool: `model_profile`

- **Actions:** `list`, `get`, `put` (`key` + `profile`), `delete` (`key`).
- **Strict boundary:** unknown fields, a missing key and bad enums are
  rejected with the field named (`validateProfileParams`).
- **Result:** names every entry that had no effect and why.
- **Command:** `/harness profiles`, read-only.

## 6. Application points

| Point | What runs |
|---|---|
| `session_start` (lifecycle.ts) | load sidecar, read the last `harness-profile` session entry, apply for `ctx.model` |
| `model_select` (entry.ts) | apply for `event.model`, or restore |
| `before_agent_start` (the existing handler in inject.ts) | prompt half, plus the tool re-filter. No second handler |
| `model_profile` put or delete | takes effect at the next run (`blocks`: at the next request, also inside a running run) |

- **Tools:** candidates = active tools plus the ones the profile removed. The
  plan keeps `model_profile`, then applies `allow`, `deny`, `mcp.disable`.
  Applied through `pi.setActiveTools`; inside `before_agent_start` through
  `systemPromptOptions.selectedTools` (documented as equivalent).
- **Prompt:** only `appendSystemPrompt`, `contextFiles`, `skills` change. The
  profile text sits inside an origin tag, so model text is told from owner
  text.
- **Thinking level:** set when a profile names one. The earlier level is
  restored when a model without one takes over.
- **Restore:** a model without a profile gets back every tool the profile
  removed and the earlier thinking level.

**Why a session entry and not a frozen baseline.** Pi replays a session's tool
loadout from its transcript on resume. A list captured at `session_start`
would already lack the tools a profile removed before a restart, and they
would never come back. So the extension records what the active profile took
away (`harness-profile` entry) and restores exactly that. This refines the
brief's "capture the baseline at session_start".

## 7. Limits in Pi (evidence)

1. **A profile cannot stop a baseline MCP server.**
   - `unregisterMcpServer`: "Remove an MCP server this extension registered"
     (`dist/core/extensions/types.d.ts`).
   - `getMcpServers()` lists extension-registered servers only, never
     `mcp.json` (`dist/core/mcp-servers.js`, `McpServerRegistry`).
   - `unregister(name, extensionPath)`: returns when the owner differs
     (1.6.0 and 1.11.0). Runtime probe with the real class, both versions.
   - So: `disable` hides the tools of the server for the model; the server
     process keeps running, and tools that tool search or codemode expose stay
     reachable. A hard switch is `enabled: false` in `mcp.json`.
2. **`tools.hidden` has no effect.** `agent-session.js`
   `_preparePromptAndToolLoadout` sets `options.hiddenTools` from Pi's own list
   AFTER the handlers (1.6.0 L1397, 1.11.0 L1463).
3. **`event.systemPromptOptions` is a fresh copy per run.** The runner calls
   `normalizeBuildSystemPromptOptions` (`extensions/runner.js`), so per-run
   edits never accumulate.
4. **Resume replays the tool loadout** (`agent-session.js`, "Removed tools
   stay inactive": 1.6.0 L1471, 1.11.0 L1539). See section 6.

## 8. Risks

- **Model-authored prompt text.** `appendSystem` reaches the system prompt of
  every later session. The origin tag marks it; `/harness profiles` lists it.
- **Token cost.** The third tool costs about 549 declared tokens on every
  request, for every user (section 10).
- **Late tools.** A tool that registers mid-run is filtered at the next run.
- **Codemode and deferred tools** stay callable under `allow` and `deny`.
- **Hand-edited file.** A wrong type drops that entry, with a warning.

## 9. Test plan

- **`test/model-profiles.test.ts`** (pure): key matching and precedence;
  validation and rejection messages; file round trip, unparsable and
  partial; `planTools` incl. the self-protection and `mcp__x__*`;
  prompt patch; schema equals the TypeBox build; token ceiling.
- **`test/model-profiles-runtime.test.ts`**: baseline and application on
  `session_start`; tool and MCP application and restoration on model switch;
  resume after a restart; thinking level; the prompt patch changes only the
  allowed sections; no profile is byte-identical; put, get, delete round trip
  on a temp sidecar; enable on a baseline server is a no-op with a note;
  `/harness profiles`; `model_select` registered once.
- **Oracle:** Pi's real `buildSystemPromptSections` and
  `diffSystemPromptSections`, deep-imported in the test only (they are not
  package exports). Allowed patch keys: `addendum`, `project_context`,
  `skills`, `tools`, `rules`.

## 10. Token cost

Measured with `scripts/measure-tool-schema.mjs` (chars / 3.5, codemode line
included). The brief quotes 781 and 169 for the two tools. This script printed
739 and 146 at 11dfb4e in this run.

| Tool | main (11dfb4e) | with this plan | Ceiling |
|---|---|---|---|
| `harness_mutate` | 739 | 739 | unchanged |
| `harness_list` | 146 | 146 | unchanged |
| `model_profile` | 0 | 549 | **560** |
| Total | 885 | 1434 | |

With `blocks` (section 12): `model_profile` 636, ceiling **650**.

- **Where it goes:** description 66, field descriptions 126, JSON structure 342.
- **The declared caps cost 60 tokens** (541 with both caps, 481 with bare
  lists, measured). They stay, as in `harness_mutate`: a declared cap is a
  constraint codemode shows and the boundary enforces.
- **A flat shape was not measured.** `toolsAllow`, `skillsHide` and similar
  names would cost less than the nested groups. That changes the data model of
  the brief, so it needs a decision first.
- **The existing pins use another basis** (README: measured 712 and 124). Put
  the 560 next to them only after reading how `test/schemas.test.ts` counts.

## 11. Status and next steps

Done and committed:

- `src/schemas.ts`: `modelProfileTool`, caps, `THINKING_LEVEL_VALUES`.
- `src/profiles.ts`: the pure half (key rule, validator, planners, file
  format).
- `scripts/measure-tool-schema.mjs`: measures the third tool.
- `src/profile-runtime.ts`: sidecar I/O, session entry, apply and restore.
- Wiring: `entry.ts` (`registerTool`, `model_select`), `lifecycle.ts`,
  `inject.ts`, `harness.ts` (`profiles` subcommand), `command-meta.ts`.
- Both test files of section 9, and the edits to `test/entry.test.ts` and
  `test/integration.test.ts`.
- README section "Model profiles" and the CHANGELOG `[Unreleased]` entry.

Test round (2026-12-24): `npm run check` is green with **1099 tests** in 40
files (main 11dfb4e: 984). Statement coverage is 97.87 % in one run and
97.75 % in a second (floor 95). The two runs differ in `config.ts` and
`tombstones.ts`, files this branch does not touch.

Two source fixes came out of that round (commit ab00a73):

- `registerTools` did not register `model_profile`: the tool was defined but
  not callable. `src/tools.ts` registers it now.
- `/harness profiles` did not await its handler, so the command returned
  before the report was shown. `src/harness.ts` awaits it now.

Open:

1. The pull request (branch `work/model-profiles` to `main`).
2. The owner's decision on the flat shape (section 10). Measured on
   2026-12-24 with a scratch script and the method of section 10: 545 tokens
   with one description per list, 591 with the group text repeated, against
   549 for the nested shape.

## 12. `blocks`: prompt blocks a profile leaves out

Status: **built: application, runtime tests (12), the two profile-tool rules,
the human write form** (branch `work/profile-blocks-4`, 2026-12-25).

- **`blocks.sections`**: tag names of system prompt sections to hide
  (`project_context`, `addendum`, `docs`, a custom section).
- **`blocks.messages`**: globs on `customType` of custom messages to hide
  (`context-engine-bootstrap`).
- **Rules**: both lists follow the rule of every list (20 entries, 200
  characters). An empty list is dropped.
- **Helpers** (`src/profiles.ts`): `stripSectionBlocks(text, names)` and
  `withoutMessages(messages, patterns)`.
- **Rule for `blocks.sections` (hotfix after 0.29.0, 2026-12-25)**: sections
  are blocked at the structured options and cleaned again in the hook.
  `patchPromptOptions` (`before_agent_start`) sets every blocked name in
  `systemPromptOptions.sections` to one space: a truthy custom section
  replaces the core section of that name (`buildSystemPromptSections`). A
  blocked `addendum` is the append text: it keeps only the profile's own rules
  (`appendSystem`) and drops APPEND_SYSTEM.md. `context_with_system` still
  cuts the names from the request: it cleans what earlier turns recorded.
- **Cause of the 0.29.0 defect**: 0.29.0 cut the sections in the hook only.
  After the context hooks, pi diffs the sections of the transcript against the
  ones the options build and sends each difference as an update system message
  (`dist/core/agent-session.js`, `prepareNextTurnWithContext` →
  `_preparePromptAndToolLoadout`). Every section the hook had cut came back
  into the same request. Measured live (Qwen, first request): 8,225 tokens
  with `blocks`, 8,345 without.
- **Cost**: `model_profile` 636 tokens (549 at a6efb06), total 1521. Ceiling
  raised from 560 to **650**.

**Facts in Pi 1.11.0** (verified 2026-12-25):

- **Sections**: `preamble` (untagged), `tools`, `rules`, `docs`, `addendum`,
  `project_context`, `skills`, `model`, `cwd`, then the custom ones. Each is
  wrapped in a tag of its name (`dist/core/system-prompt.js`, L73).
- **A returned `systemPrompt` forces the prompt** (`extensions/runner.js`,
  L1164). Structured edits of a LATER handler no longer reach the model.
- **Order is per extension, then per registration.** `pi.on` appends to the
  list of its own extension (`extensions/loader.js`, L226). The runner walks
  the extensions in load order (`runner.js`, L88 and L1145). A handler
  registered at `session_start` runs after the earlier handlers of the SAME
  extension, and before every handler of an extension loaded later.
- **`context`**: a handler may return a changed list (`runner.js`, L1027). A
  custom message carries `customType`.

**pi-context-engine** (package 13, the harness is 8): its `before_agent_start`
(`extension.js`, L886) adds the section
`context_search_guidelines` (`guidance.js`, L25 and L44) and a message with
`customType` `context-engine-bootstrap` (`bootstrap-reinject.js`, L15). Its
`context` handler (`extension.js`, L938; `bootstrap-reinject.js`, L81) adds
that message again.

**Consequence.** A harness handler registered at `session_start` runs BEFORE
the context-engine handlers. Its forced prompt then drops every structured
addition of that extension, named in the profile or not. A harness `context`
handler runs before the re-injection.

**Proposal (needs a decision).** Apply both halves in `context_with_system`,
the hook the harness already owns. It runs after every `context` handler.
pi-context-engine registers none. Check first: the shape of the leading
system message there (`content` or `sections`).

**Decision and build (2026-12-25).** Both halves are applied in
`context_with_system` (`src/inject.ts`, `handleContextWithSystem`; helper
`withoutSections` in `src/profiles.ts`).

- **Event shape in Pi 1.11.0 and 1.6.0**: `event.messages` is the full
  transcript. The leading system message carries the prompt structured:
  `content` is empty and `sections` maps each name to `<name>…</name>`
  (`system-prompt.js`, L133). A later system message patches sections by name.
- **Sections**: a blocked name is a key dropped from every system message, so a
  later patch cannot add it back. Flat text is cut with `stripSectionBlocks`.
  `preamble` has no tag and is never a block.
- **Cost**: one cache miss when a block starts or stops applying (the prompt
  prefix changes once). A steady block costs nothing.
- **Limit**: a forced `systemPrompt` (another extension) replaces the prompt
  after this hook. Sections are then not cut.

Runtime tests: test/profile-blocks.test.ts. README: "Model profiles".

### 12.1 `model_profile` under a profile: two rules (2026-12-25, built)

Decision 6 of section 0 is superseded. The tool's declaration costs 636
tokens on every request of every user (section 10).

- **Rule 1**: `model_profile` is active only under a matching profile.
  `planTools(undefined)` leaves it out.
- **Rule 2**: the `tools.allow` and `tools.deny` of a profile may remove
  `model_profile`. Both lists treat it like any other tool. `mcp.disable`
  cannot remove it: it names servers.
- **The human surfaces stay.** The sidecar file is untouched by any profile.
  `/harness profiles` lists. `/harness profiles put <key> <json>` and
  `/harness profiles delete <key>` write. Both go through
  `executeModelProfile`: same validator, same write, source `tool`, so
  older harness versions keep reading the profiles.

Limits:

- **The tool is present only with a matching profile.** A model without one
  cannot write its first profile. The owner writes it with the command.
- **A profile can hide the tool.** An `allow` list without it, or a `deny`
  list with it, removes the tool. The model then depends on the owner.
- **The human surfaces stay**: the sidecar file and `/harness profiles`.
- **Every session without a matching profile gets one `setActiveTools` call
  and one `harness-profile` entry** (`removedTools: ["model_profile"]`).
  A resumed session reads the entry and stays quiet. So does a run while
  nothing changed.

Cache cost: a tool that leaves or returns changes the tools block of the
prompt, so the cache is written again from that block on. That is once per
transition and nothing in steady state.

Not verified: the counts of calls and entries were checked with a fake pi in
the unit tests, not in a live pi session.
