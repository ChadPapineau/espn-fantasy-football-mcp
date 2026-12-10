// season-regression.ts — the seeding simulator's regression scenarios for roadmap C25's byte-identical
// gate (design C25 §5 "Regression gate"; changelog §R21, R21-1). Each scenario is a request the
// default path serves today: cold-start and E1 weekly models, uncertain means, both readings,
// divisions first, a bracket with byes and a two-week final, PF and forced-game scenarios, a
// two-week regular period, ties in the standings, the clinch with games left and with none, the
// fitted path. `regressionDigests` serialises every outcome (the models map as its entries) and
// hashes it; the digests the gate compares against were computed by this file on a `git archive`
// tree of the code before C25 changed src/ (seeding-median.test.ts). The simulator is passed in, so
// the same scenarios run against either tree. Placeholders only (team ids 1..n). New here.
import { createHash } from "node:crypto";
import type {
  SeasonSimOutcome,
  SeasonSimRequest,
} from "../../../../src/domain/analytics/seeding.js";
import type { FittedSeasonRequest } from "../../../../src/domain/analytics/seasonFit.js";
import { fixedClock, seededRng } from "../../../../src/domain/clock.js";

/** The simulator entry points a scenario runs through. */
export interface SeasonEngines {
  readonly simulateSeason: (req: SeasonSimRequest) => Promise<SeasonSimOutcome>;
  readonly simulateFittedSeason: (req: FittedSeasonRequest) => Promise<SeasonSimOutcome>;
}

const instant = Object.freeze({ nowMs: () => 0, yieldToLoop: () => Promise.resolve() });

type Base = Omit<SeasonSimRequest, "teams" | "clock" | "rng"> & {
  readonly teams: SeasonSimRequest["teams"];
};

const req = (seed: number, r: Base): SeasonSimRequest => ({
  ...r,
  clock: fixedClock("2026-10-06T12:00:00.000Z"),
  rng: seededRng(seed),
  pacer: instant,
  deadline_ms: null,
});

const t = (
  team_id: number,
  wins: number,
  losses: number,
  points_for: number,
  o: {
    ties?: number;
    pa?: number;
    div?: number | null;
    weekly?: { mu: number; sigma: number; mean_sd?: number } | null;
  } = {},
): SeasonSimRequest["teams"][number] => ({
  team_id,
  division_id: o.div ?? null,
  wins,
  losses,
  ties: o.ties ?? 0,
  points_for,
  points_against: o.pa ?? 0,
  ...(o.weekly === undefined ? {} : { weekly: o.weekly }),
});

/** A ten-team round robin's pairings for `periods` periods from `from`. */
function roundRobin(n: number, from: number, periods: number, skip = 0) {
  let l = Array.from({ length: n }, (_, i) => i + 1);
  const out: { period: number; home: number; away: number; matchup_id: number }[] = [];
  for (let r = 0; r < skip + periods; r++) {
    if (r >= skip)
      for (let i = 0; i < n / 2; i++)
        out.push({
          period: from + r - skip,
          home: l[i] ?? 1,
          away: l[n - 1 - i] ?? 2,
          matchup_id: (from + r - skip) * 100 + i,
        });
    l = [l[0] ?? 1, l[n - 1] ?? 2, ...l.slice(1, n - 1)];
  }
  return out;
}

/** Played games for the periods before `upto`, scores from a fixed formula. */
function played(n: number, upto: number) {
  return roundRobin(n, 1, upto - 1).map((g, k) => ({
    period: g.period,
    home: g.home,
    away: g.away,
    home_points: 90 + ((k * 37 + g.home * 11) % 50),
    away_points: 90 + ((k * 53 + g.away * 7) % 50),
  }));
}

/** Standings consistent with `played(n, upto)`. */
function standingsOf(n: number, upto: number, div?: (id: number) => number) {
  const acc = new Map<number, { w: number; l: number; t: number; pf: number; pa: number }>();
  for (let i = 1; i <= n; i++) acc.set(i, { w: 0, l: 0, t: 0, pf: 0, pa: 0 });
  for (const g of played(n, upto)) {
    const h = acc.get(g.home);
    const a = acc.get(g.away);
    if (h === undefined || a === undefined) continue;
    h.pf += g.home_points;
    h.pa += g.away_points;
    a.pf += g.away_points;
    a.pa += g.home_points;
    if (g.home_points > g.away_points) {
      h.w++;
      a.l++;
    } else if (g.home_points < g.away_points) {
      a.w++;
      h.l++;
    } else {
      h.t++;
      a.t++;
    }
  }
  return [...acc.entries()].map(([id, r]) =>
    t(id, r.w, r.l, r.pf, { ties: r.t, pa: r.pa, div: div === undefined ? null : div(id) }),
  );
}

const playoff = (team_count: number, rounds: number[][] = [], rule = "TOTAL_POINTS_SCORED") => ({
  team_count,
  seeding_rule: rule,
  reseed: false,
  rounds: rounds.map((weeks) => ({ weeks })),
});

/** The scenarios: name → how to run it with the given engines. */
export const REGRESSION_SCENARIOS: Readonly<
  Record<string, (e: SeasonEngines) => Promise<SeasonSimOutcome>>
