import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_AUDIO_KEY,
  Player,
  createStore,
  getAiAudio,
  setAiAudio,
  type AudioLike,
  type StreamSource,
  type Track,
} from "../src/index.ts";

/** hls.js stand-in (no network): records what the player asks of it. */
const FakeHls = vi.hoisted(() => {
  class FakeHls {
    static Events = { ERROR: "hlsError" };
    static supported = true;
    static instances: FakeHls[] = [];
    static isSupported() {
      return FakeHls.supported;
    }
    config: { startPosition: number };
    url = "";
    media: unknown = null;
    destroyed = false;
    private onError: ((e: string, d: { fatal: boolean }) => void) | null = null;
    constructor(config: { startPosition: number }) {
      this.config = config;
      FakeHls.instances.push(this);
    }
    on(_e: string, fn: (e: string, d: { fatal: boolean }) => void) {
      this.onError = fn;
    }
    attachMedia(m: unknown) {
      this.media = m;
    }
    loadSource(u: string) {
      this.url = u;
    }
    destroy() {
      this.destroyed = true;
    }
    fail(fatal = true) {
      this.onError?.("hlsError", { fatal });
    }
  }
  return FakeHls;
});
vi.mock("hls.js", () => ({ default: FakeHls }));

class FakeAudio implements AudioLike {
  currentTime = 0;
  duration = 1800;
  paused = true;
  preload = "";
  /** Every src assignment (a real element reloads on each). */
  loads: string[] = [];
  private _src = "";
  private handlers = new Map<string, ((e: Event) => void)[]>();
  get src() {
    return this._src;
  }
  set src(v: string) {
    this._src = v;
    this.loads.push(v);
    this.paused = true; // the load algorithm pauses without firing "pause"
  }
  async play() {
    this.paused = false;
    this.fire("play");
  }
  pause() {
    this.paused = true;
    this.fire("pause");
  }
  /** Desktop Chrome 142+ also says "maybe": native HLS needs ManagedMediaSource too (H8). */
  canPlayType(type: string) {
    return type === "application/vnd.apple.mpegurl" ? "maybe" : "";
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  /** Dispatch like an EventTarget: stopImmediatePropagation() skips the remaining listeners. */
  fire(type: string): { stopped: boolean } {
    let stopped = false;
    const e = { type, stopImmediatePropagation: () => void (stopped = true) } as unknown as Event;
    for (const h of this.handlers.get(type) ?? []) {
      h(e);
      if (stopped) break;
    }
    return { stopped };
  }
}

const memoryStorage = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
};

const tracks = [
  { id: "aaaaaaaaaa", title: "Span", url: "https://m/a.mp3", start_sec: 100, end_sec: 400 },
  { id: "bbbbbbbbbb", title: "Whole", url: "https://m/b.mp3" },
];

describe("Player", () => {
  it("plays a track's range and advances at end_sec", async () => {
    const audio = new FakeAudio();
    const p = new Player({ audio, mediaSession: null });
    await p.load(tracks);
    expect(audio.currentTime).toBe(100);
    expect(p.state().duration).toBe(300);
    audio.currentTime = 400;
    audio.fire("timeupdate");
    await Promise.resolve();
    expect(p.current?.id).toBe("bbbbbbbbbb");
  });

  it("resumes where the listener stopped, per track", async () => {
    const store = createStore("test", memoryStorage());
    const a = new FakeAudio();
    const p = new Player({ audio: a, store, mediaSession: null });
    await p.load(tracks);
    a.currentTime = 250;
    a.pause();
    const b = new FakeAudio();
    await new Player({ audio: b, store, mediaSession: null }).load(tracks);
    expect(b.currentTime).toBe(250);
  });

  it("appends to and removes from the queue without interrupting the current track", async () => {
    const audio = new FakeAudio();
    const p = new Player({ audio, mediaSession: null });
    await p.load([tracks[1]!]);
    p.append([tracks[0]!, tracks[1]!]);
    expect(p.state().queue.length).toBe(3);
    expect(p.current?.id).toBe("bbbbbbbbbb");
    p.removeAt(0); // the current track: ignored
    p.removeAt(1);
    expect(p.state().queue.map((t) => t.id)).toEqual(["bbbbbbbbbb", "bbbbbbbbbb"]);
    expect(p.state().index).toBe(0);
  });

  it("does not re-save a finished track's position when advancing", async () => {
    const storage = memoryStorage();
    const store = createStore("test", storage);
    const a = new FakeAudio();
    const p = new Player({ audio: a, store, mediaSession: null });
    await p.load(tracks);
    a.currentTime = 250;
    await p.next(); // user skip mid-track
    expect(storage.getItem("goldstein:test:pos:aaaaaaaaaa@100")).toBeNull();
    await p.goTo(0);
    expect(a.currentTime).toBe(100);
  });

  it("resumePositions: false never stores or restores per-track positions", async () => {
    const storage = memoryStorage();
    const store = createStore("test", storage);
    const a = new FakeAudio();
    const p = new Player({ audio: a, store, mediaSession: null, resumePositions: false });
    await p.load(tracks);
    a.currentTime = 250;
    a.pause();
    expect(storage.length).toBe(0);
    await p.goTo(1);
    await p.goTo(0);
    expect(a.currentTime).toBe(100);
  });

  it("sleep timer pauses playback", async () => {
    const audio = new FakeAudio();
    const p = new Player({ audio, mediaSession: null });
    await p.load(tracks);
    p.sleepIn(0);
    await new Promise((r) => setTimeout(r, 5));
    expect(audio.paused).toBe(true);
  });
});

