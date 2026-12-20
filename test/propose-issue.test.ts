// /harness propose-issue (0.25.0) — the command: id guards, distinct empty
// states, the steering message (push-mem test style), KNOWN TARGETS from
// harness.json, and completions. The pure half (candidate heuristic,
// ask-first prompt, refine hint) is in test/issues.test.ts.

import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import continualHarness, { GH_ISSUE_CREATE } from "../src/index.js";
import { applyDeltas, reconstruct } from "../src/store.js";
import { loadConfig, resetConfigCache } from "../src/config.js";
import type { Delta } from "../src/types.js";
import { makeFakePi } from "./helpers.js";

/** Register the extension on a fresh fake; `run` invokes /harness. */
function setup(cwd = "/tmp/project") {
  const fake = makeFakePi([], cwd);
  continualHarness(fake.pi);
  const run = (args: string): Promise<unknown> =>
    fake.commands.get("harness")!.handler(args, fake.ctx()) as Promise<unknown>;
  return { ...fake, run };
}

/** Create one item and return its store id. */
function seed(delta: Omit<Extract<Delta, { op: "create" }>, "op">): string {
  const [applied] = applyDeltas([{ op: "create", ...delta } as Delta], () => {});
  if (applied?.op !== "create") throw new Error("fixture: create failed");
  return applied.item.id;
}

const CROSS: Omit<Extract<Delta, { op: "create" }>, "op"> = {
  kind: "memory",
  content: "pi-schedule rejects `2h at 09:00`",
  evidence: "npm test in ../pi-schedule: 3 failed",
  importance: 0.7,
};
const LOCAL: Omit<Extract<Delta, { op: "create" }>, "op"> = {
  kind: "prompt",
  content: "purely-local lesson: run lint first",
  evidence: "biome check src test scripts (src/a.ts, ./test/x.test.ts)",
};