> = {
  "cold start, both readings, bracket": (e) =>
    e.simulateSeason(
      req(11, {
        teams: standingsOf(10, 6),
        played: played(10, 6),
        remaining: roundRobin(10, 6, 9, 5),
        me: 2,
        playoff: playoff(6, [[15], [16], [17]]),
        seeding_mode: "both",
        seeding_config: { mode: "espn_rule", confirmed_at: null },
        regular_weeks: [6, 7, 8, 9, 10, 11, 12, 13, 14],
        n_sims: 2000,
      }),
    ),
  "E1 weekly with uncertain means, H2H rule, two-week final, reseed": (e) =>
    e.simulateSeason(
      req(12, {
        teams: standingsOf(8, 9).map((x, i) => ({
          ...x,
          weekly: { mu: 95 + i * 3, sigma: 18, mean_sd: i % 2 === 0 ? 6 : 0 },
        })),
        played: played(8, 9),
        remaining: roundRobin(8, 9, 4, 1),
        me: 5,
        playoff: { ...playoff(4, [[14], [15, 16]], "H2H_RECORD"), reseed: true },
        seeding_mode: "config",
        seeding_config: { mode: "espn_rule", confirmed_at: "2026-09-01T00:00:00.000Z" },
        regular_weeks: [9, 10, 11, 12],
        n_sims: 1500,
      }),
    ),
  "divisions first, scenarios, ties in the standings, a two-week period": (e) =>
    e.simulateSeason(
      req(13, {
        teams: standingsOf(10, 5, (id) => (id <= 5 ? 1 : 2)).map((x, i) =>
          i === 3 ? { ...x, wins: x.wins - 1, ties: x.ties + 2, losses: x.losses - 1 } : x,
        ),
        played: played(10, 5),
        remaining: roundRobin(10, 5, 5, 4).map((g) => (g.period === 9 ? { ...g, weeks: 2 } : g)),
        me: 4,
        playoff: playoff(5, [[15], [16], [17]]),
        seeding_mode: "espn_rule",
        seeding_config: { mode: "espn_rule", confirmed_at: null },
        // the away team of period 5's first matchup wins it; team 7 loses 35 points for
        scenarios: [
          { week: 5, matchup_id: 500, winner: roundRobin(10, 5, 5, 4)[0]?.away ?? 2 },
          { team_id: 7, pf_delta: -35 },
        ],
        n_sims: 1200,
      }),
    ),
  "points only, no marginal": (e) =>
    e.simulateSeason(
      req(14, {
        teams: standingsOf(6, 7),
        played: played(6, 7),
        remaining: roundRobin(6, 7, 3, 1),
        me: 6,
        playoff: playoff(3),
        seeding_mode: "points_only",
        seeding_config: { mode: "points_only", confirmed_at: null },
        n_sims: 1000,
        marginal: false,
        playoff_pct_espn: 0.42,
      }),
    ),
  "no game left: the exact clinch": (e) =>
    e.simulateSeason(
      req(15, {
        teams: standingsOf(8, 15, (id) => (id % 2) + 1),
        played: played(8, 15),
        remaining: [],
        me: 3,
        playoff: playoff(4, [[15], [16]]),
        seeding_mode: "both",
        seeding_config: { mode: "espn_rule", confirmed_at: null },
        n_sims: 1000,
      }),
    ),
  "late season, clinch and magic number with games left": (e) =>
    e.simulateSeason(
      req(16, {
        teams: standingsOf(10, 13),
        played: played(10, 13),
        remaining: roundRobin(10, 13, 2, 3),
        me: 1,
        playoff: playoff(4, [[15], [16]]),
        seeding_mode: "espn_rule",
        seeding_config: { mode: "espn_rule", confirmed_at: null },
        regular_weeks: [13, 14],
        n_sims: 1000,
      }),
    ),
  "no week played (cold defaults)": (e) =>
    e.simulateSeason(
      req(17, {
        teams: Array.from({ length: 6 }, (_, i) => t(i + 1, 0, 0, 0)),
        played: [],
        remaining: roundRobin(6, 1, 5),
        me: 2,
        playoff: playoff(2, [[6]]),
        seeding_mode: "espn_rule",
        seeding_config: { mode: "espn_rule", confirmed_at: null },
        n_sims: 1000,
      }),
    ),
  "fitted: E1 projections for some teams": (e) =>
    e.simulateFittedSeason({
      ...req(18, {
        teams: standingsOf(8, 6),
        played: played(8, 6),
        remaining: roundRobin(8, 6, 5, 5),
        me: 2,
        playoff: playoff(4, [[11], [12]]),
        seeding_mode: "espn_rule",
        seeding_config: { mode: "espn_rule", confirmed_at: null },
        n_sims: 1000,
      }),
      teams: standingsOf(8, 6),
      projections: new Map(
        [1, 2, 3, 5, 8].map((id) => [
          id,
          [6, 7, 8, 9, 10].map((week) => ({ week, mu: 100 + id * 2 + week, sigma: 15 + id })),
        ]),
      ),
    }),
};

/** The outcome as the gate hashes it: the JSON of the whole outcome, the models map as entries. */
export function outcomeText(o: SeasonSimOutcome): string {
  return JSON.stringify({ ...o, models: [...o.models.entries()] });
}

/** sha256 of every scenario's outcome text, by name. */
export async function regressionDigests(e: SeasonEngines): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, run] of Object.entries(REGRESSION_SCENARIOS))
    out[name] = createHash("sha256")
      .update(outcomeText(await run(e)), "utf8")
      .digest("hex");
  return out;
}
