// median-game-neutral.test.ts — EFF_MEDIAN_GAME and the season cache end to end (roadmap C25
// Stages 1, 2 and 2b; design C25 §2.1, §4, §6; changelog §R21, R21-1). The mode comes from the
// environment only (loadConfig → buildServices → McpServerOptions.medianGame → seasonInputs).
// - Every fx-10h fixture (the base league and each of its variants): the season-reading tools
//   (tests/golden/fx10h-variants.ts SEASON_CALLS: espn_analyze_matchup season seeded and unseeded,
//   espn_analyze_lineup's PF exchange rate, espn_analyze_schedule, espn_analyze_roster and
//   espn_analyze_waivers' P(alive)) serve, with the variable unset (the season cache on) over two
//   passes 3 minutes apart (the second from the cache), and with `auto`, exactly the digests frozen
//   on a git-archive tree of 3a94781, before C25 changed src/ (fixtures/golden/fx-10h-variants.json;
//   clock stamps, the request id and age_s masked). The gate holds against the base by itself:
//   fx-10h's standings count one result per game, so `auto` never turns the median game on there.
// - `on` in fx-10h (a commissioner tracking the median by hand) changes the season answer, names
//   the rebuilt past results and stays inside the tool's strict output schema.
// - A median league — fx-10h's own standings rebuilt as H2H plus the median results its scores give
//   (a platform proxy; no fixture file) — is where `auto` applies: it equals `on`, differs from the
//   default (which halves the weekly mean and plays no median game) and is schema-valid.
// Fixture mode, temp HOME, no network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { playedMedianResults } from "../../src/domain/analytics/median.js";
import type { Standings } from "../../src/domain/league/types.js";
import { outputSchemaOf } from "../../src/mcp/define.js";
import type { McpServices } from "../../src/mcp/services.js";
import { analyzeMatchupTool } from "../../src/mcp/tools/analytics-p1.js";
import { standingsFromMatchups } from "../../src/mcp/tools/analytics.js";
import type { Stamped } from "../../src/providers/platform.js";
import {
  FX10H,
  FX10H_VARIANTS_PATH,
  SEASON_CALLS,
  fx10hDirs,
  servedPasses,
  type Fx10hVariantsGolden,
  type VariantServed,
} from "../golden/fx10h-variants.js";
import { sha256 } from "../golden/output-neutral.js";
import { faulty } from "./helpers/faults.js";
import { ESPN_FIXTURES } from "./helpers/world.js";

const FX = FX10H;
const FROZEN = JSON.parse(readFileSync(FX10H_VARIANTS_PATH, "utf8")) as Fx10hVariantsGolden;

type J = Record<string, unknown>;

/** One pass of `calls` in a fresh world on `dir` under `env` (see servedPasses). */
async function served(
  dir: string,
  env: Record<string, string>,
  wrap: (s: McpServices) => McpServices = (s) => s,
  calls: readonly (readonly [string, J])[] = SEASON_CALLS,
): Promise<VariantServed[]> {
  const [pass] = await servedPasses(dir, env, { calls, wrap });
  return pass ?? [];
}

describe("every fx-10h fixture: the default (cache on, two passes) and auto equal the frozen base", () => {
  it("each fixture, each season-reading call, each pass", async () => {
    const dirs = fx10hDirs();
    expect(dirs.length).toBeGreaterThan(20);
    // the frozen document covers exactly these fixtures and calls
    expect(Object.keys(FROZEN.digests).sort()).toEqual(
      dirs.map((d) => path.relative(ESPN_FIXTURES, d)).sort(),
    );
    expect(FROZEN.calls).toEqual(
      SEASON_CALLS.map(([name, args]) => `${name} ${JSON.stringify(args)}`),
    );
    let answered = 0;
    // four fixtures at a time, both modes side by side: each world is its own server, store and
    // clock, so running them together changes nothing they serve (the waits are the reads' pacing)
    for (let i = 0; i < dirs.length; i += 4) {
      const batch = dirs.slice(i, i + 4);
      const runs = await Promise.all(
        batch.map(async (dir) => {
          const [dflt, auto] = await Promise.all([
            servedPasses(dir, {}, { passes: 2 }),
            servedPasses(dir, { EFF_MEDIAN_GAME: "auto" }),
          ]);
          return { dir, dflt, auto };
        }),
      );
      for (const { dir, dflt, auto } of runs) {
        const rel = path.relative(ESPN_FIXTURES, dir);
        const want = FROZEN.digests[rel];
        const hash = (pass: readonly VariantServed[] | undefined) =>
          (pass ?? []).map((r) => sha256(r.text));
        expect(hash(dflt[0]), `${rel} default pass 1`).toEqual(want?.[0]);
        expect(hash(dflt[1]), `${rel} default pass 2 (cache hits)`).toEqual(want?.[1]);
        expect(hash(auto[0]), `${rel} auto`).toEqual(want?.[0]);
        answered += (dflt[0] ?? []).filter((r) => !r.isError).length;
      }
    }
    // the comparison is not vacuous: most calls were answered, not refused
    expect(answered).toBeGreaterThan(dirs.length * 2);
  }, 1_800_000);
});

