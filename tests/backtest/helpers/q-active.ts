// q-active.ts — roadmap C12 Stage 1 (design C12 §2 "Calibration"): the offline evidence behind
// ESPN_ZERO_Q's active haircut h and shrinkage k, from committed keyless data only — the C1 nflverse
// excerpt (tests/domain/analytics/projections-v2/data: player-weeks scored under a league's S, and
// the final injury reports with the last practice) and league-b's recorded box scores (ESPN's
// weekly projection). No network, no ESPN request. Pure functions over the loaded world; the test
// (tests/backtest/q-active.test.ts) asserts the shipped constants against them and
// docs/evals/c12-espn-zero-q.md records the numbers. New here.
import type {
  BacktestWorld,
  ScoredGame,
} from "../../../src/domain/analytics/projections-v2/backtest.js";
import { ESPN_ZERO_Q, TRAILING } from "../../../src/domain/analytics/constants.js";
import { trailingWeight } from "../../../src/domain/analytics/espn-zero.js";
import { normalizePractice } from "../../../src/domain/analytics/projections-v2/availability.js";
import {
  indexTeamGames,
  teamGameKey,
} from "../../../src/domain/analytics/projections-v2/window.js";

/** E1's trailing rate before (season, week): the EWM of projection.ts trailingOf, and its mass. */
export interface TrailingRate {
  /** Null without a usable game. */
  readonly r: number | null;
  /** The EWM weight mass (≤ about 4.08): the shrinkage's unit. */
  readonly w_sum: number;
  readonly games: number;
}

/**
 * The trailing window E1 reads (projection.ts trailingOf): this season's games before the week and
 * the prior season's, most recent first, at most TRAILING.maxGames, weighted by trailingWeight.
 */
export function trailingRate(
  games: readonly ScoredGame[],
  season: number,
  week: number,
): TrailingRate {
  const usable = games
    .filter((g) => (g.season === season && g.week < week) || g.season === season - 1)
    .sort((a, b) => b.season - a.season || b.week - a.week)
    .slice(0, TRAILING.maxGames);
  let w = 0;
  let s = 0;
  usable.forEach((g, i) => {
    const x = trailingWeight(i, g.season === season);
    w += x;
    s += x * g.points;
  });
  return { r: w > 0 ? s / w : null, w_sum: w, games: usable.length };
}

/** One listed (or, for the control, unlisted) player-week of the excerpt. */
export interface QCase {
  readonly gsis_id: string;
  readonly season: number;
  readonly week: number;
  readonly position: string;
  /** The final report's designation (null: not listed). */
  readonly designation: string | null;
  /** The last practice, normalised (FP / LP / DNP / ""). */
  readonly practice: string;
  readonly played: boolean;
  /** Points under the world's S (0 when he did not play). */
  readonly actual: number;
  readonly trailing: TrailingRate;
}

/**
 * The player-weeks of `seasons`' weeks `first`–`last` whose team plays: every final-report
 * `Questionable` one (played or not), and — the control — every unlisted one he played. A case needs
 * a trailing game (the rate the haircut divides by).
 */
export function qCases(
  world: BacktestWorld,
  seasons: readonly number[],
  first = 2,
  last = 17,
): QCase[] {
  const teamIdx = indexTeamGames(world.team_games);
  const out: QCase[] = [];
  for (const season of seasons)
    for (let week = first; week <= last; week++)
      for (const p of world.players) {
        const game = p.games.find((g) => g.season === season && g.week === week);
        const rep = world.reports.get(`${p.gsis_id}|${String(season)}|${String(week)}`);
        const des = rep?.designation ?? null;
        const listed = des === "Questionable";
        if (!listed && (des !== null || game === undefined)) continue;
        const team = game?.team ?? rep?.team ?? null;
        if (team === null || !teamIdx.has(teamGameKey(team, season, week))) continue;
        const trailing = trailingRate(p.games, season, week);
        if (trailing.r === null) continue;
        out.push({
          gsis_id: p.gsis_id,
          season,
          week,
          position: p.position,
          designation: listed ? "Questionable" : null,
          practice: normalizePractice(rep?.practice),
          played: game !== undefined,
          actual: game?.points ?? 0,
          trailing,
        });
      }
  return out;
}

/** The active haircut: Σ actual ÷ Σ trailing rate over the played cases (a ratio of means). */
export function haircutOf(cases: readonly QCase[]): {
  readonly h: number | null;
  readonly n: number;
  readonly mean_actual: number | null;
  readonly mean_trailing: number | null;
} {
  const played = cases.filter((c) => c.played && (c.trailing.r ?? 0) > 0);
  if (played.length === 0) return { h: null, n: 0, mean_actual: null, mean_trailing: null };
  const a = played.reduce((s, c) => s + c.actual, 0);
  const t = played.reduce((s, c) => s + (c.trailing.r ?? 0), 0);
  return {
    h: a / t,
    n: played.length,
    mean_actual: a / played.length,
    mean_trailing: t / played.length,
  };
}

/** The played share of listed Questionable cases per practice cell ("" = no practice listed). */
export function playedByPractice(
  cases: readonly QCase[],
): Record<string, { readonly n: number; readonly played: number; readonly rate: number }> {
  const out: Record<string, { n: number; played: number; rate: number }> = {};
  for (const c of cases) {
    if (c.designation !== "Questionable") continue;
    const cell = (out[c.practice] ??= { n: 0, played: 0, rate: 0 });
    cell.n += 1;
    if (c.played) cell.played += 1;
  }
  for (const v of Object.values(out)) v.rate = v.n === 0 ? 0 : v.played / v.n;
  return out;
}

/** One case of the shrinkage fit: his trailing rate, ESPN's rate, what he scored. */
export interface ShrinkCase {
  readonly r_trail: number;
  readonly w_sum: number;
  readonly r_espn: number;
  readonly actual: number;
}

/** The blended μ_A of espn-zero.ts (both rates present) at shrinkage `k`. */
export const blend = (c: ShrinkCase, k: number): number =>
  Number.isFinite(k) ? (c.w_sum * c.r_trail + k * c.r_espn) / (c.w_sum + k) : c.r_espn;

/** The mean absolute error of h · blend(k) against the actuals. */
export function maeAt(cases: readonly ShrinkCase[], k: number, h: number): number {
  let s = 0;
  for (const c of cases) s += Math.abs(h * blend(c, k) - c.actual);
  return s / cases.length;
}

/** The k grid searched (0 = the trailing rate alone; Infinity = ESPN's rate alone). */
export const K_GRID: readonly number[] = Object.freeze([
  0,
  0.25,
  0.5,
  0.75,
  1,
  1.5,
  2,
  2.5,
  3,
  4,
  5,
  6,
  8,
  12,
  16,
  Infinity,
]);

/** The k of the grid that minimises the MAE (the first on a tie), with every k's MAE. */
export function fitShrinkK(
  cases: readonly ShrinkCase[],
  h: number = ESPN_ZERO_Q.active_haircut,
  grid: readonly number[] = K_GRID,
): { readonly k: number; readonly mae: number; readonly by_k: readonly [number, number][] } {
  const by: [number, number][] = grid.map((k) => [k, maeAt(cases, k, h)]);
  let best: [number, number] = by[0] ?? [0, Number.NaN];
  for (const x of by) if (x[1] < best[1]) best = x;
  return { k: best[0], mae: best[1], by_k: by };
}
