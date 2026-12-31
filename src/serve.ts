// /harness serve (0.30.0) — the store viewer's server half: a loopback-only
// HTTP server inside the running pi session. `GET /` is the page
// (src/viewer-page.ts), `GET /api/items` the view model (src/viewer.ts), and
// `POST /api/action` the one write path. Every write is ONE `applyDeltas`
// batch over the session's own `makePersist(pi)`, so it lands on the session
// branch exactly like a slash command's write: one `harness-state` entry with
// its MutationAudit, `/tree`-rollback-able. The viewer keeps no audit of its
// own and writes nothing to disk.
//
// Threat model and guards (every one is pinned by test/serve.test.ts):
//  - Bind 127.0.0.1 only. `--host` cannot widen this.
//  - The Host header of every request must be 127.0.0.1, localhost or [::1]
//    with this server's port. Anything else is 403: that is the DNS-rebinding
//    guard (a page on another origin that resolves its own name to the
//    loopback address still sends ITS name in Host).
//  - A POST must carry `Content-Type: application/json` and an Origin equal
//    to `http://<host>:<port>` or none at all. A cross-site form post
//    (text/plain) and a cross-origin fetch (preflight) both fail here.
//  - Bodies are capped at MAX_ACTION_BODY_BYTES; the shape is validated field
//    by field (unknown fields are refused).
//  - GET never mutates. Durable-only rows are read-only (405). The viewer
//    deletes agent-authored items only: an owner-authored one is refused (403).

