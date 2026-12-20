/**
 * Audio player core shared by the three sites; each site builds its own UI on top of it.
 * Wraps one HTMLAudioElement: a queue of tracks with start/end bounds (story spans inside radio
 * episodes, trimmed blank tape: the audio file is never edited, playback is bounded instead),
 * Media Session (lock screen / headphone controls), resume positions in localStorage, and a sleep
 * timer. Framework-free; pass an element and a store.
 *
 * Persistence across page loads: kids/library use Astro's <ClientRouter /> and keep the element
 * hosting the player in a `transition:persist` island, so one Player instance lives for the visit.
 *
 * AI-improved sound (docs/design/ai-audio.md §2.5): a track may carry `clean_url`, an AI-cleaned
 * copy of the same length. With `preferClean` on, the player plays it instead of `url`; a toggle
 * swaps live at the same position, and a load error on the clean copy falls back to the original
 * silently (the error event is stopped before site handlers see it).
 *
 * Stream mode (docs/design/hls.md §5): setStream() plays a whole playlist as one HLS stream, so a
 * locked phone sees one long item and never has to start a new source at a story boundary. The
 * track model stays (H9): `index`, `position` and `duration` are per item, derived from currentTime
 * and the item offsets; next/previous/goTo/seek become seeks. Any fatal stream error drops to the
 * MP3 queue at the same item and position (H12).
 */
import type Hls from "hls.js";
import type { Store } from "./storage.ts";

export interface Track {
  /** Recording id (resume positions are per id + start). */
  id: string;
  title: string;
  /** The original audio. Stays the track's identity (setQueue compares it); never the clean copy. */
  url: string;
  /**
   * AI-cleaned copy of `url` (same duration, so start_sec/end_sec and resume positions apply
   * unchanged; keep any `#t=` media fragment that `url` has). Played only when preferClean is on.
   */
  clean_url?: string;
  /** Play this range of the file (seconds). Defaults: 0 and the end of the file. */
  start_sec?: number;
  end_sec?: number;
  artist?: string;
  album?: string;
  artwork?: string;
}

export interface PlayerState {
  queue: readonly Track[];
  index: number;
  playing: boolean;
  /** Position inside the current track's range (seconds from start_sec). */
  position: number;
  duration: number;
  sleepAt: number | null;
  /** Pause when the current track ends instead of advancing ("end of this story" sleep timer). */
  stopAtEnd: boolean;
  /** Which copy is actually loaded: "clean" only while the AI-cleaned copy plays; null with no track. */
  source: "original" | "clean" | null;
  /** "stream": one HLS stream for the whole queue (setStream); "queue": one MP3 per track. */
  mode: "queue" | "stream";
}

/** A playlist as one HLS stream: `Playlist.hls` from the API (docs/design/hls.md §4). */
export interface StreamSource {
  url: string;
  /** The AI-improved stream: same timeline as `url` (H11), so a swap keeps currentTime. */
  clean_url?: string;
  /** Stream time (s) where tracks[i] starts; one per track. */
  offsets: readonly number[];
  /** Stream duration (s). */
  total: number;
}

/** Minimal surface of HTMLAudioElement the player needs (a fake in tests). */
export interface AudioLike {
  src: string;
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  preload: string;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: string, fn: (e: Event) => void): void;
  /** Used only to detect native HLS (H8); without it stream mode uses hls.js. */
  canPlayType?(type: string): string;
  /** Reported in the stream's Media Session position state (default 1). */
  readonly playbackRate?: number;
  /** True while the family app plays this audio natively: streams are not used (the MP3 queue plays). */
  readonly native?: boolean;
  /** Told a queue track before its source is set (the family app adapter needs the recording's metadata). */
  prepare?(track: Track): void;
  /** The media element behind this (hls.js attaches to it). Absent for a plain element. */
  readonly element?: HTMLMediaElement;
}

