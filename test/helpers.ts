// Shared test fake for the ExtensionAPI. Extracted from integration.test.ts so
// the layers/env-override tests can reuse it.
//
// handlers is Map<event, Handler[]>: EVERY registered handler runs (matching
// production pi, where all turn_end subscribers fire) — use fire() to invoke.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfigCache } from "../src/config.js";

/**
 * Prime the config cache with a NON-EXISTENT temp path, so no handler or
 * tool called from this test file ever reads the developer's real
 * ~/.pi/agent/harness.json (whose `autoImport` / `crossModel` settings would
 * otherwise leak into the test). Call it from a `beforeEach` / reset helper.
 * A missing file resolves to the shipped defaults.
 */
export async function primeDefaultConfig(): Promise<void> {
  resetConfigCache();
  await loadConfig(
    join(
      tmpdir(),
      `pi-ch-test-no-config-${process.pid}-${Math.random().toString(36).slice(2)}.json`,
    ),
  );
}

export type Handler = (event?: unknown, ctx?: unknown) => unknown | Promise<unknown>;

export interface FakeCtx {
  ui: {
    notify: (msg: string, level: string) => void;
    setStatus: (key: string, text: string | undefined) => void;
    select: (title: string, options: string[]) => Promise<string | undefined>;
    confirm: (title: string, message: string) => Promise<boolean>;
  };
  sessionManager: {
    getBranch: () => unknown[];
  };
  cwd: string;
  model: { provider: string; id: string };
}

export function makeFakePi(branch: unknown[], cwd = "/tmp") {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Record<string, unknown>>();
  const commands = new Map<
    string,
    { description?: string; getArgumentCompletions?: (prefix: string) => unknown; handler: Handler }
  >();
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  const sentMessages: string[] = [];
  /** Parallel to sentMessages: the options arg of each sendUserMessage call. */
  const sendOptions: unknown[] = [];
  const notifications: Array<{ msg: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  // Scripted prompt answers (shift-ed in order). Defaults are the SAFE ones:
  // an unanswered select cancels (undefined) and an unanswered confirm
  // declines (false) — matching the wizard's degrade-to-no-write semantics.
  const selects: Array<string | undefined> = [];
  const confirms: boolean[] = [];

  const pi = {
    on: (ev: string, h: Handler) => {
      const arr = handlers.get(ev) ?? [];
      arr.push(h);
      handlers.set(ev, arr);
    },
    registerTool: (def: Record<string, unknown>) => {
      tools.set(def.name as string, def);
    },
    registerCommand: (
      name: string,
      opts: {
        description?: string;
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: Handler;
      },
    ) => {
      commands.set(name, opts);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
    sendUserMessage: (msg: string, opts?: unknown) => {
      sentMessages.push(msg);
      sendOptions.push(opts);
    },
  };

  const ctx = (): FakeCtx => ({
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      setStatus: (key, text) => statuses.push({ key, text }),
      select: async () => selects.shift(),
      confirm: async () => (confirms.length > 0 ? confirms.shift()! : false),
    },
    sessionManager: { getBranch: () => branch },
    cwd,
    model: { provider: "test", id: "main" },
  });

  /** Invoke every handler registered for an event, in registration order. */
  const fire = async (ev: string, event?: unknown, ctxArg?: unknown): Promise<unknown[]> =>
    Promise.all((handlers.get(ev) ?? []).map((h) => h(event, ctxArg)));

  return {
    pi: pi as unknown as ExtensionAPI,
    handlers,
    tools,
    commands,
    entries,
    sentMessages,
    sendOptions,
    notifications,
    statuses,
    selects,
    confirms,
    ctx,
    fire,
  };
}
