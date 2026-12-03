import type { Playlist } from "@goldstein/playlists";
import { describe, expect, it } from "vitest";
import { sanitizeEdition, streamOf } from "../src/lib/editions.ts";

const item = (id: string, start: number, end: number) => ({ id, start_sec: start, end_sec: end });
const hls = { url: "/playlists/hls/2026-12-03/calm.m3u8", offsets: [0, 60], total: 100 };

function edition(items: unknown[], extra: Record<string, unknown> = { hls }): Playlist {
  const ed = sanitizeEdition({
    date: "2026-12-03",
    playlists: [{ title: "Calm", type: "calm", items, ...extra }],
  });
  const p = ed?.playlists[0];
  if (!p) throw new Error("no playlist");
  return p;
}

describe("streamOf", () => {
  const two = [item("aaaaaaaaaa", 0, 60), item("bbbbbbbbbb", 10, 50)];

  it("keeps a usable stream through sanitizeEdition", () => {
    expect(streamOf(edition(two), 2)).toEqual(hls);
    const clean = { ...hls, clean_url: `${hls.url}?v=clean` };
    expect(streamOf(edition(two, { hls: clean }), 2)).toEqual(clean);
  });

  it("is null without hls (the MP3 queue path)", () => {
    expect(streamOf(edition(two, {}), 2)).toBeNull();
  });

  it("is null when the offsets no longer match the tracks", () => {
    // A malformed item dropped by sanitizeEdition, or an item missing from the catalog.
    expect(streamOf(edition([two[0], { id: "x" }]), 1)).toBeNull();
    expect(streamOf(edition(two), 1)).toBeNull();
  });

  it("is null for a malformed hls field", () => {
    expect(streamOf(edition(two, { hls: { ...hls, offsets: [0, "60"] } }), 2)).toBeNull();
    expect(streamOf(edition(two, { hls: { ...hls, url: 3 } }), 2)).toBeNull();
    expect(streamOf(edition(two, { hls: { ...hls, total: null } }), 2)).toBeNull();
  });
});