export interface PlayerOptions {
  audio: AudioLike;
  store?: Store;
  /** Save the position every N seconds of playback (default 5). */
  saveEverySec?: number;
  /** Positions this close to the end count as finished (default 15 s). */
  finishedWithinSec?: number;
  /** Resume this many seconds before the saved position (default 0). */
  resumeBackSec?: number;
  /**
   * Remember and restore a position per track (default true). A site that resumes from its own
   * snapshot (bedtime) passes false: every track then starts at its start_sec and no `pos:` keys
   * are written.
   */
  resumePositions?: boolean;
  /** Media Session to drive; null for none. Default: navigator.mediaSession. */
  mediaSession?: MediaSession | null;
  /**
   * Play each track's `clean_url` when it has one (default false). Sites pass the stored
   * preference: `preferClean: getAiAudio(store)`; later changes go through setPreferClean().
   */
  preferClean?: boolean;
}

/** Give up waiting for the swapped-in source after this long and clear isSwapping anyway. */
const SWAP_TIMEOUT_MS = 5000;

/**
 * Stream mode: a time this close before the current item's offset still counts as that item. A
 * seek to the offset may land a few ms short (players place fMP4 by tfdt, H11); that must not flip
 * the index back to the previous item, whose "end" would then fire again a moment later.
 */
const BOUNDARY_EPS = 0.1;

/**
 * H8: Apple WebKit plays HLS natively (AVFoundation: the best lock-screen and background
 * behaviour; hls.js on ManagedMediaSource has known freezes). canPlayType alone is not enough:
 * desktop Chrome 142+ answers "maybe".
 */
function appleNativeHls(audio: AudioLike): boolean {
  return (
    typeof window !== "undefined" &&
    "ManagedMediaSource" in window &&
    !!audio.canPlayType?.("application/vnd.apple.mpegurl")
  );
}

/** hls.js, downloaded only when it is needed; null where it can't run (old iOS: native HLS). */
async function loadHls(): Promise<typeof Hls | null> {
  try {
    const { default: H } = await import("hls.js");
    return H.isSupported() ? H : null;
  } catch {
    return null; // chunk failed to load: try native, whose error falls back to the queue (H12)
  }
}

type Listener = (s: PlayerState) => void;

export class Player {
  private queue: Track[] = [];
  private index = -1;
  private listeners = new Set<Listener>();
  private lastSaved = 0;
  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepAt: number | null = null;
  private stopAtEnd = false;
  protected readonly audio: AudioLike;
  private readonly store: Store | undefined;
  private readonly saveEvery: number;
  private readonly finishedWithin: number;
  private readonly resumeBack: number;
  private readonly resumePositions: boolean;
  /** Index of the track just marked finished: its position must not be saved again. */
  private finishedIndex = -1;
  private readonly session: MediaSession | null;
  private preferClean: boolean;
  /** Ids whose clean copy failed to load this visit (not persisted). */
  private readonly failedClean = new Set<string>();
  /** The copy currently assigned to audio.src. */
  private loaded: "original" | "clean" | null = null;
  private swapping = false;
  private swapTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last known playback time (survives a failed load, where currentTime may be reset). */
  private lastTime = 0;
  /** We asked the element to play and no user pause has happened since. */
  private wantPlay = false;
  private mode: "queue" | "stream" = "queue";
  private stream: StreamSource | null = null;
  /** undefined: not chosen yet; null: native HLS; else the hls.js class (H8). */
  private hlsClass: typeof Hls | null | undefined;
  private hls: Hls | null = null;
  /** Bumped whenever stream mode is entered or left: a stale async setStream gives up. */
  private streamGen = 0;
  /** Stream time we just asked for: currentTime may lag behind it while the source loads. */
  private settleAt: number | null = null;
  /** The clean stream failed this playlist: stay on the original (D7). */
  private cleanStreamFailed = false;

