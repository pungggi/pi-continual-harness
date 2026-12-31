// /harness serve (0.30.0) — the server half (src/serve.ts) and the command
// glue (handleServe in src/harness.ts): loopback binding, the Host / Origin /
// Content-Type guards, the body cap and shape, the read API, the write actions
// with their safety rules, start / stop / reuse, and the session-shutdown hook.
// The pure half is test/viewer.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect, createServer as netServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import continualHarness from "../src/entry.js";
import { harnessCompletions, runHarnessCommand } from "../src/harness.js";
import { CROSS_MODEL_DISABLED_MESSAGE } from "../src/audience.js";
import { resetConfigCache } from "../src/config.js";
import {
  DEFAULT_DURABLE_PATH,
  PROJECT_DURABLE_DIR,
  getState,
  reconstruct,
  type LayerPaths,
  type PersistFn,
} from "../src/store.js";
import type { HarnessItem, MutationAudit } from "../src/types.js";
import {
  getViewerServer,
  isAllowedHost,
  isJsonContentType,
  isSameOrigin,
  loadDurableLayers,
  performAction,
  startViewerServer,
  stopViewerServer,
  viewerOwnerDeleteMessage,
  VIEWER_BIND_HOST,
  MAX_DRAIN_BYTES,
  type DurableLoad,
  type ViewerServer,
  type ViewerServerOptions,
} from "../src/serve.js";
import {
  VIEWER_CSP,
  VIEWER_CSP_META,
  VIEWER_DELETE_REASON,
  type ViewerItem,
} from "../src/viewer.js";
import { makeFakePi, primeDefaultConfig } from "./helpers.js";

// ---- fixtures ---------------------------------------------------------------------

const T0 = Date.UTC(2020, 0, 2, 3, 4, 5); // far in the past: updatedAt always moves

/** A live store item as a snapshot entry carries it. */
function live(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "h_live_1",
    kind: "memory",
    content: "LIVE CONTENT",
    evidence: "LIVE EVIDENCE",
    importance: 0.5,
    active: true,
    ownerModel: "test/main",
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

/** Replace the live store with exactly these items (ids included). */
function seed(items: Record<string, unknown>[]): void {
  reconstruct([
    { type: "custom", customType: "harness-state", data: { state: { items }, version: 1 } },
  ]);
}

const item = (id: string): HarnessItem | undefined => getState().items.find((i) => i.id === id);

interface Persisted {
  version: number;
  audit: MutationAudit | undefined;
}

/** A persist callback that records every call instead of writing a branch. */
function recordingPersist(fail?: Error): { persist: PersistFn; calls: Persisted[] } {
  const calls: Persisted[] = [];
  const persist: PersistFn = (_snapshot, version, audit) => {
    if (fail) throw fail;
    calls.push({ version, audit });
  };
  return { persist, calls };
}

/** Start a server with the recording persist and collecting callbacks. */
async function start(
  opts: Partial<ViewerServerOptions> = {},
  fail?: Error,
): Promise<{
  server: ViewerServer;
  url: string;
  port: number;
  calls: Persisted[];
  errors: string[];
  opened: string[];
}> {
  const { persist, calls } = recordingPersist(fail);
  const errors: string[] = [];
  const opened: string[] = [];
  const server = await startViewerServer({
    port: await freePort(),
    persist,
    slug: "app",
    crossModelEnabled: true,
    onError: (message) => errors.push(message),
    open: (url) => opened.push(url),
    ...opts,
  });
  return { server, url: server.url, port: server.port, calls, errors, opened };
}

async function getJson(url: string, path = "/api/items"): Promise<Record<string, unknown>> {
  const res = await fetch(`${url}${path}`);
  return { status: res.status, ...((await res.json()) as Record<string, unknown>) };
}

async function post(
  url: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${url}/api/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** A raw HTTP/1.1 request with full control over the headers (Host, Origin). */
function raw(
  port: number,
  req: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      { host: VIEWER_BIND_HOST, port, method: req.method, path: req.path, headers: req.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    r.on("error", reject);
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}

/** Open a raw TCP connection to the server, run `script` (write whatever a
 *  real HTTP client would not let you), and resolve with the HTTP status
 *  line of the first response — or undefined when none arrives. */
function rawSocket(
  port: number,
  script: (socket: Socket) => void,
  timeoutMs = 2000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    // A response that already arrived wins over a later socket error: when the
    // server answers 413 with `Connection: close` while the client is still
    // writing an oversized body, the pending write can surface as ECONNRESET /
    // EPIPE right after the data event. Discarding the data then made this a
    // load-dependent flake.
    let firstLine: string | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(firstLine);
    };
    const socket = connect(port, VIEWER_BIND_HOST, () => script(socket));
    socket.on("data", (data: Buffer) => {
      firstLine ??= data.toString("utf8").split("\r\n")[0];
      done();
    });
    socket.on("error", () => done());
    setTimeout(() => done(), timeoutMs).unref();
  });
}

/** Like rawSocket, but resolves the whole response HEAD (status line plus
 *  headers, up to the blank line) so a test can assert on a header.
 *
 *  A server that answers and then closes (`Connection: close`) can deliver the
 *  `data` and `close` events in one turn under load. Resolving on `close`
 *  right away then raced the data and returned an empty head. So `close` and
 *  `error` defer by one tick: a `data` event already queued is read first. */
function rawResponseHead(
  port: number,
  script: (socket: Socket) => void,
  timeoutMs = 2000,
): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    let text = "";
    let timer: NodeJS.Timeout | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      resolve(text);
    };
    const doneNextTick = (): void => {
      setImmediate(done);
    };
    const socket = connect(port, VIEWER_BIND_HOST, () => script(socket));
    socket.on("data", (data: Buffer) => {
      text += data.toString("utf8");
      if (text.includes("\r\n\r\n")) done();
    });
    socket.on("error", doneNextTick);
    socket.on("close", doneNextTick);
    timer = setTimeout(done, timeoutMs);
    timer.unref();
  });
}

const idsOf = (data: Record<string, unknown>) =>
  (data.groups as Array<{ items: ViewerItem[] }>).flatMap((g) => g.items.map((i) => i.id));

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

/** The ports the Fetch spec tells a client to refuse (undici: "bad port").
 *  An OS-picked ephemeral port lands on one of them rarely, which made
 *  `fetch` fail at random — so every server a test reaches with `fetch`
 *  listens on a port `freePort()` chose. */
const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4101, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/** A port the OS just released and `fetch` is allowed to talk to. */
async function freePort(): Promise<number> {
  for (;;) {
    const probe = netServer();
    const port = await new Promise<number>((resolve) =>
      probe.listen(0, "127.0.0.1", () => resolve((probe.address() as { port: number }).port)),
    );
    await new Promise((resolve) => probe.close(() => resolve(undefined)));
    if (!FETCH_BLOCKED_PORTS.has(port)) return port;
  }
}

