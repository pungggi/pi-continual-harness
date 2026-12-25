// session_start lifecycle — everything pi's startup event needs from the
// harness, in ONE dynamically-imported module (see entry.ts for why: the entry
// must stay thin because pi awaits every extension factory synchronously
// before startup continues — issue #36). This module's static graph
// (store, config, and the per-feature resets) is paid once, at session_start,
// off the startup critical path.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resetAutoRefine } from "./auto-refine.js";
import { resetTrialDecay } from "./decay.js";
import { resetReminder } from "./remind.js";
import { resetOutcome } from "./outcome.js";
import { resetDurableSync, syncDurableOnStart } from "./durable.js";
import { resetInjectionStats } from "./inject.js";
import { resetHints } from "./hints.js";
import {
  getState,
  makePersist,
  migrateAudience,
  reconstruct,
  setActiveModelKey,
  setSessionProject,
} from "./store.js";
import { loadTombstones } from "./tombstones.js";
import { startProfiles } from "./profile-runtime.js";
import {
  CONFIG_PATH,
  DEFAULT_CROSS_MODEL,
  configMalformed,
  loadConfig,
  projectSlug,
} from "./config.js";

/** The full session_start handler (rebuild state from the current branch). */
export async function onSessionStart(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  // Rebuild in-memory state from the current branch on every session start /
  // reload / resume / fork. This is what makes refinements branch-local and
  // rollback-able via /tree.
  //
  // A new/resumed/forked session starts from a fresh cadence baseline: reset
  // the turn_end counters so a fork does not inherit the parent's window.
  resetAutoRefine();
  resetTrialDecay();
  resetReminder();
  resetOutcome();
  resetDurableSync();
  // Session-scoped telemetry for /harness status: fresh session → fresh
  // injection stats and hint rotation.
  resetInjectionStats();
  resetHints();
  // Drop any stale active-model key from the previous session: the next
  // before_agent_start re-caches it before any tool can run.
  setActiveModelKey(undefined);
  // Cache the session's project slug BEFORE any tool delta can arrive: it is
  // the server-side stamp for scope:"project" (harness_mutate has no ctx).
  setSessionProject(projectSlug(ctx.cwd));
  // Surface a malformed harness.json ONCE per session start: loadConfig
  // falls back to defaults for it, so without this warning every configured
  // setting would silently stop applying (review finding #6).
  const config = await loadConfig();
  if (configMalformed()) {
    ctx.ui.notify(
      `Continual Harness: ${CONFIG_PATH} is not valid JSON — every setting is on its DEFAULT until the file parses.`,
      "warning",
    );
  }
  // Model groups (issue #51, part 2): two declared groups that share a model
  // are ONE group (config.normalizeModelGroups). That is by design, but it
  // is rarely what a typo meant, and it widens injection from the next
  // request on. Said once per session, like a malformed file: nothing is
  // dropped, the owner is told. /harness status lists the merged group too.
  const groups = config.crossModel?.modelGroups;
  if (groups) {
    for (const [id, group] of groups.groups) {
      if (group.merged.length === 0) continue;
      const others = group.merged.map((m) => `"${m}"`).join(", ");
      ctx.ui.notify(
        `Continual Harness: model group "${id}" also covers ${others} (a model is listed in more than one group): ${group.members.join(", ")} share one harness. Check crossModel.modelGroups in harness.json if that is not intended.`,
        "warning",
      );
    }
  }
  reconstruct(ctx.sessionManager.getBranch() as Iterable<unknown>);
  const n = getState().items.length;
  if (n > 0) {
    ctx.ui.notify(`Continual Harness: ${n} item(s) restored`, "info");
  }
  // Audience migration (issue #51): pre-0.26 snapshots carry no `audience`
  // field, which already reads as "model" — stamping it makes the field
  // explicit with NO behavior change, in ONE audited entry (see
  // migrateAudience). Runs after the "restored" line so the two stay
  // distinguishable, and before the durable sync so the entry sits directly
  // after the branch-restored state on /tree. Quiet when there was nothing to
  // stamp, and skipped entirely with `crossModel.enabled: false` (the
  // pre-0.26 isolation leaves old snapshots exactly as they were).
  if ((config.crossModel ?? DEFAULT_CROSS_MODEL).enabled) {
    try {
      const migrated = migrateAudience(makePersist(pi));
      if (migrated > 0) {
        ctx.ui.notify(
          `Continual Harness: ${migrated} item(s) migrated: audience stamped "model" (no behavior change).`,
          "info",
        );
      }
    } catch (err) {
      // Soft-fail like the durable sync below: an unpersistable stamp changes
      // no behavior (the items read as model-bound with or without the
      // field), so it must not keep the session from starting. The branch
      // still lacks the entry, so the next session start retries it.
      ctx.ui.notify(
        `Continual Harness: audience migration could not be persisted: ${(err as Error).message}. ` +
          "Items behave as before; it is retried on the next session start.",
        "warning",
      );
    }
  }
  // Recreate detection (0.24.0): load the tombstone sidecar AFTER state
  // reconstruction and BEFORE any turn can create items — every create is
  // matched against it (see tombstones.ts). Soft-fail: a missing or corrupt
  // sidecar starts the session with an empty tombstone list, which only ever
  // misses a recreate count.
  await loadTombstones();
  // Opt-in durable sync (issue #7): layered auto-import on top of the
  // branch-restored state, so refinements made in OTHER sessions reach this
  // one. No-op (and quiet) when autoImport is off or nothing changed.
  // Soft-fail like the equivalent turn_end path (durable.ts): a throw here
  // (unexpected merge error, unreadable-but-present layer file) must not
  // escape the session_start handler — the session still starts with the
  // branch-restored state.
  try {
    await syncDurableOnStart(pi, ctx);
  } catch (err) {
    ctx.ui.notify(
      `Continual Harness: durable auto-import failed: ${(err as Error).message}`,
      "warning",
    );
  }
  // Model profiles (docs/PLAN-model-profiles.md): load the sidecar, restore
  // exactly what the last profile took away (the `harness-profile` entry),
  // then apply the profile of ctx.model — before any turn, so the first run
  // already sees the profiled harness. A model without a profile loses
  // model_profile, which is active only under a matching profile (plan
  // section 12). Quiet when there is no profile, nothing is recorded and the
  // tool is not active. Soft-fail like the sync above.
  try {
    await startProfiles(pi, ctx);
  } catch (err) {
    ctx.ui.notify(
      `Continual Harness: model profiles were not applied: ${(err as Error).message}`,
      "warning",
    );
  }
}