describe("Player additions (kids site)", () => {
  it("stopAfterCurrent pauses at end_sec instead of advancing", async () => {
    const audio = new FakeAudio();
    const p = new Player({ audio, mediaSession: null });
    await p.load(tracks);
    p.stopAfterCurrent(true);
    expect(p.state().stopAtEnd).toBe(true);
    audio.currentTime = 400;
    audio.fire("timeupdate");
    await Promise.resolve();
    expect(p.current?.id).toBe("aaaaaaaaaa");
    expect(audio.paused).toBe(true);
    expect(p.state().stopAtEnd).toBe(false);
  });

  it("stopAfterCurrent: later timeupdates at the end never advance (Chromium fires another)", async () => {
    const audio = new FakeAudio();
    const p = new Player({ audio, mediaSession: null });
    await p.load(tracks);
    p.stopAfterCurrent(true);
    audio.currentTime = 400;
    audio.fire("timeupdate");
    await Promise.resolve();
    audio.fire("timeupdate");
    audio.currentTime = 401;
    audio.fire("timeupdate");
    await Promise.resolve();
    expect(p.current?.id).toBe("aaaaaaaaaa");
    expect(audio.paused).toBe(true);
    // Playing on from the end is a user action: it advances.
    await audio.play();
    audio.fire("timeupdate");
    await Promise.resolve();
    expect(p.current?.id).toBe("bbbbbbbbbb");
  });

  it("setQueue keeps the current track playing", async () => {
    const audio = new FakeAudio();
    const p = new Player({ audio, mediaSession: null });
    await p.load([tracks[0]!]);
    audio.currentTime = 200;
    await p.setQueue([tracks[0]!, tracks[1]!], 0);
    expect(audio.currentTime).toBe(200);
    expect(p.state().queue).toHaveLength(2);
  });

  it("resumes resumeBackSec before the saved position", async () => {
    const store = createStore("test", memoryStorage());
    const a = new FakeAudio();
    await new Player({ audio: a, store, mediaSession: null }).load(tracks);
    a.currentTime = 250;
    a.pause();
    const b = new FakeAudio();
    await new Player({ audio: b, store, mediaSession: null, resumeBackSec: 3 }).load(tracks);
    expect(b.currentTime).toBe(247);
  });
});

