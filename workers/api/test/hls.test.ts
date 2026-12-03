/** The serve-time `hls` field and the /playlists/hls/<edition>/<type>.m3u8 route (docs/design/hls.md §4). */
import { describe, expect, it } from "vitest";
import type { HlsIndex } from "@goldstein/data";
import type { Edition, HistoryFile, HlsIdx } from "@goldstein/playlists";
import { fakePool } from "@goldstein/playlists/testing";
import { handle, runCron, type Deps, type KVLike } from "../src/app.ts";

const F = 24576;
const SR = 48000;
const BASE = "https://media.example/goldstein/hls/v1/";

function fakeKv(): KVLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k) => (data.has(k) ? JSON.parse(data.get(k)!) : null),
    put: async (k, v) => void data.set(k, v),
  };
}

const pool = fakePool(600, 10);
const now = new Date("2026-11-25T20:00:00Z");

/** Every recording in the pool, a little longer than its longest track; `clean` adds audio_clean. */
function indexFor(clean: boolean, except: string[] = []): HlsIndex {
  const items: HlsIndex["items"] = {};
  for (const t of pool.units.flatMap((u) => u.tracks)) {
    if (except.includes(t.id)) continue;
    const total = Math.max(items[t.id]?.audio ?? 0, Math.ceil(t.end_sec * SR) + 500);
    items[t.id] = clean ? { audio: total, audio_clean: total - 200 } : { audio: total };
  }
  return { version: "v1", frag: F, sr: SR, base: BASE, items };
}

/** Serves `<variant>/<id>.idx.json` for any id in the index; counts requests. */
function fakeIdx(hls: HlsIndex) {
  const calls: string[] = [];
  const fetchIdx = async (url: string) => {
    calls.push(url);
    const m = /\/(audio|audio_clean)\/([0-9a-z]+)\.idx\.json$/.exec(url);
    const total = m ? hls.items[m[2]!]?.[m[1] as "audio" | "audio_clean"] : undefined;
    if (total === undefined) return new Response("no", { status: 404 });
    const idx: HlsIdx = {
      v: 1,
      sr: SR,
      frag: F,
      init: 857,
      total_samples: total,
      sizes: Array.from({ length: Math.ceil(total / F) }, (_, k) => 4000 + (k % 7)),
    };
    return Response.json(idx);
  };
  return { calls, fetchIdx };
}

async function setup(hls?: HlsIndex) {
  const kv = fakeKv();
  for (let d = 2; d >= 0; d--)
    await runCron({ kv, pool, overrides: {} }, new Date(now.getTime() - d * 86_400_000));
  const idx = hls ? fakeIdx(hls) : null;
  const deps: Deps = {
    kv,
    pool,
    overrides: {},
    ...(hls ? { hls } : {}),
    ...(idx ? { fetchIdx: idx.fetchIdx } : {}),
  };
  const get = (path: string) => handle(new Request(`https://kids.example${path}`), deps, now);
  const tonight = (await (await get("/playlists/tonight.json")).json()) as Edition;
  return { kv, get, tonight, calls: idx?.calls ?? [] };
}

const extinf = (text: string) => text.split("\n").filter((l) => l.startsWith("#EXTINF"));

