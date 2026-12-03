import type { Playlist } from "@goldstein/playlists";
import { describe, expect, it } from "vitest";
import type { PlayRequest } from "../src/lib/tracks.ts";
import { playlistCard } from "../src/scripts/pages/playlists.ts";

// docs/design/hls.md §6: a playlist card asks for stream mode only when the API sent `hls`.
const item = {
  id: "abcdef0123",
  title: "The Lost Letter",
  audio_url: "https://storiesmedia.torahlearningtools.com/goldstein/audio/x.mp3",
  start_sec: 10,
  end_sec: 70,
};
const base = {
  title: "Tonight",
  subtitle: "Two stories",
  total_min: 2,
  age_min: 4,
  items: [item, { ...item, id: "0123abcdef", start_sec: 0, end_sec: 60 }],
} as unknown as Playlist;

function request(p: Playlist): PlayRequest {
  const m = /data-play="([^"]*)"/.exec(playlistCard(p));
  const attr = (m?.[1] ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  return JSON.parse(attr) as PlayRequest;
}

describe("playlist play requests", () => {
  it("without hls: the MP3 queue, as before", () => {
    const req = request(base);
    expect(req.mode).toBe("replace");
    expect(req.tracks.map((t) => t.id)).toEqual(["abcdef0123", "0123abcdef"]);
    expect("stream" in req).toBe(false);
  });

  it("with hls: the stream plus the same tracks as its item model and fallback", () => {
    const hls = { url: "/playlists/hls/2026-12-03/a.m3u8", offsets: [0, 60.416], total: 121.344 };
    const req = request({ ...base, hls });
    expect(req.stream).toEqual(hls);
    expect(req.tracks).toEqual(request(base).tracks);
  });
});