describe("AI-improved sound (docs/design/ai-audio.md §2.5)", () => {
  const clean: Track[] = [
    {
      id: "aaaaaaaaaa",
      title: "Span",
      url: "https://m/goldstein/audio/a.mp3#t=100,400",
      clean_url: "https://m/goldstein/audio_clean/a.mp3#t=100,400",
      start_sec: 100,
      end_sec: 400,
    },
    { id: "bbbbbbbbbb", title: "No clean copy", url: "https://m/goldstein/audio/b.mp3" },
  ];

  it("goTo plays the clean copy only when preferred and present", async () => {
    const off = new FakeAudio();
    const p0 = new Player({ audio: off, mediaSession: null });
    await p0.load(clean);
    expect(off.src).toBe(clean[0]!.url);
    expect(p0.source).toBe("original");

    const on = new FakeAudio();
    const p1 = new Player({ audio: on, mediaSession: null, preferClean: true });
    expect(p1.source).toBeNull();
    await p1.load(clean);
    expect(on.src).toBe(clean[0]!.clean_url);
    expect(p1.source).toBe("clean");
    expect(p1.state().source).toBe("clean");
    await p1.goTo(1);
    expect(on.src).toBe(clean[1]!.url);
    expect(p1.source).toBe("original");
  });

  it("setPreferClean swaps live at the same position, keeps play state, writes no pos: key", async () => {
    const storage = memoryStorage();
    const store = createStore("test", storage);
    const a = new FakeAudio();
    const p = new Player({ audio: a, store, mediaSession: null, resumePositions: false });
    await p.load(clean);
    a.currentTime = 250;
    const states: (string | null)[] = [];
    p.subscribe((s) => states.push(s.source));
    p.setPreferClean(true);
    expect(a.src).toBe(clean[0]!.clean_url);
    expect(a.currentTime).toBe(250);
    expect(a.paused).toBe(false);
    expect(p.isSwapping).toBe(true);
    a.fire("playing");
    expect(p.isSwapping).toBe(false);
    expect(states.at(-1)).toBe("clean");

    a.pause();
    a.currentTime = 260;
    p.setPreferClean(false);
    expect(a.src).toBe(clean[0]!.url);
    expect(a.currentTime).toBe(260);
    expect(a.paused).toBe(true);
    a.fire("loadedmetadata");
    expect(p.isSwapping).toBe(false);
    expect(storage.length).toBe(0);
  });

  it("a swap keeps the resume position key (pos:<id>@<start>) on the same value", async () => {
    const storage = memoryStorage();
    const store = createStore("test", storage);
    const a = new FakeAudio();
    const p = new Player({ audio: a, store, mediaSession: null });
    await p.load(clean);
    a.currentTime = 250;
    p.setPreferClean(true);
    a.fire("pause"); // transient events during the swap must not save a stale position
    a.currentTime = 0;
    a.fire("timeupdate");
    expect(store.get("pos:aaaaaaaaaa@100", null)).toBe(250);
    expect([...Array(storage.length).keys()].map((i) => storage.key(i))).toEqual([
      "goldstein:test:pos:aaaaaaaaaa@100",
    ]);
  });

  it("setPreferClean on a track without a clean copy does not reload", async () => {
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.load([clean[1]!]);
    const n = a.loads.length;
    p.setPreferClean(true);
    expect(a.loads.length).toBe(n);
    expect(p.source).toBe("original");
    expect(p.isSwapping).toBe(false);
  });

  it("an error on the clean copy falls back once, silently, at the same position", async () => {
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null, preferClean: true });
    let siteSaw = 0;
    a.addEventListener("error", () => siteSaw++);
    await p.load(clean);
    a.currentTime = 300;
    a.fire("timeupdate");
    a.currentTime = 0; // a failed load may reset currentTime
    const r = a.fire("error");
    expect(r.stopped).toBe(true);
    expect(siteSaw).toBe(0);
    expect(a.src).toBe(clean[0]!.url);
    expect(a.currentTime).toBe(300);
    expect(a.paused).toBe(false);
    expect(p.source).toBe("original");
    // The id stays on the original for the visit, even when toggled again or revisited.
    p.setPreferClean(false);
    p.setPreferClean(true);
    expect(a.src).toBe(clean[0]!.url);
    await p.goTo(1);
    await p.goTo(0);
    expect(a.src).toBe(clean[0]!.url);
  });

  it("an error on the original reaches the site handlers", async () => {
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null, preferClean: true });
    let siteSaw = 0;
    a.addEventListener("error", () => siteSaw++);
    await p.load([clean[1]!]);
    expect(a.fire("error").stopped).toBe(false);
    expect(siteSaw).toBe(1);
  });

  it("setQueue with the same tracks does not reload after a swap", async () => {
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.load(clean);
    a.currentTime = 200;
    p.setPreferClean(true);
    a.fire("playing");
    const n = a.loads.length;
    await p.setQueue([...clean], 0);
    expect(a.loads.length).toBe(n);
    expect(a.src).toBe(clean[0]!.clean_url);
    expect(a.currentTime).toBe(200);
  });

  it("the preference helpers use one key per site store, default off", () => {
    const mem = memoryStorage();
    const bedtime = createStore("bedtime", mem);
    expect(getAiAudio(bedtime)).toBe(false);
    setAiAudio(bedtime, true);
    expect(getAiAudio(bedtime)).toBe(true);
    expect(mem.getItem(`goldstein:bedtime:${AI_AUDIO_KEY}`)).toBe('{"v":true}');
    expect(getAiAudio(createStore("kids", mem))).toBe(false);
    expect(getAiAudio(createStore("library", null))).toBe(false);
  });
});

