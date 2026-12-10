// integrity-fixtures.test.ts — roadmap C7's fixture guard (docs/evals/c7-integrity.md §4 "Fixture
// guard", change 1): the integrity checks find no hard or cross fault on any fixture body (the cross
// view X1 on the projection_ros pool pages the waivers and trade tools read) — the
// recorded league-a/b/c pages (weeks 1–3, read through the provider, pages composed as the fixture
// README says), fx-10h and every variant that serves rosters, each week to its current one — and the
// recorded past-week pages, whose pool fields show the state NOW, are the regression test for H3:
// checked as the current week they would fire, so H3 must stay gated to the current week. The
// design's third set, `synthetic/`, holds error bodies only today: the guard walks it and fails the
// day a body with rosters is added there without a check of its own. Fixture mode only: no network,
// temp HOME.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkCrossView,
  checkRosterSnapshot,
  hardOf,
  scheduleTeamUnion,
  type IntegrityReport,
} from "../../src/domain/league/integrity.js";
import type { RosterSlots } from "../../src/domain/league/types.js";
import { E5_POSITION_PAGE, defaultWaiverMarket } from "../../src/mcp/tools/analytics.js";
import type { FantasyPlatform } from "../../src/providers/platform.js";
import { ESPN_FIXTURES, makeWorld, type LeagueSlot, type World } from "./helpers/world.js";

const FX = path.join(ESPN_FIXTURES, "fx-10h");
const manifest = JSON.parse(readFileSync(path.join(FX, "manifest.json"), "utf8")) as {
  clock: string;
  current_week: number;
  variants: string[];
};

/**
 * The pool pages the X1 sites read (C7 §1 "Cross-view"): espn_analyze_trade's poolPage (position
 * null, 50) and espn_analyze_waivers' candidatePool — the same all-position page, the default
 * market's flex slot page (50), and one E5_POSITION_PAGE page per position the league's slots name.
 */
function toolPoolPages(slots: RosterSlots): { position: string | null; limit: number }[] {
  const out: { position: string | null; limit: number }[] = [{ position: null, limit: 50 }];
  const market = defaultWaiverMarket(slots);
  if (market.slot !== null) out.push({ position: market.slot, limit: 50 });
  // the offensive positions and K, D/ST a waivers call names (one page each); IDP slots are not priced
  const named = new Set(
    slots.slots.filter((s) => s.count > 0).flatMap((s) => s.eligible_positions),
  );
  for (const p of ["QB", "RB", "WR", "TE", "K", "D/ST"])
    if (named.has(p)) out.push({ position: p, limit: E5_POSITION_PAGE });
  return out;
}

async function bodyChecks(
  world: World,
  weeks: readonly number[],
  currentOverride?: number,
): Promise<{ week: number; report: IntegrityReport; asCurrent: IntegrityReport }[]> {
  const p: FantasyPlatform = world.services.platform;
  const ref = world.services.league;
  const league = (await p.getLeague(ref)).value;
  const slots = (await p.getRosterSlots(ref)).value;
  const standings = (await p.getStandings(ref)).value.teams.map((t) => t.team_id);
  const schedule = scheduleTeamUnion((await p.getMatchups(ref)).value);
  const out = [];
  for (const w of weeks) {
    const rosters = (await p.getRosters(ref, w)).value;
    const base = {
      rosters,
      week: w,
      league_size: league.size,
      slots,
      settings_older_than_body: false,
      other_team_sets: { standings, schedule },
    };
    out.push({
      week: w,
      report: checkRosterSnapshot({
        ...base,
        current_week: currentOverride ?? league.clock.current_scoring_period,
      }),
      asCurrent: checkRosterSnapshot({ ...base, current_week: w }),
    });
  }
  return out;
}

describe("the recorded leagues: no hard finding; their past-week pool fields would trip H3", () => {
  for (const league of [
    "league-a",
    "league-b",
    "league-c",
  ] as const satisfies readonly LeagueSlot[])
    it(`${league} weeks 1-3`, async () => {
      const world = await makeWorld({ league });
      try {
        const rows = await bodyChecks(world, [1, 2, 3]);
        let pastPoolState = 0;
        let wouldTrip = 0;
        for (const r of rows) {
          expect(hardOf(r.report), `${league} week ${String(r.week)}`).toEqual([]);
          expect(r.report.unchecked).toContain("holder_mismatch");
          pastPoolState +=
            r.report.findings.find((f) => f.code === "past_week_pool_state")?.count ?? 0;
          wouldTrip += r.asCurrent.findings.find((f) => f.code === "holder_mismatch")?.count ?? 0;
        }
        // C7 change 1: the recorded pages name other holders on past weeks
        expect(pastPoolState).toBeGreaterThan(0);
        expect(wouldTrip).toBe(pastPoolState);
      } finally {
        world.cleanup();
      }
    }, 120_000);
});

