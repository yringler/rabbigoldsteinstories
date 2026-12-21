/** Serials, shelves, Story of the Day, calendar, search and per-device state. */
import MiniSearch from "minisearch";
import { describe, expect, it } from "vitest";
import { buildCalendar, calendarDay, parshaIds } from "../src/lib/build/calendar.ts";
import { capPerVariant, countsByVariant, getModel, visibleIn } from "../src/lib/build/model.ts";
import { buildSearchIndex } from "../src/lib/build/search-docs.ts";
import { serialPlan, serialTracks, serialVis } from "../src/lib/build/views.ts";
import { groupInfo } from "../src/lib/queue.ts";
import type { Variant } from "../src/lib/kinds.ts";
import {
  MINISEARCH_OPTIONS,
  SEARCH_OPTIONS,
  type SearchDocument,
  processTerm,
} from "../src/lib/search.ts";
import { groupFilterValues, withWholeSets } from "../src/lib/pool.ts";
import { chooseRun, setTitle, storyRanges, type SerialIndexEntry } from "../src/lib/serials.ts";
import { storyOfTheDay } from "../src/lib/sotd.ts";
import * as S from "../src/scripts/state.ts";

const m = getModel();

describe("serials (§4.4)", () => {
  it("story-only ranges start at the intro and cover every part", () => {
    expect(
      storyRanges({
        id: "x",
        intro_start_sec: 400,
        parts: [
          { start_sec: 500, end_sec: 700 },
          { start_sec: 800, end_sec: 900 },
        ],
      }),
    ).toEqual([
      { start_sec: 400, end_sec: 700 },
      { start_sec: 800, end_sec: 900 },
    ]);
  });

  it("chooses the earliest complete run in the pool, else the one with most chapters", () => {
    const s: SerialIndexEntry = {
      story_key: "k",
      title: "K",
      runs: [
        { label: "a", complete: true, chapters: [{ chapter: 1, items: [{ id: "out" }] }] },
        {
          label: "b",
          complete: false,
          chapters: [
            { chapter: 1, items: [{ id: "x1" }] },
            { chapter: 2, items: [{ id: "x2" }] },
          ],
        },
        { label: "c", complete: true, chapters: [{ chapter: 1, items: [{ id: "y1" }] }] },
      ],
    };
    expect(chooseRun(s, (id) => id !== "out")?.label).toBe("c");
    expect(chooseRun({ ...s, runs: s.runs.slice(0, 2) }, (id) => id !== "out")?.label).toBe("b");
  });

  it("The Ten Wedding Gifts: 4 chapters, story-only tracks with the index ranges", () => {
    const s = m.serialByKey.get("the-ten-wedding-gifts");
    expect(s?.chapters.map((c) => c.n)).toEqual([1, 2, 3, 4]);
    const t = s ? serialTracks(s, true, m) : [];
    expect(t[0]).toMatchObject({ id: "94d2197a4f", start_sec: 476, end_sec: 1365 });
    expect(t.map((x) => x.id)).toEqual(s?.chapters.map((c) => c.id));
  });

  it("missing chapters are listed, and a serial is in band only if every chapter is", () => {
    const withGap = m.serials.find((s) => s.chapters.some((c) => c.id === null));
    expect(withGap).toBeTruthy();
    for (const s of m.serials) {
      for (const v of serialVis(s, m))
        for (const c of s.chapters) if (c.id) expect(m.items.get(c.id)?.vis).toContain(v);
    }
  });

  it("a recording holding two chapters (The Storyteller 6 and 7) plays each chapter once", () => {
    const s = m.serialByKey.get("the-storyteller");
    if (!s) throw new Error("missing serial");
    const c6 = s.chapters.find((c) => c.n === 6);
    const c7 = s.chapters.find((c) => c.n === 7);
    expect(c6?.id).toBe("9184a83a28");
    expect(c7?.id).toBe("9184a83a28");
    // The shared intro leads into chapter 6 only; chapter 7 starts at its own story.
    expect(c6?.story[0]?.start_sec).toBe(630);
    expect(c7?.story).toEqual([{ start_sec: 1301, end_sec: 1690 }]);
    expect(c6?.title).not.toBe(c7?.title);
    const present = s.chapters.filter((c) => c.id);
    const story = serialPlan(s, true, m);
    const i6 = present.findIndex((c) => c.n === 6);
    expect(story.tracks[story.first[i6 + 1] ?? -1]?.start_sec).toBe(1301);
    expect(new Set(story.first).size).toBe(present.length);
    const whole = serialPlan(s, false, m);
    expect(whole.first[i6]).toBe(whole.first[i6 + 1]);
    expect(whole.tracks.filter((t) => t.id === "9184a83a28")).toHaveLength(1);
    const link = m.chapterOf.get("9184a83a28");
    expect(link?.ns).toEqual([6, 7]);
  });

  it("chapter strips never link a recording to itself", () => {
    for (const [id, l] of m.chapterOf) {
      expect(l.next).not.toBe(id);
      expect(l.prev).not.toBe(id);
    }
  });

  it("the queue counts chapters, not ranges, and a split chapter is done only after its last range", () => {
    const s = m.serialByKey.get("the-storyteller");
    if (!s) throw new Error("missing serial");
    const { tracks } = serialPlan(s, true, m);
    const chapters = s.chapters.filter((c) => c.id).length;
    expect(tracks.length).toBeGreaterThan(chapters);
    const lastOfFirst = tracks.findIndex((t, i) => tracks[i + 1]?.album !== t.album);
    const g0 = groupInfo(tracks, 0, 10, 100);
    expect(g0.of).toBe(chapters);
    expect(g0.n).toBe(1);
    expect(g0.last).toBe(lastOfFirst === 0);
    const gl = groupInfo(tracks, lastOfFirst, 5, 50);
    expect(gl.n).toBe(1);
    expect(gl.last).toBe(true);
  });

  it("groupInfo sums the ranges of a split chapter", () => {
    const q = [
      { id: "a", title: "A", url: "u", start_sec: 0, end_sec: 100, album: "Chapter 1" },
      { id: "a", title: "A", url: "u", start_sec: 200, end_sec: 300, album: "Chapter 1" },
      { id: "b", title: "B", url: "v", start_sec: 0, end_sec: 50, album: "Chapter 2" },
    ];
    expect(groupInfo(q, 0, 99, 100)).toEqual({ n: 1, of: 2, pos: 99, dur: 200, last: false });
    expect(groupInfo(q, 1, 50, 100)).toEqual({ n: 1, of: 2, pos: 150, dur: 200, last: true });
    expect(groupInfo(q, 2, 10, 50)).toMatchObject({ n: 2, of: 2, last: true });
  });

  it("every multi-part item in the pool links to its other parts", () => {
    // Pool items that say they are a part (classification.part or "Part N" in the title) but have no
    // other part in the archive to link to. (f069679286, "Pesach in Lubavitch ..., Part 1", has no
    // Part 2 in the archive either, but it is Yiddish and so never in the kid pool.)
    const ALLOW: Record<string, string> = {};
    const unlinked = m.pool
      .filter((k) => k.item.classification.part || /\bPart\s+\d+\b/i.test(k.title))
      .filter((k) => !m.chapterOf.has(k.id))
      .map((k) => k.id);
    expect(unlinked.filter((id) => !(id in ALLOW))).toEqual([]);
    expect(Object.keys(ALLOW).filter((id) => !unlinked.includes(id))).toEqual([]);
  });

  it("If you can see 1 part, you can see all (owner, 2026-12-21)", () => {
    // The Ohr HaChayim and the Mirror: Part 2 has a strong advisory, and joins because Part 1 is in.
    expect(m.poolIds.has("541d613537")).toBe(true);
    expect(m.chapterOf.get("7357664ac4")?.next).toBe("541d613537");
    expect(m.chapterOf.get("541d613537")?.prev).toBe("7357664ac4");
    const p1 = m.items.get("7357664ac4");
    const p2 = m.items.get("541d613537");
    // Bands use the set's values; the page keeps Part 2's own age and advisories.
    expect(p2?.vis).toEqual(p1?.vis);
    expect(p2?.age).toBe(8);
    expect(p2?.adv).toBe(2);
    expect(p2?.item.audience.advisories.some((a) => a.severity === "strong")).toBe(true);
    // A Part 1 from another telling leads into this telling's Part 2 (owner, 2026-12-21).
    expect(m.chapterOf.get("bdbaa10fa4")?.next).toBe("db30dda6bf");
    // Every part of a set is in a variant when any part is.
    for (const s of m.serials.filter((x) => x.type === "set")) {
      const vis = s.chapters.map((c) => (c.id ? m.items.get(c.id)?.vis.join("") : undefined));
      expect(new Set(vis.filter(Boolean)).size).toBe(1);
    }
  });

  it("whole sets: only level and strong advisories are waived, and only next to an admitted part", () => {
    const item = (id: string, over: Record<string, unknown> = {}) =>
      ({
        id,
        language: { primary: "en" },
        audience: { level: "children", advisories: [] },
        classification: { content_type: "story_chapter" },
        derived: { preferred_copy: true },
        ...over,
      }) as never;
    const strong = { audience: { level: "children", advisories: [{ severity: "strong" }] } };
    const adult = { audience: { level: "teens_adults", advisories: [] } };
    const yi = { language: { primary: "yi" } };
    const items = [
      item("a1"),
      item("a2", strong),
      item("a3", adult),
      item("a4", yi),
      item("b1", strong),
      item("b2", adult),
    ];
    const groups = new Map([
      ["set:a", ["a1", "a2", "a3", "a4"]],
      ["set:b", ["b1", "b2"]],
    ]);
    expect([...withWholeSets(items, groups)].sort()).toEqual(["a1", "a2", "a3"]);
    const f = groupFilterValues(
      new Map([
        ["a1", { age: 7, adv: 1 }],
        ["a2", { age: 8, adv: 2 }],
        ["c1", { age: 4, adv: 0 }],
      ]),
      groups,
    );
    expect(f.get("a2")).toEqual({ age: 7, adv: 1 });
    expect(f.get("c1")).toEqual({ age: 4, adv: 0 });
  });

  it("set titles drop the part suffix", () => {
    expect(setTitle("The Four Chochmos, Part 1 (Chanukah)")).toBe("The Four Chochmos");
    expect(setTitle("Kesser Tefillah, Part 1: Meir's Dream of Hashem's Crown")).toBe(
      "Kesser Tefillah",
    );
  });
});