describe("createStore", () => {
  it("namespaces keys and survives a missing backend", () => {
    const s = createStore("kids", null);
    s.set("favourites", ["a"]);
    expect(s.get("favourites", [])).toEqual(["a"]);
    const mem = memoryStorage();
    createStore("library", mem).set("playlists", [1]);
    expect(mem.getItem("goldstein:library:playlists")).toBe('{"v":[1]}');
  });
});

describe("stream mode (docs/design/hls.md §5)", () => {
  const items: Track[] = [
    { id: "aaaaaaaaaa", title: "One", url: "https://m/a.mp3", start_sec: 100, end_sec: 400 },
    { id: "bbbbbbbbbb", title: "Two", url: "https://m/b.mp3", start_sec: 0, end_sec: 600 },
    { id: "cccccccccc", title: "Three", url: "https://m/c.mp3", start_sec: 50, end_sec: 350 },
  ];
  const stream: StreamSource = {
    url: "/playlists/hls/e1/mix.m3u8",
    clean_url: "/playlists/hls/e1/mix.m3u8?v=clean",
    offsets: [0, 300.5, 901],
    total: 1201.5,
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  /** The element reports a new time after a seek (seeked) or during playback (timeupdate). */
  const moveTo = (a: FakeAudio, t: number) => {
    a.currentTime = t;
    a.fire("seeked");
    a.fire("timeupdate");
  };
  /** Playback has really started (the element fires "playing"). */
  const started = (a: FakeAudio) => a.fire("playing");
  /** Apple WebKit: ManagedMediaSource plus canPlayType → native HLS. */
  const apple = () => vi.stubGlobal("window", { ManagedMediaSource: class {} });

  class FakeSession {
    metadata: { title: string } | null = null;
    handlers = new Map<string, (d: MediaSessionActionDetails) => void>();
    positions: MediaPositionState[] = [];
    setActionHandler(a: string, h: (d: MediaSessionActionDetails) => void) {
      this.handlers.set(a, h);
    }
    setPositionState(p?: MediaPositionState) {
      this.positions.push(p as MediaPositionState);
    }
  }

  beforeEach(() => {
    FakeHls.instances = [];
    FakeHls.supported = true;
    vi.stubGlobal(
      "MediaMetadata",
      class {
        title: string;
        constructor(init: { title: string }) {
          this.title = init.title;
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("native engine on Apple WebKit: one src, no hls.js, track state per item", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items, 1, 10);
    expect(FakeHls.instances).toHaveLength(0);
    expect(a.loads).toEqual([stream.url]);
    expect(a.currentTime).toBe(310.5);
    expect(a.paused).toBe(false);
    const s = p.state();
    expect(s.mode).toBe("stream");
    expect([s.index, s.position, s.duration]).toEqual([1, 10, 600.5]);
    expect(p.current?.id).toBe("bbbbbbbbbb");
  });

  it("hls.js elsewhere (attached to the same element); native when hls.js is unsupported", async () => {
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items, 2, 5);
    const h = FakeHls.instances[0]!;
    expect(h.media).toBe(a);
    expect(h.url).toBe(stream.url);
    expect(h.config.startPosition).toBe(906);
    expect(a.loads).toEqual([]);
    expect(p.state().position).toBe(5); // before hls.js has seeked, the requested time counts

    FakeHls.supported = false;
    const b = new FakeAudio();
    await new Player({ audio: b, mediaSession: null }).setStream(stream, items);
    expect(FakeHls.instances).toHaveLength(1);
    expect(b.loads).toEqual([stream.url]);
  });

  it("derives the index from currentTime; next/previous/goTo/seek are seeks", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items, 0, 0, false);
    moveTo(a, 950);
    expect([p.state().index, p.state().position, p.state().duration]).toEqual([2, 49, 300.5]);

    await p.goTo(0);
    expect(a.currentTime).toBe(0);
    await p.next();
    expect(a.currentTime).toBe(300.5);
    expect(p.state().index).toBe(1);
    p.seek(20);
    expect(a.currentTime).toBe(320.5);
    p.seek(10_000);
    expect(a.currentTime).toBe(901); // clamped to the item
    p.seek(3);
    await p.previous(); // within 5 s: the previous item
    expect([p.state().index, a.currentTime]).toEqual([0, 0]);
    expect(a.loads).toEqual([stream.url]); // never reloaded
  });

  it("plays on into the next item without seeking back", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items);
    started(a);
    a.currentTime = 300.75; // played across the boundary (no seek)
    a.fire("timeupdate");
    await tick();
    expect(p.state().index).toBe(1);
    expect(a.currentTime).toBe(300.75);
    expect(a.paused).toBe(false);
  });

  it("a seek that lands a few ms before an item's offset stays on that item", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items);
    started(a);
    p.stopAfterCurrent(true);
    await p.next();
    moveTo(a, 300.49); // the player placed it by tfdt, just short of the EXTINF sum
    await tick();
    expect([p.state().index, a.paused, p.state().stopAtEnd]).toEqual([1, false, true]);
    a.currentTime = 300.75;
    a.fire("timeupdate");
    await tick();
    expect([p.state().index, a.paused]).toEqual([1, false]); // no second "end" of item 0
  });

  it("stopAtEnd pauses at the item boundary, at the start of the next item", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items);
    p.stopAfterCurrent(true);
    started(a);
    a.currentTime = 300.75; // played across the boundary (no seek)
    a.fire("timeupdate");
    await tick();
    expect(a.paused).toBe(true);
    expect(p.state().stopAtEnd).toBe(false);
    expect([p.state().index, p.state().position, a.currentTime]).toEqual([1, 0, 300.5]);
    a.fire("timeupdate"); // a paused player never advances by itself
    expect(p.state().index).toBe(1);
  });

  it("the element's ended is the end of the playlist", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items, 2);
    a.currentTime = 1201.5;
    a.fire("ended");
    await tick();
    expect(a.paused).toBe(true);
    expect(p.state().index).toBe(2);
  });

  it("Media Session: metadata and position state per item; seekto is item-relative", async () => {
    apple();
    const a = new FakeAudio();
    const ms = new FakeSession();
    const p = new Player({ audio: a, mediaSession: ms as unknown as MediaSession });
    await p.setStream(stream, items, 0, 0, false);
    expect(ms.metadata?.title).toBe("One");
    expect(ms.positions.at(-1)).toEqual({ duration: 300.5, position: 0, playbackRate: 1 });
    moveTo(a, 920);
    expect(ms.metadata?.title).toBe("Three");
    expect(ms.positions.at(-1)).toEqual({ duration: 300.5, position: 19, playbackRate: 1 });
    ms.handlers.get("seekto")?.({ action: "seekto", seekTime: 100 });
    expect(a.currentTime).toBe(1001);
    ms.handlers.get("nexttrack")?.({ action: "nexttrack" });
    await tick();
    expect(a.currentTime).toBe(1001); // last item: next just pauses
    ms.handlers.get("previoustrack")?.({ action: "previoustrack" });
    expect(a.currentTime).toBe(901); // > 5 s in: back to the item's start
  });

  it("AI-improved sound swaps the stream at the same currentTime (native and hls.js)", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null, preferClean: true });
    await p.setStream(stream, items);
    expect(a.src).toBe(stream.clean_url);
    expect(p.source).toBe("clean");
    moveTo(a, 500);
    p.setPreferClean(false);
    expect([a.src, a.currentTime, a.paused, p.isSwapping]).toEqual([stream.url, 500, false, true]);
    a.fire("playing");
    expect(p.state().index).toBe(1);

    vi.unstubAllGlobals();
    vi.stubGlobal("MediaMetadata", class {});
    const b = new FakeAudio();
    const q = new Player({ audio: b, mediaSession: null });
    await q.setStream(stream, items, 1, 99.5);
    q.setPreferClean(true);
    const [first, second] = FakeHls.instances;
    expect(first?.destroyed).toBe(true);
    expect([second?.url, second?.config.startPosition]).toEqual([stream.clean_url, 400]);
  });

  it("a failing clean stream falls back to the original stream, silently", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null, preferClean: true });
    let siteSaw = 0;
    a.addEventListener("error", () => siteSaw++);
    await p.setStream(stream, items);
    moveTo(a, 500);
    a.currentTime = 0; // a failed load may reset currentTime
    expect(a.fire("error").stopped).toBe(true);
    expect(siteSaw).toBe(0);
    expect([a.src, a.currentTime, p.source, p.state().mode]).toEqual([
      stream.url,
      500,
      "original",
      "stream",
    ]);
    p.setPreferClean(true); // stays on the original for this playlist
    expect(a.src).toBe(stream.url);
  });

  it("a fatal stream error drops to the MP3 queue at the same item and position (native)", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    let siteSaw = 0;
    a.addEventListener("error", () => siteSaw++);
    await p.setStream(stream, items);
    moveTo(a, 320.5);
    expect(a.fire("error").stopped).toBe(true);
    await tick();
    expect(siteSaw).toBe(0);
    const s = p.state();
    expect([s.mode, s.index, s.position]).toEqual(["queue", 1, 20]);
    expect([a.src, a.currentTime, a.paused]).toEqual([items[1]!.url, 20, false]);
  });

  it("a fatal stream error keeps the position even when currentTime was reset", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items);
    moveTo(a, 320.5);
    a.currentTime = 0; // a failed load may reset currentTime
    a.fire("error");
    await tick();
    expect([p.state().mode, p.state().index, a.src, a.currentTime]).toEqual([
      "queue",
      1,
      items[1]!.url,
      20,
    ]);
  });

  it("leaving stream mode clears the stream's Media Session position state", async () => {
    apple();
    const a = new FakeAudio();
    const ms = new FakeSession();
    const p = new Player({ audio: a, mediaSession: ms as unknown as MediaSession });
    await p.setStream(stream, items, 0, 0, false);
    await p.load([items[2]!], 0, false);
    expect(ms.positions.at(-1)).toBeUndefined();
  });

  it("a fatal hls.js error drops to the queue too; non-fatal ones are ignored", async () => {
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items, 2, 30);
    const h = FakeHls.instances[0]!;
    moveTo(a, 931);
    h.fail(false);
    expect(p.state().mode).toBe("stream");
    h.fail();
    await tick();
    expect(h.destroyed).toBe(true);
    expect([p.state().mode, p.state().index, a.src, a.currentTime]).toEqual([
      "queue",
      2,
      items[2]!.url,
      80,
    ]);
  });

  it("resume positions use the queue-mode keys (file time)", async () => {
    apple();
    const store = createStore("test", memoryStorage());
    const a = new FakeAudio();
    const p = new Player({ audio: a, store, mediaSession: null });
    await p.setStream(stream, items, 2);
    moveTo(a, 1001);
    a.pause();
    expect(store.get("pos:cccccccccc@50", null)).toBe(150);
    const b = new FakeAudio();
    await new Player({ audio: b, store, mediaSession: null }).setStream(stream, items, 2);
    expect(b.currentTime).toBe(1001);
    // Leaving stream mode keeps the file time too.
    const c = new FakeAudio();
    const q = new Player({ audio: c, store, mediaSession: null });
    await q.setStream(stream, items, 2);
    moveTo(c, 1011);
    await q.load([items[2]!]);
    expect(c.currentTime).toBe(160);
  });

  it("queue edits and load() leave stream mode", async () => {
    apple();
    const a = new FakeAudio();
    const p = new Player({ audio: a, mediaSession: null });
    await p.setStream(stream, items, 1, 40);
    await p.setQueue([items[1]!, items[0]!], 0);
    expect([p.state().mode, p.state().index, p.state().position]).toEqual(["queue", 0, 40]);
    expect(a.src).toBe(items[1]!.url);

    await p.setStream(stream, items, 0, 0);
    p.append([items[2]!]);
    expect(p.state().mode).toBe("queue");
    expect(p.state().queue).toHaveLength(4);
    await p.load([items[2]!]);
    expect(p.state().mode).toBe("queue");
  });
});