describe("HLS in goldstein-api", () => {
  it("without an HLS index: no hls field and no stream (sites behave as before)", async () => {
    const { get, tonight } = await setup();
    for (const p of tonight.playlists) expect("hls" in p).toBe(false);
    const p = tonight.playlists[0]!;
    expect((await get(`/playlists/hls/${p.id}.m3u8`)).status).toBe(404);
  });

  it("adds hls to every served playlist (tonight, editions, history) and never stores it", async () => {
    const { kv, get, tonight } = await setup(indexFor(false));
    const stored = kv.data.get("edition:2026-11-25")!;
    const edition = (await (await get("/playlists/editions/2026-11-25.json")).json()) as Edition;
    const history = (await (await get("/playlists/history.json")).json()) as HistoryFile;
    expect(history.nights.length).toBeGreaterThan(0);
    for (const e of [tonight, edition, ...history.nights]) {
      for (const p of e.playlists) {
        expect(p.hls?.url).toMatch(
          new RegExp(`^/playlists/hls/${e.date}/${p.type}\\.m3u8\\?k=[0-9a-f]{16}$`),
        );
        expect(p.hls && "clean_url" in p.hls).toBe(false);
        expect(p.hls?.offsets).toHaveLength(p.items.length);
        expect(p.hls?.offsets[0]).toBe(0);
        // Rounded outward: never shorter than the items, at most one fragment longer per item.
        const sum = p.items.reduce((s, i) => s + i.end_sec - i.start_sec, 0);
        expect(p.hls!.total).toBeGreaterThanOrEqual(sum - 1e-6);
        expect(p.hls!.total).toBeLessThanOrEqual(sum + (p.items.length * 2 * F) / SR);
      }
    }
    expect(stored).not.toContain('"hls"');
    expect(kv.data.get("edition:2026-11-25")).toBe(stored);
  });

  it("serves the .m3u8 with the right headers, matching the offsets, and caches it in KV", async () => {
    const { kv, get, tonight, calls } = await setup(indexFor(false));
    const p = tonight.playlists[0]!;
    const r = await get(p.hls!.url);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(r.headers.get("cache-control")).toBe("public, max-age=300, stale-while-revalidate=3600");
    const text = await r.text();
    expect(text.startsWith("#EXTM3U\n")).toBe(true);
    expect(text.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true);
    expect(text.split("#EXT-X-MAP:").length - 1).toBe(p.items.length);
    expect(text.split("#EXT-X-DISCONTINUITY").length - 1).toBe(p.items.length - 1);
    const sum = extinf(text).reduce((s, l) => s + Number(l.slice(8, -1)), 0);
    expect(sum).toBeCloseTo(p.hls!.total, 3);
    expect(calls).toHaveLength(new Set(p.items.map((i) => i.id)).size);
    expect([...kv.data.keys()].filter((k) => k.startsWith(`hls:${p.id}:audio:`))).toHaveLength(1);
    // Second request: from KV, no idx fetches.
    expect(await (await get(p.hls!.url)).text()).toBe(text);
    expect(calls).toHaveLength(new Set(p.items.map((i) => i.id)).size);
  });

  it("offers the clean stream only when every item has audio_clean, on the same timeline", async () => {
    const { get, tonight } = await setup(indexFor(true));
    const p = tonight.playlists[0]!;
    expect(p.hls?.clean_url).toBe(`${p.hls!.url}&v=clean`);
    const audio = await (await get(p.hls!.url)).text();
    const clean = await (await get(p.hls!.clean_url!)).text();
    expect(clean).toContain(`${BASE}audio_clean/`);
    expect(clean).not.toContain(`${BASE}audio/`);
    expect(extinf(clean)).toEqual(extinf(audio));

    const noClean = await setup(indexFor(false));
    const q = noClean.tonight.playlists[0]!;
    expect((await noClean.get(`${q.hls!.url}&v=clean`)).status).toBe(404);
  });

  it("a playlist with one item lacking HLS gets no stream; the others keep theirs", async () => {
    const first = (await setup()).tonight.playlists[0]!;
    const { get, tonight } = await setup(indexFor(false, [first.items[0]!.id]));
    const p = tonight.playlists.find((x) => x.id === first.id)!;
    expect("hls" in p).toBe(false);
    expect((await get(`/playlists/hls/${p.id}.m3u8`)).status).toBe(404);
    const others = tonight.playlists.filter(
      (x) => !x.items.some((i) => i.id === first.items[0]!.id),
    );
    for (const o of others) expect(o.hls).toBeDefined();
  });

  it("the URL carries a content key: a stale one 404s instead of serving other offsets", async () => {
    const { get, tonight } = await setup(indexFor(false));
    const p = tonight.playlists[0]!;
    expect((await get(p.hls!.url)).status).toBe(200);
    expect((await get(`/playlists/hls/${p.id}.m3u8`)).status).toBe(200); // no key: current
    expect((await get(`/playlists/hls/${p.id}.m3u8?k=0123456789abcdef`)).status).toBe(404);
  });

  it("404s for editions that are not servable, unknown types and bad paths", async () => {
    const { get, tonight } = await setup(indexFor(false));
    const type = tonight.playlists[0]!.type;
    for (const path of [
      `/playlists/hls/2026-11-30/${type}.m3u8`, // exists in KV, but in the future
      `/playlists/hls/2026-11-01/${type}.m3u8`, // older than history
      "/playlists/hls/2026-11-25/nope.m3u8",
      `/playlists/hls/2026-11-25/${type}.json`,
      `/playlists/hls/../2026-11-25/${type}.m3u8`,
    ])
      expect((await get(path)).status, path).toBe(404);
  });

  it("502s (not cached) when an idx file cannot be fetched", async () => {
    const hls = indexFor(false);
    const kv = fakeKv();
    await runCron({ kv, pool, overrides: {} }, now);
    const deps: Deps = {
      kv,
      pool,
      overrides: {},
      hls,
      fetchIdx: async () => new Response("", { status: 404 }),
    };
    const tonight = (await (
      await handle(new Request("https://x/playlists/tonight.json"), deps, now)
    ).json()) as Edition;
    const r = await handle(new Request(`https://x${tonight.playlists[0]!.hls!.url}`), deps, now);
    expect(r.status).toBe(502);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect([...kv.data.keys()].some((k) => k.startsWith("hls:"))).toBe(false);
  });
});