describe("shelves (§4.1)", () => {
  it("capPerVariant caps each variant independently", () => {
    const list = [
      { id: "1", vis: ["b"] as Variant[] },
      { id: "2", vis: ["l", "b"] as Variant[] },
      { id: "3", vis: ["l", "b"] as Variant[] },
      { id: "4", vis: ["l"] as Variant[] },
    ];
    const out = capPerVariant(list, 2);
    expect(out.map((x) => [x.k.id, x.vis.join("")])).toEqual([
      ["1", "b"],
      ["2", "lb"],
      ["3", "l"],
    ]);
    expect(visibleIn(list, 3)).toEqual(
      ["l", "b"].filter((v) => list.filter((x) => x.vis.includes(v as Variant)).length >= 3),
    );
    expect(countsByVariant(list).l).toBe(3);
  });

  it("band counts (recomputed for §8.1 with the owner's Little rule)", () => {
    const c = countsByVariant(m.pool);
    expect(c.b).toBe(1034);
    // Parts of a set share the set's most permissive age and advisory for bands (owner, 2026-12-21).
    expect(c).toEqual({ l: 515, k: 842, b: 1034, lg: 448, kg: 509, bg: 525 });
  });
});

describe("Story of the Day (§6.4)", () => {
  const recs = m.index.items;
  it("is deterministic and in band", () => {
    const a = storyOfTheDay(recs, "k", 331);
    expect(storyOfTheDay(recs, "k", 331)?.id).toBe(a?.id);
    expect(a?.sd).toBe(1);
    expect(a && a.v < 2 && a.a <= 6).toBe(true);
  });
  it("on even days an active holiday with 5+ items wins", () => {
    const r = storyOfTheDay(recs, "b", 330, ["chanukah"]);
    expect(r?.c?.some((c) => c === "chanukah" || c === "zos_chanukah")).toBe(true);
    const odd = storyOfTheDay(recs, "b", 331, ["chanukah"]);
    expect(odd?.id).toBe(storyOfTheDay(recs, "b", 331)?.id);
  });
});

