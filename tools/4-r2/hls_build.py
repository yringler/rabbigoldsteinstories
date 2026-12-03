"""Encode every recording to the HLS-ready fragmented MP4 of docs/design/hls.md and upload it to R2.

    python -X utf8 tools/4-r2/hls_build.py status            # done / left / estimated time
    python -X utf8 tools/4-r2/hls_build.py run [--workers N] [--only audio|audio_clean] [--limit N] [--ids a,b]
    python -X utf8 tools/4-r2/hls_build.py manifest          # rewrite data/catalog/r2_hls_manifest.csv from R2

Resumable by design: a file is finished when its `<id>.idx.json` is in R2 (uploaded after the .mp4),
and `run` skips finished files. Kill it at any time, rerun it here or on another machine; R2 is the
only state. Needs Python 3.10+, boto3, ffmpeg and ffprobe on PATH, and tools/4-r2/r2.env.

Per file (H1): source MP3 (from R2) -> AAC-LC 64 kbps mono 48 kHz, fragmented MP4 with fragments of
exactly 24,576 samples (0.512 s). Verified before upload: every fragment's tfdt is k*24576, the
duration matches the source within 0.15 s, and the file decodes without errors.
"""
from __future__ import annotations

import argparse, csv, json, os, shutil, struct, subprocess, sys, threading, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from r2 import BUCKET, s3  # noqa: E402  (credentials from r2.env, never printed)

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "data"
MANIFEST = DATA / "catalog" / "r2_hls_manifest.csv"
WORK = Path(os.environ.get("HLS_WORKDIR", ROOT / ".hls_work"))  # temp files; git-ignored below
VERSION, SR, FRAG, KBPS = "v1", 48000, 24576, 64
PREFIX = f"goldstein/hls/{VERSION}/"
VARIANTS = {"audio": "goldstein/audio/", "audio_clean": "goldstein/audio_clean/"}
ENCODER = f"ffmpeg aac {KBPS}k mono {SR} frag {FRAG}"
IMMUTABLE = "public, max-age=31536000, immutable"
REALTIME_PER_CORE = 60.0  # measured 2026-12-03 end to end (download, encode, verify): ~60x real time per core


# ---------- inputs ----------

def recordings() -> dict[str, dict]:
    """id -> {r2_key, duration} for every recording (hidden ones too: cheap, and publishing can change)."""
    out = {}
    for f in (DATA / "recordings").rglob("*.meta.json"):
        m = json.loads(f.read_text(encoding="utf-8"))
        out[m["id"]] = {"key": m["media"]["r2_key"], "size": m["media"].get("size_bytes", 0)}
    return out


def clean_keys() -> dict[str, tuple[str, int]]:
    p = DATA / "catalog" / "r2_clean_manifest.csv"
    if not p.exists():
        return {}
    with p.open(encoding="utf-8-sig", newline="") as fh:
        return {r["id"]: (r["key"], int(r["size"] or 0)) for r in csv.DictReader(fh)}


def jobs() -> list[dict]:
    """Every (id, variant) to encode, with its source key in R2."""
    recs, clean = recordings(), clean_keys()
    out = []
    for id_, r in sorted(recs.items()):
        out.append({"id": id_, "variant": "audio", "src": r["key"], "src_size": r["size"]})
        c = clean.get(id_)
        expected = r["key"].replace(VARIANTS["audio"], VARIANTS["audio_clean"], 1)
        if c and c[0] == expected:  # same rule as packages/data/src/build/clean.ts
            out.append({"id": id_, "variant": "audio_clean", "src": c[0], "src_size": c[1]})
    return out


def r2_keys(prefix: str) -> dict[str, int]:
    keys, token = {}, None
    while True:
        kw = {"Bucket": BUCKET, "Prefix": prefix, **({"ContinuationToken": token} if token else {})}
        page = s3.list_objects_v2(**kw)
        keys.update({o["Key"]: o["Size"] for o in page.get("Contents", [])})
        if not page.get("IsTruncated"):
            return keys
        token = page["NextContinuationToken"]


def key_of(job: dict, ext: str) -> str:
    return f"{PREFIX}{job['variant']}/{job['id']}.{ext}"


# ---------- one file ----------

def run_cmd(args: list[str]) -> str:
    p = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        raise RuntimeError(f"{args[0]} failed: {p.stderr.strip()[-500:]}")
    return p.stdout


def duration_of(path: Path) -> float:
    return float(run_cmd(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)]))


