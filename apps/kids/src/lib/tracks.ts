/** Player tracks for the kids site (browser-safe). */
import { cleanUrlOf } from "@goldstein/data";
import type { StreamSource, Track } from "@goldstein/player";
import { type Rec, BYLINE_NAMES, coverPath } from "./records.ts";

export interface ItemLike {
  id: string;
  title: string;
  url: string;
  start: number;
  /** Content end; omitted when the whole file is content. */
  end?: number | undefined;
  byline?: string | null | undefined;
  /** The item has an AI-cleaned copy (docs/design/ai-audio.md); its URL is derived from `url`. */
  clean?: boolean | undefined;
}

export function itemTrack(i: ItemLike, range?: { start_sec: number; end_sec: number }): Track {
  const t: Track = {
    id: i.id,
    title: i.title,
    url: i.url,
    start_sec: range ? range.start_sec : i.start,
    artwork: coverPath(i.id),
  };
  const end = range ? range.end_sec : i.end;
  if (end !== undefined) t.end_sec = end;
  if (i.clean) t.clean_url = cleanUrlOf(i.url);
  if (i.byline) t.artist = i.byline;
  return t;
}

export function recTrack(r: Rec): Track {
  return itemTrack({
    id: r.id,
    title: r.t,
    url: r.u,
    start: r.s ?? 0,
    end: r.e,
    byline: r.b === undefined ? null : BYLINE_NAMES[r.b],
    clean: r.cl === 1,
  });
}

/** What a play button asks for (serialised into data-play). */
export interface PlayRequest {
  tracks: Track[];
  index?: number;
  /**
   * The queue becomes `tracks` (a story, a serial, a playlist, Play all); the player then adds a
   * story's next part at the end (docs/sites/kids.md §7). The only mode since "single", which kept
   * the old queue's tail, was dropped.
   */
  mode: "replace";
  /** Shown above the player ("Chapter stories: The Lost Letter"). */
  source?: string;
  /** Start the first track here (seconds from file start), e.g. "Jump to the story" or a clip's place in its episode. */
  at?: number;
  /**
   * A whole edition playlist as one HLS stream (`Playlist.hls`, docs/design/hls.md §6): played in
   * stream mode, with `tracks` as the item model and the MP3 fallback. Only with mode "replace".
   */
  stream?: StreamSource;
}