import { readdir, readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { CROSS_MODEL_DISABLED_MESSAGE } from "./audience.js";
import { applyDeltas, getState, parseDurable, type LayerPaths, type PersistFn } from "./store.js";
import type { ScopeInfo } from "./store.js";
import { MAX_CONTENT_CHARS } from "./schemas.js";
import {
  MAX_ACTION_BODY_BYTES,
  VIEWER_CSP,
  ViewerActionError,
  ViewerQueryError,
  appliedForViewer,
  buildViewerItems,
  groupViewerItems,
  listOwners,
  parseViewerAction,
  parseViewerQuery,
  resolveDurableScope,
  selectViewerItems,
  sortViewerItems,
  summarizeViewerItems,
  toJsonSafe,
  viewerDelta,
  type DurableLayer,
  type ViewerAction,
  type ViewerSourceOptions,
} from "./viewer.js";
import { renderViewerPage } from "./viewer-page.js";

/** The address the viewer binds. The only one, ever (see the file comment). */
export const VIEWER_BIND_HOST = "127.0.0.1";

const HTML_TYPE = "text/html; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

/** How far past the 64 KiB action cap an oversized body is still drained. The
 *  normal case (a client that sends its body and then reads the 413) stays
 *  intact; an endless or hostile local stream is cut off after this many
 *  surplus bytes instead of pinning the handler until the socket times out. */
export const MAX_DRAIN_BYTES = 256 * 1024;

/** Headers of every response: the page's policy (header AND meta on `/`), no
 *  content sniffing, no referrer leak, nothing cached (the data is live). */
const BASE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": VIEWER_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

/** The owner's side of the delete rule. */
export const viewerOwnerDeleteMessage = (id: string): string =>
  `${id} is owner-authored (trusted): the viewer deletes agent-authored items only. ` +
  "Drop it from a pi session instead (a harness_mutate delete, or /refine) so the removal lands on a session branch.";

// ---- pure request guards --------------------------------------------------------

/** True for a Host header naming this server on a loopback address:
 *  `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (any case).
 *
 *  `[::1]` is deliberately listed although the server binds `127.0.0.1` only:
 *  an IPv6 client cannot reach it today, and if the bind ever widens to the
 *  IPv6 loopback this guard already names it. A non-loopback Host is refused
 *  either way. */
export function isAllowedHost(header: string | undefined, port: number): boolean {
  const m = /^(.+):(\d+)$/.exec(header ?? "");
  if (!m) return false;
  const host = m[1]!.toLowerCase();
  return (
    (host === "127.0.0.1" || host === "localhost" || host === "[::1]") && Number(m[2]) === port
  );
}

/** True when the request is same-origin: no Origin header (a same-origin GET,
 *  a non-browser client) or exactly `http://<host>` for the Host it sent. */
export function isSameOrigin(origin: string | string[] | undefined, host: string): boolean {
  const value = Array.isArray(origin) ? origin[0] : origin;
  return value === undefined || value.toLowerCase() === `http://${host.toLowerCase()}`;
}

/** `application/json`, with or without parameters (`; charset=utf-8`). */
export function isJsonContentType(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  const mediaType = typeof value === "string" ? value.split(";", 1)[0]!.trim().toLowerCase() : "";
  return mediaType === "application/json";
}

// ---- durable layers --------------------------------------------------------------

/** What `--durable` adds: every layer file read once at server start. */
export interface DurableLoad {
  layers: DurableLayer[];
  /** Layers that exist but could not be read (EACCES, EISDIR, …). A missing
   *  file is the normal fresh-install state and is not an error. */
  readErrors: Array<{ path: string; error: string }>;
}

async function readLayer(path: string): Promise<{ text: string; mtimeMs: number } | null> {
  try {
    const [text, st] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { text, mtimeMs: st.mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Read the global layer and every `<slug>.md` of the project directory,
 *  parsed and scope-resolved the way a layered import reads them (the layer
 *  a line sits in decides the scope of an untagged item). Unreadable layers
 *  are skipped and reported — one bad file must not hide the healthy ones. */
export async function loadDurableLayers(paths: LayerPaths): Promise<DurableLoad> {
  const layers: DurableLayer[] = [];
  const readErrors: Array<{ path: string; error: string }> = [];
  const add = async (path: string, label: string, def: ScopeInfo): Promise<void> => {
    try {
      const file = await readLayer(path);
      if (file === null) return;
      layers.push({
        label,
        mtimeMs: file.mtimeMs,
        items: parseDurable(file.text).map((p) => resolveDurableScope(p, def)),
      });
    } catch (err) {
      readErrors.push({ path, error: (err as Error).message });
    }
  };
  await add(paths.globalPath, "global", { scope: "global" });
  let names: string[] = [];
  try {
    names = (await readdir(paths.projectDir)).filter((n) => n.endsWith(".md")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      readErrors.push({ path: paths.projectDir, error: (err as Error).message });
    }
  }
  for (const name of names) {
    const slug = name.slice(0, -".md".length);
    await add(join(paths.projectDir, name), slug, { scope: "project", project: slug });
  }
  return { layers, readErrors };
}

// ---- actions --------------------------------------------------------------------

export interface ActionContext {
  persist: PersistFn;
  /** Ids named by the loaded durable layers (live or not). */
  durableIds: ReadonlySet<string>;
  crossModelEnabled: boolean;
  sourceOptions: ViewerSourceOptions;
}

export interface ActionResult {
  status: number;
  body: Record<string, unknown>;
}

const refused = (status: number, error: string): ActionResult => ({
  status,
  body: { ok: false, error },
});

/** Look the id up in the LIVE store and apply the action as one audited
 *  `applyDeltas` batch. The actor is deliberately `undefined` and no
 *  `authoredBy` is passed: this is an OWNER surface, so `applyOne` never
 *  stamps provenance (a trusted item stays trusted, an agent-authored one
 *  stays unverified) and the audit entry carries no model as actor — the
 *  same contract as `/harness move` and `/harness share --all`. `applyDeltas`
 *  rolls the store back itself when the persist fails, and rethrows. */
export function performAction(action: ViewerAction, ctx: ActionContext): ActionResult {
  const item = getState().items.find((i) => i.id === action.id);
  if (!item) {
    return ctx.durableIds.has(action.id)
      ? refused(
          405,
          `${action.id} is in a durable layer, not in this session's store, so it is read-only here. Import it (/harness import) to edit it.`,
        )
      : refused(404, `no harness item with id ${action.id}`);
  }
  if (action.action === "delete" && item.provenance !== "agent") {
    return refused(403, viewerOwnerDeleteMessage(action.id));
  }
  if (action.action === "move" && !ctx.crossModelEnabled) {
    return refused(409, CROSS_MODEL_DISABLED_MESSAGE);
  }
  const applied = applyDeltas([viewerDelta(action, item)], ctx.persist, undefined)[0]!;
  const view = appliedForViewer(applied, ctx.sourceOptions);
  return {
    status: 200,
    body: {
      ok: true,
      action: action.action,
      applied: view,
      // An update is the only delta the viewer applies; a delete has no row left.
      item: view.op === "update" ? view.after : null,
    },
  };
}

// ---- HTTP ----------------------------------------------------------------------------

class HttpError extends Error {
  /** The response must end the connection: used when the request body was
   *  cut off mid-stream, so a keep-alive client cannot read the unread rest
   *  of that body as its next request (review round 2 of #67). */
  readonly closeConnection: boolean;

  constructor(
    readonly status: number,
    message: string,
    opts: { closeConnection?: boolean } = {},
  ) {
    super(message);
    this.closeConnection = opts.closeConnection === true;
  }
}

interface RequestContext extends ActionContext {
  port: number;
  page: string;
  layers: DurableLayer[];
  /** Surfaces an unexpected server-side failure in the session (never used
   *  for a request that was merely refused). */
  onError: ((message: string) => void) | undefined;
}

function send(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  closeConnection = false,
): void {
  // The client went away mid-request: there is nobody to answer.
  if (res.destroyed) return;
  res.writeHead(status, {
    ...BASE_HEADERS,
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    ...(closeConnection ? { Connection: "close" } : {}),
  });
  res.end(body);
}

const sendJson = (
  res: ServerResponse,
  status: number,
  body: unknown,
  closeConnection = false,
): void => send(res, status, JSON_TYPE, toJsonSafe(body), closeConnection);

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  let drained = 0;
  let tooLarge = false;
  let cutOff = false;
  // Leaving the default async iterator early (`break`) destroys the request
  // stream. That is intended here: the body is cut off and the 413 goes out
  // with `Connection: close`. A raw-socket probe against 0.30.0 (6/6 runs, 1 MiB
  // eager writer) showed the 413 always arrives before the reset, so
  // `destroyOnReturn:false` is NOT needed; the post-release review's ECANCELED
  // came from Node's http client discarding a received answer on reset.
  const iterator = req[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      const buf: Buffer = next.value;
      if (tooLarge) {
        // Keep draining so the client still reads the 413, but not without
        // end: a hostile local stream must not pin this handler until the
        // socket times out (review of #67). Past the drain cap the rest of
        // the body is ignored and the 413 goes out over the open socket.
        drained += buf.length;
        if (drained > MAX_DRAIN_BYTES) {
          cutOff = true;
          break;
        }
        continue;
      }
      size += buf.length;
      if (size > MAX_ACTION_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        continue;
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (tooLarge) {
      // The cut-off was ours (drain cap): the verdict is already 413, not 400.
      throw new HttpError(413, `body larger than ${MAX_ACTION_BODY_BYTES} bytes`, {
        closeConnection: true,
      });
    }
    throw new HttpError(400, `request body aborted (${(err as Error).message})`);
  } finally {
    // Always release the stream's listeners. Leaving the loop without this
    // kept four listeners (`close`/`end`/`error`/`readable`) on the request.
    if (cutOff) await iterator.return?.();
  }
  if (tooLarge) {
    throw new HttpError(413, `body larger than ${MAX_ACTION_BODY_BYTES} bytes`, {
      closeConnection: cutOff,
    });
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

async function handleAction(
  req: IncomingMessage,
  res: ServerResponse,
  host: string,
  ctx: RequestContext,
) {
  if (!isSameOrigin(req.headers.origin, host)) {
    throw new HttpError(403, "refusing: the request's Origin is not this server");
  }
  if (!isJsonContentType(req.headers["content-type"])) {
    throw new HttpError(403, "refusing: a write needs Content-Type application/json");
  }
  const action = parseViewerAction(await readBody(req));
  try {
    const result = performAction(action, ctx);
    sendJson(res, result.status, result.body);
  } catch (err) {
    // applyDeltas already put the store back; the branch never saw the write.
    ctx.onError?.(
      `store viewer: a write was not applied because the session could not record it: ${(err as Error).message}`,
    );
    throw new HttpError(
      500,
      `the session could not record the write (${(err as Error).message}); nothing was changed`,
    );
  }
}

function handleItems(res: ServerResponse, search: string, ctx: RequestContext): void {
  const query = parseViewerQuery(new URLSearchParams(search));
  const items = buildViewerItems(getState().items, ctx.layers, ctx.sourceOptions);
  const selected = sortViewerItems(selectViewerItems(items, query), query.sort);
  sendJson(res, 200, {
    ok: true,
    generatedAt: new Date().toISOString(),
    total: items.length,
    counts: summarizeViewerItems(items),
    projects: [...new Set(items.flatMap((i) => (i.project ? [i.project] : [])))].sort(),
    owners: listOwners(items),
    durableCount: items.filter((i) => i.source === "durable").length,
    durableLayers: ctx.layers.length,
    groups: groupViewerItems(selected, query.group),
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
): Promise<void> {
  try {
    // A missing Host header (HTTP/1.0) can never name this server.
    const host = req.headers.host ?? "";
    if (!isAllowedHost(host, ctx.port)) {
      throw new HttpError(
        403,
        "refusing: the Host header is not a loopback address of this server",
      );
    }
    // Cut at the FIRST `?` only: a query string may itself contain `?`
    // (a search for "a?b"), which `split("?", 2)` used to truncate (review
    // of #67).
    const url = req.url ?? "/";
    const searchIdx = url.indexOf("?");
    const path = searchIdx === -1 ? url : url.slice(0, searchIdx);
    const search = searchIdx === -1 ? "" : url.slice(searchIdx + 1);
    if (path === "/api/items") {
      if (req.method !== "GET") throw new HttpError(405, "/api/items answers GET only");
      handleItems(res, search, ctx);
    } else if (path === "/api/action") {
      if (req.method !== "POST") throw new HttpError(405, "/api/action takes POST only");
      await handleAction(req, res, host, ctx);
    } else if (path === "/") {
      if (req.method !== "GET") throw new HttpError(405, "/ answers GET only");
      send(res, 200, HTML_TYPE, ctx.page);
    } else if (path === "/favicon.ico" && req.method === "GET") {
      send(res, 204, "text/plain", "");
    } else {
      throw new HttpError(404, "not found");
    }
  } catch (err) {
    const status = refusedStatus(err);
    if (status !== undefined) {
      sendJson(
        res,
        status,
        { ok: false, error: (err as Error).message },
        err instanceof HttpError && err.closeConnection,
      );
      return;
    }
    // A bug in the read path (a corrupt live item), not a refused request.
    ctx.onError?.(`store viewer: unexpected request failure: ${(err as Error).message}`);
    sendJson(res, 500, { ok: false, error: (err as Error).message });
  }
}

/** The HTTP status of a request the server REFUSES (as opposed to a failure
 *  it did not anticipate). */
function refusedStatus(err: unknown): number | undefined {
  if (
    err instanceof HttpError ||
    err instanceof ViewerQueryError ||
    err instanceof ViewerActionError
  ) {
    return err.status;
  }
  return undefined;
}

// ---- lifecycle -------------------------------------------------------------------------

export interface ViewerServerOptions {
  /** The session's persist callback (`makePersist(pi)`). */
  persist: PersistFn;
  /** The session's project slug (labels the page). */
  slug: string;
  /** 0 (default) lets the OS pick a free port. */
  port?: number;
  includeInactive?: boolean;
  includeEvidence?: boolean;
  /** Layers from `loadDurableLayers` (`--durable`); absent = live store only. */
  durable?: DurableLoad;
  /** `crossModel.enabled` of the session's config. */
  crossModelEnabled: boolean;
  /** The command line the server was started with (`/harness serve` minus
   *  the subcommand): the "already running" message repeats it. */
  flags?: string[];
  onError?: (message: string) => void;
  /** Opens the URL in a browser once the server listens. pi gives extensions
   *  no such hook, so the command passes none and only prints the URL. */
  open?: (url: string) => void;
}

export interface ViewerServer {
  /** `http://127.0.0.1:<port>` — open this in a browser. */
  url: string;
  port: number;
  readErrors: ReadonlyArray<{ path: string; error: string }>;
  /** The flags it was started with. */
  flags: string[];
  /** Stops the server; the port is free once this resolves. */
  close(): Promise<void>;
}

let running: ViewerServer | undefined;

/** The running server, if the session started one. */
export function getViewerServer(): ViewerServer | undefined {
  return running;
}

/** Stop the running server (idempotent). Returns whether one was running.
 *
 *  A start that is still in flight counts as running: without this, a stop
 *  during `listen()` returned false, and the server then registered and
 *  outlived the session (session_shutdown hit exactly that; post-release
 *  review of 0.30.0). */
export async function stopViewerServer(): Promise<boolean> {
  if (starting) await starting.catch(() => undefined);
  const server = running;
  if (!server) return false;
  running = undefined;
  await server.close();
  return true;
}

/** Start the viewer on the loopback address. Resolves once the port is
 *  bound; rejects (EADDRINUSE, …) when it cannot be.
 *
 *  Two overlapping starts (a double Enter, key repeat) used to race: both saw
 *  `running === undefined`, the second's `stopViewerServer()` ran while the
 *  first was still inside `listen()`, so the first server was never registered
 *  and its port could never be stopped. A start now holds a lock until it has
 *  registered its handle; a second call returns the SAME promise (same
 *  server) instead of starting another. */
let starting: Promise<ViewerServer> | undefined;

export async function startViewerServer(options: ViewerServerOptions): Promise<ViewerServer> {
  if (starting) return starting;
  starting = startViewerServerUnlocked(options).finally(() => {
    starting = undefined;
  });
  return starting;
}

async function startViewerServerUnlocked(options: ViewerServerOptions): Promise<ViewerServer> {
  // The previous server, if any, is closed only AFTER the new one is bound: a
  // replacement that fails (`--port` taken) must not take the healthy viewer
  // down with it (post-release review of 0.30.0).
  const previous = running;
  running = undefined;
  const layers = options.durable?.layers ?? [];
  const readErrors = options.durable?.readErrors ?? [];
  const sourceOptions: ViewerSourceOptions = {
    includeInactive: options.includeInactive === true,
    includeEvidence: options.includeEvidence !== false,
  };
  const page = renderViewerPage({
    slug: options.slug,
    startedAt: new Date().toISOString(),
    includeInactive: sourceOptions.includeInactive === true,
    includeEvidence: sourceOptions.includeEvidence === true,
    durable: layers.length > 0,
    crossModelEnabled: options.crossModelEnabled,
    maxContentChars: MAX_CONTENT_CHARS,
  });
  const ctx: RequestContext = {
    port: options.port ?? 0,
    page,
    layers,
    persist: options.persist,
    durableIds: new Set(layers.flatMap((l) => l.items.flatMap((p) => (p.id ? [p.id] : [])))),
    crossModelEnabled: options.crossModelEnabled,
    sourceOptions,
    onError: options.onError,
  };
  const server = createServer((req, res) => {
    void handle(req, res, ctx);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(ctx.port, VIEWER_BIND_HOST, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    // The replacement could not bind: put the healthy previous server back
    // in charge, so the session keeps a viewer it can still stop.
    running = previous;
    throw err;
  }
  const address = server.address();
  ctx.port = typeof address === "object" && address !== null ? address.port : ctx.port;
  let closing: Promise<void> | undefined;
  const serverHandle: ViewerServer = {
    url: `http://${VIEWER_BIND_HOST}:${ctx.port}`,
    port: ctx.port,
    readErrors,
    flags: options.flags ?? [],
    // Idempotent: a second call returns the promise of the first. `running` is
    // cleared HERE as well as in stopViewerServer(): a caller that closes the
    // handle directly must not leave a stale server behind that the next
    // `/harness serve` reports as running (review of #67).
    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        if (running === serverHandle) running = undefined;
        server.close((err) => (err ? reject(err) : resolve()));
        // Keep-alive connections of a browser tab would hold the port.
        server.closeAllConnections();
      })),
  };
  running = serverHandle;
  options.open?.(serverHandle.url);
  // Now that the new server listens, retire the old one.
  await previous?.close();
  return serverHandle;
}
