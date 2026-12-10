// seeding-median.test.ts — the seeding simulator's median game and `games_played` (roadmap C25
// Stage 1; design C25 §2.1, §5 seeding-median.test.ts; changelog §R21, R21-1).
// - The regression gate: with the median game absent (or `{ enabled: false }`) and `games_played`
//   unset (or equal to W+L+T), every scenario of helpers/season-regression.ts hashes to the digest
//   that file computed on a `git archive 3a94781` tree — the code before C25 changed src/.
// - `games_played`: standings counting two results a week with `games_played` = the decided games
//   give the H2H league's weekly models (cold start and fitted); without it the mean is halved.
// - Per path (the `probe` hook): wins conservation, PF/PA and the H2H results identical with the
//   median game on and off (the "season" stream is untouched), the median results recomputed from
//   the path's own scores (a forced scenario included), one result per two-week period, a team
//   without a game drawing on its own stream.
// - The clinch bound counts median periods and is sound against a brute-force oracle over every
//   score ordering (n = 4, 2 periods left); a case the H2H-only bound eliminates stays alive.
// - Strength: P(above the median) against the Normal order-statistic integral (fixed models).
// Placeholders only (team ids 1..n). Pure.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fittedWeekly, simulateFittedSeason } from "../../../src/domain/analytics/seasonFit.js";
import { medianOutcomes } from "../../../src/domain/analytics/median.js";
import {
  simulateSeason,
  type PlayedGame,
  type ScheduledGame,
  type SeasonPathProbe,
  type SeasonSimRequest,
  type SeasonTeam,
} from "../../../src/domain/analytics/seeding.js";
import { normalCdf, normalPdf } from "../../../src/domain/analytics/math.js";
import { clockAndRng, instantPacer } from "./helpers.js";
import {
  REGRESSION_SCENARIOS,
  regressionDigests,
  type SeasonEngines,
} from "./helpers/season-regression.js";

/**
 * sha256 of each regression scenario's outcome on the code before C25 (computed by
 * helpers/season-regression.ts on a `git archive 3a94781` tree with its node_modules linked).
 */
const PRE_C25_DIGESTS: Readonly<Record<string, string>> = {
  "cold start, both readings, bracket":
    "df3a0dc0f411334b96c9030329d01705fad20b0927ce26d64f4f784346b17b0f",
  "E1 weekly with uncertain means, H2H rule, two-week final, reseed":
    "792209a7b6ce041b7ce33b15676ffba3262376611522603c2ce00948d303d232",
  "divisions first, scenarios, ties in the standings, a two-week period":
    "3b14171048ead471952a272e2d9fe0ea1633b1eb0bd21880e6d425deaae0f935",
  "points only, no marginal": "be5384720ca212b1edb7ea5ab70892b5556fec60f4e2f4ce3af46cbc607add7a",
  "no game left: the exact clinch":
    "d421b40dab1671e0fd7dc25411be6a100e75a796aa486a0311b95183e362d329",
  "late season, clinch and magic number with games left":
    "52198dc34fa5a0524a33077d3cb26a7a74746e30a9955060bed07ca901aa8ee5",
  "no week played (cold defaults)":
    "11196f13dfb3d3c47894f0578f70d0b6c5847fc081a7e58aa4f65d97e5ab503c",
  "fitted: E1 projections for some teams":
    "4b4504e63c70e3d756f7e98657a98f9a2719d045eacf8ea4ae56cffd94f6da8d",
};

const ENGINES: SeasonEngines = { simulateSeason, simulateFittedSeason };

/** The engines with every request rewritten by `f` (teams of the fitted request too). */
const rewritten = (
  f: (r: SeasonSimRequest) => SeasonSimRequest,
  g: (t: SeasonTeam) => SeasonTeam = (t) => t,
): SeasonEngines => ({
  simulateSeason: (r) => simulateSeason(f({ ...r, teams: r.teams.map(g) })),
  simulateFittedSeason: (r) =>
    simulateFittedSeason({
      ...(f({ ...r, teams: r.teams }) as typeof r),
      teams: r.teams.map((t) => g(t as SeasonTeam)),
      projections: r.projections,
    }),
});

