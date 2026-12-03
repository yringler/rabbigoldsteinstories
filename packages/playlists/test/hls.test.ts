import { describe, expect, it } from "vitest";
import type { HlsIndex } from "@goldstein/data";
import { hlsPlan, hlsSpan, stitchM3u8, type HlsIdx } from "../src/hls.ts";

const F = 24576;
const SR = 48000;
const grid = { frag: F, sr: SR };
const BASE = "https://media.example/goldstein/hls/v1/";

/** An idx whose fragments are 100, 101, 102... bytes, after an 800-byte init. */
function idx(total: number): HlsIdx {
  const n = Math.ceil(total / F);
  return {
    v: 1,
    sr: SR,
    frag: F,
    init: 800,
    total_samples: total,
    sizes: Array.from({ length: n }, (_, k) => 100 + k),
  };
}

const index = (items: HlsIndex["items"]): HlsIndex => ({
  version: "v1",
  frag: F,
  sr: SR,
  base: BASE,
  items,
});

describe("hlsSpan", () => {
  it("rounds outward to whole fragments", () => {
    // 1.0 s = sample 48000, inside fragment 1; 2.0 s = sample 96000, inside fragment 3 → end 4.
    expect(hlsSpan({ start_sec: 1, end_sec: 2 }, { audio: 100 * F }, grid)).toEqual({
      i0: 1,
      i1: 4,
      duration: (3 * F) / SR,
      total_samples: 100 * F,
    });
    // Exactly on the grid (10.24 s = fragment 20) adds nothing, despite float noise.
    const s = hlsSpan({ start_sec: 10.24, end_sec: 20.48 }, { audio: 100 * F }, grid);
    expect([s.i0, s.i1]).toEqual([20, 40]);
  });

  it("ends with the file's partial last fragment", () => {
    const total = 10 * F + 1000;
    const s = hlsSpan({ start_sec: 0, end_sec: total / SR + 5 }, { audio: total }, grid);
    expect([s.i0, s.i1, s.duration]).toEqual([0, 11, total / SR]);
  });

  it("uses the shortest variant for the last fragment, so both variants share a timeline (H11)", () => {
    const totals = { audio: 10 * F + 1000, audio_clean: 10 * F + 500 };
    const s = hlsSpan({ start_sec: 3, end_sec: 999 }, totals, grid);
    expect(s.total_samples).toBe(10 * F + 500);
    expect(s.i1).toBe(11);
    expect(s.duration).toBe((10 * F + 500 - 5 * F) / SR);
    // A clean file one fragment shorter ends the item one fragment earlier.
    expect(
      hlsSpan({ start_sec: 0, end_sec: 999 }, { audio: 10 * F + 1, audio_clean: 10 * F }, grid).i1,
    ).toBe(10);
  });

  it("keeps at least one fragment, even for a start past the end", () => {
    const s = hlsSpan({ start_sec: 500, end_sec: 600 }, { audio: 10 * F }, grid);
    expect([s.i0, s.i1]).toEqual([9, 10]);
  });
});

describe("hlsPlan", () => {
  const items = [
    { id: "a000000001", start_sec: 0, end_sec: 30 },
    { id: "b000000002", start_sec: 12.3, end_sec: 70.1 },
    { id: "c000000003", start_sec: 0, end_sec: 41 },
  ];
  const full = index({
    a000000001: { audio: 3000 * F, audio_clean: 3000 * F },
    b000000002: { audio: 3000 * F, audio_clean: 3000 * F },
    c000000003: { audio: 80 * F + 7, audio_clean: 80 * F + 3 },
  });

  it("offsets add up to the total", () => {
    const p = hlsPlan(items, full, "audio")!;
    expect(p.offsets).toHaveLength(3);
    expect(p.offsets[0]).toBe(0);
    for (let i = 0; i < 2; i++)
      expect(p.offsets[i + 1]).toBeCloseTo(p.offsets[i]! + p.spans[i]!.duration, 9);
    expect(p.total).toBeCloseTo(p.offsets[2]! + p.spans[2]!.duration, 9);
  });

  it("gives the same timeline for both variants", () => {
    const a = hlsPlan(items, full, "audio")!;
    const c = hlsPlan(items, full, "audio_clean")!;
    expect(c).toEqual(a);
  });

  it("is null when any item lacks the variant, or there are no items", () => {
    const partial = index({ ...full.items, b000000002: { audio: 3000 * F } });
    expect(hlsPlan(items, partial, "audio")).not.toBeNull();
    expect(hlsPlan(items, partial, "audio_clean")).toBeNull();
    expect(hlsPlan(items.slice(0, 2), index({ a000000001: { audio: F } }), "audio")).toBeNull();
    expect(hlsPlan([], full, "audio")).toBeNull();
  });
});