describe("/harness propose-issue handler", () => {
  const CWD = "/tmp/project";

  // Prime the config cache with defaults so the handler never reads the
  // developer's real ~/.pi/agent/harness.json (the integration.test rule).
  beforeEach(reset);

  it("steers from the given id — user-chosen, so the heuristic does not apply", async () => {
    const id = seed(LOCAL);
    const { run, sentMessages, sendOptions, notifications } = setup();
    await run(`propose-issue ${id}`);
    expect(sentMessages).toHaveLength(1);
    expect(sendOptions[0]).toEqual({ deliverAs: "followUp" });
    const msg = sentMessages[0]!;
    expect(msg).toContain("/harness propose-issue");
    expect(msg).toContain(`the user chose [${id}] explicitly`);
    // The item listing is the shared renderer's (issue #51: owner on every line).
    expect(msg).toContain(
      `1. [${id}] (prompt, importance 0.50, global, model (orphan)) purely-local lesson: run lint first`,
    );
    expect(msg).toContain("(1 candidate)");
    expect(msg).toContain(`Current project: ${CWD}.`);
    expect(msg).toContain("none configured"); // no known targets by default
    expect(msg).toContain("END YOUR TURN");
    expect(msg).toContain(GH_ISSUE_CREATE);
    expect(notifications).toEqual([
      {
        msg: `Steering agent to draft a GitHub issue from [${id}] — nothing is filed without your confirmation.`,
        level: "info",
      },
    ]);
  });

  it("matches the id case-tolerantly (hands are not lowercase)", async () => {
    const id = seed(CROSS);
    const { run, sentMessages } = setup();
    await run(`propose-issue ${id.toUpperCase()}`);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain(`[${id}]`);
  });

  it("unknown id → warning, nothing sent", async () => {
    const { run, sentMessages, notifications } = setup();
    await run("propose-issue h_nope");
    expect(sentMessages).toHaveLength(0);
    expect(notifications).toEqual([
      {
        msg: "No harness item with id h_nope (ids via /harness list).",
        level: "warning",
      },
    ]);
  });

  it("inactive id → a DISTINCT warning, nothing sent", async () => {
    const id = seed(CROSS);
    applyDeltas([{ op: "update", id, active: false }], () => {});
    const { run, sentMessages, notifications } = setup();
    await run(`propose-issue ${id}`);
    expect(sentMessages).toHaveLength(0);
    expect(notifications).toHaveLength(1);
    const { msg, level } = notifications[0]!;
    expect(level).toBe("warning");
    expect(msg).toContain(`[${id}] is inactive`);
    expect(msg).not.toMatch(/No harness item with id/); // not the unknown-id copy
    expect(msg).toContain("/harness propose-issue without an id");
  });

  it("no id, empty store → the empty-store message, nothing sent", async () => {
    const { run, sentMessages, notifications } = setup();
    await run("propose-issue");
    expect(sentMessages).toHaveLength(0);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.level).toBe("info");
    expect(notifications[0]!.msg).toMatch(/^No harness items yet\. Run \/refine/);
  });

  it("no id, all items inactive → the all-inactive message", async () => {
    const id = seed(CROSS);
    applyDeltas([{ op: "update", id, active: false }], () => {});
    const { run, sentMessages, notifications } = setup();
    await run("propose-issue");
    expect(sentMessages).toHaveLength(0);
    expect(notifications[0]!.msg).toBe(
      "No active items (1 inactive) — nothing to propose from. Reactivate one (harness_mutate update with active:true) or run /refine.",
    );
  });

  it("no id, only local items → the nothing-looks-cross-package message (not the empty one)", async () => {
    seed(LOCAL);
    seed(LOCAL);
    const { run, sentMessages, notifications } = setup();
    await run("propose-issue");
    expect(sentMessages).toHaveLength(0);
    expect(notifications).toHaveLength(1);
    const { msg, level } = notifications[0]!;
    expect(level).toBe("info");
    expect(msg).toBe(
      `None of the 2 active item(s) reference a path or package outside ${CWD}. To steer from one anyway: /harness propose-issue <id> (ids via /harness list).`,
    );
    expect(msg).not.toMatch(/No harness items yet|No active items/);
  });

  it("no id with candidates → steers with every cross-package item, best first, and names the refs", async () => {
    const low = seed(CROSS);
    const high = seed({
      kind: "memory",
      content: "@scope/pkg drops the last arg",
      evidence: "saw it in its README",
      importance: 0.9,
    });
    const local = seed(LOCAL);
    const { run, sentMessages, sendOptions, notifications } = setup();
    await run("propose-issue");
    expect(sentMessages).toHaveLength(1);
    expect(sendOptions[0]).toEqual({ deliverAs: "followUp" });
    const msg = sentMessages[0]!;
    expect(msg).toContain("(2 candidates)");
    expect(msg).toContain("confirm your pick with the user");
    expect(msg).not.toContain("the user chose");
    // importance-desc: 0.9 before 0.7
    expect(msg.indexOf(`[${high}]`)).toBeLessThan(msg.indexOf(`[${low}]`));
    expect(msg).toContain(CROSS.content);
    expect(msg).toContain("@scope/pkg drops the last arg");
    // the local lesson is not a candidate
    expect(msg).not.toContain(`[${local}]`);
    expect(msg).not.toContain(LOCAL.content);
    expect(notifications).toEqual([
      {
        msg: `Steering agent to draft GitHub issue(s) from 2 cross-package candidate(s): [${high}] (@scope/pkg), [${low}] (../pi-schedule). Nothing is filed without your confirmation.`,
        level: "info",
      },
    ]);
  });

  it("injects KNOWN TARGETS from harness.json issueProposer.repos", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-ch-issue-proposer-"));
    const file = join(dir, "harness.json");
    writeFileSync(
      file,
      JSON.stringify({ issueProposer: { repos: { "pi-schedule": "pungggi/pi-schedule" } } }),
      "utf8",
    );
    resetConfigCache();
    await loadConfig(file);
    const id = seed(CROSS);
    const { run, sentMessages } = setup();
    await run(`propose-issue ${id}`);
    expect(sentMessages[0]).toContain("KNOWN TARGETS (harness.json `issueProposer.repos`)");
    expect(sentMessages[0]).toContain("`pi-schedule` → `pungggi/pi-schedule`");
    expect(sentMessages[0]).not.toContain("none configured");
    resetConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("/harness propose-issue completions", () => {
  beforeEach(reset);

  it("is on the subcommand menu with a help line", async () => {
    const { commands } = setup();
    const items = (await commands.get("harness")!.getArgumentCompletions!("prop")) as Array<{
      value: string;
      description: string;
    }>;
    expect(items.map((i) => i.value)).toEqual(["propose-issue"]);
    expect(items[0]!.description).toMatch(/another package/);
  });

  it("completes the item id positional from the live store (like keep/drop)", async () => {
    seed(CROSS);
    const id = seed(LOCAL);
    const { commands } = setup();
    const complete = async (p: string) => commands.get("harness")!.getArgumentCompletions!(p);
    // A partial id (all but its last two characters) narrows to the one item.
    const rows = (await complete(`propose-issue ${id.slice(0, -2)}`)) as Array<{
      value: string;
      label: string;
      description: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value).toBe(`propose-issue ${id}`);
    expect(rows[0]!.label).toBe(id);
    expect(rows[0]!.description).toContain("prompt · purely-local lesson: run lint first");
    // id already chosen, or a flag: no menu (the command takes no flags)
    expect(await complete(`propose-issue ${id} `)).toBeNull();
    expect(await complete("propose-issue --")).toBeNull();
  });
});

/** Prime the config cache with defaults so no handler reads the developer's
 *  real ~/.pi/agent/harness.json (the integration.test rule). */
async function reset(): Promise<void> {
  reconstruct([]);
  resetConfigCache();
  await loadConfig(join(tmpdir(), `pi-ch-test-no-config-${Date.now()}-${Math.random()}.json`));
}
