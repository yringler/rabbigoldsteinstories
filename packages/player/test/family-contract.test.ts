import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// src/family/contract.ts is a byte-identical copy of apps/family/contract/tlt-family.ts in the family app repo
// (yringler/torahlearningtools). That repo is checked out next to this one on the owner's machine; in CI it is not,
// and the check is skipped there.
const here = dirname(fileURLToPath(import.meta.url));
const copy = resolve(here, "../src/family/contract.ts");
const REL = join("apps", "family", "contract", "tlt-family.ts");

/** The source: $TLT_FAMILY_CONTRACT_SOURCE, else torahlearningtools/<REL> in any ancestor folder. */
function findSource(): string | null {
  const env = process.env["TLT_FAMILY_CONTRACT_SOURCE"];
  if (env && existsSync(env)) return env;
  let dir = here;
  for (let i = 0; i < 8; i++) {
    const p = join(dir, "torahlearningtools", REL);
    if (existsSync(p)) return p;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const source = findSource();

describe("family contract copy", () => {
  it("is present in src/family/contract.ts", () => {
    expect(existsSync(copy)).toBe(true);
  });

  it.skipIf(source === null)("is byte-identical to the family app's contract source", () => {
    expect(readFileSync(copy).equals(readFileSync(source as string))).toBe(true);
  });
});