describe("regression gate: the default path is byte-identical to the code before C25", () => {
  it("the scenarios cover what they claim", () => {
    expect(Object.keys(REGRESSION_SCENARIOS).sort()).toEqual(Object.keys(PRE_C25_DIGESTS).sort());
  });

  it("no median field, no games_played: every outcome hashes to the pre-C25 digest", async () => {
    expect(await regressionDigests(ENGINES)).toEqual(PRE_C25_DIGESTS);
  }, 120_000);

  it("median { enabled: false } and games_played = W+L+T change nothing", async () => {
    expect(
      await regressionDigests(rewritten((r) => ({ ...r, median: { enabled: false } }))),
    ).toEqual(PRE_C25_DIGESTS);
    expect(
      await regressionDigests(
        rewritten(
          (r) => r,
          (t) => ({ ...t, games_played: t.wins + t.losses + t.ties }),
        ),
      ),
    ).toEqual(PRE_C25_DIGESTS);
  }, 120_000);
});

// --- a small league builder -------------------------------------------------------------------------

const team = (
  team_id: number,
  wins: number,
  losses: number,
  points_for: number,
  o: Partial<SeasonTeam> = {},
): SeasonTeam => ({
  team_id,
  division_id: null,
  wins,
  losses,
  ties: 0,
  points_for,
  points_against: 0,
  ...o,
});

function request(over: Partial<SeasonSimRequest>): SeasonSimRequest {
  const { clock, rng } = clockAndRng();
  return {
    teams: [],
    played: [],
    remaining: [],
    me: 1,
    playoff: { team_count: 2, seeding_rule: "TOTAL_POINTS_SCORED", reseed: false, rounds: [] },
    seeding_mode: "espn_rule",
    seeding_config: { mode: "espn_rule", confirmed_at: null },
    n_sims: 1000,
    marginal: false,
    clock,
    rng,
    pacer: instantPacer,
    deadline_ms: null,
    ...over,
  };
}

/** Per path, copies of what the probe saw. */
interface PathCopy {
  wins: number[];
  losses: number[];
  ties: number[];
  pf: number[];
  pa: number[];
  scores: number[];
  winners: number[];
}
async function paths(
  r: SeasonSimRequest,
): Promise<{ paths: PathCopy[]; out: Awaited<ReturnType<typeof simulateSeason>> }> {
  const seen: PathCopy[] = [];
  const probe = (p: SeasonPathProbe): void => {
    seen.push({
      wins: Array.from(p.wins),
      losses: Array.from(p.losses),
      ties: Array.from(p.ties),
      pf: Array.from(p.pf),
      pa: Array.from(p.pa),
      scores: Array.from(p.scores),
      winners: Array.from(p.winners),
    });
  };
  const out = await simulateSeason({ ...r, probe });
  return { paths: seen, out };
}

/** A 4-team round of two periods: (1v2, 3v4), (1v3, 2v4). */
const FOUR: ScheduledGame[] = [
  { period: 5, matchup_id: 1, home: 1, away: 2 },
  { period: 5, matchup_id: 2, home: 3, away: 4 },
  { period: 6, matchup_id: 3, home: 1, away: 3 },
  { period: 6, matchup_id: 4, home: 2, away: 4 },
];

