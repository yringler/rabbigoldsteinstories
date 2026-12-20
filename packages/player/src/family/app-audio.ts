/**
 * Playback through the Torah Learning Tools family app. The contract is `./contract.ts`, a byte-identical copy of
 * `apps/family/contract/tlt-family.ts` in yringler/torahlearningtools (docs/family-app/02-technical.md §3.6 there).
 * Its check is `test/family-contract.test.ts`.
 *
 * Inside the app, on a story tool whose `TLTFamily.audio` is `{version: 1}`, the app plays a recording with its
 * native player (lock screen, background, downloaded files). `FamilyAudio` wraps the page's own <audio> element and
 * has the members the player core uses, so the core drives it as before:
 *   - a source is played through the app when the app is present and has not refused it: `audio.load` on the first
 *     play, `audio.control` after that, and the app's `audio.player` events for this page's session drive the events
 *     and `currentTime` (position snapshots about once a second);
 *   - outside the app, and for a source the app answers `error` to (a host it does not fetch from, a network failure
 *     before the first sound), the element plays it, as it always did. The app's error is not shown to the site:
 *     the element takes over at the same position.
 * Events are fired on the wrapper for app playback and on the element for element playback; listeners registered
 * through the wrapper are on both, so each event reaches them once.
 */
import type { AudioLike, Track } from "../player.ts";
import {
  type AudioTrack,
  type FromShell,
  TLT_FAMILY_CONTRACT,
  type TLTFamilyGlobal,
  type ToShell,
} from "./contract.ts";

