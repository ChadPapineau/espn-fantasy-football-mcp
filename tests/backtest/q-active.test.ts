// q-active.test.ts — roadmap C12 Stage 1 (design C12 §2 "Calibration"): the shipped ESPN_ZERO_Q
// active haircut h and shrinkage k agree with the committed keyless evidence. h: Σ points ÷ Σ E1's
// EWM trailing rate over the final-report Questionable player-weeks the player played, 2023–2025
// weeks 2–17 of the C1 nflverse excerpt under the reference league's S (each season, and the pool);
// the unlisted control's ratio sits near 1, so the haircut is the designation's, not a regression to
// the mean. k: the MAE of h·μ_A over league-b's recorded Questionable player-weeks he played, with
// ESPN's weekly projection standing in for its per-game rest-of-season share (no historical ESPN
// share exists offline) — the shipped k is the lowest grid value within 0.2 % of the grid's minimum
// (the conservative end of the flat region: the fit leans toward ESPN, see constants.ts), at or
// below the minimiser, and beats the trailing rate alone (k = 0) and ESPN's rate alone (k = ∞). The practice-cell played rates are reported against
// P_ACTIVE_V2's order (a check, not new information). The odds ratio cannot be measured from
// nflverse (ESPN's historical pre-game zeros are not recorded) and stays [U]. Committed data only:
// no network. docs/evals/c12-espn-zero-q.md holds the numbers.
import { beforeAll, describe, expect, it } from "vitest";
import { ESPN_ZERO_Q } from "../../src/domain/analytics/constants.js";
import { trailingWeight } from "../../src/domain/analytics/espn-zero.js";
import type { ScoredGame } from "../../src/domain/analytics/projections-v2/backtest.js";
import {
  buildWorld,
  espnWeekRows,
  leagueBSettings,
  referenceLeagueSettings,
} from "../domain/analytics/projections-v2/helpers/data.js";
import {
  K_GRID,
  blend,
  fitShrinkK,
  haircutOf,
  maeAt,
  playedByPractice,
  qCases,
  trailingRate,
  type QCase,
  type ShrinkCase,
} from "./helpers/q-active.js";

const SEASONS = [2023, 2024, 2025] as const;
let cases: QCase[] = [];
const shrink: ShrinkCase[] = [];

beforeAll(() => {
  cases = qCases(buildWorld("reference", referenceLeagueSettings()), SEASONS);
  const rows = espnWeekRows([2024, 2025]);
  for (const season of [2024, 2025]) {
    const w = buildWorld(`league-b-${String(season)}`, leagueBSettings(season), [
      season - 1,
      season,
    ]);
    const byId = new Map(w.players.map((p) => [p.gsis_id, p]));
    for (const r of rows) {
      if (r.season !== season || r.gsis_id === null) continue;
      const rep = w.reports.get(`${r.gsis_id}|${String(season)}|${String(r.week)}`);
      if (rep?.designation !== "Questionable") continue;
      const p = byId.get(r.gsis_id);
      const g = p?.games.find((x) => x.season === season && x.week === r.week);
      // ESPN's recorded projection is 0 exactly for an inactive player (backtest.ts externalCases)
      if (p === undefined || g === undefined || !(r.projection > ESPN_ZERO_Q.eps)) continue;
      const t = trailingRate(p.games, season, r.week);
      if (t.r === null) continue;
      shrink.push({ r_trail: t.r, w_sum: t.w_sum, r_espn: r.projection, actual: g.points });
    }
  }
}, 120_000);

const game = (season: number, week: number, points: number): ScoredGame =>
  ({ season, week, points }) as unknown as ScoredGame;

describe("the trailing rate is E1's (projection.ts trailingOf)", () => {
  it("weights the most recent first, halves every 3 games, a prior-season game × 0.5, at most 8", () => {
    const gs = [game(2025, 3, 10), game(2025, 2, 20), game(2024, 17, 30), game(2025, 4, 99)];
    const t = trailingRate(gs, 2025, 4);
    const w = [trailingWeight(0, true), trailingWeight(1, true), trailingWeight(2, false)];
    expect(t.games).toBe(3);
    expect(t.w_sum).toBeCloseTo(w[0]! + w[1]! + w[2]!, 12);
    expect(t.r).toBeCloseTo((10 * w[0]! + 20 * w[1]! + 30 * w[2]!) / t.w_sum, 12);
    expect(trailingWeight(3, true)).toBeCloseTo(0.5, 12);
    expect(trailingWeight(0, false)).toBe(0.5);
    const many = Array.from({ length: 20 }, (_, i) => game(2025, i + 1, 5));
    const m = trailingRate(many, 2025, 21);
    expect(m.games).toBe(8);
    expect(m.r).toBeCloseTo(5, 12);
    // the mass the shrinkage is fitted in never exceeds 8 current-season games' (about 4.08)
    expect(m.w_sum).toBeLessThan(4.1);
    expect(trailingRate([], 2025, 3)).toEqual({ r: null, w_sum: 0, games: 0 });
    expect(trailingRate([game(2023, 5, 9)], 2025, 3).r).toBeNull();
  });
});

