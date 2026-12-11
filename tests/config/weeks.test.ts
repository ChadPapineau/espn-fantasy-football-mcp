// weeks.test.ts — src/config/weeks.ts (plan 02 §5 bounds; plan 07 §2 `week`). Pins the structural
// week bounds' VALUES (R21-1: tools/list and every result stay byte-identical, so no bound moves),
// proves the schemas built on them accept the bound and refuse one past it, and scans src/ so no
// site that means one of these bounds carries the number as a stray literal again.
// Ported from sibling @273a45a (tests/config/weeks.test.ts), adapted to ESPN's three bounds.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { z } from "zod/v4";
import { describe, expect, it } from "vitest";
import { MATCHUP_PERIOD_MAX, SCORING_PERIOD_MAX, TOOL_WEEK_MAX } from "../../src/config/weeks.js";
import {
  BOUNDS,
  matchupPeriodSchema,
  scoringPeriodSchema,
  weekSchema,
} from "../../src/mcp/bounds.js";
import { week as outputWeek } from "../../src/mcp/tools/schemas.js";
import { SCORING_PERIOD_MAX as PATH_SCORING_PERIOD_MAX } from "../../src/providers/espn/path.js";
import { RECORD_BOUNDS } from "../../src/domain/reclog/record.js";
import { LIMITS, WAIVERS } from "../../src/domain/analytics/constants.js";
import { REPLACEMENT } from "../../src/domain/analytics/replacement.js";
import { ROSTER_AUDIT } from "../../src/domain/analytics/rosterAudit.js";
import { SCHEDULE } from "../../src/domain/analytics/scheduleStress.js";
import { byeWeek, nflverseGameId } from "../../src/store/datasets/derive.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SRC = path.join(ROOT, "src");

describe("week bound values (unchanged: R21-1 output neutrality)", () => {
  it("pins every constant", () => {
    expect(SCORING_PERIOD_MAX).toBe(22);
    expect(TOOL_WEEK_MAX).toBe(18);
    expect(MATCHUP_PERIOD_MAX).toBe(17);
  });

  it("every table that means a bound carries the named constant", () => {
    expect(BOUNDS.scoringPeriod).toEqual({ min: 0, max: SCORING_PERIOD_MAX });
    expect(BOUNDS.week).toEqual({ min: 1, max: TOOL_WEEK_MAX });
    expect(BOUNDS.matchupPeriod).toEqual({ min: 1, max: MATCHUP_PERIOD_MAX });
    expect(RECORD_BOUNDS.week).toEqual({ min: 0, max: TOOL_WEEK_MAX });
    expect(PATH_SCORING_PERIOD_MAX).toBe(SCORING_PERIOD_MAX);
    for (const t of [LIMITS, WAIVERS, REPLACEMENT, ROSTER_AUDIT, SCHEDULE])
      expect(t.maxWeeks).toBe(SCORING_PERIOD_MAX);
  });
});

describe("schemas built on the bounds: the bound passes, one past it fails", () => {
  const cases: [string, z.ZodType, number, number][] = [
    ["output week (schemas.ts)", outputWeek, 0, SCORING_PERIOD_MAX],
    ["scoringPeriodSchema", scoringPeriodSchema, 0, SCORING_PERIOD_MAX],
    ["weekSchema (tool input)", weekSchema, 1, TOOL_WEEK_MAX],
    ["matchupPeriodSchema", matchupPeriodSchema, 1, MATCHUP_PERIOD_MAX],
  ];
  for (const [name, schema, min, max] of cases) {
    it(name, () => {
      fc.assert(
        fc.property(fc.integer({ min: -1000, max: 1000 }), (n) => {
          expect(schema.safeParse(n).success).toBe(n >= min && n <= max);
        }),
      );
      expect(schema.safeParse(max + 0.5).success).toBe(false);
      // The emitted JSON Schema (what tools/list serialises) carries the same number.
      const json = z.toJSONSchema(schema) as { minimum?: number; maximum?: number };
      expect(json.maximum).toBe(max);
      expect(json.minimum).toBe(min);
    });
  }

  it("a data week index (bye, nflverse game id) is bounded by SCORING_PERIOD_MAX", () => {
    expect(byeWeek(SCORING_PERIOD_MAX)).toBe(SCORING_PERIOD_MAX);
    expect(byeWeek(SCORING_PERIOD_MAX + 1)).toBeNull();
    expect(byeWeek(0)).toBeNull();
    expect(nflverseGameId(2024, SCORING_PERIOD_MAX, "KC", "BUF")).not.toBeNull();
    expect(nflverseGameId(2024, SCORING_PERIOD_MAX + 1, "KC", "BUF")).toBeNull();
  });
});

// --- no stray literal ------------------------------------------------------------------------------