  constructor(opts: PlayerOptions) {
    this.audio = opts.audio;
    this.store = opts.store;
    this.saveEvery = opts.saveEverySec ?? 5;
    this.finishedWithin = opts.finishedWithinSec ?? 15;
    this.resumeBack = opts.resumeBackSec ?? 0;
    this.resumePositions = opts.resumePositions ?? true;
    this.preferClean = opts.preferClean ?? false;
    this.session =
      opts.mediaSession !== undefined
        ? opts.mediaSession
        : typeof navigator !== "undefined" && "mediaSession" in navigator
          ? navigator.mediaSession
          : null;
    this.audio.preload = "metadata";
    // Registered first, before any site listener, so a clean-copy failure can be stopped here.
    this.audio.addEventListener("error", (e) => this.onError(e));
    this.audio.addEventListener("timeupdate", () => this.onTime());
    this.audio.addEventListener("ended", () => void this.trackEnded());
    this.audio.addEventListener("play", () => this.emit());
    this.audio.addEventListener("pause", () => {
      if (this.swapping) return;
      this.wantPlay = false;
      this.savePosition();
      this.emit();
    });
    this.audio.addEventListener("playing", () => {
      this.settleAt = null; // playing or seeked: currentTime is the element's real position again
      if (this.swapping) this.endSwap();
    });
    this.audio.addEventListener("seeked", () => (this.settleAt = null));
    this.audio.addEventListener("loadedmetadata", () => {
      // Native HLS may ignore a currentTime set before metadata; hls.js seeks itself (startPosition).
      if (this.mode === "stream" && !this.hls && this.settleAt !== null)
        this.audio.currentTime = this.settleAt;
      if (this.swapping && !this.wantPlay) this.endSwap();
    });
    this.bindMediaSession();
  }

  get current(): Track | null {
    return this.queue[this.index] ?? null;
  }

  /** Which copy is playing: "clean" (AI-improved), "original", or null with no track. */
  get source(): "original" | "clean" | null {
    return this.current ? this.loaded : null;
  }

  /**
   * True while the source is being swapped (toggle or clean-copy fallback). Sites must ignore
   * pause/play/waiting events while it is true: no sleep-timer freeze, no "paused" UI, no watchdog.
   */
  get isSwapping(): boolean {
    return this.swapping;
  }

  /** Whether clean copies are preferred (the value passed to setPreferClean / preferClean). */
  get prefersClean(): boolean {
    return this.preferClean;
  }

  /**
   * Turn AI-improved sound on or off. If that changes the current track's source, it swaps live at
   * the same position and keeps the play/pause state. Does not store the preference: sites call
   * setAiAudio(store, on) as well.
   */
  setPreferClean(on: boolean): void {
    this.preferClean = on;
    const t = this.current;
    if (!t || this.loaded === null) {
      this.emit();
      return;
    }
    const want = this.mode === "stream" ? this.streamKind() : this.kindFor(t);
    if (want === this.loaded) {
      this.emit();
      return;
    }
    const s = this.mode === "stream" ? this.stream : t;
    this.swapTo(want === "clean" ? (s?.clean_url as string) : (s?.url as string), want);
  }