describe("fx-10h and its variants: no hard or cross finding on any week", () => {
  for (const variant of ["", ...manifest.variants])
    it(
      variant === "" ? "fx-10h" : `fx-10h/${variant}`,
      async () => {
        const dir = variant === "" ? FX : path.join(FX, variant);
        const world = await makeWorld({
          env: { EFF_FIXTURE_DIR: dir, EFF_TOOLSET: "full" },
          teamId: 2,
          clock: manifest.clock,
        });
        try {
          let rows: Awaited<ReturnType<typeof bodyChecks>>;
          try {
            rows = await bodyChecks(
              world,
              Array.from({ length: manifest.current_week }, (_, i) => i + 1),
            );
          } catch (e) {
            // a variant that serves no league or rosters (a refused session, a drifted mRoster) has no
            // body to check; it must fail as a coded ESPN error, never something else
            expect((e as { effCode?: unknown }).effCode, variant).toEqual(expect.any(String));
            return;
          }
          for (const r of rows)
            expect(hardOf(r.report), `${variant} week ${String(r.week)}`).toEqual([]);
          const current = rows[rows.length - 1];
          if (current === undefined) throw new Error("no week");
          const ref = world.services.league;
          const rosters = (await world.services.platform.getRosters(ref, current.week)).value;
          const slots = (await world.services.platform.getRosterSlots(ref)).value;
          // the pages X1 runs on in the tools: the trade's one page of every position and the
          // waivers' pages (every position, the default flex market's slot, one per position), all
          // by ESPN's rest-of-season projection, as candidatePool and poolPage read them
          // every tool page on fx-10h itself; a variant (injected text, projections, a session or
          // drift state, the same pool membership) gets the trade's all-position page only — each
          // fixture page costs the provider's ~1 s pacing, and 25 variants x 8 pages would not fit
          const pages = variant === "" ? toolPoolPages(slots) : toolPoolPages(slots).slice(0, 1);
          if (variant === "") expect(pages.length).toBeGreaterThan(5);
          let checked = 0;
          for (const pg of pages) {
            let items;
            try {
              items = (
                await world.services.platform.listPlayers(
                  ref,
                  {
                    status: "AVAILABLE",
                    position: pg.position,
                    sort: "projection_ros",
                    week: current.week,
                    injured: null,
                  },
                  { limit: pg.limit, offset: 0 },
                )
              ).value.items;
            } catch (e) {
              // a variant that serves no pool fails as a coded ESPN error (the tools then run no X1)
              expect(
                (e as { effCode?: unknown }).effCode,
                `${variant} ${String(pg.position)}`,
              ).toEqual(expect.any(String));
              continue;
            }
            checked++;
            const x = checkCrossView(rosters, items, {
              week: current.week,
              current_week: current.week,
            });
            expect(hardOf(x), `${variant} pool ${String(pg.position)}`).toEqual([]);
          }
          if (variant === "") expect(checked).toBe(pages.length);
        } finally {
          world.cleanup();
        }
      },
      120_000,
    );
});

describe("synthetic/: no roster body unchecked", () => {
  /** Every JSON file under a directory. */
  function jsonFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
      const p = path.join(dir, n);
      if (statSync(p).isDirectory()) return jsonFiles(p);
      return n.endsWith(".json") ? [p] : [];
    });
  }
  it("every synthetic body is walked; none carries a team roster (so none escapes the guard)", () => {
    const files = jsonFiles(path.join(ESPN_FIXTURES, "synthetic"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const body = JSON.parse(readFileSync(f, "utf8")) as { teams?: { roster?: unknown }[] };
      const rostered = Array.isArray(body.teams) && body.teams.some((t) => t.roster !== undefined);
      // a roster-bearing synthetic body needs its own entry in this guard before it lands
      expect(rostered, path.relative(ESPN_FIXTURES, f)).toBe(false);
    }
  });
});
