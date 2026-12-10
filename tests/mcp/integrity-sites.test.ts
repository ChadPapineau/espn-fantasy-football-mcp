// integrity-sites.test.ts — roadmap C7 Stage B's prerequisite (docs/evals/c7-integrity.md change 2
// and "Open points": the reserve audit of every rostersOf call site): the source holds exactly the
// 14 call sites the design counted, each declares an audited site (src/mcp/integrity.ts
// INTEGRITY_RESERVE_AUDIT) in the file the audit names, and every audited site is used once. A new
// call site without a declaration — which would never be re-read, silently — fails here.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { INTEGRITY_RESERVE_AUDIT } from "../../src/mcp/integrity.js";
import { ROOT } from "./helpers/world.js";

const TOOLS = path.join(ROOT, "src", "mcp", "tools");

/** Every `rostersOf(` call (not its definition) with the text up to its closing parenthesis. */
function callSites(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const name of readdirSync(TOOLS).filter((f) => f.endsWith(".ts"))) {
    const src = readFileSync(path.join(TOOLS, name), "utf8");
    let i = src.indexOf("rostersOf(");
    while (i !== -1) {
      const before = src.slice(Math.max(0, i - 16), i);
      if (!before.includes("function ")) {
        let depth = 0;
        let j = i + "rostersOf".length;
        for (; j < src.length; j++) {
          if (src[j] === "(") depth++;
          else if (src[j] === ")" && --depth === 0) break;
        }
        out.push({ file: `src/mcp/tools/${name}`, text: src.slice(i, j + 1) });
      }
      i = src.indexOf("rostersOf(", i + 1);
    }
  }
  return out;
}

describe("the rostersOf reserve audit", () => {
  const sites = callSites();
  it("14 call sites, as the design counted", () => {
    expect(sites).toHaveLength(14);
    expect(Object.keys(INTEGRITY_RESERVE_AUDIT)).toHaveLength(14);
  });
  it("each declares an audited site in the file the audit names; each audited site is used once", () => {
    const used: string[] = [];
    for (const s of sites) {
      const m = /integritySite\(ctx, "([a-z_]+)"/.exec(s.text);
      expect(m, `${s.file}: ${s.text.slice(0, 80)}`).not.toBeNull();
      const id = m?.[1] ?? "";
      const audit = (INTEGRITY_RESERVE_AUDIT as Record<string, { file: string }>)[id];
      expect(audit, id).toBeDefined();
      expect(audit?.file, id).toBe(s.file);
      used.push(id);
    }
    expect(used.sort()).toEqual(Object.keys(INTEGRITY_RESERVE_AUDIT).sort());
  });
  it("every audit row names its reads; a reserve is never negative", () => {
    for (const [id, a] of Object.entries(INTEGRITY_RESERVE_AUDIT)) {
      expect(a.base, id).toBeGreaterThanOrEqual(0);
      expect(a.reads.length, id).toBeGreaterThan(0);
    }
  });
});