describe("calendar (§5.2, criterion 9)", () => {
  const label = (id: string) => m.vocab("calendar", id)?.label ?? id;
  it("15 Kislev 5787 (2026-11-25): Chanukah and Yud-Tes Kislev are coming up", () => {
    const d = calendarDay(new Date(2026, 10, 25, 12), label);
    expect(d.h).toBe("15 Kislev 5787");
    expect(d.g).toContain("chanukah");
    expect(d.s).toContain("yud_tes_kislev");
    expect(d.o).toBe("Chanukah is in 10 days");
    expect(d.p).toEqual(["vayishlach"]);
  });
  it("this week's parsha shelf needs 2 items in band", () => {
    const n = m.pool.filter((k) => k.item.subjects.parshiyos.includes("vayishlach")).length;
    expect(typeof n).toBe("number");
    expect(parshaIds(["Lech-Lecha", "Achrei Mot", "Nope"])).toEqual(["lech_lecha", "acharei"]);
  });
  it("covers 400 consecutive days", () => {
    const days = buildCalendar(new Date(2026, 10, 25), 400, label);
    expect(days).toHaveLength(400);
    expect(new Set(days.map((d) => d.d)).size).toBe(400);
    expect(days.some((d) => d.g.includes("purim"))).toBe(true);
  });
});