interface Season {
  readonly readings: readonly { p_playoffs: number }[];
  readonly rec: { readonly assumptions: readonly { text: string }[] };
}
const season = (b: J): Season => b.data as Season;
const texts = (b: J): string =>
  season(b)
    .rec.assumptions.map((a) => a.text)
    .join(" | ");
const SEASON_ONLY = [SEASON_CALLS[0]!] as const;

describe("EFF_MEDIAN_GAME=on in fx-10h (standings count one result per game)", () => {
  it("the season answer changes, names the rebuilt past results and stays schema-valid", async () => {
    const [dflt] = await served(FX, {}, undefined, SEASON_ONLY);
    const [on] = await served(FX, { EFF_MEDIAN_GAME: "on" }, undefined, SEASON_ONLY);
    expect(dflt?.isError).toBe(false);
    expect(on?.isError).toBe(false);
    expect(on?.text).not.toBe(dflt?.text);
    expect(texts(on!.body)).toContain("median game modelled");
    expect(texts(on!.body)).toContain("past median results computed from the scores");
    expect(texts(dflt!.body)).not.toContain("median");
    expect(outputSchemaOf(analyzeMatchupTool).safeParse(on!.body).success).toBe(true);
  }, 300_000);
});

/** The standings view replaced by H2H plus the median results fx-10h's own scores give. */
function medianLeague(s: McpServices): McpServices {
  return faulty(s, {
    getStandings: async (real, ...args) => {
      const got = (await real(...args)) as Stamped<Standings>;
      const [ref] = args as [Parameters<McpServices["platform"]["getMatchups"]>[0]];
      const matchups = (await s.platform.getMatchups(ref)).value;
      const rules = (await s.platform.getLeagueRules(ref)).value;
      const d = standingsFromMatchups(
        matchups,
        rules.playoffs.regular_season_matchups,
        rules.playoffs.matchup_periods,
      );
      const med = playedMedianResults(
        d.played,
        d.teams.map((t) => t.team_id),
      );
      expect(med.periods.length).toBeGreaterThan(0);
      return {
        ...got,
        value: {
          ...got.value,
          teams: got.value.teams.map((t) => {
            const h = d.teams.find((x) => x.team_id === t.team_id);
            const m = med.byTeam.get(t.team_id);
            if (h === undefined || m === undefined) return t;
            return {
              ...t,
              wins: h.wins + m.wins,
              losses: h.losses + m.losses,
              ties: h.ties + m.ties,
              points_for: h.points_for,
              points_against: h.points_against,
            };
          }),
        },
      };
    },
  });
}

describe("a median league (fx-10h's standings counting two results a week)", () => {
  it("auto applies there: it equals on, differs from the default, schema-valid", async () => {
    const [dflt] = await served(FX, {}, medianLeague, SEASON_ONLY);
    const [auto] = await served(FX, { EFF_MEDIAN_GAME: "auto" }, medianLeague, SEASON_ONLY);
    const [on] = await served(FX, { EFF_MEDIAN_GAME: "on" }, medianLeague, SEASON_ONLY);
    for (const r of [dflt, auto, on]) expect(r?.isError).toBe(false);
    expect(auto?.text).toBe(on?.text);
    expect(auto?.text).not.toBe(dflt?.text);
    expect(texts(auto!.body)).toContain("ESPN's standings count the median game");
    expect(texts(auto!.body)).not.toContain("past median results computed");
    expect(outputSchemaOf(analyzeMatchupTool).safeParse(auto!.body).success).toBe(true);
  }, 300_000);
});
