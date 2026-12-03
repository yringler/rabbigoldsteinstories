/**
 * HLS files (docs/design/hls.md §3–4). Input: data/catalog/r2_hls_manifest.csv
 * (`id,variant,mp4_key,mp4_size,idx_key,total_samples,frags,source_key,source_size`), written by
 * tools/4-r2/hls_build.py from an R2 listing. A missing file means no HLS anywhere, and the sites
 * behave exactly as before. Only the id, the variant and total_samples are published.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HlsIndex, HlsVariant, ItemId } from "../types.ts";
import { parseCsv } from "./clean.ts";

/** The encoding the batch writes (H1, H4). A re-encode is a new version under a new folder. */
export const HLS_VERSION = "v1";
export const HLS_FRAG = 24576;
export const HLS_SR = 48000;
export const HLS_BASE = `https://storiesmedia.torahlearningtools.com/goldstein/hls/${HLS_VERSION}/`;

const VARIANTS: readonly string[] = ["audio", "audio_clean"] satisfies HlsVariant[];

export function hlsManifestPath(root: string): string {
  return join(root, "catalog", "r2_hls_manifest.csv");
}

/** The HLS index for the given public ids. Rows of other ids, unknown variants or bad numbers are skipped. */
export function loadHlsIndex(root: string, publicIds: ReadonlySet<ItemId>): HlsIndex {
  const index: HlsIndex = { version: HLS_VERSION, frag: HLS_FRAG, sr: HLS_SR, base: HLS_BASE, items: {} };
  const p = hlsManifestPath(root);
  if (!existsSync(p)) return index;
  const [header, ...rows] = parseCsv(readFileSync(p, "utf8"));
  if (!header) return index;
  const col = (name: string) => header.indexOf(name);
  const [iId, iVar, iTotal] = [col("id"), col("variant"), col("total_samples")];
  if (iId < 0 || iVar < 0 || iTotal < 0) throw new Error(`${p}: expected columns id,variant,total_samples`);
  // Sorted by id so the file (and the API bundle) does not change with the manifest's row order.
  const sorted = rows.slice().sort((a, b) => (a[iId] ?? "").localeCompare(b[iId] ?? ""));
  for (const r of sorted) {
    const id = r[iId]?.trim() ?? "";
    const variant = r[iVar]?.trim() ?? "";
    const total = Number(r[iTotal]);
    if (!publicIds.has(id) || !VARIANTS.includes(variant) || !Number.isSafeInteger(total) || total <= 0) continue;
    (index.items[id] ??= {})[variant as HlsVariant] = total;
  }
  return index;
}

export function countHls(index: HlsIndex, variant: HlsVariant): number {
  return Object.values(index.items).filter((v) => v[variant] !== undefined).length;
}