describe("request guards (pure)", () => {
  it("isAllowedHost accepts the three loopback spellings with this port, nothing else", () => {
    expect(isAllowedHost("127.0.0.1:3000", 3000)).toBe(true);
    expect(isAllowedHost("localhost:3000", 3000)).toBe(true);
    expect(isAllowedHost("LOCALHOST:3000", 3000)).toBe(true);
    expect(isAllowedHost("[::1]:3000", 3000)).toBe(true);
    expect(isAllowedHost("127.0.0.1:3001", 3000)).toBe(false);
    expect(isAllowedHost("127.0.0.1.evil.example:3000", 3000)).toBe(false);
    expect(isAllowedHost("evil.example:3000", 3000)).toBe(false);
    expect(isAllowedHost("127.0.0.1", 3000)).toBe(false);
    expect(isAllowedHost("[::1]", 3000)).toBe(false);
    expect(isAllowedHost(undefined, 3000)).toBe(false);
    expect(isAllowedHost("", 3000)).toBe(false);
  });

  it("isSameOrigin accepts no Origin or exactly this host's http origin", () => {
    expect(isSameOrigin(undefined, "127.0.0.1:3000")).toBe(true);
    expect(isSameOrigin("http://127.0.0.1:3000", "127.0.0.1:3000")).toBe(true);
    expect(isSameOrigin("HTTP://LOCALHOST:3000", "localhost:3000")).toBe(true);
    expect(isSameOrigin(["http://127.0.0.1:3000"], "127.0.0.1:3000")).toBe(true);
    // The page's origin must match the Host IT sent, not another loopback name.
    expect(isSameOrigin("http://localhost:3000", "127.0.0.1:3000")).toBe(false);
    expect(isSameOrigin("https://127.0.0.1:3000", "127.0.0.1:3000")).toBe(false);
    expect(isSameOrigin("http://127.0.0.1:3001", "127.0.0.1:3000")).toBe(false);
    expect(isSameOrigin("null", "127.0.0.1:3000")).toBe(false);
  });

  it("isJsonContentType accepts application/json with or without parameters", () => {
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonContentType(["Application/JSON"])).toBe(true);
    expect(isJsonContentType("text/plain")).toBe(false);
    expect(isJsonContentType("application/x-www-form-urlencoded")).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
  });

  it("the owner-delete message says why and where to drop the item instead", () => {
    const message = viewerOwnerDeleteMessage("h_x");
    expect(message).toContain("h_x is owner-authored");
    expect(message).toContain("pi session");
  });
});

describe("loadDurableLayers", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-ch-viewer-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the global layer and every <slug>.md, resolving scopes like an import", async () => {
    const paths = writeLayers(dir);
    const load = await loadDurableLayers(paths);
    expect(load.readErrors).toEqual([]);
    // Every layer file counts, an empty one included.
    expect(load.layers.map((l) => l.label)).toEqual(["global", "app", "empty"]);
    expect(load.layers[2]!.items).toEqual([]);
    expect(load.layers[0]!.items[0]).toMatchObject({ id: "h_g1", scope: "global" });
    expect(load.layers[1]!.items[0]).toMatchObject({
      id: "h_p1",
      scope: "project",
      project: "app",
    });
    expect(load.layers[1]!.mtimeMs).toBeGreaterThan(0);
  });

  it("a missing global file and a missing project directory are the fresh-install state, not errors", async () => {
    const load = await loadDurableLayers({
      globalPath: join(dir, "nope.md"),
      projectDir: join(dir, "no-dir"),
    });
    expect(load).toEqual({ layers: [], readErrors: [] });
  });

  it("skips an unreadable layer and reports it, keeping the healthy ones", async () => {
    const paths = writeLayers(dir);
    // A directory named like a layer reads as EISDIR; a not-a-directory path fails the readdir.
    mkdirSync(join(paths.projectDir, "bad.md"));
    const load = await loadDurableLayers(paths);
    expect(load.layers.map((l) => l.label)).toEqual(["global", "app", "empty"]);
    expect(load.readErrors.map((e) => e.path)).toEqual([join(paths.projectDir, "bad.md")]);
    const asFile = join(dir, "file-not-dir");
    writeFileSync(asFile, "x");
    const failed = await loadDurableLayers({ globalPath: paths.globalPath, projectDir: asFile });
    expect(failed.layers.map((l) => l.label)).toEqual(["global"]);
    expect(failed.readErrors.map((e) => e.path)).toEqual([asFile]);
  });
});

/** A temp durable layout: global file, project dir with app.md, a notes.txt and an empty file. */
function writeLayers(dir: string): LayerPaths {
  const paths = {
    globalPath: join(dir, "harness-state.md"),
    projectDir: join(dir, "harness-state"),
  };
  writeFileSync(
    paths.globalPath,
    "## Memory facts\n\n- **[h_g1]** (importance 0.50) global item\n  - evidence: e\n",
  );
  mkdirSync(paths.projectDir, { recursive: true });
  writeFileSync(
    join(paths.projectDir, "app.md"),
    "## Memory facts\n\n- **[h_p1]** (importance 0.50) project item\n  - evidence: e\n",
  );
  writeFileSync(join(paths.projectDir, "notes.txt"), "not a layer");
  writeFileSync(join(paths.projectDir, "empty.md"), "");
  return paths;
}

