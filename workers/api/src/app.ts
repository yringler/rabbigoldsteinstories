/**
 * goldstein-api request and cron handlers, independent of bindings (tests pass a fake KV).
 *
 * Routes (reached on every site through its Worker's service binding, same origin, no CORS):
 *   GET /playlists/index.json            clock: 7 past + current edition (future ones are private)
 *   GET /playlists/editions/<id>.json    one edition (tombstoned against the current pool); only
 *                                        ids listed in index.json (past 7 + current), else 404
 *   GET /playlists/tonight.json          the current edition
 *   GET /playlists/history.json          the 7 editions before it, newest first
 *   GET /playlists/hls/<id>/<type>.m3u8  one playlist as one HLS stream (?v=clean: the AI-cleaned
 *                                        copy; ?k=: content key, 404 when stale); same editions as
 *                                        editions/<id>.json, else 404
 *   GET /api/health                      pool hash, edition counts
 * Cron (hourly): ensureRunway — generate missing/stale editions up to 14 days ahead, never
 * touching editions that start within 24 hours.
 *
 * Every served playlist gets an `hls` field when all its items have HLS files (docs/design/hls.md
 * §4). It is computed here at serve time and never stored, so a playlist gains a stream as soon as
 * the batch has encoded its last item.
 */
import type { HlsIndex, HlsVariant, UnitPool } from "@goldstein/data";
import {
  editionById,
  hlsPlan,
  stitchM3u8,
  type Edition,
  type HlsIdx,
  type Playlist,
} from "@goldstein/playlists";
import { sha256Hex } from "@goldstein/playlists/engine";
import {
  buildViews,
  ensureRunway,
  RECIPES,
  tombstone,
  type EditionStore,
  type Overrides,
} from "@goldstein/playlists/engine";

export interface KVLike {
  get(key: string, options: { type: "json"; cacheTtl?: number }): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface Deps {
  kv: KVLike;
  pool: UnitPool;
  overrides: Overrides;
  log?: (msg: string) => void;
  /** Which recordings have HLS files (generated/hls.json). Absent = none: no stream anywhere. */
  hls?: HlsIndex;
  /** Fetches an `<id>.idx.json` from the media host (tests pass a fake). Default: global fetch. */
  fetchIdx?: (url: string) => Promise<Response>;
}

/** Editions are kept a year (cooldowns read 45 days back). */
const EDITION_TTL_SEC = 400 * 86_400;

/** cacheTtl: seconds KV may serve a cached read (KV minimum 30); omit it for reads that follow writes (cron). */
export function kvStore(kv: KVLike, cacheTtl?: number): EditionStore {
  const opts =
    cacheTtl === undefined
      ? { type: "json" as const }
      : { type: "json" as const, cacheTtl: Math.max(30, cacheTtl) };
  return {
    get: async (id) => ((await kv.get(`edition:${id}`, opts)) as Edition | null) ?? null,
    put: async (e) =>
      kv.put(`edition:${e.date}`, JSON.stringify(e), { expirationTtl: EDITION_TTL_SEC }),
  };
}

const SHORT = "public, max-age=300, stale-while-revalidate=3600";
/** Editions are tombstoned at read time, so a removal must reach visitors within minutes. */
const LONG = "public, max-age=300, stale-while-revalidate=600";
/** Cold start: one request fills the runway; the others get 503 for this long. */
const FILL_LOCK_KEY = "lock:fill";
const FILL_LOCK_TTL_SEC = 60;

function json(body: unknown, cache: string, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cache,
      "x-content-type-options": "nosniff",
    },
  });
}

/** A stitched .m3u8 is only useful while its edition is servable (current + 7 nights). */
const HLS_TTL_SEC = 10 * 86_400;

/**
 * Hash of what a playlist's stream is built from (the items' cuts and their HLS totals). It is the
 * `k` in the stream URL and part of the KV key, so a tombstoned item or a newly encoded variant
 * gives a new URL: an edition JSON never points at a cached .m3u8 with other offsets.
 */
function hlsKey(p: Playlist, hls: HlsIndex): string {
  const basis = p.items.map((i) => [i.id, i.start_sec, i.end_sec, hls.items[i.id]]);
  return sha256Hex(JSON.stringify([hls.version, basis])).slice(0, 16);
}

/** The playlist with its serve-time `hls` field (or without one, when any item lacks HLS). */
function withHls(p: Playlist, hls: HlsIndex | undefined): Playlist {
  const plan = hls && hlsPlan(p.items, hls, "audio");
  if (!hls || !plan) return p;
  const url = `/playlists/hls/${p.id}.m3u8?k=${hlsKey(p, hls)}`;
  return {
    ...p,
    hls: {
      url,
      ...(hlsPlan(p.items, hls, "audio_clean") ? { clean_url: `${url}&v=clean` } : {}),
      offsets: plan.offsets,
      total: plan.total,
    },
  };
}

function serve(e: Edition, deps: Deps): Edition {
  return { ...e, playlists: e.playlists.map((p) => withHls(p, deps.hls)) };
}

/**
 * The .m3u8 for one served playlist, or null when it has no stream for this variant, or when `k`
 * (from an older edition JSON) no longer matches what the playlist is built from: that client then
 * falls back to its MP3s instead of mapping its offsets onto other items. Cached in KV by hlsKey.
 */