describe("games_played: the weekly model divides by the games actually played", () => {
  // the H2H league: 4 games each; the median league's standings count 8 results each
  const played: PlayedGame[] = [
    { period: 1, home: 1, away: 2, home_points: 120, away_points: 90 },
    { period: 1, home: 3, away: 4, home_points: 100, away_points: 80 },
    { period: 2, home: 1, away: 3, home_points: 110, away_points: 105 },
    { period: 2, home: 2, away: 4, home_points: 95, away_points: 99 },
    { period: 3, home: 1, away: 4, home_points: 130, away_points: 70 },
    { period: 3, home: 2, away: 3, home_points: 101, away_points: 88 },
    { period: 4, home: 1, away: 2, home_points: 90, away_points: 92 },
    { period: 4, home: 3, away: 4, home_points: 115, away_points: 85 },
  ];
  const h2h = [team(1, 3, 1, 450), team(2, 2, 2, 378), team(3, 2, 2, 408), team(4, 1, 3, 334)];
  const doubled = (gp: boolean) =>
    h2h.map((t) => ({
      ...t,
      wins: t.wins * 2,
      losses: t.losses * 2,
      ...(gp ? { games_played: t.wins + t.losses } : {}),
    }));

  it("cold start: games_played = H2H games gives the H2H league's μ and σ; without it μ is halved", async () => {
    const base = await simulateSeason(request({ teams: h2h, played, remaining: FOUR }));
    const fixed = await simulateSeason(request({ teams: doubled(true), played, remaining: FOUR }));
    const broken = await simulateSeason(
      request({ teams: doubled(false), played, remaining: FOUR }),
    );
    expect([...fixed.models.entries()]).toEqual([...base.models.entries()]);
    // the guard on the bug the field fixes: 8 "games" halve every season mean
    for (const [id, m] of base.models)
      expect(broken.models.get(id)?.mu ?? 0).toBeLessThan(m.mu * 0.75);
  });

  it("fitted: fittedWeekly reads games_played; the fitted simulation agrees with the H2H league", async () => {
    const prior = { mu: 100, sigma: 20 };
    for (const t of h2h) {
      const a = fittedWeekly(t, prior);
      const b = fittedWeekly(
        { ...t, wins: t.wins * 2, losses: t.losses * 2, games_played: 4 },
        prior,
      );
      expect(b).toEqual(a);
      expect(fittedWeekly({ ...t, wins: t.wins * 2, losses: t.losses * 2 }, prior).mu).not.toBe(
        a.mu,
      );
    }
    const projections = new Map([1, 2, 3, 4].map((id) => [id, [{ week: 5, mu: 100, sigma: 18 }]]));
    const { teams: _t, ...rest } = request({ played, remaining: FOUR });
    const a = await simulateFittedSeason({ ...rest, teams: h2h, projections });
    const b = await simulateFittedSeason({ ...rest, teams: doubled(true), projections });
    expect([...b.models.entries()]).toEqual([...a.models.entries()]);
  });

  it("a malformed games_played is refused", async () => {
    for (const games_played of [-1, 1.5, Number.NaN])
      await expect(
        simulateSeason(
          request({ teams: h2h.map((t) => ({ ...t, games_played })), played, remaining: FOUR }),
        ),
      ).rejects.toThrow(/games played/);
  });
});

