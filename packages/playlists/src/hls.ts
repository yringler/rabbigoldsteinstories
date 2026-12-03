/**
 * One HLS stream per playlist (docs/design/hls.md §4). Pure and browser-safe: the API Worker uses
 * it to build the .m3u8, and anything else may use it to reason about stream offsets.
 *
 * Every recording is one fragmented MP4 whose fragment k starts at sample k·frag (H1). A playlist
 * item start_sec..end_sec plays whole fragments, rounded outward (H2), and both variants of a
 * recording share one timeline (H11), so offsets and durations never depend on the variant.
 */
import type { HlsIndex, HlsVariant, ItemId } from "@goldstein/data";

/** `<id>.idx.json` next to each `<id>.mp4` (§2). Fragment k: bytes init + Σ sizes[0..k-1], length sizes[k]. */
export interface HlsIdx {
  v: number;
  sr: number;
  frag: number;
  init: number;
  total_samples: number;
  sizes: number[];
}

export interface HlsSpan {
  /** First fragment (inclusive) and end fragment (exclusive). */
  i0: number;
  i1: number;
  /** Seconds, from the fragment grid. */
  duration: number;
  /** The total_samples used for the file's last, partial fragment: the minimum over the variants (H11). */
  total_samples: number;
}

export interface HlsPlan {
  /** Stream start (s) of each item. */
  offsets: number[];
  /** Stream duration (s). */
  total: number;
  spans: HlsSpan[];
}

type Grid = Pick<HlsIndex, "frag" | "sr">;
type Span = { start_sec: number; end_sec: number };

/** A playlist segment is ~12 fragments (~6 s); a tail shorter than 4 joins the previous segment. */
const SEG_FRAGS = 12;
const MIN_TAIL = 4;

/** First sample of fragment k; the end of the file for k = nfrags. */
function sampleStart(k: number, s: HlsSpan, grid: Grid): number {
  return Math.min(k * grid.frag, s.total_samples);
}

/** Fragments of an item, rounded outward (H2), on the timeline shared by all variants (H11). */
export function hlsSpan(
  item: Span,
  totals: Partial<Record<HlsVariant, number>>,
  grid: Grid,
): HlsSpan {
  const present = Object.values(totals).filter((n): n is number => n !== undefined);
  if (present.length === 0) throw new Error("hlsSpan: no variant");
  const total = Math.min(...present);
  const nfrags = Math.ceil(total / grid.frag);
  // Work in whole samples so float noise (10.24 s → 20.000000000000004 fragments) can't add a fragment.
  const a = Math.round(item.start_sec * grid.sr);
  const b = Math.round(item.end_sec * grid.sr);
  const i0 = Math.min(Math.floor(a / grid.frag), nfrags - 1);
  const i1 = Math.max(i0 + 1, Math.min(nfrags, Math.ceil(b / grid.frag)));
  const span = { i0, i1, duration: 0, total_samples: total };
  span.duration = (sampleStart(i1, span, grid) - sampleStart(i0, span, grid)) / grid.sr;
  return span;
}

/** Offsets for a stream of these items, or null unless every item has this variant (H7). */
export function hlsPlan(
  items: readonly (Span & { id: ItemId })[],
  index: HlsIndex,
  variant: HlsVariant,
): HlsPlan | null {
  if (items.length === 0) return null;
  const spans: HlsSpan[] = [];
  for (const item of items) {
    const totals = index.items[item.id];
    if (totals?.[variant] === undefined) return null;
    spans.push(hlsSpan(item, totals, index));
  }
  // Sum whole samples, not seconds, so offsets[i] + duration[i] is exactly offsets[i + 1].
  const offsets: number[] = [];
  let samples = 0;
  for (const s of spans) {
    offsets.push(samples / index.sr);
    samples += sampleStart(s.i1, s, index) - sampleStart(s.i0, s, index);
  }
  return { offsets, total: samples / index.sr, spans };
}

/** The .m3u8 for a plan: one discontinuity per item, byte ranges into each recording's .mp4. */
export function stitchM3u8(
  items: readonly { id: ItemId }[],
  idxById: ReadonlyMap<ItemId, HlsIdx>,
  plan: HlsPlan,
  variant: HlsVariant,
  base: string,
): string {
  const body: string[] = [];
  let maxSeg = 0;
  items.forEach((item, n) => {
    const span = plan.spans[n];
    const idx = idxById.get(item.id);
    if (!span || !idx) throw new Error(`stitchM3u8: no span or idx for ${item.id}`);
    if (idx.sizes.length < span.i1)
      throw new Error(`stitchM3u8: ${item.id} idx has too few fragments`);
    const grid = { frag: idx.frag, sr: idx.sr };
    // at[k] = byte offset of fragment k; at[i1] = end of the item's last fragment.
    const at = [idx.init];
    for (let k = 0; k < span.i1; k++) at.push(at[k]! + idx.sizes[k]!);
    const uri = `${base}${variant}/${item.id}.mp4`;
    if (n > 0) body.push("#EXT-X-DISCONTINUITY");
    body.push(`#EXT-X-MAP:URI="${uri}",BYTERANGE="${idx.init}@0"`);
    for (let i = span.i0; i < span.i1;) {
      let j = Math.min(span.i1, i + SEG_FRAGS);
      if (span.i1 - j < MIN_TAIL) j = span.i1;
      const dur = (sampleStart(j, span, grid) - sampleStart(i, span, grid)) / grid.sr;
      maxSeg = Math.max(maxSeg, dur);
      body.push(`#EXTINF:${dur.toFixed(6)},`, `#EXT-X-BYTERANGE:${at[j]! - at[i]!}@${at[i]}`, uri);
      i = j;
    }
  });
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${Math.ceil(maxSeg)}`,
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    ...body,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
}