async function hlsText(
  p: Playlist,
  variant: HlsVariant,
  k: string | null,
  deps: Deps,
): Promise<string | null> {
  const hls = deps.hls;
  const plan = hls && hlsPlan(p.items, hls, variant);
  if (!hls || !plan) return null;
  const hash = hlsKey(p, hls);
  if (k !== null && k !== hash) return null;
  const key = `hls:${p.id}:${variant}:${hash}`;
  const cached = await deps.kv.get(key, { type: "json", cacheTtl: 300 });
  if (typeof cached === "string") return cached;

  const get = deps.fetchIdx ?? ((u: string) => fetch(u));
  const ids = [...new Set(p.items.map((i) => i.id))];
  const idxs = await Promise.all(
    ids.map(async (id) => {
      const r = await get(`${hls.base}${variant}/${id}.idx.json`);
      if (!r.ok) throw new Error(`idx ${variant}/${id}: HTTP ${r.status}`);
      return [id, (await r.json()) as HlsIdx] as const;
    }),
  );
  const text = stitchM3u8(p.items, new Map(idxs), plan, variant, hls.base);
  await deps.kv.put(key, JSON.stringify(text), { expirationTtl: HLS_TTL_SEC });
  return text;
}

export async function runCron(deps: Deps, now = new Date()) {
  // Writes must not use a cached read, or a just-written edition could be regenerated.
  const store = kvStore(deps.kv);
  return ensureRunway({
    store,
    pool: deps.pool,
    recipes: RECIPES,
    overrides: deps.overrides,
    now,
    ...(deps.log ? { log: deps.log } : {}),
  });
}

export async function handle(request: Request, deps: Deps, now = new Date()): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD")
    return json({ error: "method not allowed" }, "no-store", 405);
  const store = kvStore(deps.kv, 60);
  const path = url.pathname;

  if (path === "/api/health") {
    const views = await buildViews(store, deps.pool, now, deps.overrides);
    return json(
      {
        ok: true,
        pool_hash: deps.pool.pool_hash,
        units: deps.pool.units.length,
        editions: views.index.editions.length,
        current: views.current?.date ?? null,
      },
      "no-store",
    );
  }
  if (!path.startsWith("/playlists/")) return json({ error: "not found" }, "no-store", 404);

  let views = await buildViews(store, deps.pool, now, deps.overrides);
  if (!views.current) {
    // First request after a fresh deploy, before the cron has run. One request fills the
    // runway; while its lock is set, the others get a short 503 (clients fall back to their
    // cached copy, or retry), instead of every concurrent request generating 15 editions.
    const locked = await deps.kv.get(FILL_LOCK_KEY, { type: "json" });
    if (locked && Number(locked) > now.getTime() - FILL_LOCK_TTL_SEC * 1000) {
      return new Response(JSON.stringify({ error: "playlists are being prepared" }), {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": "10",
        },
      });
    }
    await deps.kv.put(FILL_LOCK_KEY, JSON.stringify(now.getTime()), {
      expirationTtl: FILL_LOCK_TTL_SEC,
    });
    await runCron(deps, now);
    views = await buildViews(kvStore(deps.kv), deps.pool, now, deps.overrides);
  }
  const file = path.slice("/playlists/".length);
  if (file === "index.json") return json(views.index, SHORT);
  if (file === "tonight.json")
    return views.current
      ? json(serve(views.current, deps), SHORT)
      : json({ error: "no edition" }, "no-store", 404);
  if (file === "history.json")
    return json({ nights: views.history.nights.map((e) => serve(e, deps)) }, SHORT);
  // Only published nights (past 7 + current): no browsing ahead, nothing older than history.
  const served = async (id: string | undefined) => {
    if (!id || !editionById(id) || !views.index.editions.some((e) => e.date === id)) return null;
    const e = await store.get(id);
    return e && tombstone(e, deps.pool, deps.overrides);
  };
  const m = /^editions\/([0-9]{4}-[0-9]{2}-[0-9]{2}(?:-pm)?)\.json$/.exec(file);
  if (m) {
    const e = await served(m[1]);
    if (e) return json(serve(e, deps), LONG);
  }
  const h = /^hls\/([0-9]{4}-[0-9]{2}-[0-9]{2}(?:-pm)?)\/([a-z0-9_-]+)\.m3u8$/.exec(file);
  if (h) {
    const p = (await served(h[1]))?.playlists.find((x) => x.type === h[2]);
    const variant = url.searchParams.get("v") === "clean" ? "audio_clean" : "audio";
    let text: string | null;
    try {
      text = p ? await hlsText(p, variant, url.searchParams.get("k"), deps) : null;
    } catch (err) {
      // An idx file missing or unreadable on the media host: the site falls back to the MP3s (H12).
      deps.log?.(`hls ${file}: ${String(err)}`);
      return json({ error: "stream unavailable" }, "no-store", 502);
    }
    if (text !== null)
      return new Response(text, {
        headers: {
          "content-type": "application/vnd.apple.mpegurl",
          "cache-control": SHORT,
          "x-content-type-options": "nosniff",
        },
      });
  }
  return json({ error: "not found" }, "public, max-age=60", 404);
}