describe("the median game, path by path", () => {
  const league = (n: number, scenarios: SeasonSimRequest["scenarios"] = []) =>
    request({
      teams: Array.from({ length: n }, (_, i) => team(i + 1, 2, 2, 400 + i * 10)),
      remaining: [
        ...Array.from({ length: n / 2 }, (_, k) => ({
          period: 5,
          matchup_id: k,
          home: 2 * k + 1,
          away: 2 * k + 2,
        })),
        ...Array.from({ length: n / 2 }, (_, k) => ({
          period: 6,
          matchup_id: 10 + k,
          home: 2 * k + 1,
          away: ((2 * k + 3) % n) + 1,
        })),
      ],
      scenarios,
    });

  it("on vs off, same seed: PF, PA, the scores and the H2H winners are identical on every path; the median results follow the path's scores", async () => {
    const r = league(6, [{ week: 5, matchup_id: 1, winner: 4 }]);
    const off = await paths(r);
    const on = await paths({ ...r, median: { enabled: true } });
    expect(on.paths).toHaveLength(1000);
    expect(off.paths).toHaveLength(1000);
    const n = 6;
    on.paths.forEach((p, k) => {
      const q = off.paths[k];
      if (q === undefined) throw new Error("path missing");
      expect(p.pf).toEqual(q.pf);
      expect(p.pa).toEqual(q.pa);
      expect(p.scores).toEqual(q.scores);
      expect(p.winners).toEqual(q.winners);
      // the forced game (period 5, matchup 1: teams 3 v 4) went team 4's way
      expect(p.winners[1]).toBe(1);
      // the median results: recomputed from this path's own period scores
      const added = new Array<number>(n).fill(0);
      for (const period of [5, 6]) {
        const sc = new Float64Array(n);
        r.remaining.forEach((g, gi) => {
          if (g.period !== period) return;
          sc[g.home - 1] = p.scores[2 * gi] ?? 0;
          sc[g.away - 1] = p.scores[2 * gi + 1] ?? 0;
        });
        const o = medianOutcomes(sc).out;
        for (let i = 0; i < n; i++) added[i] = (added[i] ?? 0) + (o[i] ?? 0);
      }
      for (let i = 0; i < n; i++) {
        const dw = (p.wins[i] ?? 0) - (q.wins[i] ?? 0);
        const dl = (p.losses[i] ?? 0) - (q.losses[i] ?? 0);
        expect(dw + dl + (p.ties[i] ?? 0) - (q.ties[i] ?? 0)).toBe(2);
        expect(dw - dl).toBe(added[i]);
      }
    });
    expect(on.out.median).toEqual({
      periods: [5, 6],
      drawn_slots: 0,
      odd_n: false,
      multi_week: false,
    });
    expect(off.out.median).toBeUndefined();
    expect(on.out.data.rec.assumptions.map((a) => a.text).join(" ")).toContain(
      "median game modelled",
    );
  });

  it("property: per path, wins + ties/2 added = H2H games + (n/2) × periods (n even)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(4, 6, 8),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: 1000 }),
        async (n, periods, seed) => {
          // a round robin by the circle method: every team once per period
          const valid: ScheduledGame[] = [];
          let ring = Array.from({ length: n }, (_, i) => i + 1);
          for (let p = 0; p < periods; p++) {
            for (let k = 0; k < n / 2; k++)
              valid.push({
                period: 3 + p,
                matchup_id: p * 100 + k,
                home: ring[k] ?? 1,
                away: ring[n - 1 - k] ?? 2,
              });
            ring = [ring[0] ?? 1, ring[n - 1] ?? 2, ...ring.slice(1, n - 1)];
          }
          const teams = Array.from({ length: n }, (_, i) => team(i + 1, i % 3, 1, 300 + i));
          const w0 = teams.reduce((s, t) => s + t.wins + t.ties / 2, 0);
          const l0 = teams.reduce((s, t) => s + t.losses + t.ties / 2, 0);
          const { clock, rng } = clockAndRng(undefined, seed);
          const { paths: ps } = await paths(
            request({ teams, remaining: valid, median: { enabled: true }, clock, rng }),
          );
          const nPeriods = new Set(valid.map((g) => g.period)).size;
          for (const p of ps) {
            const w = p.wins.reduce((s, x) => s + x, 0) + p.ties.reduce((s, x) => s + x, 0) / 2;
            const l = p.losses.reduce((s, x) => s + x, 0) + p.ties.reduce((s, x) => s + x, 0) / 2;
            expect(w - w0).toBeCloseTo(valid.length + (n / 2) * nPeriods, 9);
            expect(l - l0).toBeCloseTo(valid.length + (n / 2) * nPeriods, 9);
          }
        },
      ),
      { numRuns: 12 },
    );
  }, 120_000);

  it("a two-week period gives one median result, on the period's total", async () => {
    const r = league(4);
    const twoWeek = { ...r, remaining: r.remaining.map((g) => ({ ...g, weeks: 2 })) };
    const on = await paths({ ...twoWeek, median: { enabled: true } });
    for (const p of on.paths) {
      const added = p.wins.reduce((s, x) => s + x, 0) - 8;
      // 4 H2H games + 2 periods × 2 median wins, never 2 per period per team
      expect(added).toBe(4 + 4);
    }
    expect(on.out.median?.multi_week).toBe(true);
    expect(on.out.data.rec.assumptions.some((a) => a.text.includes("multi-week"))).toBe(true);
  });

  it("odd field, a team without a game: it draws its median score on its own stream; the game draws are unchanged", async () => {
    const teams = Array.from({ length: 5 }, (_, i) => team(i + 1, 1, 1, 200));
    const remaining: ScheduledGame[] = [
      { period: 3, matchup_id: 1, home: 1, away: 2 },
      { period: 3, matchup_id: 2, home: 3, away: 4 },
    ];
    const r = request({ teams, remaining });
    const off = await paths(r);
    const on = await paths({ ...r, median: { enabled: true } });
    expect(on.out.median).toEqual({ periods: [3], drawn_slots: 1, odd_n: true, multi_week: false });
    on.paths.forEach((p, k) => {
      expect(p.scores).toEqual(off.paths[k]?.scores);
      // five results: two above the median, three below (the middle score counts below)
      const dw = p.wins.reduce((s, x) => s + x, 0) - 5 - 2;
      const dl = p.losses.reduce((s, x) => s + x, 0) - 5 - 2;
      expect([dw, dl]).toEqual([2, 3]);
    });
    // team 5 does sometimes beat the median (its draw is live, not a fixed 0)
    const t5 = on.paths.filter((p) => (p.wins[4] ?? 0) > 1).length;
    expect(t5).toBeGreaterThan(100);
    expect(t5).toBeLessThan(900);
    const text = on.out.data.rec.assumptions.map((a) => a.text).join(" ");
    expect(text).toContain("odd league size");
    expect(text).toContain("without a game drew a median score");
  });

  it("a decided game of the period in progress contributes its actual score", async () => {
    // period 5: 1 v 2 decided (150 – 60); 3 v 4 still to play with every model fixed at 100 ± 0
    const fixed = { mu: 100, sigma: 0 };
    const teams = [1, 2, 3, 4].map((id) => team(id, 0, 0, 0, { weekly: fixed }));
    const played: PlayedGame[] = [
      { period: 5, home: 1, away: 2, home_points: 150, away_points: 60 },
    ];
    const remaining: ScheduledGame[] = [{ period: 5, matchup_id: 2, home: 3, away: 4 }];
    const on = await paths(request({ teams, played, remaining, median: { enabled: true } }));
    for (const p of on.paths) {
      // 3 and 4 tie at 100 (their game a tie) and straddle the median with... 150 above, 60 below:
      // sorted 150, 100, 100, 60 → team 1 +W, teams 3 and 4 level on the line (0), team 2 +L
      expect(p.wins).toEqual([1, 0, 0, 0]);
      expect(p.losses).toEqual([0, 1, 0, 0]);
      expect(p.ties).toEqual([0, 0, 2, 2]);
    }
  });
});

