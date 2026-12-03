/**
 * HLS index (docs/design/hls.md §4): the manifest reader, and generated/hls.json as built from
 * whatever part of data/catalog/r2_hls_manifest.csv exists right now (none = empty index).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { build } from "../src/build/build.ts";
import { countHls, HLS_BASE, loadHlsIndex } from "../src/build/hls.ts";
import { dataDir, inputFingerprint, outDir } from "../src/build/io.ts";
import type { CatalogEntry, HlsIndex, Manifest } from "../src/types.ts";

const HEADER = "id,variant,mp4_key,mp4_size,idx_key,total_samples,frags,source_key,source_size";
const row = (id: string, variant: string, total: string) =>
  `${id},${variant},goldstein/hls/v1/${variant}/${id}.mp4,100,goldstein/hls/v1/${variant}/${id}.idx.json,${total},3,"goldstein/audio/a, b.mp3",50`;

describe("loadHlsIndex", () => {
  it("is an empty index when the manifest is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "hls-"));
    try {
      expect(loadHlsIndex(root, new Set(["a000000001"]))).toEqual({
        version: "v1",
        frag: 24576,
        sr: 48000,
        base: HLS_BASE,
        items: {},
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps public ids and known variants with a valid total_samples, sorted by id", () => {
    const root = mkdtempSync(join(tmpdir(), "hls-"));
    try {
      mkdirSync(join(root, "catalog"));
      writeFileSync(
        join(root, "catalog", "r2_hls_manifest.csv"),
        [
          HEADER,
          row("b000000002", "audio", "70000"),
          row("a000000001", "audio_clean", "49000"),
          row("a000000001", "audio", "50000"),
          row("c000000003", "audio", "60000"), // not public
          row("b000000002", "audio_mono", "1"), // unknown variant
          row("b000000002", "audio_clean", "x"), // bad number
          "",
        ].join("\r\n"),
      );
      const index = loadHlsIndex(root, new Set(["a000000001", "b000000002"]));
      expect(index.items).toEqual({
        a000000001: { audio: 50000, audio_clean: 49000 },
        b000000002: { audio: 70000 },
      });
      expect(Object.keys(index.items)).toEqual(["a000000001", "b000000002"]);
      expect([countHls(index, "audio"), countHls(index, "audio_clean")]).toEqual([2, 1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("hls.json in the generated dataset", () => {
  it("lists only public ids and is counted in manifest.json", () => {
    const out = outDir();
    const mp = join(out, "manifest.json");
    const fresh =
      existsSync(mp) && (JSON.parse(readFileSync(mp, "utf8")) as Manifest).input_fingerprint === inputFingerprint();
    if (!fresh || !existsSync(join(out, "hls.json"))) build();
    const manifest = JSON.parse(readFileSync(mp, "utf8")) as Manifest;
    const hls = JSON.parse(readFileSync(join(out, "hls.json"), "utf8")) as HlsIndex;
    const publicIds = new Set((JSON.parse(readFileSync(join(out, "catalog.json"), "utf8")) as CatalogEntry[]).map((e) => e.id));
    expect(hls).toEqual(loadHlsIndex(dataDir(), publicIds));
    for (const id of Object.keys(hls.items)) expect(publicIds.has(id)).toBe(true);
    expect(manifest.counts.hls_audio).toBe(countHls(hls, "audio"));
    expect(manifest.counts.hls_clean).toBe(countHls(hls, "audio_clean"));
  });
});