def fragment_index(mp4: Path, total_samples: int) -> dict:
    """Walk the top-level boxes: init = bytes before the first moof; one (moof+mdat) per fragment."""
    b = mp4.read_bytes()

    def boxes(off: int, end: int):
        while off < end:
            size, typ = struct.unpack(">I4s", b[off : off + 8])
            hdr = 8
            if size == 1:
                size, hdr = struct.unpack(">Q", b[off + 8 : off + 16])[0], 16
            if size < hdr:
                raise ValueError(f"bad box at {off}")
            yield off, size, typ.decode("latin-1"), hdr
            off += size

    def tfdt_of(off: int, size: int, hdr: int) -> int:
        for o2, s2, t2, h2 in boxes(off + hdr, off + size):
            if t2 == "traf":
                for o3, _s3, t3, _h3 in boxes(o2 + h2, o2 + s2):
                    if t3 == "tfdt":
                        v1 = b[o3 + 8] == 1
                        return struct.unpack(">Q" if v1 else ">I", b[o3 + 12 : o3 + (20 if v1 else 16)])[0]
        raise ValueError("moof without tfdt")

    init, sizes, pending = None, [], None
    for off, size, typ, hdr in boxes(0, len(b)):
        if typ == "moof":
            init = off if init is None else init
            k = len(sizes)
            if tfdt_of(off, size, hdr) != k * FRAG:
                raise ValueError(f"fragment {k} is off the {FRAG}-sample grid")
            pending = size
        elif typ == "mdat":
            if pending is None:
                raise ValueError("mdat without moof")
            sizes.append(pending + size)
            pending = None
    if init is None or not sizes:
        raise ValueError("no fragments")
    if init + sum(sizes) > len(b):
        raise ValueError("sizes run past the end of the file")
    expected = -(-total_samples // FRAG)
    if len(sizes) != expected:
        raise ValueError(f"{len(sizes)} fragments, expected {expected}")
    return {"v": 1, "sr": SR, "frag": FRAG, "init": init, "total_samples": total_samples, "sizes": sizes}


def build_one(job: dict) -> dict:
    tmp = WORK / f"{job['variant']}-{job['id']}"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    try:
        t0 = time.time()
        src, out = tmp / "src.mp3", tmp / "out.mp4"
        s3.download_file(BUCKET, job["src"], str(src))
        src_dur = duration_of(src)
        run_cmd(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(src), "-map", "0:a:0", "-vn", "-map_metadata", "-1",
                 "-c:a", "aac", "-b:a", f"{KBPS}k", "-ac", "1", "-ar", str(SR),
                 "-movflags", "+frag_keyframe+empty_moov+default_base_moof+cmaf", "-frag_duration", str(FRAG * 1_000_000 // SR),
                 str(out)])
        out_dur = duration_of(out)
        if abs(out_dur - src_dur) > 0.15:
            raise ValueError(f"duration {out_dur:.3f}s vs source {src_dur:.3f}s")
        run_cmd(["ffmpeg", "-v", "error", "-nostdin", "-i", str(out), "-f", "null", "-"])  # decodes cleanly
        idx = fragment_index(out, round(out_dur * SR))
        meta = {"item-id": job["id"], "variant": job["variant"], "encoder": ENCODER}
        s3.upload_file(str(out), BUCKET, key_of(job, "mp4"),
                       ExtraArgs={"ContentType": "audio/mp4", "CacheControl": IMMUTABLE, "Metadata": meta})
        # The index goes last: its presence is what marks this file finished.
        s3.put_object(Bucket=BUCKET, Key=key_of(job, "idx.json"), Body=json.dumps(idx, separators=(",", ":")).encode(),
                      ContentType="application/json", CacheControl=IMMUTABLE, Metadata=meta)
        return {"audio_sec": src_dur, "wall_sec": time.time() - t0, "mp4_size": out.stat().st_size}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---------- commands ----------

def todo(all_jobs: list[dict]) -> tuple[list[dict], dict[str, int]]:
    have = r2_keys(PREFIX)
    return [j for j in all_jobs if key_of(j, "idx.json") not in have], have


def hours(jobs_: list[dict]) -> float:
    # MP3 at 96 kbps (original) or 128 kbps (clean): a size-based estimate, good enough for an ETA.
    return sum(j["src_size"] * 8 / ((96_000 if j["variant"] == "audio" else 128_000)) for j in jobs_) / 3600


def cmd_status(_a) -> None:
    all_jobs = jobs()
    left, _ = todo(all_jobs)
    cores = os.cpu_count() or 1
    h = hours(left)
    print(f"done {len(all_jobs) - len(left)} / {len(all_jobs)} files; left {len(left)} (~{h:.0f} h of audio)")
    print(f"estimate on this machine ({cores} cores): ~{h / (REALTIME_PER_CORE * cores):.1f} h of encoding, plus download/upload")


def cmd_run(a) -> None:
    all_jobs = jobs()
    if a.only:
        all_jobs = [j for j in all_jobs if j["variant"] == a.only]
    if a.ids:
        want = set(a.ids.split(","))
        all_jobs = [j for j in all_jobs if j["id"] in want]
    left, _ = todo(all_jobs)
    # Longest first: keeps all workers busy until the end.
    left.sort(key=lambda j: -j["src_size"])
    if a.limit:
        left = left[: a.limit]
    shutil.rmtree(WORK, ignore_errors=True)  # leftovers of a killed run
    WORK.mkdir(parents=True, exist_ok=True)
    total_h, workers = hours(left), a.workers or os.cpu_count() or 1
    print(f"{len(left)} files to build (~{total_h:.0f} h of audio), {workers} workers", flush=True)
    log = (WORK.parent / ".hls_build.log").open("a", encoding="utf-8")
    lock, done_h, failed, t0 = threading.Lock(), 0.0, [], time.time()
    with ThreadPoolExecutor(workers) as pool:
        futs = {pool.submit(build_one, j): j for j in left}
        for n, f in enumerate(as_completed(futs), 1):
            j = futs[f]
            try:
                r = f.result()
                with lock:
                    done_h += r["audio_sec"] / 3600
                    rate = done_h / max((time.time() - t0) / 3600, 1e-9)
                    eta = (total_h - done_h) / rate if rate else 0
                print(f"[{n}/{len(left)}] {j['variant']}/{j['id']} {r['audio_sec'] / 60:.0f} min audio in {r['wall_sec']:.0f}s"
                      f" | {done_h:.1f}/{total_h:.0f} h, ETA {eta:.1f} h", flush=True)
                log.write(json.dumps({"id": j["id"], "variant": j["variant"], **r}) + "\n")
                log.flush()
            except Exception as e:  # keep going; a rerun retries it
                failed.append(j)
                print(f"[{n}/{len(left)}] FAILED {j['variant']}/{j['id']}: {e}", flush=True)
    print(f"finished: {len(left) - len(failed)} built, {len(failed)} failed" + (" (rerun to retry)" if failed else ""))
    sys.exit(1 if failed else 0)


def cmd_manifest(_a) -> None:
    src = {(j["id"], j["variant"]): j for j in jobs()}
    have = r2_keys(PREFIX)
    rows = []

    def row(id_: str, variant: str) -> dict:
        base = f"{PREFIX}{variant}/{id_}"
        idx = json.loads(s3.get_object(Bucket=BUCKET, Key=base + ".idx.json")["Body"].read())
        j = src.get((id_, variant), {})
        return {"id": id_, "variant": variant, "mp4_key": base + ".mp4", "mp4_size": have.get(base + ".mp4", 0),
                "idx_key": base + ".idx.json", "total_samples": idx["total_samples"], "frags": len(idx["sizes"]),
                "source_key": j.get("src", ""), "source_size": j.get("src_size", "")}

    finished = []
    for k in have:
        if k.endswith(".idx.json"):
            variant, name = k[len(PREFIX):].split("/", 1)
            if k[: -len(".idx.json")] + ".mp4" in have:
                finished.append((name[: -len(".idx.json")], variant))
    with ThreadPoolExecutor(16) as pool:
        rows = list(pool.map(lambda t: row(*t), finished))
    rows.sort(key=lambda r: (r["id"], r["variant"]))
    MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    with MANIFEST.open("w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0]) if rows else ["id", "variant", "mp4_key", "mp4_size", "idx_key",
                                                                        "total_samples", "frags", "source_key", "source_size"],
                           lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
    print(f"wrote {MANIFEST.relative_to(ROOT)}: {len(rows)} files")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    r = sub.add_parser("run")
    r.add_argument("--workers", type=int, default=0, help="parallel encodes (default: CPU count)")
    r.add_argument("--only", choices=list(VARIANTS), help="one variant only")
    r.add_argument("--limit", type=int, default=0, help="stop after N files (a pilot)")
    r.add_argument("--ids", default="", help="comma-separated ids")
    r.set_defaults(fn=cmd_run)
    sub.add_parser("manifest").set_defaults(fn=cmd_manifest)
    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