describe("the clinch bound counts the median periods", () => {
  it("the H2H-only bound eliminates a team the median results keep alive", async () => {
    const teams = [
      team(1, 1, 3, 400, { weekly: { mu: 100, sigma: 25 } }),
      team(2, 4, 0, 400, { weekly: { mu: 100, sigma: 25 } }),
      team(3, 4, 0, 400, { weekly: { mu: 100, sigma: 25 } }),
      team(4, 3, 1, 400, { weekly: { mu: 100, sigma: 25 } }),
    ];
    const remaining: ScheduledGame[] = [
      { period: 5, matchup_id: 1, home: 1, away: 2 },
      { period: 5, matchup_id: 2, home: 3, away: 4 },
      { period: 6, matchup_id: 3, home: 1, away: 3 },
      { period: 6, matchup_id: 4, home: 2, away: 4 },
    ];
    const r = request({ teams, remaining, n_sims: 5000 });
    const off = (await simulateSeason(r)).data.readings[0];
    const on = (await simulateSeason({ ...r, median: { enabled: true } })).data.readings[0];
    expect(off?.clinch.eliminated).toBe(true);
    expect(off?.p_playoffs).toBe(0);
    expect(on?.clinch.eliminated).toBe(false);
    expect(on?.p_playoffs ?? 0).toBeGreaterThan(0);
  });

  /** Every period's score orderings (4! each): H2H winners and median results follow the order. */
  function oracle(
    w0: number[],
    l0: number[],
    P: number,
  ): { optimisticIn: boolean[]; pessimisticIn: boolean[] } {
    const perms: number[][] = [];
    const permute = (xs: number[], acc: number[]): void => {
      if (xs.length === 0) perms.push(acc);
      xs.forEach((x, i) => {
        permute([...xs.slice(0, i), ...xs.slice(i + 1)], [...acc, x]);
      });
    };
    permute([0, 1, 2, 3], []);
    const games = [
      [
        [0, 1],
        [2, 3],
      ],
      [
        [0, 2],
        [1, 3],
      ],
    ];
    const optimisticIn: boolean[] = [];
    const pessimisticIn: boolean[] = [];
    for (const a of perms)
      for (const b of perms) {
        const w = [...w0];
        const l = [...l0];
        [a, b].forEach((order, p) => {
          const rank = (t: number) => order.indexOf(t); // 0 = the top score
          for (const [x, y] of games[p] ?? []) {
            const xWins = rank(x ?? 0) < rank(y ?? 0);
            const win = xWins ? (x ?? 0) : (y ?? 0);
            const lose = xWins ? (y ?? 0) : (x ?? 0);
            w[win] = (w[win] ?? 0) + 1;
            l[lose] = (l[lose] ?? 0) + 1;
          }
          for (let t = 0; t < 4; t++)
            if (rank(t) < 2) w[t] = (w[t] ?? 0) + 1;
            else l[t] = (l[t] ?? 0) + 1;
        });
        const pct = (t: number) => (w[t] ?? 0) / ((w[t] ?? 0) + (l[t] ?? 0));
        const mine = pct(0);
        const above = [1, 2, 3].filter((t) => pct(t) > mine + 1e-12).length;
        const atLeast = [1, 2, 3].filter((t) => pct(t) >= mine - 1e-12).length;
        optimisticIn.push(above < P);
        pessimisticIn.push(atLeast < P);
      }
    return { optimisticIn, pessimisticIn };
  }

  it("property: sound against every score ordering (eliminated ⇒ no ordering gets me in; clinched ⇒ every ordering does)", async () => {
    let flagged = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 4, maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 4, maxLength: 4 }),
        fc.integer({ min: 1, max: 3 }),
        async (w0, l0, P) => {
          const teams = w0.map((w, i) =>
            team(i + 1, w, l0[i] ?? 0, 300 + i, { weekly: { mu: 100, sigma: 20 } }),
          );
          const out = await simulateSeason(
            request({
              teams,
              remaining: FOUR,
              median: { enabled: true },
              playoff: {
                team_count: P,
                seeding_rule: "TOTAL_POINTS_SCORED",
                reseed: false,
                rounds: [],
              },
            }),
          );
          const c = out.data.readings[0]?.clinch;
          const o = oracle(
            w0,
            l0.map((x) => x),
            P,
          );
          if (c?.eliminated === true) {
            flagged += 1;
            expect(o.optimisticIn.some(Boolean)).toBe(false);
          }
          if (c?.clinched === true) {
            flagged += 1;
            expect(o.pessimisticIn.every(Boolean)).toBe(true);
          }
        },
      ),
      { numRuns: 80 },
    );
    // the property is not vacuous: some leagues are flagged
    expect(flagged).toBeGreaterThan(0);
  }, 120_000);
});