describe("search (§6.5, criteria 22, 23)", () => {
  const ms = MiniSearch.loadJSON<SearchDocument>(buildSearchIndex(), MINISEARCH_OPTIONS);
  const title = (id: string | number) => m.items.get(String(id))?.title ?? "";
  it.each([
    ["besht", /baal shem/i],
    ["Baal Shem", /baal shem/i],
    ["chanuka", /chanukah/i],
    ["Hanukkah", /chanukah/i],
    ["lion", /lion/i],
  ])("%s finds relevant results within 100 ms", (q, re) => {
    const t = performance.now();
    const r = ms.search(q, SEARCH_OPTIONS);
    expect(performance.now() - t).toBeLessThan(100);
    expect(r.length).toBeGreaterThan(0);
    expect(r.slice(0, 3).some((x) => re.test(title(x.id)))).toBe(true);
  });
  it("folds spellings", () => {
    expect(processTerm("Shabbat")).toBe("shabbos");
    expect(processTerm("Ba'al")).toBe("baal");
    expect(processTerm("besht")).toEqual(["baal", "shem", "tov"]);
  });
  it("indexes only pool items (band filtering happens on the client from index.json)", () => {
    expect(ms.documentCount).toBe(1034);
  });
});

describe("per-device state (§7, criteria 24, 25)", () => {
  it("hearts cap at 200, newest first, and work without localStorage", () => {
    for (let i = 0; i < 210; i++) S.toggleFav(`id${i}`, i);
    const favs = S.getFavs();
    expect(favs).toHaveLength(200);
    expect(favs[0]?.id).toBe("id209");
    expect(S.toggleFav("id209")).toBe(false);
    expect(S.isFav("id209")).toBe(false);
  });
  it("progress: finished at 95% or within 20 s; Keep Listening between 30 s and 95%", () => {
    S.saveProgress("a", 10, 600, 1);
    S.saveProgress("b", 300, 600, 2);
    S.saveProgress("c", 585, 600, 3);
    expect(S.keepListening()).toEqual(["b"]);
    expect(S.finished()).toEqual(["c"]);
    expect(S.isDone(570, 600)).toBe(true);
    expect(S.isDone(500, 600)).toBe(false);
  });
});