/** The family app's global when it plays audio natively for this page, else null (contract `audio.version` 1). */
export function nativeAudioHost(w: Window | undefined = globalThis.window): TLTFamilyGlobal | null {
  const g = w?.TLTFamily;
  if (!g || g.contract !== TLT_FAMILY_CONTRACT || g.audio?.version !== 1) return null;
  return g;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The contract's AudioTrack for a player track: its sources in order (the source the player picked first), and
 *  this page to come back to (the Downloads screen opens it). */
export function familyTrack(
  track: Track,
  src: string,
  page: string | undefined = globalThis.location?.href,
): AudioTrack {
  const urls = [src, track.url].filter((u, i, all) => u !== "" && all.indexOf(u) === i);
  const t: Mutable<AudioTrack> = {
    id: track.id,
    title: track.title || track.id,
    sources: urls.map((url) => ({ url })),
  };
  if (track.artist) t.artist = track.artist;
  if (track.album) t.album = track.album;
  if (page) t.page = page.split("#")[0] as string;
  return t;
}

type AppEvent = Extract<FromShell, { type: "audio.player" }>;

let seq = 0;
/** One session per player: the app's `audio.player` events carry it. */
const newSession = (): string =>
  (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  ).slice(0, 40) + `-${++seq}`;

export class FamilyAudio extends EventTarget implements AudioLike {
  /** The page's own element: plays everything outside the app, and what the app refuses. */
  readonly element: HTMLAudioElement;
  /** This player's session in the app. */
  readonly session = newSession();

  readonly #win: Window | undefined;
  #track: Track | null = null;
  #src = "";
  /** The current source plays through the app (not the element). */
  #viaApp = false;
  /** Sources the app refused: the element plays them from now on. */
  readonly #refused = new Set<string>();
  /** The app has this session's file loaded (a later play or seek is a control message, not a load). */
  #loaded = false;
  #time = 0;
  #duration = Number.NaN;
  #paused = true;
  #ended = false;
  #ready = 0;
  #rate = 1;

  constructor(element: HTMLAudioElement, win: Window | undefined = globalThis.window) {
    super();
    this.element = element;
    this.#win = win;
    // The app's state for this session. Registered at once: the app can attach late (`attached`) and then answer.
    win?.addEventListener("tltfamily", (e) => {
      const d = (e as CustomEvent<FromShell>).detail;
      if (d?.type === "audio.player") this.#onPlayer(d);
    });
  }

  /** True while the app plays audio for this page. The player core then never uses HLS (its MP3 queue plays). */
  get native(): boolean {
    return nativeAudioHost(this.#win) !== null;
  }

  /** The player core calls this before it sets `src` for a queue track: the app needs the recording's metadata. */
  prepare(track: Track): void {
    this.#track = track;
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    super.addEventListener(type, listener, options);
    if (listener) this.element.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void {
    super.removeEventListener(type, listener, options);
    if (listener) this.element.removeEventListener(type, listener, options);
  }

  get src(): string {
    return this.#src;
  }

  set src(v: string) {
    const app = this.native && v !== "" && this.#track !== null && !this.#refused.has(v);
    // The same file again while the app plays it is nothing new.
    if (app && this.#viaApp && v === this.#src && this.#loaded && !this.#ended) return;
    this.#release();
    this.#src = v;
    this.#viaApp = app;
    this.#loaded = false;
    this.#time = 0;
    this.#duration = Number.NaN;
    this.#paused = true;
    this.#ended = false;
    this.#ready = 0;
    if (app) {
      if (!this.element.paused) this.element.pause();
    } else if (v === "") this.element.removeAttribute("src");
    else this.element.src = v;
  }

  getAttribute(name: string): string | null {
    return name === "src" ? this.#src || null : this.element.getAttribute(name);
  }

  canPlayType(type: string): CanPlayTypeResult {
    return this.element.canPlayType(type);
  }

  get currentTime(): number {
    return this.#viaApp ? this.#time : this.element.currentTime;
  }

  set currentTime(t: number) {
    if (!this.#viaApp) {
      this.element.currentTime = t;
      return;
    }
    this.#time = Math.max(0, t);
    if (this.#loaded)
      this.#post({
        type: "audio.control",
        session: this.session,
        action: "seek",
        value: this.#time,
      });
    this.#fire("seeked");
    this.#fire("timeupdate");
  }

  get duration(): number {
    return this.#viaApp ? this.#duration : this.element.duration;
  }

  get paused(): boolean {
    return this.#viaApp ? this.#paused : this.element.paused;
  }

  get ended(): boolean {
    return this.#viaApp ? this.#ended : this.element.ended;
  }

  get readyState(): number {
    return this.#viaApp ? this.#ready : this.element.readyState;
  }

  get playbackRate(): number {
    return this.#viaApp ? this.#rate : this.element.playbackRate;
  }

  set playbackRate(r: number) {
    this.element.playbackRate = r;
    if (r === this.#rate) return;
    this.#rate = r;
    if (!this.#viaApp) return;
    if (this.#loaded)
      this.#post({ type: "audio.control", session: this.session, action: "rate", value: r });
    this.#fire("ratechange");
  }

  get defaultPlaybackRate(): number {
    return this.element.defaultPlaybackRate;
  }

  set defaultPlaybackRate(r: number) {
    this.element.defaultPlaybackRate = r;
  }

  get preload(): string {
    return this.element.preload;
  }

  set preload(v: string) {
    this.element.preload = v as HTMLAudioElement["preload"];
  }

  /** The element's volume (the app has none: volume is not writable inside the app). */
  get volume(): number {
    return this.element.volume;
  }

  set volume(v: number) {
    this.element.volume = v;
  }

  play(): Promise<void> {
    if (!this.#viaApp || this.#track === null) return this.element.play();
    if (this.#ended && this.#loaded) {
      // A replay: the app's file has ended, so it starts over from the beginning.
      this.#post({ type: "audio.control", session: this.session, action: "stop" });
      this.#loaded = false;
      this.#time = 0;
    }
    this.#paused = false;
    this.#ended = false;
    if (this.#loaded) {
      this.#post({ type: "audio.control", session: this.session, action: "play" });
    } else {
      this.#loaded = true;
      this.#post({
        type: "audio.load",
        session: this.session,
        track: familyTrack(this.#track, this.#src),
        url: this.#src,
        start: this.#time,
        rate: this.#rate,
        autoplay: true,
      });
    }
    this.#fire("play");
    return Promise.resolve();
  }

  pause(): void {
    if (!this.#viaApp) {
      this.element.pause();
      return;
    }
    if (this.#loaded) this.#post({ type: "audio.control", session: this.session, action: "pause" });
    if (this.#paused) return;
    this.#paused = true;
    this.#fire("pause");
  }

  /** Reload the current source (the core's retry). Through the app, the next play loads it again at the position. */
  load(): void {
    if (!this.#viaApp) {
      this.element.load();
      return;
    }
    if (this.#loaded) this.#post({ type: "audio.control", session: this.session, action: "stop" });
    this.#loaded = false;
    this.#paused = true;
    this.#ended = false;
  }

  /** Stop this session's file in the app (a new source, or a reload). */
  #release(): void {
    if (this.#viaApp && this.#loaded && !this.#ended) {
      this.#post({ type: "audio.control", session: this.session, action: "stop" });
    }
    this.#loaded = false;
  }

  #post(msg: ToShell): void {
    try {
      nativeAudioHost(this.#win)?.post(msg);
    } catch {
      /* the app went away: the state is reported as idle when it answers */
    }
  }

  #fire(type: string): void {
    this.dispatchEvent(new Event(type));
  }

  #onPlayer(d: AppEvent): void {
    if (d.session !== this.session) return;
    // An event still on its way for the previous recording of this session (the app sends the position about once a
    // second): read as the new one's, a position past its end_sec moved the player on a second time. An event without
    // an id ("idle" for a session the app does not know) is for whatever this session plays.
    if (d.id !== "" && this.#track !== null && d.id !== this.#track.id) return;
    if (d.rate && d.rate !== this.#rate && this.#viaApp) {
      this.#rate = d.rate;
      this.#fire("ratechange");
    }
    if (d.duration && d.duration !== this.#duration) {
      const first = this.#ready < 1;
      this.#duration = d.duration;
      if (first) {
        this.#ready = 4;
        this.#fire("loadedmetadata");
      } else this.#fire("durationchange");
    }
    if (d.state !== "idle" && d.state !== "error" && Number.isFinite(d.position)) {
      this.#time = d.position;
      this.#fire("timeupdate");
    }
    switch (d.state) {
      case "loading":
        this.#paused = false;
        this.#fire("waiting");
        break;
      case "playing":
        this.#paused = false;
        this.#ended = false;
        if (this.#ready < 3) {
          this.#ready = 4;
          this.#fire("canplay");
        }
        this.#fire("playing");
        break;
      case "paused":
        if (!this.#paused) {
          this.#paused = true;
          this.#fire("pause");
        }
        break;
      case "ended":
        this.#paused = true;
        this.#ended = true;
        this.#fire("pause");
        this.#fire("ended");
        break;
      case "error":
        this.#loaded = false;
        this.#refuse();
        break;
      case "idle":
        // Stopped by the app, or replaced by another player: nothing more from this session.
        this.#loaded = false;
        if (!this.#paused) {
          this.#paused = true;
          this.#fire("pause");
        }
        break;
    }
  }

  /** The app could not play this source: the element plays it at the same position, keeping the play state. */
  #refuse(): void {
    if (!this.#viaApp || this.#src === "") return;
    const src = this.#src;
    const at = this.#time;
    const wasPlaying = !this.#paused;
    this.#refused.add(src);
    this.#viaApp = false;
    this.#paused = true;
    this.#ended = false;
    this.element.addEventListener("loadedmetadata", () => (this.element.currentTime = at), {
      once: true,
    });
    this.element.src = src;
    if (wasPlaying) void this.element.play().catch(() => undefined);
  }
}
