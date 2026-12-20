import { describe, expect, it, vi } from "vitest";
import type { TLTFamilyGlobal } from "../src/family/contract.ts";
import { FamilyAudio, Player, familyTrack, nativeAudioHost, type Track } from "../src/index.ts";

/** A page's <audio> element: records what the core asks of it. `play` starts it at once. */
class FakeElement extends EventTarget {
  private _src = "";
  currentTime = 0;
  duration = Number.NaN;
  paused = true;
  ended = false;
  readyState = 0;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  preload = "";
  volume = 1;
  plays = 0;
  /** Every src assignment, as a real element reloads on each. */
  loads: string[] = [];
  play = vi.fn(() => {
    this.plays++;
    this.paused = false;
    return Promise.resolve();
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  load = vi.fn();
  removeAttribute = vi.fn((name: string) => {
    if (name === "src") this._src = "";
  });

  get src(): string {
    return this._src;
  }

  /** A new file starts at 0 and paused, as a real element does. */
  set src(v: string) {
    this._src = v;
    this.loads.push(v);
    this.currentTime = 0;
    this.paused = true;
  }

  getAttribute(name: string): string | null {
    return name === "src" ? this._src || null : null;
  }

  canPlayType(): string {
    return "";
  }
}

type Msg = Record<string, unknown> & { type: string; session?: string };

/** A window with a fake family-app global (contract 1, audio version 1) and the way the app answers. */
function fakeApp(opts: { audio?: boolean } = {}) {
  const win = new EventTarget() as unknown as Window;
  const posted: Msg[] = [];
  const g = {
    contract: 1,
    tool: "bedtimestories",
    shell: { platform: "android", version: "test" },
    settings: {},
    time: null,
    ...(opts.audio === false ? {} : { audio: { version: 1 } }),
    post: (m: Msg) => {
      posted.push(m);
    },
  };
  win.TLTFamily = g as unknown as TLTFamilyGlobal;
  const answer = (detail: Record<string, unknown>) =>
    win.dispatchEvent(new CustomEvent("tltfamily", { detail }));
  /** An audio.player event for one session. */
  const player = (session: string, state: string, extra: Record<string, unknown> = {}) =>
    answer({
      type: "audio.player",
      session,
      id: "",
      state,
      position: 0,
      duration: null,
      rate: 1,
      local: false,
      ...extra,
    });
  return { win, posted, answer, player };
}

const STORY = "https://storiesmedia.torahlearningtools.com";
const track = (id: string, extra: Partial<Track> = {}): Track => ({
  id,
  title: `Story ${id}`,
  url: `${STORY}/${id}.mp3`,
  artist: "Rabbi Goldstein",
  album: "Quiet Night",
  ...extra,
});

describe("nativeAudioHost", () => {
  it("is the global only with contract 1 and audio version 1", () => {
    expect(nativeAudioHost(fakeApp().win)).not.toBeNull();
    const none = new EventTarget() as unknown as Window;
    expect(nativeAudioHost(none)).toBeNull();
    expect(nativeAudioHost(fakeApp({ audio: false }).win)).toBeNull();
  });
});

describe("FamilyAudio outside the app", () => {
  it("is the element: src, play, pause and events go to it", () => {
    const el = new FakeElement();
    const win = new EventTarget() as unknown as Window;
    const a = new FamilyAudio(el as unknown as HTMLAudioElement, win);
    expect(a.native).toBe(false);
    a.prepare(track("a"));
    a.src = `${STORY}/a.mp3`;
    expect(el.loads).toEqual([`${STORY}/a.mp3`]);
    void a.play();
    expect(el.plays).toBe(1);
    a.pause();
    expect(el.paused).toBe(true);
    const seen: string[] = [];
    a.addEventListener("timeupdate", () => seen.push("tu"));
    el.dispatchEvent(new Event("timeupdate"));
    expect(seen).toEqual(["tu"]);
  });
});

describe("FamilyAudio through the app", () => {
  it("plays with audio.load on the first play, then audio.control messages", () => {
    const { win, posted } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    expect(a.native).toBe(true);
    a.prepare(track("ab12"));
    a.src = `${STORY}/ab12.mp3`;
    a.currentTime = 42; // before the load: the start position
    void a.play();
    expect(posted).toHaveLength(1);
    const load = posted[0] as Msg & {
      track: { id: string; title: string; artist: string; sources: { url: string }[] };
    };
    expect(load).toMatchObject({
      type: "audio.load",
      url: `${STORY}/ab12.mp3`,
      start: 42,
      rate: 1,
      autoplay: true,
    });
    expect(load.session).toBe(a.session);
    expect(load.track.id).toBe("ab12");
    expect(load.track.title).toBe("Story ab12");
    expect(load.track.artist).toBe("Rabbi Goldstein");
    expect(load.track.sources).toEqual([{ url: `${STORY}/ab12.mp3` }]);

    a.pause();
    a.currentTime = 90;
    void a.play();
    a.playbackRate = 1.5;
    expect(posted.slice(1)).toEqual([
      { type: "audio.control", session: a.session, action: "pause" },
      { type: "audio.control", session: a.session, action: "seek", value: 90 },
      { type: "audio.control", session: a.session, action: "play" },
      { type: "audio.control", session: a.session, action: "rate", value: 1.5 },
    ]);
  });

  it("lists the clean copy first and the original after it as sources", () => {
    const { win, posted } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    const t = track("c1", { clean_url: `${STORY}/c1.clean.mp3` });
    a.prepare(t);
    a.src = t.clean_url as string;
    void a.play();
    const sources = (posted[0] as unknown as { track: { sources: { url: string }[] } }).track
      .sources;
    expect(sources.map((s) => s.url)).toEqual([t.clean_url, t.url]);
  });

  it("reports the app's position as currentTime, emits timeupdate, and reads its duration", () => {
    const { win, answer, player } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    a.prepare(track("p1"));
    a.src = `${STORY}/p1.mp3`;
    void a.play();
    const events: string[] = [];
    for (const type of ["timeupdate", "loadedmetadata", "playing", "pause", "ended"]) {
      a.addEventListener(type, () => events.push(type));
    }
    player(a.session, "playing", { id: "p1", position: 12.5, duration: 1800 });
    expect(a.currentTime).toBe(12.5);
    expect(a.duration).toBe(1800);
    expect(a.paused).toBe(false);
    expect(events).toEqual(["loadedmetadata", "timeupdate", "playing"]);
    answer({ type: "time", time: { secondsLeft: null, warning: false } }); // other messages are ignored
    player(a.session, "paused", { id: "p1", position: 13 });
    expect(a.paused).toBe(true);
    expect(a.currentTime).toBe(13);
  });

  it("ignores audio.player events for other sessions", () => {
    const { win, player } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    a.prepare(track("s1"));
    a.src = `${STORY}/s1.mp3`;
    void a.play();
    player("someone-else", "playing", { id: "s1", position: 99 });
    expect(a.currentTime).toBe(0);
    expect(a.paused).toBe(false);
  });

  it("ignores a late audio.player event for the previous recording of its session", () => {
    // Bedtime's next story: the app's last position for story 1 (795 s into its file) arrived after story 2
    // (51-290 s of another file) was loaded, and the core moved on again, past story 2.
    const { win, player } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    a.prepare(track("b1"));
    a.src = `${STORY}/b1.mp3`;
    void a.play();
    player(a.session, "playing", { id: "b1", position: 795 });
    a.prepare(track("b2"));
    a.src = `${STORY}/b2.mp3`;
    a.currentTime = 51;
    void a.play();
    const fired: string[] = [];
    a.addEventListener("timeupdate", () => fired.push("timeupdate"));
    a.addEventListener("pause", () => fired.push("pause"));
    player(a.session, "playing", { id: "b1", position: 796 });
    player(a.session, "idle", { id: "b1" });
    expect(a.currentTime).toBe(51);
    expect(a.paused).toBe(false);
    expect(fired).toEqual([]);
    player(a.session, "playing", { id: "b2", position: 52 });
    expect(a.currentTime).toBe(52);
    // "idle" without an id (the app does not know the session) still applies.
    player(a.session, "idle", { id: "" });
    expect(a.paused).toBe(true);
  });

  it("an ended file fires pause then ended; a replay starts it over", () => {
    const { win, posted, player } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    a.prepare(track("e1"));
    a.src = `${STORY}/e1.mp3`;
    void a.play();
    const fired: string[] = [];
    a.addEventListener("pause", () => fired.push("pause"));
    a.addEventListener("ended", () => fired.push("ended"));
    player(a.session, "ended", { id: "e1", position: 300 });
    expect(fired).toEqual(["pause", "ended"]);
    expect(a.ended).toBe(true);
    posted.length = 0;
    void a.play();
    expect(posted.map((m) => m.action ?? m.type)).toEqual(["stop", "audio.load"]);
    expect(a.currentTime).toBe(0);
  });

  it("releases the file in the app when the source changes", () => {
    const { win, posted } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    a.prepare(track("n1"));
    a.src = `${STORY}/n1.mp3`;
    void a.play();
    posted.length = 0;
    a.prepare(track("n2"));
    a.src = `${STORY}/n2.mp3`;
    expect(posted).toEqual([{ type: "audio.control", session: a.session, action: "stop" }]);
  });

  it("an app error plays the element at the same position, keeping the play state; no error event", () => {
    const { win, player } = fakeApp();
    const el = new FakeElement();
    const a = new FamilyAudio(el as unknown as HTMLAudioElement, win);
    a.prepare(track("f1"));
    a.src = `${STORY}/f1.mp3`;
    a.currentTime = 30;
    const errors = vi.fn();
    a.addEventListener("error", errors);
    void a.play();
    player(a.session, "loading", { id: "f1" });
    player(a.session, "playing", { id: "f1", position: 31 });
    player(a.session, "error", { id: "f1" });
    expect(errors).not.toHaveBeenCalled();
    expect(el.loads).toEqual([`${STORY}/f1.mp3`]);
    expect(el.plays).toBe(1);
    // The element knows its metadata: the position is set there, once.
    el.dispatchEvent(new Event("loadedmetadata"));
    expect(el.currentTime).toBe(31);
    // The same file now stays on the element, and the element's own error reaches the listeners.
    a.src = `${STORY}/f1.mp3`;
    el.dispatchEvent(new Event("error"));
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("a source the app will not fetch falls back at once; the next source goes through the app again", () => {
    const { win, posted, answer } = fakeApp();
    const el = new FakeElement();
    const a = new FamilyAudio(el as unknown as HTMLAudioElement, win);
    const other = "https://elsewhere.example/h1.mp3";
    a.prepare(track("h1", { url: other }));
    a.src = other;
    void a.play();
    answer({
      type: "audio.player",
      session: a.session,
      id: "h1",
      state: "error",
      position: 0,
      duration: null,
      rate: 1,
      local: false,
    });
    expect(el.src).toBe(other);
    expect(el.plays).toBe(1);
    posted.length = 0;
    a.prepare(track("h2"));
    a.src = `${STORY}/h2.mp3`;
    void a.play();
    expect(posted.map((m) => m.type)).toEqual(["audio.load"]);
  });

  it("a late attach: a source set before the app is present plays on the element; later ones through the app", () => {
    const win = new EventTarget() as unknown as Window;
    const el = new FakeElement();
    const a = new FamilyAudio(el as unknown as HTMLAudioElement, win);
    a.prepare(track("l1"));
    a.src = `${STORY}/l1.mp3`;
    expect(a.native).toBe(false);
    const { win: app } = fakeApp();
    win.TLTFamily = app.TLTFamily as TLTFamilyGlobal;
    win.dispatchEvent(new CustomEvent("tltfamily", { detail: { type: "attached" } }));
    expect(a.native).toBe(true);
    a.prepare(track("l2"));
    a.src = `${STORY}/l2.mp3`;
    void a.play();
    expect(el.loads).toEqual([`${STORY}/l1.mp3`]);
  });

  it("familyTrack keeps the page without its hash and drops empty sources", () => {
    const t = familyTrack(
      track("x", { url: "" }),
      `${STORY}/x.mp3#t=1`,
      "https://kidsstories.torahlearningtools.com/listen/x/#top",
    );
    expect(t.page).toBe("https://kidsstories.torahlearningtools.com/listen/x/");
    expect(t.sources).toEqual([{ url: `${STORY}/x.mp3#t=1` }]);
  });
});

describe("Player through the family app", () => {
  it("plays a queue through the app and moves on at end_sec, on the app's position", () => {
    const { win, posted, player } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    const p = new Player({ audio: a, mediaSession: null, resumePositions: false });
    const q: Track[] = [track("r1", { start_sec: 10, end_sec: 60 }), track("r2")];
    void p.load(q, 0);
    expect(posted.at(-1)).toMatchObject({ type: "audio.load", start: 10 });
    player(a.session, "playing", { id: "r1", position: 20, duration: 300 });
    expect(p.state()).toMatchObject({ index: 0, position: 10, duration: 50, playing: true });
    posted.length = 0;
    player(a.session, "playing", { id: "r1", position: 60, duration: 300 });
    expect(posted.map((m) => m.type)).toEqual(["audio.control", "audio.load"]);
    expect(posted.at(-1)).toMatchObject({ url: q[1]?.url, start: 0 });
  });

  it("a sleep timer pauses through the app; setStream plays the MP3 queue (no HLS when native)", async () => {
    const { win, posted, player } = fakeApp();
    const a = new FamilyAudio(new FakeElement() as unknown as HTMLAudioElement, win);
    const p = new Player({ audio: a, mediaSession: null, resumePositions: false });
    await p.load([track("z1")], 0);
    player(a.session, "playing", { id: "z1", position: 5 });
    p.sleepIn(0);
    await new Promise((r) => setTimeout(r, 5));
    expect(posted.at(-1)).toMatchObject({
      type: "audio.control",
      action: "pause",
      session: a.session,
    });

    posted.length = 0;
    await p.setStream(
      { url: "https://x.test/s.m3u8", offsets: [0, 10], total: 20 },
      [track("y1"), track("y2")],
      1,
      3,
    );
    expect(posted).toEqual([
      { type: "audio.control", session: a.session, action: "stop" }, // story z1's file is released
      expect.objectContaining({ type: "audio.load", url: `${STORY}/y2.mp3`, start: 0 }),
      { type: "audio.control", session: a.session, action: "seek", value: 3 },
    ]);
  });
});