describe("strength: P(above the median) is the Normal order statistic's", () => {
  it("fixed models, me μ + 20: within 3 SE of ∫ φ_me · P(at most one of three others above)", async () => {
    const m = (mu: number) => ({ mu, sigma: 20, mean_sd: 0 });
    const teams = [
      team(1, 0, 0, 0, { weekly: m(120) }),
      team(2, 0, 0, 0, { weekly: m(100) }),
      team(3, 0, 0, 0, { weekly: m(100) }),
      team(4, 0, 0, 0, { weekly: m(100) }),
    ];
    const remaining: ScheduledGame[] = [
      { period: 1, matchup_id: 1, home: 1, away: 2 },
      { period: 1, matchup_id: 2, home: 3, away: 4 },
    ];
    const N = 20_000;
    const { paths: ps } = await paths(
      request({ teams, remaining, median: { enabled: true }, n_sims: N }),
    );
    // my median win: my wins less my H2H win
    const medianWins = ps.filter(
      (p) => (p.wins[0] ?? 0) - (p.winners[0] === 0 ? 1 : 0) === 1,
    ).length;
    const pHat = medianWins / N;
    let expected = 0;
    const lo = 0;
    const hi = 240;
    const steps = 4000;
    const h = (hi - lo) / steps;
    for (let i = 0; i <= steps; i++) {
      const x = lo + i * h;
      const F = normalCdf((x - 100) / 20);
      const f = (normalPdf((x - 120) / 20) / 20) * (F ** 3 + 3 * F ** 2 * (1 - F));
      expected += (i === 0 || i === steps ? 1 : i % 2 === 1 ? 4 : 2) * f;
    }
    expected *= h / 3;
    const se = Math.sqrt((expected * (1 - expected)) / N);
    expect(Math.abs(pHat - expected)).toBeLessThan(3 * se);
  }, 120_000);
});

describe("the fitted path passes the median flag through", () => {
  it("simulateFittedSeason with median on simulates the median game", async () => {
    const { teams: _t, ...rest } = request({ remaining: FOUR });
    const teams = [1, 2, 3, 4].map((id) => team(id, 1, 1, 200));
    const projections = new Map([1, 2, 3, 4].map((id) => [id, [{ week: 5, mu: 100, sigma: 18 }]]));
    const on = await simulateFittedSeason({
      ...rest,
      teams,
      projections,
      median: { enabled: true },
    });
    const off = await simulateFittedSeason({ ...rest, teams, projections });
    expect(on.median?.periods).toEqual([5, 6]);
    expect(off.median).toBeUndefined();
    expect(on.data.rec.assumptions.some((a) => a.text.startsWith("median game modelled"))).toBe(
      true,
    );
    expect(off.data.rec.assumptions.some((a) => a.text.startsWith("median game modelled"))).toBe(
      false,
    );
  });
});
