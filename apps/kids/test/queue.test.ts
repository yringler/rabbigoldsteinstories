import type { Track } from "@goldstein/player";
import { describe, expect, it } from "vitest";
import { nextPartToAppend } from "../src/lib/queue.ts";
import type { Rec } from "../src/lib/records.ts";
import { recTrack } from "../src/lib/tracks.ts";

// A story with a next part runs on into it (docs/sites/kids.md §7).
const url = "https://storiesmedia.torahlearningtools.com/goldstein/audio/x.mp3";
const part1: Track = { id: "aaaaaaaaaa", title: "Part 1", url, start_sec: 0 };
const part2: Rec = { id: "bbbbbbbbbb", t: "Part 2", k: "story", d: 600, a: 4, v: 0, u: url, r: 0 };

describe("nextPartToAppend", () => {
  it("appends the next part after the last queued track", () => {
    const t = nextPartToAppend([part1], 0, "queue", part2.id, part2, "l");
    expect(t).toEqual(recTrack(part2));
    expect(t?.id).toBe(part2.id);
  });

  it("not when the current track is not the last one queued", () => {
    const other: Track = { id: "cccccccccc", title: "Other", url };
    expect(nextPartToAppend([part1, other], 0, "queue", part2.id, part2, "l")).toBeNull();
  });

  it("not in stream mode (a playlist's HLS stream)", () => {
    expect(nextPartToAppend([part1], 0, "stream", part2.id, part2, "l")).toBeNull();
  });

  it("not when the item has no next part", () => {
    expect(nextPartToAppend([part1], 0, "queue", null, part2, "l")).toBeNull();
  });

  it("not when the next part is missing from the index", () => {
    expect(nextPartToAppend([part1], 0, "queue", part2.id, undefined, "l")).toBeNull();
  });

  it("not when the next part is outside the child's variant", () => {
    const older: Rec = { ...part2, a: 9 };
    expect(nextPartToAppend([part1], 0, "queue", older.id, older, "l")).toBeNull();
    const scary: Rec = { ...part2, v: 1 };
    expect(nextPartToAppend([part1], 0, "queue", scary.id, scary, "lg")).toBeNull();
    expect(nextPartToAppend([part1], 0, "queue", scary.id, scary, "l")).not.toBeNull();
  });

  it("not when the next part is already queued (no loops)", () => {
    // Part 2 points back at Part 1 (or a cycle): Part 1 is already in the queue.
    const back: Rec = { ...part2, id: part1.id };
    const q: Track[] = [part1, recTrack(part2)];
    expect(nextPartToAppend(q, 1, "queue", part1.id, back, "l")).toBeNull();
    expect(nextPartToAppend([recTrack(part2)], 0, "queue", part2.id, part2, "l")).toBeNull();
  });

  it("not on an empty queue", () => {
    expect(nextPartToAppend([], -1, "queue", part2.id, part2, "l")).toBeNull();
  });

  it("keeps a radio chapter's range", () => {
    const ch5: Rec = { ...part2, k: "show", s: 42.5, e: 1710, ch: 5, sk: "storyteller" };
    const t = nextPartToAppend([part1], 0, "queue", ch5.id, ch5, "l");
    expect(t?.start_sec).toBe(42.5);
    expect(t?.end_sec).toBe(1710);
  });
});
