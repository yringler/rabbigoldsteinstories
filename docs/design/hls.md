# Tonight's playlists as one HLS stream: design

Status: design for implementation, 2026-12-03. Prototype tested on 2026-12-02 (a 90-minute stitched Mix in ffmpeg and hls.js; the owner's devices).

## 0. Why

The bedtime promise is "press play, put the tablet down". With a queue of MP3s the page has to start a *new* media source at every track boundary. A locked iPhone or iPad suspends the page when audio stops, so nothing can start the next track. One HLS stream per playlist means the OS sees one long item: no boundary, lock-screen scrubbing over the whole night, and native next/previous.

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| H1 | **Encode every recording once, whole, to one fragmented MP4** (AAC-LC 64 kbps mono 48 kHz, fragments of exactly 24,576 samples = 0.512 s). Both copies: `audio/` and `audio_clean/`. | One immutable file per recording. Cut points are not baked in, so story times can be corrected later without re-encoding. AAC in fMP4 is what Apple's authoring spec wants (raw MP3 segments violate a MUST in the HLS spec). 3% container overhead (MPEG-TS was 23%). |
| H2 | **Playlists cut by byte range at fragment granularity.** A playlist "segment" is a byte range covering ~12 consecutive fragments (~6 s). An item `start_sec..end_sec` becomes fragments `floor(start·48000/24576)` .. `ceil(end·48000/24576)` (exclusive), i.e. rounded *outward* by at most 0.512 s. | HLS can only address whole segments; there is no "start 2 s into this segment". Small fragments make the rounding inaudible, and never clip speech. |
| H3 | **The audio is still never edited** (DECISIONS 1). The fMP4 is a full-length transcode; trims and spans are applied by the playlist, as the MP3 player applies them today. | |
| H4 | **R2 keys by id:** `goldstein/hls/v1/<variant>/<id>.mp4` and `<id>.idx.json`, variant `audio` or `audio_clean`. Public at `https://storiesmedia.torahlearningtools.com/goldstein/hls/v1/...`. | Ids are the join key and never change; paths have moved before and need percent-encoding. `v1` = encoding version: a re-encode goes to `v2` and never breaks a stream someone is playing. |
| H5 | **Committed manifest** `data/catalog/r2_hls_manifest.csv`, written by `tools/4-r2/hls_build.py`. No `.meta.json` change. | Same pattern as `r2_clean_manifest.csv`. The build knows which ids have HLS without touching R2. A missing file = no HLS anywhere = the sites behave exactly as before. |
| H6 | **The API Worker builds the `.m3u8` at serve time** from the served (tombstoned) edition and the per-recording fragment indexes, and caches it. Same origin as the site (`/playlists/hls/...`). | Playlists are edition data; editions already live there. No new deploy target, no CORS for the playlist. Segments are fetched cross-origin from the media host, which sends `Access-Control-Allow-Origin: *` and supports ranges (verified 2026-12-02). |
| H7 | **A playlist gets HLS only if every item has an HLS file for that variant.** Otherwise the edition carries no `hls` field and the site plays the MP3 queue as today. | Safe rollout while the batch runs; no partial streams. |
| H8 | **Player: native HLS on Apple WebKit, hls.js elsewhere.** Apple WebKit = `"ManagedMediaSource" in window && audio.canPlayType("application/vnd.apple.mpegurl") !== ""`, or `!Hls.isSupported()`. hls.js (exact pin `1.7.4`) is loaded with a dynamic `import()` only when needed. Never "native if canPlayType says yes": desktop Chrome 142+ says "maybe". | Native = AVFoundation = best lock-screen and background behaviour. hls.js on iOS (ManagedMediaSource) has known freezes (hls.js #8177). |
| H9 | **Stream mode keeps the track model.** The shared `Player` exposes the same state in stream mode as in queue mode (`queue`, `index`, `position` inside the item, `duration` of the item); `index` is derived from `currentTime` and the offsets; next/previous/jump become seeks; Media Session metadata changes when the index changes. Site code built on the queue model keeps working. | The sites' UIs, sleep timers ("end of this story"), snapshots and resume are written against tracks. Changing the engine underneath, not the model, keeps the change small. |
| H10 | **AI-improved sound switch = swap the stream** at the same `currentTime` (both variants share one timeline, H11). Clean stream fails to load → original stream at the same position, silently (ai-audio.md D7). | |
| H11 | **One timeline for both variants.** Offsets and `EXTINF` durations are computed from the fragment grid and, for an item that runs to the end of its file, from `min(total_samples)` over the variants that exist. The two `.m3u8`s differ only in URIs and byte ranges. | Live variant switching needs identical offsets. A few ms of `EXTINF` inaccuracy are harmless (players place fMP4 by `tfdt`). |
| H12 | **Fallback on a fatal stream error:** the player drops to the MP3 queue at the equivalent item and position. | Never leave a child without the story because of a new code path. |

## 2. Files in R2 (written by `tools/4-r2/hls_build.py`)

`<id>.mp4`: `ftyp` + `moov` (the init segment, bytes `0 .. init-1`), then `moof`+`mdat` pairs, one per fragment, fragment *k* starting at sample `k·24576` (`tfdt`), all fragments full except possibly the last.

`<id>.idx.json` (compact, ~12 KB):

```json
{"v":1,"sr":48000,"frag":24576,"init":857,"total_samples":55094784,"sizes":[4035,4408,4408, ...]}
```

Fragment *k* occupies bytes `init + Σ sizes[0..k-1]`, length `sizes[k]` (moof + mdat). Its samples are `k·frag .. min((k+1)·frag, total_samples)`. The builder asserts that every `tfdt` equals `k·frag` before uploading.

Content-Type `audio/mp4` / `application/json`; `Cache-Control: public, max-age=31536000, immutable`.

## 3. Manifest: `data/catalog/r2_hls_manifest.csv`

UTF-8 (no BOM), header:

```
id,variant,mp4_key,mp4_size,idx_key,total_samples,frags,source_key,source_size
```

`variant` is `audio` or `audio_clean`. One row per finished file. Rebuilt from an R2 listing by `hls_build.py manifest`, so it is always true to the bucket.

## 4. Data build and API bundle (`packages/data`, `packages/playlists`, `workers/api`)

- `packages/data` reads the manifest (missing file = empty) for public ids only and writes `generated/hls.json`:
  `{ "version": "v1", "frag": 24576, "sr": 48000, "base": "https://storiesmedia.torahlearningtools.com/goldstein/hls/v1/", "items": { "<id>": { "audio": <total_samples>, "audio_clean"?: <total_samples> } } }`.
  Include the CSV in the input fingerprint. Count it in `manifest.json` (`counts.hls_audio`, `counts.hls_clean`).
- `packages/playlists` gets a pure, browser-safe, unit-tested module `hls.ts`:
  - `hlsSpan(item, totals, grid)` → `{ i0, i1, duration }` (H2, H11).
  - `hlsPlan(items, hlsIndex, variant)` → `null` unless every item has the variant (H7), else `{ offsets: number[], total: number }`.
  - `stitchM3u8(items, idxById, plan, variant, base)` → the playlist text: `#EXT-X-VERSION:7`, `PLAYLIST-TYPE:VOD`, `INDEPENDENT-SEGMENTS`, `TARGETDURATION` = ceil(max segment), per item `#EXT-X-DISCONTINUITY` (not before the first), `#EXT-X-MAP:URI="…",BYTERANGE="<init>@0"`, segments of 12 fragments (a tail shorter than 4 fragments joins the previous segment), `#EXT-X-BYTERANGE:<len>@<off>`, absolute URIs, `#EXT-X-ENDLIST`.
- `PlaylistItem` is unchanged. `Playlist` gains, **at serve time only** (never stored in KV):
  ```ts
  hls?: {
    url: string;          // "/playlists/hls/<edition id>/<type>.m3u8?k=<content key>"
    clean_url?: string;   // same with "&v=clean", only if every item has audio_clean
    offsets: number[];    // stream start (s) of items[i]; offsets.length === items.length
    total: number;        // stream duration (s)
  }
  ```
- `workers/api`: bundle `hls.json` (`virtual:hls`, like `virtual:units`); add `hls` to every served playlist (editions, tonight, history); new route `GET /playlists/hls/<edition>/<type>.m3u8[?v=clean]`:
  - only for editions that are servable now (same rule as `/playlists/editions/<id>.json`), else 404;
  - builds from the *served* (tombstoned) playlist, 404 when `hlsPlan` is null, or when `k` (a hash of the items' cuts and HLS totals) is not the current one, so a cached edition JSON never gets a playlist with other offsets;
  - fetches each distinct `<id>.idx.json` from the media host (Cache API / `cf.cacheTtl`), stitches, stores the text in KV under `hls:<edition>/<type>:<variant>:<hash of items + hls.json version>` (expire with the edition);
  - `Content-Type: application/vnd.apple.mpegurl`, `Cache-Control: public, max-age=300, stale-while-revalidate=3600`.
  - The site Worker proxy already forwards `/playlists/*`.

## 5. Player (`packages/player`)

- `Track` unchanged. New method, roughly:
  ```ts
  setStream(stream: { url: string; clean_url?: string; offsets: readonly number[]; total: number }, tracks: Track[], startIndex?: number, startPosition?: number): void
  ```
  Stream mode: one `src` for the whole playlist; `PlayerState` exactly as in queue mode, plus `mode: "queue" | "stream"`. `next()`, `prev()`, `jump(i)`, `seek(position)` work on items; the "end of this story" stop (`stopAtEnd`) pauses at the item boundary; `ended` of the element = end of the playlist.
- Engine choice per H8; hls.js via `await import("hls.js")`, attached to the same `<audio>` element; destroyed on `setQueue`/`setStream`/teardown. Native: `audio.src = url`.
- Media Session per item: metadata, `setPositionState` for the **item** (so the lock screen shows story length, matching queue mode). Handlers: play, pause, previoustrack, nexttrack, seekto, and the ±seek handlers the site asks for (iOS hides next/prev when seekbackward/seekforward are set: keep the current per-site choice).
- `setPreferClean` swaps between `url` and `clean_url` at the same `currentTime` (H10). Clean error → original, silently.
- Fatal error (native `error` event, or hls.js fatal error after its own retries) → `onStreamFailed` → the player switches itself to queue mode with the same tracks at the same item and position (H12).
- Unit tests with the existing fake `AudioLike`; hls.js is mocked (no network in tests).

## 6. Sites

- **bedtime** (main beneficiary): when the playlist has `hls`, start it with `setStream`; snapshots, sleep timer, failure messages and the night screen keep their current behaviour, now on top of stream mode. The "skip a track that fails to load after 8 s" rule becomes the fallback in H12.
- **kids** and **library** tonight/edition players: same switch where they play a whole edition playlist. Item pages (one recording) stay on MP3.
- **home**: no change (it links to bedtime).

## 7. Batch (`tools/4-r2/hls_build.py`)

- `run`: for every public recording and both variants, if `goldstein/hls/v1/<variant>/<id>.idx.json` is not in R2: download the source MP3 from the public host, encode (H1), verify (fragment grid, duration within 0.1 s of the source, decodable), upload the `.mp4`, then the `.idx.json` **last** (its presence marks the file finished), delete the temp files. Parallel workers (default: CPU count). Safe to kill at any time and rerun; it picks up where it left off from what is in R2, so it can move between machines.
- `manifest`: rewrite `data/catalog/r2_hls_manifest.csv` from an R2 listing.
- `status`: done / total and the hours left at the measured rate.
- Needs Python 3.10+, `boto3`, `ffmpeg` and `ffprobe` on PATH, and `tools/4-r2/r2.env`.

## 8. Not doing

- No raw MP3 segments, no MPEG-TS, no Cloudflare Stream, no ffmpeg in a Worker, no per-night re-encoding.
- No `EXT-X-DATERANGE` chapters: offsets travel in the edition JSON.
- No gapless joins: each item starts on a discontinuity, as separate stories should.
