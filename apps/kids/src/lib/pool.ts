/**
 * The kid pool (docs/sites/kids.md §9, with DECISIONS "Website decisions": `review` items are
 * publishable, so rule 1 is "in the public export"; `hide` items never reach it). Rule 7 (owner,
 * 2026-12-21): "If you can see 1 part, you can see all" (`withWholeSets`).
 */
import type { AudienceLevel, ContentType, PublicItem } from "@goldstein/data";
import type { SerialIndexEntry } from "./serials.ts";

export const KID_LEVELS: readonly AudienceLevel[] = [
  "young_children",
  "children",
  "older_children",
  "family",
];
export const EXCLUDED_TYPES: readonly ContentType[] = [
  "shiur",
  "fragment",
  "promo",
  "family_recording",
];

export type PoolReason =
  "language" | "level" | "content_type" | "superseded" | "strong_advisory" | null;

type Reason = Exclude<PoolReason, null>;

/** Every rule (2–6) the item fails, in rule order. */
export function poolReasons(it: PublicItem): Reason[] {
  const out: Reason[] = [];
  if (it.language.primary !== "en") out.push("language");
  if (!KID_LEVELS.includes(it.audience.level)) out.push("level");
  if (EXCLUDED_TYPES.includes(it.classification.content_type)) out.push("content_type");
  if (it.audience.advisories.some((a) => a.severity === "strong")) out.push("strong_advisory");
  if (!it.derived.preferred_copy) out.push("superseded");
  return out;
}

/** Why an item is outside the kid pool on its own (null = in it). Rules 2–6; rule 1 is the export itself. */
export function poolReason(it: PublicItem): PoolReason {
  return poolReasons(it)[0] ?? null;
}

export const inKidPool = (it: PublicItem): boolean => poolReason(it) === null;

/** Items that get a page: the pool plus superseded copies that would otherwise qualify ("Other versions"). */
export const hasKidPage = (it: PublicItem): boolean => {
  const r = poolReason(it);
  return r === null || r === "superseded";
};

/** Rules that a part of a set or serial may skip when another part is in the pool (owner, 2026-12-21). */
export const SET_WAIVED: readonly Reason[] = ["level", "strong_advisory"];

/**
 * Rule 7, "If you can see 1 part, you can see all. It's rabbi goldstein, even scary or whatever isn't
 * like totally out" (owner, 2026-12-21): when any member of a group (a `classification.part` set, a
 * radio serial) is in the pool, the group's other members join it if they fail only `level` or
 * `strong_advisory`. Language, content type and superseded copies still keep an item out. Repeats
 * until nothing changes, since an admitted item can belong to a second group.
 *
 * `groups` maps a group key to its member ids. Returns the pool ids (rules 2–6 plus rule 7).
 */
export function withWholeSets(
  items: readonly PublicItem[],
  groups: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const reasons = new Map(items.map((it) => [it.id, poolReasons(it)]));
  const pool = new Set([...reasons].filter(([, r]) => r.length === 0).map(([id]) => id));
  const waivable = (id: string) => {
    const r = reasons.get(id);
    return r !== undefined && r.length > 0 && r.every((x) => SET_WAIVED.includes(x));
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const ids of groups.values()) {
      if (!ids.some((id) => pool.has(id))) continue;
      for (const id of ids) {
        if (!pool.has(id) && waivable(id)) {
          pool.add(id);
          changed = true;
        }
      }
    }
  }
  return pool;
}

/**
 * The groups rule 7 works on: `set:<set_key>` (classification.part) and `serial:<story_key>` (every
 * run of a radio serial in the serials index, plus classification.serial).
 */
export function partGroups(
  items: readonly PublicItem[],
  serials: readonly SerialIndexEntry[],
): Map<string, string[]> {
  const g = new Map<string, Set<string>>();
  const add = (key: string, id: string) => {
    const s = g.get(key);
    if (s) s.add(id);
    else g.set(key, new Set([id]));
  };
  for (const it of items) {
    const set = it.classification.part?.set_key;
    if (set) add(`set:${set}`, it.id);
    const serial = it.classification.serial?.story_key;
    if (serial) add(`serial:${serial}`, it.id);
  }
  for (const s of serials)
    for (const r of s.runs)
      for (const c of r.chapters) for (const i of c.items) add(`serial:${s.story_key}`, i.id);
  return new Map([...g].map(([k, v]) => [k, [...v]]));
}

/**
 * Filtering values shared by a whole group (owner, 2026-12-21): every pool member of a set or serial
 * gets the most permissive age_min and advisory code found among the pool members it is grouped with
 * (groups that share a member count as one), so a band that shows Part 1 also shows Part 2. Only for
 * bands and filters: pages still show each item's own age and advisories.
 */
export function groupFilterValues(
  own: ReadonlyMap<string, { age: number; adv: number }>,
  groups: ReadonlyMap<string, readonly string[]>,
): Map<string, { age: number; adv: number }> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r) ?? r;
    parent.set(x, r);
    return r;
  };
  for (const id of own.keys()) parent.set(id, id);
  for (const ids of groups.values()) {
    const [first, ...rest] = ids.filter((id) => own.has(id));
    if (first === undefined) continue;
    for (const id of rest) {
      const a = find(first);
      const b = find(id);
      if (a !== b) parent.set(b, a);
    }
  }
  const best = new Map<string, { age: number; adv: number }>();
  for (const [id, v] of own) {
    const r = find(id);
    const b = best.get(r);
    best.set(r, b ? { age: Math.min(b.age, v.age), adv: Math.min(b.adv, v.adv) } : { ...v });
  }
  const out = new Map<string, { age: number; adv: number }>();
  for (const [id, v] of own) out.set(id, best.get(find(id)) ?? v);
  return out;
}