/** Every .ts file under src/, repo-relative with forward slashes. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith(".ts")) out.push(path.relative(ROOT, p).split(path.sep).join("/"));
  }
  return out.sort();
}

/** A file's code lines (number, text) with comments dropped (line comments, JSDoc/block lines). */
function codeLines(file: string): [number, string][] {
  const out: [number, string][] = [];
  let inBlock = false;
  readFileSync(path.join(ROOT, file), "utf8")
    .split("\n")
    .forEach((raw, i) => {
      let line = raw;
      if (inBlock) {
        const end = line.indexOf("*/");
        if (end === -1) return;
        line = line.slice(end + 2);
        inBlock = false;
      }
      line = line.replace(/\/\*.*?\*\//g, "");
      const open = line.indexOf("/*");
      if (open !== -1) {
        line = line.slice(0, open);
        inBlock = true;
      }
      const slashes = line.search(/(^|[^:"'`])\/\//);
      if (slashes !== -1) line = line.slice(0, slashes + 1);
      if (line.trim() !== "") out.push([i + 1, line]);
    });
  return out;
}

/** A week/scoring-period bound written as 22: a cap, a comparison, a slice, a table entry. */
const STRAY_22 = /(\.max\(|<=\s*|>\s*|slice\(0,\s*|maxWeeks:\s*|max:\s*)22\b/;
/** The tool-week (18) and matchup-period (17) bounds where the MCP schemas and E12 record mean them. */
const STRAY_TOOL_WEEK = /(\.max\(|max:\s*)(18|17)\b/;
const TOOL_WEEK_SCOPE = /^src\/(mcp\/|domain\/reclog\/record\.ts$)/;

/** Literal sites judged NOT to mean a week bound (file + the matched code, with the reason). */
const ALLOWED: readonly { file: string; text: string; why: string }[] = [
  {
    file: "src/cli/status.ts",
    text: "file_version.slice(0, 22)",
    why: "a display truncation of a version string",
  },
  {
    file: "src/mcp/bounds.ts",
    text: "assumeWeeksOut: { min: 0, max: 18 }",
    why: "a count of weeks out (E7), not a week index",
  },
  {
    file: "src/mcp/bounds.ts",
    text: "usageWindow: { min: 1, max: 17, default: 4 }",
    why: "a trailing-window length in weeks, not a matchup period",
  },
  {
    file: "src/mcp/bounds.ts",
    text: "horizonWeeks: { min: 1, max: 17 }",
    why: "a horizon length (plan 07 E5 horizon_weeks <= 17), not a matchup period",
  },
  {
    file: "src/mcp/bounds.ts",
    text: "defenseWindowWeeks: { min: 4, max: 17, default: 10 }",
    why: "a trailing-window length in weeks, not a matchup period",
  },
];

describe("no stray week-bound literal in src/", () => {
  const files = sourceFiles(SRC).filter((f) => f !== "src/config/weeks.ts");

  it("the scan sees the files it must police", () => {
    for (const f of [
      "src/mcp/tools/schemas.ts",
      "src/mcp/bounds.ts",
      "src/providers/espn/path.ts",
      "src/mcp/tools/analytics-p1.ts",
      "src/mcp/tools/market-p1.ts",
    ])
      expect(files).toContain(f);
  });

  it("finds no 22 / 18 / 17 week bound outside src/config/weeks.ts", () => {
    const stray: string[] = [];
    for (const f of files)
      for (const [n, line] of codeLines(f)) {
        const hit = STRAY_22.test(line) || (TOOL_WEEK_SCOPE.test(f) && STRAY_TOOL_WEEK.test(line));
        if (!hit) continue;
        if (ALLOWED.some((a) => a.file === f && line.includes(a.text))) continue;
        stray.push(`${f}:${String(n)}: ${line.trim()}`);
      }
    expect(stray).toEqual([]);
  });

  it("the scanner flags a planted literal and ignores one in a comment", () => {
    expect(STRAY_22.test("export const week = z.number().int().min(0).max(22);")).toBe(true);
    expect(STRAY_22.test("  maxWeeks: 22,")).toBe(true);
    expect(STRAY_22.test("x >= 1 && x <= 22")).toBe(true);
    expect(STRAY_22.test(".max(220)")).toBe(false);
    expect(STRAY_TOOL_WEEK.test("week: { min: 1, max: 18 },")).toBe(true);
    expect(STRAY_TOOL_WEEK.test(".max(180)")).toBe(false);
  });

  it("every allow-list entry still matches a line (no dead exemptions)", () => {
    for (const a of ALLOWED)
      expect(
        codeLines(a.file).some(([, l]) => l.includes(a.text)),
        `${a.file}: ${a.why}`,
      ).toBe(true);
  });
});