  state(): PlayerState {
    if (this.mode === "stream") {
      const duration = this.itemDuration();
      const position = Math.min(duration, Math.max(0, this.streamTime() - this.offset(this.index)));
      return {
        queue: this.queue,
        index: this.index,
        playing: !this.audio.paused,
        position,
        duration,
        sleepAt: this.sleepAt,
        stopAtEnd: this.stopAtEnd,
        source: this.source,
        mode: "stream",
      };
    }
    const t = this.current;
    const start = t?.start_sec ?? 0;
    const end = t?.end_sec ?? (Number.isFinite(this.audio.duration) ? this.audio.duration : 0);
    return {
      queue: this.queue,
      index: this.index,
      playing: !this.audio.paused,
      position: Math.max(0, this.audio.currentTime - start),
      duration: Math.max(0, end - start),
      sleepAt: this.sleepAt,
      stopAtEnd: this.stopAtEnd,
      source: this.source,
      mode: "queue",
    };
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.state());
    return () => this.listeners.delete(fn);
  }

  /** Replace the queue and start playing at `index` (resuming where the listener left off). */
  async load(queue: Track[], index = 0, autoplay = true): Promise<void> {
    this.leaveStream();
    this.queue = [...queue];
    await this.goTo(index, autoplay);
  }

  /**
   * Replace the queue without interrupting playback when `queue[index]` is the current track (same
   * id and range): for "play next", reordering and removing. Otherwise behaves like load().
   */
  async setQueue(queue: Track[], index: number): Promise<void> {
    const cur = this.current;
    const t = queue[index];
    const same =
      cur &&
      t &&
      t.id === cur.id &&
      (t.start_sec ?? 0) === (cur.start_sec ?? 0) &&
      t.url === cur.url;
    // The stream can't follow a queue edit: continue the same track from its MP3, same position.
    if (same && this.mode === "stream") await this.toQueue();
    if (same) {
      this.queue = [...queue];
      this.index = index;
      this.emit();
      return;
    }
    await this.load(queue, index, !this.audio.paused);
  }

  /** "End of this story": pause when the current track ends instead of advancing (false cancels). */
  stopAfterCurrent(on: boolean): void {
    this.stopAtEnd = on;
    if (on) this.sleepIn(null);
    this.emit();
  }

  /** Add tracks to the end of the queue without interrupting the current one. */
  append(tracks: readonly Track[]): void {
    if (this.mode === "stream") void this.toQueue(); // switches synchronously; the seek follows
    this.queue.push(...tracks);
    this.emit();
  }

  /** Remove the track at `index` from the queue (not the current one: use load/next for that). */
  removeAt(index: number): void {
    if (index === this.index || index < 0 || index >= this.queue.length) return;
    if (this.mode === "stream") void this.toQueue();
    this.queue.splice(index, 1);
    if (index < this.index) this.index--;
    this.emit();
  }

  async goTo(index: number, autoplay = true): Promise<void> {
    const t = this.queue[index];
    if (!t) return;
    this.savePosition();
    this.index = index;
    this.finishedIndex = -1;
    if (this.mode === "stream") {
      const at = this.offset(index) + this.resumePoint(t) - (t.start_sec ?? 0);
      const now = this.streamTime();
      // Playing on across an item boundary arrives here a timeupdate late, already inside item
      // `index`: seeking back would repeat a moment of audio.
      const inside = now >= at && now < this.offset(index) + this.itemDuration();
      if (this.audio.paused || !inside) this.setStreamTime(at);
      this.publishPosition();
    } else {
      this.endSwap();
      const kind = this.kindFor(t);
      const src = kind === "clean" ? (t.clean_url as string) : t.url;
      this.audio.prepare?.(t);
      if (this.audio.src !== src) this.audio.src = src;
      this.loaded = kind;
      this.audio.currentTime = this.lastTime = this.resumePoint(t);
    }
    this.updateMetadata();
    if (autoplay) {
      this.wantPlay = true;
      await this.audio.play().catch(() => undefined);
    }
    this.emit();
  }

  play(): Promise<void> {
    this.wantPlay = true;
    return this.audio.play().catch(() => undefined);
  }
  pause(): void {
    this.wantPlay = false;
    this.audio.pause();
  }
  toggle(): Promise<void> | void {
    return this.audio.paused ? this.play() : this.pause();
  }
  async next(): Promise<void> {
    this.markFinished();
    if (this.index + 1 < this.queue.length) await this.goTo(this.index + 1);
    else {
      this.audio.pause();
      this.emit();
    }
  }
  async previous(): Promise<void> {
    if (this.state().position > 5 || this.index === 0) this.seek(0);
    else await this.goTo(this.index - 1);
  }
  /** Seek inside the current track's range. */
  seek(positionSec: number): void {
    const t = this.current;
    if (!t) return;
    if (this.mode === "stream") {
      const p = Math.min(Math.max(0, positionSec), this.itemDuration());
      this.setStreamTime(this.offset(this.index) + p);
      this.publishPosition();
      this.emit();
      return;
    }
    const start = t.start_sec ?? 0;
    const end = t.end_sec ?? Infinity;
    this.audio.currentTime = this.lastTime = Math.min(Math.max(start, start + positionSec), end);
    this.emit();
  }

  /** Pause after `minutes` (null cancels). Bedtime's "sleep timer". */
  sleepIn(minutes: number | null, now = Date.now()): void {
    if (this.sleepTimer) clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
    this.sleepAt = null;
    if (minutes !== null) {
      this.sleepAt = now + minutes * 60_000;
      this.stopAtEnd = false;
      this.sleepTimer = setTimeout(() => {
        this.pause();
        this.sleepAt = null;
        this.emit();
      }, minutes * 60_000);
    }
    this.emit();
  }

  private kindFor(t: Track): "original" | "clean" {
    return this.preferClean && t.clean_url && !this.failedClean.has(t.id) ? "clean" : "original";
  }

  /**
   * Play a whole playlist as one HLS stream (docs/design/hls.md §5). `tracks[i]` starts at
   * `stream.offsets[i]`; they stay the queue (state, Media Session, resume keys) and are the MP3
   * fallback (H12). `startPosition` is seconds into tracks[startIndex]; by default it resumes like
   * load(). Leave stream mode with load()/setQueue() or another setStream().
   */
  async setStream(
    stream: StreamSource,
    tracks: Track[],
    startIndex = 0,
    startPosition?: number,
    autoplay = true,
  ): Promise<void> {
    const t = tracks[startIndex];
    // No stream through the family app (its player plays the MP3 queue, docs/family-app/02-technical.md §3.6).
    if (!t || stream.offsets.length !== tracks.length || this.audio.native) {
      await this.load(tracks, startIndex, autoplay); // malformed stream: never leave them without the story
      if (startPosition !== undefined) this.seek(startPosition);
      return;
    }
    this.savePosition();
    this.leaveStream();
    this.endSwap();
    const gen = this.streamGen;
    // Native Apple devices decide synchronously, so play() stays inside the user's tap.
    if (this.hlsClass === undefined) {
      this.hlsClass = appleNativeHls(this.audio) ? null : await loadHls();
      if (gen !== this.streamGen) return; // another load/setStream won meanwhile
    }
    this.queue = [...tracks];
    this.index = startIndex;
    this.finishedIndex = -1;
    this.mode = "stream";
    this.stream = stream;
    this.cleanStreamFailed = false;
    this.loaded = this.streamKind();
    const p = startPosition ?? this.resumePoint(t) - (t.start_sec ?? 0);
    this.attach(
      this.loaded === "clean" ? (stream.clean_url as string) : stream.url,
      this.offset(startIndex) + Math.max(0, p),
    );
    this.updateMetadata();
    this.publishPosition();
    if (autoplay) {
      this.wantPlay = true;
      await this.audio.play().catch(() => undefined);
    }
    this.emit();
  }

  private streamKind(): "original" | "clean" {
    return this.preferClean && this.stream?.clean_url && !this.cleanStreamFailed
      ? "clean"
      : "original";
  }

  /** Point the element (natively or through hls.js) at a stream, starting at stream time `at`. */
  private attach(url: string, at: number): void {
    this.hls?.destroy();
    this.hls = null;
    this.settleAt = this.lastTime = at;
    const H = this.hlsClass;
    if (!H) {
      this.audio.src = url;
      this.audio.currentTime = at;
      return;
    }
    const hls = new H({ startPosition: at });
    // hls.js reports fatal only after its own retries.
    hls.on(H.Events.ERROR, (_e, d) => {
      if (d.fatal && hls === this.hls) this.onStreamError();
    });
    hls.attachMedia(this.audio.element ?? (this.audio as unknown as HTMLMediaElement));
    hls.loadSource(url);
    this.hls = hls;
  }

  private leaveStream(): void {
    this.streamGen++;
    if (this.mode === "stream") {
      this.savePosition();
      this.index = -1; // saved: the next goTo must not save a stream time as a file time
      try {
        this.session?.setPositionState?.(); // the element's own position applies again
      } catch {
        /* unsupported */
      }
    }
    this.hls?.destroy();
    this.hls = null;
    this.mode = "queue";
    this.stream = null;
    this.settleAt = null;
  }

  /** Clean stream fails → original stream, silently (H10). Anything else → the MP3 queue (H12). */
  private onStreamError(): void {
    if (this.loaded === "clean" && this.stream) {
      this.cleanStreamFailed = true;
      const at = this.settleAt ?? Math.max(this.audio.currentTime, this.lastTime);
      this.swapTo(this.stream.url, "original", at);
      return;
    }
    void this.toQueue();
  }

  /**
   * Leave stream mode for the MP3 queue at the same item and position, keeping the play state.
   * Synchronous up to the final seek, so callers may edit the queue right after calling it.
   */
  private async toQueue(): Promise<void> {
    const { index, duration } = this.state();
    // After a failed load currentTime may read 0; lastTime is where we were or were seeking to.
    const time = Math.max(this.streamTime(), this.lastTime);
    const position = Math.min(duration, Math.max(0, time - this.offset(index)));
    const playing = !this.audio.paused || this.wantPlay;
    this.leaveStream();
    this.endSwap();
    await this.goTo(index, false);
    this.seek(position);
    if (playing) await this.play();
  }

  /** Stream time: the one we asked for until the element gets there. */
  private streamTime(): number {
    return this.settleAt ?? this.audio.currentTime;
  }

  private setStreamTime(at: number): void {
    this.audio.currentTime = this.settleAt = this.lastTime = at;
  }

  private offset(i: number): number {
    return this.stream?.offsets[i] ?? 0;
  }

  /** Stream length of the current item (its span rounded outward to the fragment grid, H2). */
  private itemDuration(): number {
    if (!this.stream || !this.current) return 0;
    return (this.stream.offsets[this.index + 1] ?? this.stream.total) - this.offset(this.index);
  }

  /** The item playing at stream time `time`. */
  private indexAt(time: number): number {
    const o = this.stream?.offsets ?? [];
    let i = 0;
    while (i + 1 < o.length && (o[i + 1] as number) <= time) i++;
    return i;
  }

  /** Load another copy of the current track at the same position, keeping the play state. */
  private swapTo(
    src: string,
    kind: "original" | "clean",
    at = this.settleAt ?? this.audio.currentTime,
  ): void {
    const wasPlaying = !this.audio.paused || this.wantPlay;
    this.savePosition();
    this.swapping = true;
    if (this.swapTimer) clearTimeout(this.swapTimer);
    this.swapTimer = setTimeout(() => this.endSwap(), SWAP_TIMEOUT_MS);
    if (this.mode === "stream") this.attach(src, at);
    else {
      const t = this.current;
      if (t) this.audio.prepare?.(t);
      this.audio.src = src;
      this.audio.currentTime = this.lastTime = at;
    }
    this.loaded = kind;
    this.wantPlay = wasPlaying;
    if (wasPlaying) void this.audio.play().catch(() => undefined);
    this.emit();
  }

  private endSwap(): void {
    if (this.swapTimer) clearTimeout(this.swapTimer);
    this.swapTimer = null;
    if (!this.swapping) return;
    this.swapping = false;
    this.emit();
  }

  /** A clean copy that fails to load falls back to the original, silently (D7). */
  private onError(e: Event): void {
    if (this.mode === "stream") {
      e.stopImmediatePropagation(); // handled here (H10/H12): the site must not skip a track
      this.onStreamError();
      return;
    }
    const t = this.current;
    if (!t || this.loaded !== "clean") return;
    e.stopImmediatePropagation();
    this.failedClean.add(t.id);
    // After a failed load currentTime may read 0; lastTime is the position we were at or seeking to.
    const at = Math.max(this.audio.currentTime, this.lastTime);
    this.swapTo(t.url, "original", at);
  }

  private async trackEnded(): Promise<void> {
    if (this.stopAtEnd) {
      this.stopAtEnd = false;
      this.markFinished();
      this.audio.pause();
      // The stream has already moved into the next item: rewind to its start, so it begins whole.
      if (this.mode === "stream" && this.index + 1 < this.queue.length)
        await this.goTo(this.index + 1, false);
      this.emit();
      return;
    }
    await this.next();
  }

  private key(t: Track) {
    return `pos:${t.id}@${t.start_sec ?? 0}`;
  }

  private resumePoint(t: Track): number {
    const start = t.start_sec ?? 0;
    if (!this.resumePositions) return start;
    const saved = this.store?.get<number | null>(this.key(t), null);
    if (saved === null || saved === undefined) return start;
    const end = t.end_sec ?? Infinity;
    return saved > start && saved < end - this.finishedWithin
      ? Math.max(start, saved - this.resumeBack)
      : start;
  }

  /** Save the current position now (sites call this on pagehide so a reload resumes close by). */
  savePosition(): void {
    const t = this.current;
    if (!t || !this.store || !this.resumePositions || this.index === this.finishedIndex) return;
    if (this.swapping) return; // mid-swap currentTime may not be settled yet; the swap saved first
    // Keys and values are file times in both modes, so resume works across modes.
    const at =
      this.mode === "stream" ? (t.start_sec ?? 0) + this.state().position : this.audio.currentTime;
    this.store.set(this.key(t), at);
  }

  private markFinished() {
    const t = this.current;
    this.finishedIndex = this.index;
    if (t && this.store) this.store.remove(this.key(t));
  }

  private onTime() {
    const t = this.current;
    if (!t) return;
    if (this.swapping) return;
    if (this.mode === "stream") {
      this.onStreamTime();
      return;
    }
    this.lastTime = this.audio.currentTime;
    if (t.end_sec !== undefined && this.audio.currentTime >= t.end_sec) {
      // A paused player at its end never advances by itself: after "end of this story" pauses,
      // browsers fire one more timeupdate (and another on any seek), which must not start the next
      // track. Advancing again needs a user action (play, next).
      if (this.audio.paused) {
        this.emit();
        return;
      }
      void this.trackEnded();
      return;
    }
    if (Math.abs(this.audio.currentTime - this.lastSaved) >= this.saveEvery) {
      this.lastSaved = this.audio.currentTime;
      this.savePosition();
    }
    this.emit();
  }

  private onStreamTime() {
    const time = this.audio.currentTime;
    if (this.settleAt !== null) {
      if (Math.abs(time - this.settleAt) > 1) return; // still loading/seeking: a stale time
      this.settleAt = null;
    }
    this.lastTime = time;
    let i = this.indexAt(time);
    if (i === this.index - 1 && time >= this.offset(this.index) - BOUNDARY_EPS) i = this.index;
    if (i === this.index + 1 && !this.audio.paused) {
      void this.trackEnded(); // played into the next item: the current track has ended
      return;
    }
    if (i !== this.index) {
      // Moved by something other than our API (e.g. the element seeked by itself): follow it.
      this.index = i;
      this.finishedIndex = -1;
      this.updateMetadata();
      this.publishPosition();
    } else if (Math.abs(time - this.lastSaved) >= this.saveEvery) {
      this.lastSaved = time;
      this.savePosition();
      this.publishPosition(); // keeps the lock screen right after a rate change or a stall
    }
    this.emit();
  }

  /** Lock screen shows the story's own length and position, as in queue mode (sites do that there). */
  private publishPosition() {
    if (this.mode !== "stream" || !this.session?.setPositionState) return;
    const s = this.state();
    if (!(s.duration > 0)) return;
    try {
      this.session.setPositionState({
        duration: s.duration,
        position: s.position,
        playbackRate: this.audio.playbackRate || 1,
      });
    } catch {
      /* unsupported */
    }
  }

  private updateMetadata() {
    const t = this.current;
    if (!this.session || !t || typeof MediaMetadata === "undefined") return;
    this.session.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artist ?? "",
      album: t.album ?? "",
      artwork: t.artwork ? [{ src: t.artwork }] : [],
    });
  }

  private bindMediaSession() {
    const s = this.session;
    if (!s) return;
    const on = (a: MediaSessionAction, h: MediaSessionActionHandler) => {
      try {
        s.setActionHandler(a, h);
      } catch {
        /* unsupported action */
      }
    };
    on("play", () => void this.play());
    on("pause", () => this.pause());
    on("nexttrack", () => void this.next());
    on("previoustrack", () => void this.previous());
    on("seekbackward", (d) => this.seek(this.state().position - (d.seekOffset ?? 15)));
    on("seekforward", (d) => this.seek(this.state().position + (d.seekOffset ?? 15)));
    on("seekto", (d) => {
      if (d.seekTime === undefined) return;
      // Stream mode publishes the item position (positionState), so seekTime is item-relative.
      this.seek(this.mode === "stream" ? d.seekTime : d.seekTime - (this.current?.start_sec ?? 0));
    });
  }

  private emit() {
    const s = this.state();
    for (const l of this.listeners) l(s);
  }
}