describe("h: the active haircut of a Questionable player who plays", () => {
  it("the pool within 0.005 and every season within 0.03 of the shipped constant; the control near 1", () => {
    const q = cases.filter((c) => c.designation === "Questionable");
    const pool = haircutOf(q);
    expect(pool.n).toBeGreaterThan(500);
    expect(Math.abs((pool.h ?? 0) - ESPN_ZERO_Q.active_haircut)).toBeLessThanOrEqual(0.005);
    for (const s of SEASONS) {
      const h = haircutOf(q.filter((c) => c.season === s));
      expect(h.n, String(s)).toBeGreaterThan(150);
      expect(Math.abs((h.h ?? 0) - ESPN_ZERO_Q.active_haircut), String(s)).toBeLessThan(0.03);
    }
    const control = haircutOf(cases.filter((c) => c.designation === null));
    expect(control.n).toBeGreaterThan(10_000);
    expect(Math.abs((control.h ?? 0) - 1)).toBeLessThan(0.03);
    // the haircut is the designation's: below the control by more than the seasons' spread
    expect((control.h ?? 0) - (pool.h ?? 0)).toBeGreaterThan(0.08);
    expect(haircutOf([])).toEqual({ h: null, n: 0, mean_actual: null, mean_trailing: null });
  });

  it("the practice cells keep P_ACTIVE_V2's order: DNP plays least, FP most", () => {
    const cells = playedByPractice(cases);
    const dnp = cells.DNP;
    const lp = cells.LP;
    const fp = cells.FP;
    expect(dnp && lp && fp).toBeTruthy();
    expect(dnp!.n + lp!.n + fp!.n).toBeGreaterThan(900);
    expect(dnp!.rate).toBeLessThan(lp!.rate);
    expect(lp!.rate).toBeLessThan(fp!.rate);
    // the control (unlisted) carries no cell
    expect(Object.values(cells).reduce((s, c) => s + c.n, 0)).toBe(
      cases.filter((c) => c.designation === "Questionable").length,
    );
  });
});

describe("k: ESPN's rate against his trailing rate, in EWM weight-mass units", () => {
  it("the shipped k is the flat region's lowest grid value and beats either rate alone", () => {
    expect(shrink.length).toBeGreaterThan(150);
    const h = ESPN_ZERO_Q.active_haircut;
    const fit = fitShrinkK(shrink, h);
    expect(fit.by_k).toHaveLength(K_GRID.length);
    const at = maeAt(shrink, ESPN_ZERO_Q.shrink_k, h);
    // within 0.2 % of the grid's minimum, never above the minimiser (the fit leans toward ESPN)
    expect(at).toBeLessThanOrEqual(fit.mae * 1.002);
    expect(ESPN_ZERO_Q.shrink_k).toBeLessThanOrEqual(fit.k);
    // the lowest grid value inside that band
    const flat = K_GRID.filter((k) => maeAt(shrink, k, h) <= fit.mae * 1.002);
    expect(Math.min(...flat)).toBe(ESPN_ZERO_Q.shrink_k);
    expect(at).toBeLessThan(maeAt(shrink, 0, h));
    expect(at).toBeLessThan(maeAt(shrink, Infinity, h));
  });

  it("blend and the grid search behave at their edges", () => {
    const c: ShrinkCase = { r_trail: 10, w_sum: 2, r_espn: 20, actual: 12 };
    expect(blend(c, 0)).toBe(10);
    expect(blend(c, Infinity)).toBe(20);
    expect(blend(c, 2)).toBe(15);
    expect(maeAt([c], 2, 1)).toBe(3);
    expect(fitShrinkK([c], 1, [0, 2, Infinity])).toMatchObject({ k: 0, mae: 2 });
    expect(fitShrinkK([c], 1, []).k).toBe(0);
  });
});