describe("the server: read side", () => {
  beforeEach(async () => {
    await primeDefaultConfig();
    seed([
      live(),
      live({ id: "h_live_2", kind: "prompt", content: "second", evidence: "ev2", active: false }),
      live({ id: "h_live_3", kind: "memory", content: "third", ownerModel: "", importance: 0.2 }),
    ]);
  });
  afterEach(async () => {
    await stopViewerServer();
  });

  it("GET / is the page with the CSP header and meta, and holds no item text", async () => {
    const { url } = await start();
    const res = await fetch(`${url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(VIEWER_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await res.text();
    // The meta repeats the policy minus its header-only directive.
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${VIEWER_CSP_META}">`,
    );
    expect(html).toContain('<span id="slug">app</span>');
    expect(html).not.toContain("LIVE CONTENT"); // items come through the API, never the HTML
  });

  it("GET /api/items lists the active items with their view-model fields", async () => {
    const { url } = await start();
    const data = await getJson(url);
    expect(data.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.total).toBe(2);
    // One date for all: the tie-break is importance, descending.
    expect(idsOf(data)).toEqual(["h_live_1", "h_live_3"]);
    expect(data.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(data.counts).toEqual(
      plain({
        total: 2,
        kind: [["memory", 2]],
        audience: [["model", 2]],
        topic: [["other", 2]],
      }),
    );
    expect(data.projects).toEqual([]);
    expect(data.owners).toEqual(["test/main"]);
    expect(data.durableCount).toBe(0);
    expect(data.durableLayers).toBe(0);
    const groups = data.groups as Array<{ key: string; count: number; items: ViewerItem[] }>;
    expect(groups.map((g) => `${g.key}:${g.count}`)).toEqual([":2"]);
    expect(groups[0]!.items[1]).toMatchObject({
      id: "h_live_3",
      kind: "memory",
      content: "third",
      evidence: "LIVE EVIDENCE",
      evidencePreview: "LIVE EVIDENCE",
      importance: 0.2,
      active: true,
      ownerModel: "",
      audience: "model",
      provenance: "owner",
      scope: "global",
      topic: "other",
      dateValue: T0,
      dateBasis: "exact",
      source: "live",
      readOnly: false,
    });
  });

  it("--include-inactive and --no-evidence reach the API", async () => {
    const all = await start({ includeInactive: true });
    expect(idsOf(await getJson(all.url))).toEqual(["h_live_1", "h_live_2", "h_live_3"]);
    await stopViewerServer();
    const hidden = await start({ includeEvidence: false });
    const data = await getJson(hidden.url);
    const rows = (data.groups as Array<{ items: ViewerItem[] }>).flatMap((g) => g.items);
    for (const row of rows) {
      expect(row).not.toHaveProperty("evidence");
      expect(row.evidencePreview).toBe("");
    }
    expect(rows[0]!.content).toBe("LIVE CONTENT");
    const html = await (await fetch(`${hidden.url}/`)).text();
    expect(JSON.parse(/id="harness-meta"[^>]*>([^<]*)</.exec(html)![1]!).includeEvidence).toBe(
      false,
    );
  });

  it("--durable adds read-only rows for items the live store does not hold", async () => {
    const DUR = `h_${T0.toString(36)}_dur1`;
    const durable: DurableLoad = {
      layers: [
        {
          label: "global",
          mtimeMs: T0,
          items: [
            {
              id: "h_live_1",
              kind: "memory",
              content: "durable copy",
              evidence: "e",
              importance: 0.9,
              scope: "global",
            },
            {
              id: DUR,
              kind: "memory",
              content: "durable only",
              evidence: "e",
              importance: 0.4,
              scope: "global",
            },
          ],
        },
      ],
      readErrors: [{ path: join(tmpdir(), "bad.md"), error: "EISDIR" }],
    };
    const { server, url } = await start({ durable });
    expect(server.readErrors).toHaveLength(1);
    const data = await getJson(url);
    // Same date for every row: importance desc puts the durable row in the middle.
    expect(idsOf(data)).toEqual(["h_live_1", DUR, "h_live_3"]);
    const rows = (data.groups as Array<{ items: ViewerItem[] }>).flatMap((g) => g.items);
    expect(rows[0]!.source).toBe("live"); // the live copy wins over its durable copy
    expect(rows[1]).toMatchObject({
      source: "durable",
      readOnly: true,
      layer: "global",
      dateBasis: "approx",
      dateSource: "id-prefix",
      dateValue: T0,
    });
    expect(data.durableCount).toBe(1);
    expect(data.durableLayers).toBe(1);
    const only = await getJson(url, "/api/items?source=durable");
    expect(idsOf(only)).toEqual([DUR]);
  });

  it("filters, sorts and groups through the query string", async () => {
    const { url } = await start({ includeInactive: true });
    expect(idsOf(await getJson(url, "/api/items?q=SECOND"))).toEqual(["h_live_2"]);
    expect(idsOf(await getJson(url, "/api/items?owner="))).toEqual(["h_live_3"]);
    const grouped = await getJson(url, "/api/items?group=kind&sort=importance-asc");
    expect(
      (grouped.groups as Array<{ key: string; count: number }>).map((g) => `${g.key}:${g.count}`),
    ).toEqual(["memory:2", "prompt:1"]);
  });

  // Review of #67, finding 7: `split("?", 2)` truncated a query string that
  // itself contained a RAW `?` (a browser sends one for an unencoded search),
  // so "second?third" was cut down to "second" and still matched an item.
  it("keeps a raw `?` inside the query string intact", async () => {
    const { url } = await start({ includeInactive: true }); // `second` is on an inactive item
    const whole = await getJson(url, "/api/items?q=second?third");
    expect(idsOf(whole)).toEqual([]); // "second?third" matches nothing
    // Control: the truncated form WOULD have matched, so the test can tell.
    expect(idsOf(await getJson(url, "/api/items?q=second"))).toEqual(["h_live_2"]);
  });

  it("refuses a malformed query instead of silently showing the default view", async () => {
    const { url } = await start();
    expect(await getJson(url, "/api/items?sort=nope")).toMatchObject({ status: 400, ok: false });
    expect(await getJson(url, "/api/items?bogus=1")).toMatchObject({ status: 400, ok: false });
  });

  it("answers favicon with 204, wrong methods with 405 and unknown paths with 404", async () => {
    const { url, port } = await start();
    expect((await fetch(`${url}/favicon.ico`)).status).toBe(204);
    expect((await fetch(`${url}/nope`)).status).toBe(404);
    expect((await raw(port, { method: "HEAD", path: "/" })).status).toBe(405);
    expect((await raw(port, { method: "POST", path: "/api/items", body: "{}" })).status).toBe(405);
    expect((await raw(port, { method: "GET", path: "/api/action" })).status).toBe(405);
  });

  it("refuses any Host header that is not this loopback server (DNS-rebinding guard)", async () => {
    const { port } = await start();
    for (const host of [`evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1"]) {
      const res = await raw(port, { method: "GET", path: "/api/items", headers: { host } });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ ok: false });
    }
    const post = await raw(port, {
      method: "POST",
      path: "/api/action",
      headers: { host: `evil.example:${port}`, "content-type": "application/json" },
      body: '{"action":"keep","id":"h_live_1"}',
    });
    expect(post.status).toBe(403);
    expect(item("h_live_1")!.importance).toBe(0.5);
    // localhost is a accepted spelling of the same server.
    const ok = await raw(port, {
      method: "GET",
      path: "/",
      headers: { host: `localhost:${port}` },
    });
    expect(ok.status).toBe(200);
  });

  it("a corrupt live item is a 500 that reaches the session, not a crash", async () => {
    const { url, errors } = await start();
    getState().items.push({
      id: "h_bad",
      kind: "memory",
      content: 42,
      evidence: "e",
      importance: 0.5,
      active: true,
      ownerModel: "",
      createdAt: 1,
      updatedAt: 1,
    } as unknown as HarnessItem);
    const data = await getJson(url);
    expect(data.status).toBe(500);
    expect(data.ok).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^store viewer: unexpected request failure: /);
    expect((await fetch(`${url}/`)).status).toBe(200); // the server lives on
  });
});

describe("the server: write side", () => {
  beforeEach(async () => {
    await primeDefaultConfig();
    seed([
      live(),
      live({ id: "h_agent", content: "agent note", provenance: "agent", importance: 0.8 }),
      live({ id: "h_shared", content: "shared note", audience: "shared", ownerModel: "other/m" }),
    ]);
  });
  afterEach(async () => {
    await stopViewerServer();
  });

  it("keep bumps the importance, records the signal, and persists exactly once with an audit", async () => {
    const { url, calls } = await start();
    const res = await post(url, '{"action":"keep","id":"h_live_1"}');
    expect(res.status).toBe(200);
    expect(item("h_live_1")).toMatchObject({
      importance: 0.6,
      support: { keeps: 1 },
      createdAt: T0,
    });
    expect(item("h_live_1")!.updatedAt).toBeGreaterThan(T0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.version).toBe(1);
    // No actor (an owner surface), one audited op naming owner and audience.
    expect(plain(calls[0]!.audit)).toEqual({
      ops: [{ op: "update", id: "h_live_1", owner: "test/main", audience: "model" }],
    });
    expect(res.body).toMatchObject({
      ok: true,
      action: "keep",
      applied: {
        op: "update",
        id: "h_live_1",
        before: { importance: 0.5 },
        after: { importance: 0.6, support: { keeps: 1 } },
      },
      item: { id: "h_live_1", importance: 0.6 },
    });
  });

  it("drop lowers the importance and counts the drop", async () => {
    const { url } = await start();
    const res = await post(url, '{"action":"drop","id":"h_live_1"}');
    expect(res.status).toBe(200);
    expect(item("h_live_1")).toMatchObject({ importance: 0.4, support: { drops: 1 } });
    expect(res.body.item).toMatchObject({ importance: 0.4 });
  });

  it("edit rewrites the content only: evidence, provenance and createdAt stay", async () => {
    const { url, calls } = await start();
    const res = await post(url, '{"action":"edit","id":"h_agent","content":"  rewritten  "}');
    expect(res.status).toBe(200);
    expect(item("h_agent")).toMatchObject({
      content: "rewritten",
      evidence: "LIVE EVIDENCE",
      provenance: "agent", // an owner edit does not upgrade trust
      createdAt: T0,
    });
    expect(res.body.item).toMatchObject({ content: "rewritten", provenance: "agent" });
    expect(calls[0]!.audit!.ops[0]).toMatchObject({
      op: "update",
      id: "h_agent",
      owner: "test/main",
    });
    // A trusted item stays trusted through an edit.
    await post(url, '{"action":"edit","id":"h_live_1","content":"new text"}');
    expect(item("h_live_1")).toMatchObject({ content: "new text" });
    expect(item("h_live_1")!.provenance).toBeUndefined();
    expect(item("h_live_1")!.evidence).toBe("LIVE EVIDENCE");
  });

  it("move switches the audience, and the owner when a model is named", async () => {
    const { url } = await start();
    const shared = await post(url, '{"action":"move","id":"h_live_1","audience":"shared"}');
    expect(shared.status).toBe(200);
    expect(item("h_live_1")!.audience).toBe("shared");
    expect(shared.body.item).toMatchObject({ audience: "shared", ownerModel: "test/main" });
    const moved = await post(
      url,
      '{"action":"move","id":"h_live_1","audience":"model","model":"x/y"}',
    );
    expect(moved.status).toBe(200);
    expect(item("h_live_1")).toMatchObject({ audience: "model", ownerModel: "x/y" });
  });

  it("move answers 409 with the slash command's sentence when cross-model items are off", async () => {
    const { url, calls } = await start({ crossModelEnabled: false });
    const res = await post(url, '{"action":"move","id":"h_live_1","audience":"shared"}');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: CROSS_MODEL_DISABLED_MESSAGE });
    expect(item("h_live_1")!.audience).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("delete removes an agent-authored item and reports no row left", async () => {
    const { url, calls } = await start();
    const res = await post(url, '{"action":"delete","id":"h_agent"}');
    expect(res.status).toBe(200);
    expect(item("h_agent")).toBeUndefined();
    expect(res.body).toEqual({
      ok: true,
      action: "delete",
      applied: { op: "delete", id: "h_agent", reason: VIEWER_DELETE_REASON },
      item: null,
    });
    expect(plain(calls[0]!.audit)).toEqual({
      ops: [{ op: "delete", id: "h_agent", owner: "test/main", audience: "model" }],
    });
  });

  it("delete of an owner-authored item is 403, and of an explicitly trusted one too", async () => {
    seed([live(), live({ id: "h_trusted", provenance: "owner" })]);
    const { url, calls } = await start();
    for (const id of ["h_live_1", "h_trusted"]) {
      const res = await post(url, `{"action":"delete","id":"${id}"}`);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ ok: false, error: viewerOwnerDeleteMessage(id) });
      expect(item(id)).toBeDefined();
    }
    expect(calls).toHaveLength(0);
  });

  it("an unknown id is 404 and nothing is persisted", async () => {
    const { url, calls } = await start();
    const res = await post(url, '{"action":"keep","id":"h_nope"}');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: "no harness item with id h_nope" });
    expect(calls).toHaveLength(0);
  });

  it("a durable-only id is 405: those rows are read-only", async () => {
    const durable: DurableLoad = {
      layers: [
        {
          label: "app",
          mtimeMs: T0,
          items: [
            {
              id: "h_dur_1",
              kind: "memory",
              content: "c",
              evidence: "e",
              importance: 0.5,
              scope: "project",
              project: "app",
            },
          ],
        },
      ],
      readErrors: [],
    };
    const { url, calls } = await start({ durable });
    const res = await post(url, '{"action":"edit","id":"h_dur_1","content":"x"}');
    expect(res.status).toBe(405);
    expect(res.body.error).toMatch(/^h_dur_1 is in a durable layer/);
    expect(calls).toHaveLength(0);
    // Once imported it is live, hence writable.
    seed([live(), live({ id: "h_dur_1", content: "c" })]);
    expect((await post(url, '{"action":"keep","id":"h_dur_1"}')).status).toBe(200);
  });

  it("a POST without JSON content type is 403", async () => {
    const { url, calls } = await start();
    for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
      const res = await fetch(`${url}/api/action`, {
        method: "POST",
        headers: { "Content-Type": type },
        body: '{"action":"keep","id":"h_live_1"}',
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toMatch(/Content-Type/);
    }
    expect(
      (
        await post(url, '{"action":"keep","id":"h_live_1"}', {
          "Content-Type": "application/json; charset=utf-8",
        })
      ).status,
    ).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("a POST with a foreign Origin is 403; the same origin or none is fine", async () => {
    const { url, port, calls } = await start();
    for (const origin of [
      "http://evil.example",
      "https://127.0.0.1",
      "null",
      `http://127.0.0.1:${port + 1}`,
    ]) {
      const res = await post(url, '{"action":"keep","id":"h_live_1"}', { Origin: origin });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Origin/);
    }
    const same = await raw(port, {
      method: "POST",
      path: "/api/action",
      headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
      body: '{"action":"keep","id":"h_live_1"}',
    });
    expect(same.status).toBe(200);
    // A page opened as http://localhost sends that Host AND that Origin.
    const local = await raw(port, {
      method: "POST",
      path: "/api/action",
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        "content-type": "application/json",
      },
      body: '{"action":"keep","id":"h_live_1"}',
    });
    expect(local.status).toBe(200);
    expect(item("h_live_1")!.importance).toBeCloseTo(0.7, 10);
    expect(calls).toHaveLength(2);
  });

  it("a body over 64 KiB is 413, and nothing is applied", async () => {
    const { url, calls } = await start();
    const res = await post(
      url,
      `{"action":"edit","id":"h_live_1","content":"${"x".repeat(70_000)}"}`,
    );
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/65536 bytes/);
    expect(item("h_live_1")!.content).toBe("LIVE CONTENT");
    expect(calls).toHaveLength(0);
  });

  it("malformed JSON and a bad shape are 400, field by field", async () => {
    const { url, calls } = await start();
    expect(await post(url, "{not json")).toMatchObject({
      status: 400,
      body: { ok: false, error: "body is not valid JSON" },
    });
    expect((await post(url, "")).status).toBe(400);
    const bad = [
      "[]",
      "{}",
      '{"action":"create","id":"h_live_1"}',
      '{"action":"keep","id":"h_live_1","content":"x"}',
      '{"action":"edit","id":"h_live_1","content":"   "}',
      '{"action":"edit","id":"h_live_1"}',
      '{"action":"move","id":"h_live_1"}',
      '{"action":"move","id":"h_live_1","audience":"both"}',
      '{"action":"move","id":"h_live_1","audience":"shared","model":"no-slash"}',
      '{"action":"keep"}',
      '{"action":"keep","id":""}',
    ];
    for (const body of bad) {
      const res = await post(url, body);
      expect(res.status, body).toBe(400);
      expect(res.body.ok).toBe(false);
    }
    expect(item("h_live_1")!.content).toBe("LIVE CONTENT");
    expect(calls).toHaveLength(0);
  });

  it("a write the session cannot record is a 500 that leaves the store unchanged", async () => {
    const { url, errors } = await start({}, new Error("session is read-only"));
    const res = await post(url, '{"action":"keep","id":"h_live_1"}');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(
      /the session could not record the write \(session is read-only\); nothing was changed/,
    );
    expect(item("h_live_1")!.importance).toBe(0.5); // applyDeltas rolled the batch back
    expect(errors).toEqual([
      "store viewer: a write was not applied because the session could not record it: session is read-only",
    ]);
  });

  it("--no-evidence withholds the evidence from action responses too", async () => {
    const { url } = await start({ includeEvidence: false });
    const res = await post(url, '{"action":"keep","id":"h_live_1"}');
    expect(JSON.stringify(res.body)).not.toContain("LIVE EVIDENCE");
    expect(res.body.item).not.toHaveProperty("evidence");
  });

  it("a client that hangs up mid-body aborts the request without hurting the server", async () => {
    const { url, port, calls } = await start();
    const socketErrors: unknown[] = [];
    await new Promise<void>((resolve) => {
      const socket = connect(port, VIEWER_BIND_HOST, () => {
        socket.write(
          `POST /api/action HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nOrigin: http://127.0.0.1:${port}\r\nContent-Length: 100\r\n\r\n{"action":"keep"`,
        );
        // Let the server receive the first bytes, then vanish.
        setTimeout(() => socket.destroy(), 30);
      });
      socket.on("close", () => resolve());
      socket.on("error", (err) => socketErrors.push(err));
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(socketErrors).toEqual([]);
    expect((await getJson(url)).status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(item("h_live_1")!.importance).toBe(0.5);
  });

  // The SAME hang-up, but after the 64 KiB cap: the verdict is already 413,
  // not 400. This is the `catch` branch in readBody that would otherwise be
  // untested (it kept serve.ts below the 100 % statement gate in CI).
  it("a client that hangs up AFTER the cap is a 413, not a 400, and hurts nothing", async () => {
    const { url, port, calls } = await start();
    await new Promise<void>((resolve) => {
      const socket = connect(port, VIEWER_BIND_HOST, () => {
        socket.write(
          `POST /api/action HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nOrigin: http://127.0.0.1:${port}\r\nContent-Length: ${MAX_DRAIN_BYTES + 400_000}\r\n\r\n`,
        );
        // Over the cap in one go (tooLarge turns true), then vanish before
        // the drain cap is reached: the iterator's next() rejects.
        socket.write("x".repeat(80 * 1024), () => socket.destroy());
      });
      socket.on("close", () => resolve());
      socket.on("error", () => undefined);
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await getJson(url)).status).toBe(200); // the server is intact
    expect(calls).toHaveLength(0); // and nothing was applied
  });

  it("an oversized body that arrives in several chunks is drained, then refused with 413", async () => {
    const { port, calls } = await start();
    const status = await rawSocket(port, (socket) => {
      const chunk = "x".repeat(40_000);
      socket.write(
        `POST /api/action HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 120000\r\n\r\n`,
      );
      socket.write(chunk); // under the cap
      socket.write(chunk); // over the cap
      socket.write(chunk); // drained: the client must still read the 413
    });
    expect(status).toBe("HTTP/1.1 413 Payload Too Large");
    expect(calls).toHaveLength(0);
  });

  it("an HTTP/1.0 request without a Host header is refused like a foreign one", async () => {
    const { port } = await start();
    const status = await rawSocket(port, (socket) => {
      socket.write("GET /api/items HTTP/1.0\r\n\r\n");
    });
    expect(status).toBe("HTTP/1.1 403 Forbidden");
  });

  it("performAction is the same rule set without the HTTP around it", () => {
    const { persist, calls } = recordingPersist();
    const ctx = {
      persist,
      durableIds: new Set(["h_dur_1"]),
      crossModelEnabled: true,
      sourceOptions: {},
    };
    expect(performAction({ action: "delete", id: "h_live_1" }, ctx)).toMatchObject({ status: 403 });
    expect(performAction({ action: "keep", id: "h_dur_1" }, ctx)).toMatchObject({ status: 405 });
    expect(performAction({ action: "keep", id: "h_nope" }, ctx)).toMatchObject({ status: 404 });
    expect(
      performAction(
        { action: "move", id: "h_live_1", audience: "shared" },
        { ...ctx, crossModelEnabled: false },
      ),
    ).toMatchObject({ status: 409 });
    expect(performAction({ action: "delete", id: "h_agent" }, ctx)).toMatchObject({ status: 200 });
    expect(performAction({ action: "edit", id: "h_agent", content: "x" }, ctx).status).toBe(404); // deleted above
    expect(calls).toHaveLength(1);
  });
});

describe("the server: lifecycle", () => {
  beforeEach(async () => {
    await primeDefaultConfig();
    seed([live()]);
  });
  afterEach(async () => {
    await stopViewerServer();
  });

  it("binds 127.0.0.1 on a free port, reports its URL, and calls the opener once", async () => {
    const opened: string[] = [];
    const { persist } = recordingPersist();
    // No port given: the OS picks one (a plain http client reaches any port).
    const server = await startViewerServer({
      persist,
      slug: "app",
      crossModelEnabled: true,
      flags: ["--durable"],
      open: (url) => opened.push(url),
    });
    const url = server.url;
    expect(server.flags).toEqual(["--durable"]);
    expect(url).toBe(`http://${VIEWER_BIND_HOST}:${server.port}`);
    expect(server.port).toBeGreaterThan(0);
    expect(opened).toEqual([url]);
    expect(getViewerServer()).toBe(server);
    expect((await raw(server.port, { method: "GET", path: "/api/items" })).status).toBe(200);
  });

  it("honours an explicit port and works without an opener", async () => {
    const port = await freePort();
    const { persist } = recordingPersist();
    const server = await startViewerServer({ persist, slug: "app", crossModelEnabled: true, port });
    expect(server.port).toBe(port);
    expect(server.flags).toEqual([]);
    expect(server.readErrors).toEqual([]);
  });

  it("stop closes the port: a following fetch rejects, and a second stop is a no-op", async () => {
    const { url, server } = await start();
    expect(getViewerServer()).toBe(server);
    expect(await stopViewerServer()).toBe(true);
    expect(getViewerServer()).toBeUndefined();
    await expect(fetch(`${url}/api/items`)).rejects.toThrow();
    expect(await stopViewerServer()).toBe(false);
    await expect(server.close()).resolves.toBeUndefined(); // closing twice is harmless
  });

  it("a second start replaces the first server", async () => {
    const first = await start();
    const second = await start();
    expect(getViewerServer()).toBe(second.server);
    await expect(fetch(`${first.url}/api/items`)).rejects.toThrow();
    expect((await fetch(`${second.url}/api/items`)).status).toBe(200);
  });

  // Central AI review (HIGH) and review round 2 (finding 4): two starts issued
  // in the same tick, before the first has registered `running`, raced. The
  // second's stopViewerServer() ran while the first was still inside listen(),
  // so the first server was never registered and its port could never be
  // stopped. A start now holds a lock: both callers get the SAME server.
  it("two overlapping starts share one server and leak no port", async () => {
    const a = startViewerServer({
      port: 0,
      persist: () => {},
      slug: "race",
      crossModelEnabled: true,
    });
    const b = startViewerServer({
      port: 0,
      persist: () => {},
      slug: "race",
      crossModelEnabled: true,
    });
    const [first, second] = await Promise.all([a, b]);
    expect(second).toBe(first); // one server object, not two
    expect(getViewerServer()).toBe(first);
    expect((await fetch(`${first.url}/api/items`)).status).toBe(200);
    await stopViewerServer();
    // The one port that was opened is really closed afterwards.
    await expect(fetch(`${first.url}/api/items`)).rejects.toThrow();
  });

  // Review of #67, finding 4: a caller that closes the handle DIRECTLY (not
  // through stopViewerServer) left `running` pointing at a dead server, and
  // the next `/harness serve` reported a URL that no longer listened.
  it("a direct close() clears the running handle, so the next start is clean", async () => {
    const { server } = await start();
    expect(getViewerServer()).toBe(server);
    await server.close();
    expect(getViewerServer()).toBeUndefined();
    const next = await start();
    expect(getViewerServer()).toBe(next.server);
    expect((await fetch(`${next.url}/api/items`)).status).toBe(200);
  });

  // Review of #67, finding 2: past the 64 KiB cap the body used to be drained
  // without end. A hostile local stream could pin the handler until the socket
  // timed out. The drain now stops at MAX_DRAIN_BYTES and the request ends.
  it("stops draining an oversized body at the cap and still answers 413", async () => {
    const { port, calls } = await start();
    // The cut-off path must also END the connection: the unread rest of the
    // body would otherwise be parsed by a keep-alive client as its next
    // request (review round 2 of #67).
    //
    // Deterministic since the 2026-12-31 flake: the client sends a FIXED
    // amount (just past the drain cap) in ONE write and then only reads. The
    // earlier version pushed chunk after chunk from write callbacks without
    // waiting for the answer; under suite load it had written all 768 KiB before
    // the server replied, and the server's `Connection: close` then reset the
    // socket while a write was still pending, so the client never saw the 413.
    const head = await rawResponseHead(
      port,
      (socket) => {
        socket.write(
          `POST /api/action HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${MAX_DRAIN_BYTES + 400_000}\r\n\r\n`,
        );
        // Past the 64 KiB cap AND past the drain cap, but finite. The server
        // reads 64 KiB (size), then drains up to MAX_DRAIN_BYTES (256 KiB), and
        // cuts off only when `drained > MAX_DRAIN_BYTES`: it needs MORE than
        // 320 KiB before it stops. 512 KiB clears that with margin.
        socket.write("x".repeat(512 * 1024));
      },
      4000,
    );
    expect(head.split("\r\n")[0]).toBe("HTTP/1.1 413 Payload Too Large");
    expect(head.toLowerCase()).toContain("connection: close");
    expect(calls).toHaveLength(0);
  }, 6000);

  it("a port that is taken rejects with EADDRINUSE", async () => {
    const blocker = netServer();
    const port = await new Promise<number>((resolve) =>
      blocker.listen(0, "127.0.0.1", () => resolve((blocker.address() as { port: number }).port)),
    );
    await expect(
      startViewerServer({ persist: () => {}, slug: "app", crossModelEnabled: true, port }),
    ).rejects.toThrow(/EADDRINUSE/);
    expect(getViewerServer()).toBeUndefined();
    await new Promise((resolve) => blocker.close(() => resolve(undefined)));
  });

  // Post-release review of 0.30.0 (Claude, finding 4): a replacement start that
  // could not bind (`--port` taken) stopped the HEALTHY running viewer first,
  // because stopViewerServer() ran before listen(). The previous server is now
  // retired only after the new one is bound, and put back on failure.
  it("a replacement that cannot bind leaves the running viewer in place", async () => {
    const running = await start();
    const blocker = netServer();
    const takenPort = await new Promise<number>((resolve) =>
      blocker.listen(0, "127.0.0.1", () => resolve((blocker.address() as { port: number }).port)),
    );
    await expect(
      startViewerServer({
        persist: () => {},
        slug: "app",
        crossModelEnabled: true,
        port: takenPort,
      }),
    ).rejects.toThrow(/EADDRINUSE/);
    // The healthy viewer survived and is still the registered one.
    expect(getViewerServer()).toBe(running.server);
    expect((await fetch(`${running.url}/api/items`)).status).toBe(200);
    await new Promise((resolve) => blocker.close(() => resolve(undefined)));
  });

  // Post-release review of 0.30.0 (Claude, finding 3): stopViewerServer() only
  // looked at `running`. A stop DURING a start (before the handle registered)
  // returned false, and the server then registered and outlived the session
  // (session_shutdown hit exactly that). A stop now waits for an in-flight start.
  it("stop during an in-flight start waits for it and then closes it", async () => {
    const opened: string[] = [];
    const inFlight = startViewerServer({
      port: 0,
      persist: () => {},
      slug: "race",
      crossModelEnabled: true,
      open: (url) => opened.push(url),
    });
    // Stop BEFORE the start has resolved: it must not report "nothing running".
    const stopped = stopViewerServer();
    await inFlight;
    expect(await stopped).toBe(true);
    expect(getViewerServer()).toBeUndefined();
    expect(opened).toHaveLength(1);
    const url = opened[0]!;
    await expect(fetch(`${url}/api/items`)).rejects.toThrow();
  });
});

describe("/harness serve (the command)", () => {
  beforeEach(async () => {
    await primeDefaultConfig();
    seed([live()]);
  });
  afterEach(async () => {
    await stopViewerServer();
    resetConfigCache();
  });

  const STATUS = "harness-viewer";

  it("starts on a free port, prints the URL, sets the status line, and stop ends it", async () => {
    const f = makeFakePi([]);
    await runHarnessCommand(f.pi, `serve --port ${await freePort()}`, f.ctx() as never);
    const server = getViewerServer();
    expect(server).toBeDefined();
    const info = f.notifications.find((n) => n.level === "info")!;
    expect(info.msg).toContain(server!.url);
    expect(info.msg).toMatch(/open it in a browser/);
    expect(info.msg).toMatch(/127\.0\.0\.1:\d+/);
    expect(f.statuses.at(-1)).toEqual({
      key: STATUS,
      text: `viewer ${server!.url} (/harness serve stop)`,
    });
    expect((await fetch(`${server!.url}/api/items`)).status).toBe(200);

    await runHarnessCommand(f.pi, "serve stop", f.ctx() as never);
    expect(getViewerServer()).toBeUndefined();
    expect(f.notifications.at(-1)).toEqual({ msg: "Store viewer stopped.", level: "info" });
    expect(f.statuses.at(-1)).toEqual({ key: STATUS, text: undefined });
    await expect(fetch(`${server!.url}/`)).rejects.toThrow();

    await runHarnessCommand(f.pi, "serve stop", f.ctx() as never);
    expect(f.notifications.at(-1)).toEqual({
      msg: "/harness serve stop: no viewer is running.",
      level: "warning",
    });
  });

  it("writes go through makePersist: one harness-state entry with the mutation audit", async () => {
    const f = makeFakePi([]);
    await runHarnessCommand(f.pi, `serve --port ${await freePort()}`, f.ctx() as never);
    const res = await post(getViewerServer()!.url, '{"action":"keep","id":"h_live_1"}');
    expect(res.status).toBe(200);
    const entries = f.entries.filter((e) => e.customType === "harness-state");
    expect(entries).toHaveLength(1);
    expect((entries[0]!.data as { version: number }).version).toBe(1);
    expect((entries[0]!.data as { mutation: MutationAudit }).mutation.ops).toHaveLength(1);
  });

  it("a second serve while one runs reuses it, repeats the URL and says the flags were ignored", async () => {
    const f = makeFakePi([]);
    await runHarnessCommand(f.pi, "serve --durable", f.ctx() as never);
    const first = getViewerServer()!;
    expect(first.flags).toEqual(["--durable"]);
    const info = f.notifications.find((n) => n.level === "info")!;
    expect(info.msg).toContain("Flags: --durable.");
    await runHarnessCommand(f.pi, "serve --no-evidence --port 1", f.ctx() as never);
    expect(getViewerServer()).toBe(first);
    const again = f.notifications.at(-1)!;
    expect(again.level).toBe("warning");
    expect(again.msg).toContain(`already running at ${first.url} (started with: --durable)`);
    expect(again.msg).toMatch(/flags of this call were ignored/);
  });

  // Issue #72: `handleServe` checks for a running viewer, then awaits
  // (`loadConfig`, `loadDurableLayers`), then starts. A server that gets
  // registered DURING those awaits used to be retired by this call's start,
  // leaving the URL it had already printed dead. The check is repeated right
  // before the start. The window is about a millisecond, so the test opens it
  // on purpose: with a COLD config cache `loadConfig` really reads the file, and
  // one macrotask later `handleServe` is parked in that await. (With a warm
  // cache `handleServe` reaches `startViewerServer` first and the direct call
  // merely joins its lock, which is the already-covered overlapping case.)
  it("a server registered while serve is still awaiting is reused, not replaced", async () => {
    const f = makeFakePi([]);
    // The port is chosen BEFORE the race: `freePort()` awaits.
    const port = await freePort();
    resetConfigCache();
    // Not awaited: handleServe passes its first check and parks in loadConfig().
    const pending = runHarnessCommand(f.pi, "serve --no-evidence", f.ctx() as never);
    // One macrotask: handleServe is now inside the cold config read.
    await new Promise((resolve) => setImmediate(resolve));
    // This server is fully registered before handleServe gets past its awaits.
    const direct = await startViewerServer({
      port,
      persist: () => {},
      slug: "app",
      crossModelEnabled: true,
      flags: ["--durable"],
    });
    await pending;
    // The direct server is still the registered one; serve did not replace it.
    expect(getViewerServer()).toBe(direct);
    expect((await fetch(`${direct.url}/api/items`)).status).toBe(200);
    // And serve said so, with the same message as the early check, and did not
    // print a URL of its own.
    const last = f.notifications.at(-1)!;
    expect(last.level).toBe("warning");
    expect(last.msg).toContain(`already running at ${direct.url} (started with: --durable)`);
    expect(f.notifications.filter((n) => n.level === "info")).toHaveLength(0);
  });

  it.each([
    ["serve foo", /unexpected argument: foo/],
    ["serve --port abc", /--port expects a port number/],
    ["serve --port 70000", /--port expects a port number/],
    ["serve --port", /unexpected argument\(s\): --port \(missing value\)/],
    ["serve --host", /--host <value>/],
    ["serve --host 0.0.0.0", /refusing to bind to "0\.0\.0\.0"/],
    ["serve --host ::1", /refusing to bind to "::1"/],
    // Review of #67, finding 8: a value flag given twice never starts the viewer.
    // Different values were already caught as an unexpected positional; the
    // SAME value twice slipped through every skip-set (round 2).
    // Review of #67, finding 8: a value flag given twice never starts the viewer.
    // Different values: checkRest rejects the second as an unexpected positional
    // BEFORE the value is read. The SAME value twice slipped past every skip
    // set (round 2) and is now caught by flagCount inside portFlagValue.
    ["serve --port 8000 --port 9000", /unexpected argument: 9000/],
    ["serve --port 8000 --port 8000", /--port expects a port number/],
    ["serve --host 127.0.0.1 --host 127.0.0.1", /--host expects an address/],
    ["serve --bogus", /unexpected argument\(s\): --bogus/],
    ["serve stop extra", /at most 1 stop/],
  ])("%s warns and starts nothing", async (args, pattern) => {
    const f = makeFakePi([]);
    await runHarnessCommand(f.pi, args, f.ctx() as never);
    const warning = f.notifications.find((n) => n.level === "warning")!;
    expect(warning.msg).toMatch(pattern);
    expect(getViewerServer()).toBeUndefined();
  });

  it("--host 127.0.0.1 and --port <n> are accepted; a taken port is an error, not a fallback", async () => {
    const blocker = netServer();
    const port = await new Promise<number>((resolve) =>
      blocker.listen(0, "127.0.0.1", () => resolve((blocker.address() as { port: number }).port)),
    );
    const f = makeFakePi([]);
    await runHarnessCommand(f.pi, `serve --host 127.0.0.1 --port ${port}`, f.ctx() as never);
    const error = f.notifications.find((n) => n.level === "error")!;
    expect(error.msg).toMatch(new RegExp(`^/harness serve failed: .*EADDRINUSE.*${port}`));
    expect(getViewerServer()).toBeUndefined();
    expect(f.statuses.at(-1)).toEqual({ key: STATUS, text: undefined });
    await new Promise((resolve) => blocker.close(() => resolve(undefined)));
    const g = makeFakePi([]);
    await runHarnessCommand(
      g.pi,
      `serve --host 127.0.0.1 --port ${port} --no-open`,
      g.ctx() as never,
    );
    expect(getViewerServer()!.port).toBe(port);
    expect(getViewerServer()!.flags).toEqual([
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-open",
    ]);
  });

  it("--durable reads the layer files once at start and reports the ones it could not read", async () => {
    mkdirSync(PROJECT_DURABLE_DIR, { recursive: true });
    writeFileSync(
      DEFAULT_DURABLE_PATH,
      "## Memory facts\n\n- **[h_dur_global]** (importance 0.50) g\n  - evidence: e\n",
    );
    writeFileSync(
      join(PROJECT_DURABLE_DIR, "other-project.md"),
      "## Memory facts\n\n- **[h_dur_p]** (importance 0.50) p\n  - evidence: e\n",
    );
    mkdirSync(join(PROJECT_DURABLE_DIR, "broken.md"));
    try {
      const f = makeFakePi([]);
      await runHarnessCommand(f.pi, `serve --durable --port ${await freePort()}`, f.ctx() as never);
      const info = f.notifications.find((n) => n.level === "info")!;
      expect(info.msg).toContain("Durable layers (read-only rows, read at start): 2 file(s).");
      const warning = f.notifications.find((n) => n.level === "warning")!; // the reuse path is not taken here
      expect(warning.msg).toMatch(/1 durable layer file\(s\) could not be read/);
      expect(warning.msg).toContain(join(PROJECT_DURABLE_DIR, "broken.md"));
      const data = await getJson(getViewerServer()!.url, "/api/items?source=durable");
      expect(idsOf(data).sort()).toEqual(["h_dur_global", "h_dur_p"]);
      const rows = (data.groups as Array<{ items: ViewerItem[] }>).flatMap((g) => g.items);
      expect(rows.map((r) => r.layer).sort()).toEqual(["global", "other-project"]);
      expect(rows[1]).toMatchObject({ scope: "project", project: "other-project", readOnly: true });
    } finally {
      rmSync(DEFAULT_DURABLE_PATH, { force: true });
      rmSync(PROJECT_DURABLE_DIR, { recursive: true, force: true });
    }
  });

  it("the page's move button follows crossModel.enabled of the session's config", async () => {
    const config = join(homedir(), ".pi", "agent", "harness.json");
    mkdirSync(join(homedir(), ".pi", "agent"), { recursive: true });
    writeFileSync(config, JSON.stringify({ crossModel: { enabled: false } }));
    try {
      resetConfigCache();
      const f = makeFakePi([]);
      await runHarnessCommand(f.pi, `serve --port ${await freePort()}`, f.ctx() as never);
      const html = await (await fetch(`${getViewerServer()!.url}/`)).text();
      const meta = JSON.parse(/id="harness-meta"[^>]*>([^<]*)</.exec(html)![1]!);
      expect(meta.crossModelEnabled).toBe(false);
      expect(
        (
          await post(
            getViewerServer()!.url,
            '{"action":"move","id":"h_live_1","audience":"shared"}',
          )
        ).status,
      ).toBe(409);
    } finally {
      rmSync(config, { force: true });
    }
  });

  it("completes the flags and the stop positional", () => {
    const flags = harnessCompletions("serve ") as Array<{ value: string }>;
    expect(flags.map((f) => f.value)).toEqual([
      "serve --port",
      "serve --host",
      "serve --no-open",
      "serve --durable",
      "serve --include-inactive",
      "serve --no-evidence",
    ]);
    expect(
      (harnessCompletions("serve st") as Array<{ value: string }>).map((f) => f.value),
    ).toEqual(["serve stop"]);
    expect(harnessCompletions("serve stop ")).toBeNull();
    expect(harnessCompletions("serve --port ")).toBeNull();
    expect(
      (harnessCompletions("serve --durable ") as Array<{ value: string }>).map((f) => f.value),
    ).not.toContain("serve --durable");
  });

  it("session_shutdown stops a running viewer (the entry registers the hook)", async () => {
    const f = makeFakePi([]);
    continualHarness(f.pi);
    expect(f.handlers.get("session_shutdown")).toHaveLength(1);
    await runHarnessCommand(f.pi, `serve --port ${await freePort()}`, f.ctx() as never);
    const url = getViewerServer()!.url;
    await f.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
    expect(getViewerServer()).toBeUndefined();
    await expect(fetch(`${url}/`)).rejects.toThrow();
    await f.fire("session_shutdown"); // idempotent
  });
});