describe("stitchM3u8", () => {
  const segments = (text: string) => text.split("\n").filter((l) => l.startsWith("#EXTINF"));

  it("writes the exact playlist for two short items", () => {
    // Item 1: fragments 0..2 of a 10-fragment file. Item 2: whole file of 5 fragments + 100 samples.
    const items = [
      { id: "a000000001", start_sec: 0, end_sec: 1 },
      { id: "b000000002", start_sec: 0, end_sec: 60 },
    ];
    const hls = index({ a000000001: { audio: 10 * F }, b000000002: { audio: 5 * F + 100 } });
    const plan = hlsPlan(items, hls, "audio")!;
    const idxs = new Map([
      ["a000000001", idx(10 * F)],
      ["b000000002", idx(5 * F + 100)],
    ]);
    const a = `${BASE}audio/a000000001.mp4`;
    const b = `${BASE}audio/b000000002.mp4`;
    expect(stitchM3u8(items, idxs, plan, "audio", BASE)).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:3",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        `#EXT-X-MAP:URI="${a}",BYTERANGE="800@0"`,
        "#EXTINF:1.024000,",
        "#EXT-X-BYTERANGE:201@800", // fragments 0 and 1: 100 + 101 bytes
        a,
        "#EXT-X-DISCONTINUITY",
        `#EXT-X-MAP:URI="${b}",BYTERANGE="800@0"`,
        `#EXTINF:${((5 * F + 100) / SR).toFixed(6)},`,
        "#EXT-X-BYTERANGE:615@800", // 100 + 101 + ... + 105 bytes
        b,
        "#EXT-X-ENDLIST",
        "",
      ].join("\n"),
    );
    expect(plan.offsets).toEqual([0, 1.024]);
  });

  it("cuts ~12-fragment segments; a tail shorter than 4 fragments joins the previous one", () => {
    const one = (frags: number) => {
      const items = [{ id: "a000000001", start_sec: 0, end_sec: (frags * F) / SR }];
      const hls = index({ a000000001: { audio: 100 * F } });
      return stitchM3u8(
        items,
        new Map([["a000000001", idx(100 * F)]]),
        hlsPlan(items, hls, "audio")!,
        "audio",
        BASE,
      );
    };
    expect(segments(one(15))).toEqual(["#EXTINF:7.680000,"]);
    expect(segments(one(16))).toEqual(["#EXTINF:6.144000,", "#EXTINF:2.048000,"]);
    expect(one(15)).toContain("#EXT-X-TARGETDURATION:8");
    // Byte ranges tile the file: each segment starts where the previous one ended.
    const ranges = one(40)
      .split("\n")
      .filter((l) => l.startsWith("#EXT-X-BYTERANGE"))
      .map((l) => l.slice("#EXT-X-BYTERANGE:".length).split("@").map(Number));
    for (let k = 1; k < ranges.length; k++)
      expect(ranges[k]![1]).toBe(ranges[k - 1]![0]! + ranges[k - 1]![1]!);
  });

  it("gives both variants identical durations; only URIs and byte ranges differ (H11)", () => {
    const items = [{ id: "a000000001", start_sec: 2, end_sec: 999 }];
    const hls = index({ a000000001: { audio: 20 * F + 900, audio_clean: 20 * F + 400 } });
    const plan = hlsPlan(items, hls, "audio")!;
    const audio = stitchM3u8(
      items,
      new Map([["a000000001", idx(20 * F + 900)]]),
      plan,
      "audio",
      BASE,
    );
    const clean = stitchM3u8(
      items,
      new Map([["a000000001", idx(20 * F + 400)]]),
      plan,
      "audio_clean",
      BASE,
    );
    expect(segments(audio)).toEqual(segments(clean));
    expect(clean).toContain(`${BASE}audio_clean/a000000001.mp4`);
    const sum = segments(audio).reduce((s, l) => s + Number(l.slice(8, -1)), 0);
    expect(sum).toBeCloseTo(plan.total, 5);
  });

  it("refuses an idx with fewer fragments than the plan", () => {
    const items = [{ id: "a000000001", start_sec: 0, end_sec: 60 }];
    const plan = hlsPlan(items, index({ a000000001: { audio: 10 * F } }), "audio")!;
    expect(() =>
      stitchM3u8(items, new Map([["a000000001", idx(5 * F)]]), plan, "audio", BASE),
    ).toThrow();
    expect(() => stitchM3u8(items, new Map(), plan, "audio", BASE)).toThrow();
  });
});
