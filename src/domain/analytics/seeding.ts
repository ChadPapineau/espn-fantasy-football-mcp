// seeding.ts — the seeding-scenario simulator under both readings (research 05 §2.4; plan 07 E3
// `season` — Phase-1a domain code because E2's PF exchange rate needs it; plan 10 A10a): ≥ 10 000
// paths; every remaining matchup drawn from each team's weekly Normal(μ, σ) (E1's lineup when
// given, else the cold-start model: the season-to-date mean shrunk n/(n+4) toward the league mean,
// σ pooled, and — Phase 3, B2b fix — the mean's own uncertainty drawn once per path from its
// posterior, sd σ/√(n+4), the normal–normal model the n/(n+4) shrinkage implies; without it every
// path knew each team's true strength and early-season P(playoffs) was over-confident: research 05
// §8.4 #5's checkpoints, docs/evals/phase3-startsit.md); the exact tiebreak chain per `playoffSeedingRule` (TOTAL_POINTS_SCORED: win % → PF →
// H2H → division → PA → coin; research 05 §2.1) with division winners first when the league has
// more than one division (reading (a)), PF only under reading (b); the bracket with the bye rule of
// research 05 §2.3; marginal values by re-running from perturbed states on common random numbers.
// Cooperative batches under the CPU deadline (plan 01 §1.1). Phase 3 (plan 10 C4; additive):
// `rankFinalStandings` applies the same chain once to a finished season. Stage C round 3: the
// deterministic clinch and the cutoff's wins gap read the standings as the chain does — win % with a
// tie as half a win, and the chain itself once no game remains. Roadmap C25 Stage 1 (design C25
// §2.1; changelog §R21, R21-1): behind request fields no tool sets by default — `median` adds one
// result against the league median per remaining regular period to W/L/T only (never PF/PA, never
// the H2H results), the clinch bound counts those periods, and `SeasonTeam.games_played` replaces
// W+L+T as the games the weekly model divides by (a median league's standings count two results per
// week). Absent, every output is byte-identical. Pure. New here.
import type { Clock, Rng } from "../clock.js";
import type { SeedingMode } from "../../config/schema.js";
import type { Week } from "../league/types.js";
import { SEEDING, Z90 } from "./constants.js";
import { loopPacer, runCooperative, SLICE_CPU_MS, type Pacer } from "./cooperative.js";
import { ensure } from "./errors.js";
import { medianOutcomes } from "./median.js";
import { type AnyStamp, collectInputs, mergeInputs, newestAsOf } from "./inputs.js";
import { normalDist, normalDraw, round } from "./math.js";
import {
  seedingStatus,
  type Assumption,
  type InputFreshness,
  type MarginalValue,
  type SeasonReading,
  type SeasonScenario,
  type SeasonSimData,
  type SeedingModeArg,
} from "./types.js";

/** One team's standing and weekly scoring model. */
export interface SeasonTeam {
  readonly team_id: number;
  readonly division_id: number | null;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly points_for: number;
  readonly points_against: number;
  /**
   * Roadmap C25: the decided games the weekly model divides points for by (season mean, shrink
   * weight, pooled σ); absent → wins + losses + ties. Set from the decided H2H games when the
   * standings count median results too (two results a week), so the mean is not halved.
   */
  readonly games_played?: number;
  /**
   * The team's weekly lineup total from E1 (mean, sd); null → the cold-start model. `mean_sd`: the
   * posterior sd of `mu` itself, drawn once per path (seasonFit.ts sets it for an E1 prior updated
   * by the season's evidence); absent or 0 → `mu` is taken as known.
   */
  readonly weekly?: {
    readonly mu: number;
    readonly sigma: number;
    readonly mean_sd?: number;
  } | null;
}

/** A decided regular-season matchup (mMatchup `schedule[]` with a winner). */
export interface PlayedGame {
  readonly period: number;
  readonly home: number;
  readonly away: number;
  readonly home_points: number;
  readonly away_points: number;
}

/** A remaining regular-season matchup. */
export interface ScheduledGame {
  readonly period: number;
  readonly matchup_id?: number;
  readonly home: number;
  readonly away: number;
  /** Scoring periods the matchup spans (default 1). */
  readonly weeks?: number;
}

/** One playoff round: the NFL weeks it spans (`matchupPeriods` of the playoff periods). */
export interface PlayoffRound {
  readonly weeks: readonly Week[];
}

/** A simulator request. */
export interface SeasonSimRequest {
  readonly teams: readonly SeasonTeam[];
  readonly played: readonly PlayedGame[];
  readonly remaining: readonly ScheduledGame[];
  /** The team the outputs are for (my team). */
  readonly me: number;
  readonly playoff: {
    readonly team_count: number;
    /** `playoffSeedingRule`. */
    readonly seeding_rule: string;
    readonly reseed: boolean | null;
    /** The playoff rounds in order; [] → no bracket (p_champion null, playoff weeks unknown). */
    readonly rounds: readonly PlayoffRound[];
  };
  /** The reading: `config` (the operator's), an explicit one, or `both` (only when asked). */
  readonly seeding_mode: SeedingModeArg;
  readonly seeding_config: {
    readonly mode: SeedingMode;
    readonly confirmed_at: string | null;
  };
  /** Remaining regular-season weeks (for `p_alive_by_week`); empty → not reported. */
  readonly regular_weeks?: readonly Week[];
  readonly scenarios?: readonly SeasonScenario[];
  readonly n_sims?: number;
  /** Run the seven marginal-value perturbations (default true). */
  readonly marginal?: boolean;
  readonly playoff_pct_espn?: number | null;
  readonly clock: Clock;
  readonly rng: Rng;
  readonly pacer?: Pacer;
  readonly deadline_ms?: number | null;
  readonly stamps?: readonly AnyStamp[];
  readonly inputs?: readonly InputFreshness[];
  /**
   * Roadmap C25: the weekly game against the league median. Enabled → every remaining regular
   * period gives each team one more result (top half of the period's scores +1 W, the rest +1 L, a
   * tie on the boundary +1 T), counted in W/L/T only; absent or disabled → none (today's model).
   */
  readonly median?: { readonly enabled: boolean };
  /**
   * Test hook: called after each path's base-variant aggregates (before ranking). Never set by a
   * tool; it reads the arrays and must not keep them.
   */
  readonly probe?: (path: SeasonPathProbe) => void;
}

/** What `SeasonSimRequest.probe` sees of one path (team order is `teams`'). */
export interface SeasonPathProbe {
  readonly wins: Float64Array;
  readonly losses: Float64Array;
  readonly ties: Float64Array;
  readonly pf: Float64Array;
  readonly pa: Float64Array;
  /** The remaining games' sampled scores (home, away) after any forced swap, in `remaining` order. */
  readonly scores: Float64Array;
  /** The H2H winner of each remaining game: 0 home, 1 away, 2 tie. */
  readonly winners: Int8Array;
}

/** The simulator's outcome. */
export interface SeasonSimOutcome {
  readonly data: SeasonSimData;
  readonly partial: boolean;
  readonly warnings: readonly string[];
  /** The weekly models used (team id → μ, σ) — what a reader needs to reproduce a run. */
  readonly models: ReadonlyMap<number, { readonly mu: number; readonly sigma: number }>;
  /**
   * The scoring periods the `plus_3_ppw` marginal spans: those of `me`'s remaining (undecided)
   * regular-season matchups — the week in progress among them — each counted for the periods its
   * matchup spans. `marginal_values.plus_3_ppw` is the change from 3 more points in each of them,
   * so a caller scaling it linearly must divide by this horizon, never by a count of its own weeks
   * (E6's ΔU: Stage C finding trade-locked-week-counted).
   */
  readonly marginal_weeks: number;
  /**
   * Roadmap C25: the median game as simulated (not served): the remaining regular periods that gave
   * a median result, and whether any of them drew a score for a team without a game. Absent when
   * the median game is off.
   */
  readonly median?: {
    readonly periods: readonly number[];
    readonly drawn_slots: number;
    readonly odd_n: boolean;
    readonly multi_week: boolean;
  };
}

// --- tiebreak chains (research 05 §2.1) ---------------------------------------------------------------

/** One tiebreak level. */
export type TieLevel =
  "win_pct" | "points_for" | "head_to_head" | "division_record" | "points_against" | "coin_flip";

/** The chain of a seeding rule under a reading; unknown rules read as TOTAL_POINTS_SCORED (flagged). */
export function tiebreakChain(
  mode: SeedingMode,
  rule: string,
): { readonly chain: readonly TieLevel[]; readonly known: boolean } {
  if (mode === "points_only") return { chain: ["points_for", "coin_flip"], known: true };
  switch (rule) {
    case "TOTAL_POINTS_SCORED":
      return {
        chain: [
          "win_pct",
          "points_for",
          "head_to_head",
          "division_record",
          "points_against",
          "coin_flip",
        ],
        known: true,
      };
    case "H2H_RECORD":
      return {
        chain: [
          "win_pct",
          "head_to_head",
          "points_for",
          "division_record",
          "points_against",
          "coin_flip",
        ],
        known: true,
      };
    case "INTRA_DIVISION_RECORD":
      return {
        chain: [
          "division_record",
          "head_to_head",
          "win_pct",
          "points_for",
          "points_against",
          "coin_flip",
        ],
        known: true,
      };
    default:
      return {
        chain: [
          "win_pct",
          "points_for",
          "head_to_head",
          "division_record",
          "points_against",
          "coin_flip",
        ],
        known: false,
      };
  }
}

/** One game result for H2H / division records: winner 0 home, 1 away, 2 tie. */
interface Result {
  readonly a: number;
  readonly b: number;
  winner: number;
}

/** Aggregates the ranking reads. */
interface Agg {
  readonly n: number;
  readonly wins: Float64Array;
  readonly losses: Float64Array;
  readonly ties: Float64Array;
  readonly pf: Float64Array;
  readonly pa: Float64Array;
  readonly div: Int32Array;
  readonly coin: Float64Array;
  readonly results: readonly Result[];
}

/** A typed-array read whose index the caller has bounded (the fallback is never taken). */
const rd = (a: ArrayLike<number>, i: number): number => a[i] ?? 0;
/** a[i] += by. */
const add = (a: Float64Array, i: number, by: number): void => {
  a[i] = rd(a, i) + by;
};

const pct = (w: number, l: number, t: number): number => {
  const g = w + l + t;
  return g > 0 ? (w + t / 2) / g : 0;
};

/** The metric of a level for team i within group g (higher is better). */
function metric(level: TieLevel, i: number, group: readonly number[], s: Agg): number {
  switch (level) {
    case "win_pct":
      return pct(rd(s.wins, i), rd(s.losses, i), rd(s.ties, i));
    case "points_for":
      return rd(s.pf, i);
    case "points_against":
      // fewer points against ranks higher [U]: the tiebreak's direction is unverified
      return -rd(s.pa, i);
    case "coin_flip":
      return rd(s.coin, i);
    case "head_to_head": {
      let w = 0;
      let g = 0;
      for (const r of s.results) {
        const iHome = r.a === i;
        if (!iHome && r.b !== i) continue;
        const other = iHome ? r.b : r.a;
        if (!group.includes(other)) continue;
        g += 1;
        if (r.winner === 2) w += 0.5;
        else if ((r.winner === 0) === iHome) w += 1;
      }
      return g > 0 ? w / g : 0.5;
    }
    case "division_record": {
      const d = s.div[i] ?? -1;
      if (d < 0) return 0;
      let w = 0;
      let g = 0;
      for (const r of s.results) {
        const iHome = r.a === i;
        if (!iHome && r.b !== i) continue;
        const other = iHome ? r.b : r.a;
        if ((s.div[other] ?? -2) !== d) continue;
        g += 1;
        if (r.winner === 2) w += 0.5;
        else if ((r.winner === 0) === iHome) w += 1;
      }
      return g > 0 ? w / g : 0;
    }
  }
}

/** Orders a group by the chain from `level` on: split by the level's metric, recurse into ties. */
function orderGroup(group: number[], chain: readonly TieLevel[], level: number, s: Agg): number[] {
  if (group.length <= 1 || level >= chain.length) return group;
  const lv = chain[level] ?? "coin_flip";
  const vals = group.map((i) => ({ i, v: metric(lv, i, group, s) }));
  vals.sort((x, y) => y.v - x.v || x.i - y.i);
  const out: number[] = [];
  let k = 0;
  while (k < vals.length) {
    let j = k;
    while (j + 1 < vals.length && Math.abs((vals[j + 1]?.v ?? 0) - (vals[k]?.v ?? 0)) <= 1e-9)
      j += 1;
    const tied = vals.slice(k, j + 1).map((x) => x.i);
    out.push(...(tied.length > 1 ? orderGroup(tied, chain, level + 1, s) : tied));
    k = j + 1;
  }
  return out;
}

/**
 * The season simulation's batch (plan 03 §1.2's ≤ 20 ms CPU batch; the round-4b server refix's F1
 * remainder): a slice's share, SLICE_CPU_MS, not COOPERATIVE.batchMs. Its batches set
 * espn_analyze_matchup `season`'s longest run on the CPU — the local turn profile's longest
 * stretches were all season-simulation batches (12.1 ms of 12-ms batches, 21 of them for 10 000
 * paths on fx-10h). The process job's per-call notice reads `cpu_max_ms`, the thread's CPU over one
 * heartbeat interval, beside `gap`, that interval less the 5 ms tick (tests/e2e/fixtures/
 * heartbeat.cjs): a busy interval reads cpu ≈ gap + 5, so `cpu_max_ms` is the length of the run
 * itself (21.9 ms at 6eda72d: a 12-ms batch, the sibling turns around it and a 1.3 ms GC). An 8-ms
 * batch shortens the run the batch sets; the paths, their order and so the answer are the same
 * (runCooperative: a deterministic prefix). The round-4c verifier's R4C-VS-1 corrected this reading.
 */
export const SEASON_SIM_BATCH_MS = SLICE_CPU_MS;

/** The most coin orders the no-game-left clinch check tries (6!: six teams level on points for). */
export const CLINCH_COIN_ORDERS_MAX = 720;

/**
 * My best and worst seat over every coin order that can matter, or null when there are more than
 * CLINCH_COIN_ORDERS_MAX of them. Teams whose points for differ never meet at the coin under an
 * espn_rule chain (points for comes before it in each), so the coin is permuted only within groups
 * of teams sharing their points for (chained within the ranking's own 1e-9), every other team's coin
 * fixed and distinct.
 */
export function coinOrderSeats(
  n: number,
  pf: ArrayLike<number>,
  seatOf: (coin: Float64Array) => number,
): { best: number; worst: number } | null {
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => rd(pf, a) - rd(pf, b) || a - b);
  const groups: number[][] = [];
  for (const i of idx) {
    const g = groups[groups.length - 1];
    const prev = g?.[g.length - 1];
    if (g !== undefined && prev !== undefined && Math.abs(rd(pf, i) - rd(pf, prev)) <= 1e-9)
      g.push(i);
    else groups.push([i]);
  }
  const tied = groups.filter((g) => g.length > 1);
  let total = 1;
  for (const g of tied) {
    for (let k = 2; k <= g.length; k++) total *= k;
    if (total > CLINCH_COIN_ORDERS_MAX) return null;
  }
  const coin = Float64Array.from({ length: n }, (_, i) => n - i);
  let best = Number.POSITIVE_INFINITY;
  let worst = Number.NEGATIVE_INFINITY;
  // every permutation of every group (an odometer over the groups' permutations, Heap-free: each
  // group's order is the k-th permutation of its members' own coin values)
  const perms = tied.map((g) => permutations(g.map((i) => rd(coin, i))));
  const at = tied.map(() => 0);
  for (;;) {
    tied.forEach((g, gi) => {
      const order = perms[gi]?.[at[gi] ?? 0] ?? [];
      g.forEach((team, k) => {
        coin[team] = order[k] ?? 0;
      });
    });
    const seat = seatOf(coin);
    best = Math.min(best, seat);
    worst = Math.max(worst, seat);
    let gi = 0;
    while (gi < tied.length) {
      const next = (at[gi] ?? 0) + 1;
      if (next < (perms[gi]?.length ?? 0)) {
        at[gi] = next;
        break;
      }
      at[gi] = 0;
      gi += 1;
    }
    if (gi === tied.length) break;
  }
  return { best, worst };
}

/** Every permutation of a short list (the caller bounds its length by CLINCH_COIN_ORDERS_MAX). */
function permutations(xs: readonly number[]): number[][] {
  if (xs.length <= 1) return [[...xs]];
  const out: number[][] = [];
  xs.forEach((x, i) => {
    for (const rest of permutations([...xs.slice(0, i), ...xs.slice(i + 1)]))
      out.push([x, ...rest]);
  });
  return out;
}

/** The final order of every team under a reading (division winners first under espn_rule with > 1 division). */
function rankAll(chain: readonly TieLevel[], divisionsFirst: boolean, s: Agg): number[] {
  const all = Array.from({ length: s.n }, (_, i) => i);
  if (!divisionsFirst) return orderGroup(all, chain, 0, s);
  const byDiv = new Map<number, number[]>();
  for (const i of all) {
    const d = s.div[i] ?? -1;
    byDiv.set(d, [...(byDiv.get(d) ?? []), i]);
  }
  const winners: number[] = [];
  for (const members of byDiv.values()) {
    const best = orderGroup(members, chain, 0, s)[0];
    if (best !== undefined) winners.push(best);
  }
  const winnerSet = new Set(winners);
  return [
    ...orderGroup(winners, chain, 0, s),
    ...orderGroup(
      all.filter((i) => !winnerSet.has(i)),
      chain,
      0,
      s,
    ),
  ];
}

/** The standard bracket order of seeds for a power-of-two bracket (1, 8, 4, 5, 2, 7, 3, 6 for 8). */
export function bracketOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const m = order.length * 2 + 1;
    order = order.flatMap((s) => [s, m - s]);
  }
  return order;
}

/** The bracket size (next power of two ≥ the field). */
const bracketSize = (p: number): number => {
  let b = 1;
  while (b < p) b *= 2;
  return b;
};

// --- final standings (Phase 3, plan 10 C4; research 05 §2.4 "Evaluation", §8.4 #5; additive) --------
// The simulator's own chain — `tiebreakChain` and `rankAll`, the code every simulated path ranks
// with — applied once to a finished season's standings and decided games, so the seeding
// reproduction (src/domain/analytics/seeding-reproduce/) tests exactly what the simulator does.

/** One team's final regular-season standing. */
export interface FinalStandingTeam {
  readonly team_id: number;
  readonly division_id: number | null;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly points_for: number;
  readonly points_against: number;
}

/** The decided outcomes a final game may carry. */
const FINAL_WINNERS = Object.freeze(["HOME", "AWAY", "TIE"] as const);

/** One decided regular-season game (the head-to-head and division records read these). */
export interface FinalGame {
  readonly home: number;
  readonly away: number;
  readonly winner: "HOME" | "AWAY" | "TIE";
}

/** A final-standings ranking request. */
export interface FinalRankingRequest {
  readonly teams: readonly FinalStandingTeam[];
  readonly games: readonly FinalGame[];
  readonly mode: SeedingMode;
  /** `playoffSeedingRule`. */
  readonly rule: string;
  /**
   * Truncates the chain to its first `levels` levels (default: the whole chain). Teams still tied
   * keep their order in `teams` — so ranking `teams` and its reverse agree exactly when no tie
   * survives the first `levels` levels.
   */
  readonly levels?: number;
  /** The coin flip's order: `forward` — earlier in `teams` wins; `reverse` — later wins. */
  readonly coin?: "forward" | "reverse";
}

/** The ranking: team ids, seed 1 first, and the chain it applied. */
export interface FinalRanking {
  readonly order: readonly number[];
  readonly chain: readonly TieLevel[];
  readonly divisions_first: boolean;
  readonly known_rule: boolean;
}

/**
 * Ranks a finished season under a reading with the simulator's chain: division winners first when
 * the league has more than one division (reading (a) only), then the chain of `rule`. Throws
 * AnalyticsError `invalid_request` on a malformed season (duplicate or unknown teams, a team
 * playing itself, a non-finite or negative standing).
 */
export function rankFinalStandings(req: FinalRankingRequest): FinalRanking {
  const n = req.teams.length;
  ensure(n >= 2 && n <= SEEDING.maxTeams, "team count out of range", "teams");
  const idx = new Map<number, number>();
  req.teams.forEach((t, i) => idx.set(t.team_id, i));
  ensure(idx.size === n, "duplicate team id", "teams");
  for (const t of req.teams)
    ensure(
      Number.isInteger(t.team_id) &&
        [t.wins, t.losses, t.ties, t.points_for, t.points_against].every(
          (x) => Number.isFinite(x) && x >= 0,
        ),
      "standings must be finite and non-negative",
      "teams",
    );
  const results: Result[] = req.games.map((g) => {
    const a = idx.get(g.home);
    const b = idx.get(g.away);
    ensure(a !== undefined && b !== undefined && a !== b, "a game names an unknown team", "games");
    ensure((FINAL_WINNERS as readonly string[]).includes(g.winner), "a game is undecided", "games");
    return { a, b, winner: g.winner === "HOME" ? 0 : g.winner === "AWAY" ? 1 : 2 };
  });
  const levels = req.levels;
  ensure(
    levels === undefined || (Number.isInteger(levels) && levels >= 0),
    "levels must be a non-negative integer",
    "levels",
  );
  const { chain, known } = tiebreakChain(req.mode, req.rule);
  const divIds = [
    ...new Set(req.teams.map((t) => t.division_id).filter((d): d is number => d !== null)),
  ];
  const divisionsFirst = req.mode === "espn_rule" && divIds.length > 1;
  const agg: Agg = {
    n,
    wins: Float64Array.from(req.teams.map((t) => t.wins)),
    losses: Float64Array.from(req.teams.map((t) => t.losses)),
    ties: Float64Array.from(req.teams.map((t) => t.ties)),
    pf: Float64Array.from(req.teams.map((t) => t.points_for)),
    pa: Float64Array.from(req.teams.map((t) => t.points_against)),
    div: Int32Array.from(
      req.teams.map((t) => (t.division_id === null ? -1 : divIds.indexOf(t.division_id))),
    ),
    coin: Float64Array.from({ length: n }, (_, i) => (req.coin === "reverse" ? i + 1 : n - i)),
    results,
  };
  const used = levels === undefined ? chain : chain.slice(0, levels);
  const order = rankAll(used, divisionsFirst, agg).map((i) => req.teams[i]?.team_id ?? -1);
  return { order, chain, divisions_first: divisionsFirst, known_rule: known };
}

// --- the run -----------------------------------------------------------------------------------------

const VARIANTS = [
  "base",
  "plus_1_win",
  "plus_pf_20",
  "plus_pf_40",
  "plus_pf_80",
  "plus_3_ppw",
  "sigma_x0_7",
  "sigma_x1_4",
] as const;
type Variant = (typeof VARIANTS)[number];

interface Tally {
  playoffs: number;
  bye: number;
  champion: number;
  seeds: Float64Array;
  rounds: Float64Array;
}

const A = (text: string, revisit_trigger: string): Assumption => ({ text, revisit_trigger });

/**
 * The posterior sd of a cold-start team's true weekly mean after `games` games: the shrinkage
 * weight n/(n + k) is the normal–normal posterior's with prior variance σ²/k, whose posterior
 * variance is σ²/(n + k) (k = SEEDING.shrinkGames). Same σ as the weekly draws (pooled).
 */
export function coldStartMeanSd(sigma: number, games: number): number {
  const n = Math.max(0, Number.isFinite(games) ? games : 0);
  return sigma > 0 && Number.isFinite(sigma) ? sigma / Math.sqrt(n + SEEDING.shrinkGames) : 0;
}

/**
 * The weekly models: E1's when given (its mean known unless it carries `mean_sd`), else the
 * cold-start shrunk mean, pooled σ and the mean's posterior sd (`meanSd`, drawn once per path).
 */
function models(
  req: SeasonSimRequest,
  assumptions: Assumption[],
): { mu: Float64Array; sigma: Float64Array; meanSd: Float64Array } {
  const n = req.teams.length;
  const mu = new Float64Array(n);
  const sigma = new Float64Array(n);
  const meanSd = new Float64Array(n);
  const games = req.teams.map((t) => t.games_played ?? t.wins + t.losses + t.ties);
  const totalGames = games.reduce((a, b) => a + b, 0);
  const totalPf = req.teams.reduce((a, t) => a + t.points_for, 0);
  const leagueMean = totalGames > 0 ? totalPf / totalGames : SEEDING.defaultMean;
  // pooled σ: every played score around its team's season mean
  const idx = new Map(req.teams.map((t, i) => [t.team_id, i]));
  let ss = 0;
  let cnt = 0;
  const seasonMean = req.teams.map((t, i) =>
    (games[i] ?? 0) > 0 ? t.points_for / (games[i] ?? 1) : leagueMean,
  );
  for (const g of req.played) {
    for (const [team, pts] of [
      [g.home, g.home_points],
      [g.away, g.away_points],
    ] as const) {
      const i = idx.get(team);
      if (i === undefined) continue;
      ss += (pts - (seasonMean[i] ?? leagueMean)) ** 2;
      cnt += 1;
    }
  }
  const pooled = cnt - n >= 2 ? Math.sqrt(ss / (cnt - n)) : SEEDING.defaultSigma;
  let cold = 0;
  req.teams.forEach((t, i) => {
    if (
      t.weekly !== undefined &&
      t.weekly !== null &&
      Number.isFinite(t.weekly.mu) &&
      t.weekly.sigma >= 0
    ) {
      mu[i] = t.weekly.mu;
      sigma[i] = t.weekly.sigma;
      const ms = t.weekly.mean_sd;
      meanSd[i] = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
      return;
    }
    cold += 1;
    const ng = games[i] ?? 0;
    const w = ng / (ng + SEEDING.shrinkGames);
    mu[i] = leagueMean + w * ((seasonMean[i] ?? leagueMean) - leagueMean);
    sigma[i] = pooled;
    meanSd[i] = coldStartMeanSd(pooled, ng);
  });
  if (cold > 0)
    assumptions.push(
      A(
        totalGames > 0
          ? `cold-start weekly model for ${String(cold)} teams: season mean shrunk n/(n+${String(SEEDING.shrinkGames)}) toward the league mean, its uncertainty drawn per path (sd σ/√(n+${String(SEEDING.shrinkGames)})), pooled σ ${String(round(pooled, 1))}`
          : `no week played: every cold-start team is Normal(${String(SEEDING.defaultMean)}, ${String(SEEDING.defaultSigma)}), its mean uncertain by ${String(round(coldStartMeanSd(SEEDING.defaultSigma, 0), 1))} per path`,
        "E1 lineup projections for every team are passed in",
      ),
    );
  return { mu, sigma, meanSd };
}

/**
 * The seeding simulator. Throws AnalyticsError `invalid_request` on a malformed league (unknown
 * teams in a game, a field larger than the league, bounds).
 */
export async function simulateSeason(req: SeasonSimRequest): Promise<SeasonSimOutcome> {
  const n = req.teams.length;
  ensure(n >= 2 && n <= SEEDING.maxTeams, "team count out of range", "teams");
  const idx = new Map<number, number>();
  req.teams.forEach((t, i) => idx.set(t.team_id, i));
  ensure(idx.size === n, "duplicate team id", "teams");
  for (const t of req.teams)
    ensure(
      [t.wins, t.losses, t.ties, t.points_for, t.points_against].every(
        (x) => Number.isFinite(x) && x >= 0,
      ),
      "standings must be finite and non-negative",
      "teams",
    );
  for (const t of req.teams)
    ensure(
      t.games_played === undefined || (Number.isInteger(t.games_played) && t.games_played >= 0),
      "games played must be a non-negative integer",
      "teams",
    );
  const me = idx.get(req.me);
  ensure(me !== undefined, "my team is not in the league", "team_id");
  const P = req.playoff.team_count;
  ensure(
    Number.isInteger(P) && P >= 1 && P <= n,
    "playoff team count out of range",
    "playoff.team_count",
  );
  const known = (id: number): boolean => idx.has(id);
  for (const g of [...req.played, ...req.remaining])
    ensure(
      known(g.home) && known(g.away) && g.home !== g.away,
      "a matchup names an unknown team",
      "schedule",
    );
  for (const g of req.played)
    ensure(
      Number.isFinite(g.home_points) && Number.isFinite(g.away_points),
      "a played score is not finite",
      "schedule",
    );
  const nSims = req.n_sims ?? SEEDING.defaultPaths;
  ensure(
    Number.isInteger(nSims) && nSims >= SEEDING.minPaths && nSims <= 20_000,
    "n_sims out of range",
    "n_sims",
  );
  const scenarios = req.scenarios ?? [];
  ensure(scenarios.length <= SEEDING.maxScenarios, "too many scenarios", "scenarios");

  const modes: SeedingMode[] =
    req.seeding_mode === "both"
      ? ["espn_rule", "points_only"]
      : [req.seeding_mode === "config" ? req.seeding_config.mode : req.seeding_mode];
  const assumptions: Assumption[] = [];
  const warnings: string[] = [];
  const { mu, sigma, meanSd } = models(req, assumptions);
  const uncertainMeans = meanSd.some((x) => x > 0);
  const divIds = [
    ...new Set(req.teams.map((t) => t.division_id).filter((d): d is number => d !== null)),
  ];
  const divisionAware = divIds.length > 1;
  const div = Int32Array.from(
    req.teams.map((t) => (t.division_id === null ? -1 : divIds.indexOf(t.division_id))),
  );

  // starting aggregates, with PF scenarios
  const w0 = Float64Array.from(req.teams.map((t) => t.wins));
  const l0 = Float64Array.from(req.teams.map((t) => t.losses));
  const t0 = Float64Array.from(req.teams.map((t) => t.ties));
  const pf0 = Float64Array.from(req.teams.map((t) => t.points_for));
  const pa0 = Float64Array.from(req.teams.map((t) => t.points_against));
  const applied: string[] = [];
  const remaining = req.remaining.map((g) => {
    const h = idx.get(g.home) ?? 0;
    const a = idx.get(g.away) ?? 0;
    const result: Result = { a: h, b: a, winner: 2 };
    return {
      h,
      a,
      L: Math.max(1, g.weeks ?? 1),
      period: g.period,
      matchup_id: g.matchup_id ?? null,
      forced: -1,
      result,
    };
  });
  for (const sc of scenarios) {
    if ("pf_delta" in sc) {
      const i = idx.get(sc.team_id);
      ensure(
        i !== undefined && Number.isFinite(sc.pf_delta),
        "a PF scenario names an unknown team",
        "scenarios",
      );
      pf0[i] = Math.max(0, (pf0[i] ?? 0) + sc.pf_delta);
      applied.push(
        `team ${String(sc.team_id)}: points for ${sc.pf_delta >= 0 ? "+" : ""}${String(sc.pf_delta)}`,
      );
    } else {
      const g = remaining.find((x) => x.period === sc.week && x.matchup_id === sc.matchup_id);
      ensure(g !== undefined, "a scenario names an unknown remaining matchup", "scenarios");
      const winnerId = sc.winner === "me" ? req.me : sc.winner;
      const wi = idx.get(winnerId);
      ensure(
        wi !== undefined && (wi === g.h || wi === g.a),
        "a scenario's winner is not in that matchup",
        "scenarios",
      );
      g.forced = wi;
      applied.push(
        `matchup ${String(sc.matchup_id)} (period ${String(sc.week)}): team ${String(winnerId)} wins`,
      );
    }
  }

  // played results (H2H, division) and the most recent loss of mine (the +1 win perturbation)
  const playedResults: Result[] = req.played.map((g) => ({
    a: idx.get(g.home) ?? 0,
    b: idx.get(g.away) ?? 0,
    winner: g.home_points > g.away_points ? 0 : g.home_points < g.away_points ? 1 : 2,
  }));
  // each played result has a live copy the +1 win perturbation may flip and every path resets
  const playedPairs = playedResults.map((r) => ({ orig: r, live: { ...r } }));
  const lostByMe = (r: Result): boolean =>
    (r.a === me && r.winner === 1) || (r.b === me && r.winner === 0);
  const flipPair = [...playedPairs].reverse().find((p) => lostByMe(p.orig)) ?? null;
  const canFlip = (l0[me] ?? 0) > 0;
  if (!canFlip)
    assumptions.push(A("no loss to flip: the +1 win marginal value is 0", "a loss is recorded"));

  const rounds = req.playoff.rounds;
  const B = bracketSize(P);
  const byes = B - P;
  const roundsNeeded = Math.round(Math.log2(B));
  const bracketRounds = Math.min(rounds.length, roundsNeeded);
  if (rounds.length > 0 && rounds.length !== roundsNeeded)
    warnings.push(
      `playoff rounds ${String(rounds.length)} differ from the bracket's ${String(roundsNeeded)}`,
    );
  const simulateBracket = rounds.length > 0;
  const roundL = rounds.slice(0, bracketRounds).map((r) => Math.max(1, r.weeks.length));
  const order = bracketOrder(B);
  const reseed = req.playoff.reseed === true;

  const chains = modes.map((m) => tiebreakChain(m, req.playoff.seeding_rule));
  if (chains.some((c) => !c.known))
    assumptions.push(
      A(
        "the seeding rule is not one ESPN is known to send: read as TOTAL_POINTS_SCORED",
        "the rule is identified",
      ),
    );
  const variants: readonly Variant[] = req.marginal === false ? ["base"] : VARIANTS;
  // division winners first is ESPN's documented rule (research 05 §2.1), but no league field is
  // known to say a league applies it (`playoffSeedingRuleBy`'s meaning is unverified): every path is
  // ranked by record alone too, so the answer says what the rule is worth (Stage C live finding F8)
  const checkDivisionRule = divisionAware && modes.includes("espn_rule");
  const recordOnly = { playoffs: 0, bye: 0 };
  const tallies = modes.map(() =>
    variants.map((): Tally => ({
      playoffs: 0,
      bye: 0,
      champion: 0,
      seeds: new Float64Array(n),
      rounds: new Float64Array(Math.max(1, bracketRounds)),
    })),
  );

  const G = remaining.length;
  const zg = new Float64Array(2 * G);
  const zp = new Float64Array(Math.max(1, bracketRounds) * n);
  const coin = new Float64Array(n);
  // each path's draw of every cold-start team's true mean (its own stream: E1-modelled teams draw
  // nothing, and the game draws of the "season" stream are the same with or without it)
  const zm = new Float64Array(n);
  const meanStream = req.rng.fork("season_mean");
  const stream = req.rng.fork("season");
  const wins = new Float64Array(n);
  const losses = new Float64Array(n);
  const ties = new Float64Array(n);
  const pf = new Float64Array(n);
  const pa = new Float64Array(n);
  const resultsAll: Result[] = [
    ...playedPairs.map((p) => p.live),
    ...remaining.map((g) => g.result),
  ];

  // roadmap C25: the median game. Per remaining regular period, every team's period score: its
  // remaining game's sampled score, else a decided game's actual score in that period, else a draw
  // from its weekly model on the "season_median" stream (fixed (period, team) order; the "season"
  // stream's draws are the same with or without it)
  const medianOn = req.median?.enabled === true;
  const medPeriods = medianOn
    ? [...new Set(remaining.map((g) => g.period))].sort((a, b) => a - b)
    : [];
  const medGames = medPeriods.map((p) =>
    remaining.flatMap((g, gi) => (g.period === p ? [gi] : [])),
  );
  const medL = medGames.map((gs) => gs.reduce((m, gi) => Math.max(m, remaining[gi]?.L ?? 1), 1));
  // per period × team: NaN → sampled from a game or drawn; else the decided score
  const medFixed = new Float64Array(medPeriods.length * n).fill(Number.NaN);
  // per period × team: the draw slot index, −1 when the team has a score another way
  const medSlot = new Int32Array(medPeriods.length * n).fill(-1);
  let medDraws = 0;
  medPeriods.forEach((p, pi) => {
    const inGame = new Set(medGames[pi]?.flatMap((gi) => [remaining[gi]?.h, remaining[gi]?.a]));
    for (const g of req.played) {
      if (g.period !== p) continue;
      const h = idx.get(g.home) ?? 0;
      const a = idx.get(g.away) ?? 0;
      if (!inGame.has(h)) medFixed[pi * n + h] = g.home_points;
      if (!inGame.has(a)) medFixed[pi * n + a] = g.away_points;
    }
    for (let i = 0; i < n; i++)
      if (!inGame.has(i) && Number.isNaN(rd(medFixed, pi * n + i)))
        medSlot[pi * n + i] = medDraws++;
  });
  const zmed = new Float64Array(medDraws);
  const medStream = medDraws > 0 ? req.rng.fork("season_median") : null;
  const gameScores = new Float64Array(2 * G);
  const medScores = new Float64Array(n);
  const medOut = new Int8Array(n);
  const winners = new Int8Array(G);
  if (medianOn && medPeriods.length > 0) {
    assumptions.push(
      A(
        `median game modelled: each of the ${String(medPeriods.length)} remaining regular periods, the top half of the league's scores +1 W, the rest +1 L (W/L only: never points for or against, never the head-to-head tiebreak)`,
        "the league's median setting is read from ESPN",
      ),
    );
    if (n % 2 === 1)
      assumptions.push(
        A(
          "odd league size: the middle score of a period counts as below the median",
          "ESPN's odd-size median rule is known",
        ),
      );
    if (medL.some((x) => x > 1))
      assumptions.push(
        A(
          "a multi-week matchup period gives one median result, on the period's total",
          "ESPN's multi-week median rule is known",
        ),
      );
    if (medDraws > 0)
      assumptions.push(
        A(
          `${String(medDraws)} team-periods without a game drew a median score from the weekly model`,
          "every team has a game each period",
        ),
      );
  }

  const evaluate = (v: Variant): void => {
    wins.set(w0);
    losses.set(l0);
    ties.set(t0);
    pf.set(pf0);
    pa.set(pa0);
    for (const p of playedPairs) p.live.winner = p.orig.winner;
    const pathMean = (i: number): number => rd(mu, i) + rd(meanSd, i) * rd(zm, i);
    const muMe = pathMean(me) + (v === "plus_3_ppw" ? SEEDING.plusPointsPerWeek : 0);
    const sgMe = rd(sigma, me) * (v === "sigma_x0_7" ? 0.7 : v === "sigma_x1_4" ? 1.4 : 1);
    const mOf = (i: number): number => (i === me ? muMe : pathMean(i));
    const sOf = (i: number): number => (i === me ? sgMe : rd(sigma, i));
    if (v === "plus_1_win" && canFlip) {
      add(wins, me, 1);
      add(losses, me, -1);
      if (flipPair !== null) {
        const r = flipPair.live;
        const opp = r.a === me ? r.b : r.a;
        wins[opp] = Math.max(0, rd(wins, opp) - 1);
        add(losses, opp, 1);
        r.winner = r.a === me ? 0 : 1;
      }
    }
    if (v === "plus_pf_20") add(pf, me, 20);
    if (v === "plus_pf_40") add(pf, me, 40);
    if (v === "plus_pf_80") add(pf, me, 80);
    remaining.forEach((gm, g) => {
      const rL = Math.sqrt(gm.L);
      let sh = gm.L * mOf(gm.h) + rL * sOf(gm.h) * rd(zg, 2 * g);
      let sa = gm.L * mOf(gm.a) + rL * sOf(gm.a) * rd(zg, 2 * g + 1);
      if ((gm.forced === gm.h && sh < sa) || (gm.forced === gm.a && sa < sh)) [sh, sa] = [sa, sh];
      gameScores[2 * g] = sh;
      gameScores[2 * g + 1] = sa;
      add(pf, gm.h, sh);
      add(pa, gm.h, sa);
      add(pf, gm.a, sa);
      add(pa, gm.a, sh);
      if (sh > sa) {
        add(wins, gm.h, 1);
        add(losses, gm.a, 1);
        gm.result.winner = 0;
      } else if (sa > sh) {
        add(wins, gm.a, 1);
        add(losses, gm.h, 1);
        gm.result.winner = 1;
      } else {
        add(ties, gm.h, 1);
        add(ties, gm.a, 1);
        gm.result.winner = 2;
      }
      winners[g] = gm.result.winner;
    });
    medPeriods.forEach((_, pi) => {
      const L = medL[pi] ?? 1;
      for (let i = 0; i < n; i++) {
        const slot = medSlot[pi * n + i] ?? -1;
        medScores[i] =
          slot >= 0
            ? L * mOf(i) + Math.sqrt(L) * sOf(i) * rd(zmed, slot)
            : rd(medFixed, pi * n + i);
      }
      for (const gi of medGames[pi] ?? []) {
        const gm = remaining[gi];
        if (gm === undefined) continue;
        medScores[gm.h] = rd(gameScores, 2 * gi);
        medScores[gm.a] = rd(gameScores, 2 * gi + 1);
      }
      medianOutcomes(medScores, medOut);
      for (let i = 0; i < n; i++) {
        const o = medOut[i] ?? 0;
        add(o > 0 ? wins : o < 0 ? losses : ties, i, 1);
      }
    });
    if (v === "base" && req.probe !== undefined)
      req.probe({ wins, losses, ties, pf, pa, scores: gameScores, winners });
    const agg: Agg = { n, wins, losses, ties, pf, pa, div, coin, results: resultsAll };
    modes.forEach((mode, mi) => {
      const chain = chains[mi]?.chain ?? [];
      const order0 = rankAll(chain, mode === "espn_rule" && divisionAware, agg);
      const rank = order0.indexOf(me) + 1;
      if (v === "base" && mode === "espn_rule" && checkDivisionRule) {
        // the same path and chain without the division-winners step (no draw: the coin is drawn)
        const alt = rankAll(chain, false, agg).indexOf(me) + 1;
        if (alt <= P) recordOnly.playoffs += 1;
        if (alt <= byes) recordOnly.bye += 1;
      }
      const tally = tallies[mi]?.[variants.indexOf(v)];
      if (tally === undefined) return;
      tally.seeds[rank - 1] = (tally.seeds[rank - 1] ?? 0) + 1;
      if (rank <= P) tally.playoffs += 1;
      if (rank <= byes) tally.bye += 1;
      if (!simulateBracket || rank > P) return;
      // the bracket: seeds 1..P (byes are the missing seeds above P), 1-week or multi-week rounds
      let alive: (number | null)[] = order.map((s) => (s <= P ? (order0[s - 1] ?? null) : null));
      const seedOf = (team: number): number => order0.indexOf(team) + 1;
      for (let r = 0; r < bracketRounds; r++) {
        if (reseed && r > 0) {
          const left = alive
            .filter((x): x is number => x !== null)
            .sort((a, b) => seedOf(a) - seedOf(b));
          const size = bracketSize(left.length);
          const ord = bracketOrder(size);
          alive = ord.map((s) => left[s - 1] ?? null);
        }
        const next: (number | null)[] = [];
        for (let k = 0; k < alive.length; k += 2) {
          const x = alive[k] ?? null;
          const y = alive[k + 1] ?? null;
          if (x === null || y === null) {
            next.push(x ?? y);
            continue;
          }
          if (x === me || y === me) tally.rounds[r] = (tally.rounds[r] ?? 0) + 1;
          const L = roundL[r] ?? 1;
          const scoreOf = (team: number): number =>
            L * mOf(team) + Math.sqrt(L) * sOf(team) * (zp[r * n + team] ?? 0);
          const sx = scoreOf(x);
          const sy = scoreOf(y);
          next.push(sx > sy || (sx === sy && seedOf(x) < seedOf(y)) ? x : y);
        }
        alive = next;
      }
      if (bracketRounds === roundsNeeded && alive.length === 1 && alive[0] === me)
        tally.champion += 1;
    });
  };

  const pacer = req.pacer ?? loopPacer(req.clock);
  const run = await runCooperative(
    nSims,
    () => {
      if (uncertainMeans) for (let i = 0; i < n; i++) zm[i] = normalDraw(meanStream);
      if (medStream !== null) for (let i = 0; i < medDraws; i++) zmed[i] = normalDraw(medStream);
      for (let i = 0; i < 2 * G; i++) zg[i] = normalDraw(stream);
      for (let i = 0; i < zp.length; i++) zp[i] = normalDraw(stream);
      for (let i = 0; i < n; i++) coin[i] = stream.next();
      for (const v of variants) evaluate(v);
    },
    { pacer, deadlineMs: req.deadline_ms, batchMs: SEASON_SIM_BATCH_MS },
  );
  const k = run.completed;
  if (run.partial)
    warnings.push(`partial: ${String(k)} of ${String(nSims)} paths before the CPU deadline`);

  // current standings under each reading (deterministic: the coin is team order)
  const coinNow = Float64Array.from({ length: n }, (_, i) => n - i);
  const nowAgg: Agg = {
    n,
    wins: w0,
    losses: l0,
    ties: t0,
    pf: pf0,
    pa: pa0,
    div,
    coin: coinNow,
    results: playedResults,
  };
  const remainingOf = (i: number): number => remaining.filter((g) => g.h === i || g.a === i).length;
  // the results a team has left: its games, plus one median result per remaining regular period
  // when the median game is on (a relaxation: the median results are bounded as free wins or losses)
  const gamesLeft = (i: number): number => remainingOf(i) + medPeriods.length;
  // the standings the ranking reads: wins with a tie as half a win (its win % = this / games)
  const halfWins = (i: number): number => rd(w0, i) + rd(t0, i) / 2;
  const readings: SeasonReading[] = modes.map((mode, mi) => {
    const chain = chains[mi]?.chain ?? [];
    const t = tallies[mi] ?? [];
    const kk = Math.max(1, k);
    const base = t[0];
    const pOf = (x: Tally | undefined): number => (x === undefined ? 0 : x.playoffs / kk);
    const bOf = (x: Tally | undefined): number => (x === undefined ? 0 : x.bye / kk);
    const mv = (name: Variant): MarginalValue => {
      const vi = variants.indexOf(name);
      if (vi < 0) return { d_p_playoffs: 0, d_p_bye: 0 };
      const x = t[vi];
      if (name === "plus_1_win" && !canFlip) return { d_p_playoffs: 0, d_p_bye: 0 };
      return { d_p_playoffs: round(pOf(x) - pOf(base), 4), d_p_bye: round(bOf(x) - bOf(base), 4) };
    };
    const winV = mv("plus_1_win");
    const pfV = mv(`plus_pf_${String(SEEDING.exchangeRatePf)}` as Variant);
    const pfPerWin =
      mode === "points_only" ||
      variants.length === 1 ||
      !canFlip ||
      pfV.d_p_playoffs < SEEDING.minExchangeDelta
        ? null
        : round(
            Math.min(
              SEEDING.maxPfPerWin,
              Math.max(0, (winV.d_p_playoffs / pfV.d_p_playoffs) * SEEDING.exchangeRatePf),
            ),
            1,
          );
    // the cutoff from today's standings
    const nowOrder = rankAll(chain, mode === "espn_rule" && divisionAware, nowAgg);
    const myRank = nowOrder.indexOf(me) + 1;
    const ref = myRank <= P ? nowOrder[P] : nowOrder[P - 1];
    // a tie counts half a win, as the ranking's win % does (6-6-2 is level with 7-7-0)
    const winsGap = ref === undefined ? 0 : halfWins(me) - halfWins(ref);
    const pfGap = ref === undefined ? 0 : (pf0[me] ?? 0) - (pf0[ref] ?? 0);
    let pfRankNeeded: number | null = null;
    if (mode === "points_only") pfRankNeeded = P;
    else {
      const myPct = pct(w0[me] ?? 0, l0[me] ?? 0, t0[me] ?? 0);
      const ahead = nowOrder.filter(
        (i) => pct(w0[i] ?? 0, l0[i] ?? 0, t0[i] ?? 0) > myPct + 1e-9,
      ).length;
      const group = nowOrder.filter(
        (i) => Math.abs(pct(w0[i] ?? 0, l0[i] ?? 0, t0[i] ?? 0) - myPct) <= 1e-9,
      ).length;
      const spots = P - ahead;
      if (spots > 0 && spots < group) pfRankNeeded = spots;
    }
    // clinch / elimination, deterministic, read as the ranking reads the standings (Stage C finding
    // seeding-clinch-ignores-ties: wins alone flipped both flags for a team with H2H ties).
    // No game left: the standings are final and the chain decides — exactly, over every coin flip.
    // Games left, reading (a) with win % first: bounds on win % with a tie as half a win, a level
    // win % left to the tiebreaks (PF is not final until the last game) — never above, always a
    // reacher. PF is unbounded under (b) while games remain.
    let clinched = false;
    let eliminated = false;
    let magic: number | null = null;
    let decided = false;
    const divisionsFirst = mode === "espn_rule" && divisionAware;
    if (remaining.length === 0) {
      const seatWith = (coin: Float64Array): readonly number[] =>
        rankAll(chain, divisionsFirst, { ...nowAgg, coin });
      if (!divisionsFirst) {
        // a coin flip elsewhere only orders a block wholly above or below me: my own coin decides
        // my seat, so winning and losing every flip bound it exactly
        const mine = (c: number) => Float64Array.from({ length: n }, (_, i) => (i === me ? c : 0));
        clinched = seatWith(mine(-1)).indexOf(me) + 1 <= P;
        eliminated = seatWith(mine(1)).indexOf(me) + 1 > P;
        decided = true;
      } else {
        // division winners first: another division's coin flip can move its runner-up into the
        // wild-card pool, so my seat is bounded over every coin order that can matter. The coin
        // decides only between teams level on every level before it, and points for is one of those
        // levels in every espn_rule chain (tiebreakChain), so only teams sharing their points for
        // can meet at the coin: every order of each such group is tried — at most
        // CLINCH_COIN_ORDERS_MAX in all — and the flags are exact over them (before, any coin-level
        // tie anywhere left both false, also for a team in on every path: the hunted counterexample
        // of seeding.test.ts, six 0–8 teams, five of them on 400 points for)
        const seats = coinOrderSeats(n, pf0, (coin) => seatWith(coin).indexOf(me) + 1);
        if (seats !== null) {
          clinched = seats.worst <= P;
          eliminated = seats.best > P;
          decided = true;
        }
      }
      if (decided) magic = clinched ? 0 : null;
    }
    if (!decided && mode === "espn_rule" && chain[0] === "win_pct") {
      const games = (i: number): number => rd(w0, i) + rd(l0, i) + rd(t0, i) + gamesLeft(i);
      const pctAt = (i: number, half: number): number => {
        const g = games(i);
        return g > 0 ? half / g : 0;
      };
      const minPct = (i: number): number => pctAt(i, halfWins(i));
      const maxPct = (i: number): number => pctAt(i, halfWins(i) + gamesLeft(i));
      const myMax = maxPct(me);
      const adj = divisionAware ? divIds.length - 1 : 0;
      const rivals = Array.from({ length: n }, (_, i) => i).filter((i) => i !== me);
      const surelyAbove = (i: number): boolean => minPct(i) > myMax + 1e-9;
      const above = rivals.filter(surelyAbove).length;
      const divRivalAbove = rivals.some((i) => div[i] === div[me] && surelyAbove(i));
      eliminated = above >= P && (!divisionAware || divRivalAbove);
      const reachers = (pctMine: number): number =>
        rivals.filter((i) => maxPct(i) >= pctMine - 1e-9).length + adj;
      clinched = reachers(minPct(me)) < P;
      if (!eliminated)
        for (let m = 0; m <= gamesLeft(me); m++)
          if (reachers(pctAt(me, halfWins(me) + m)) < P) {
            magic = m;
            break;
          }
    }
    const seedDist = Array.from(t[0]?.seeds ?? [], (c, i) => ({
      seed: i + 1,
      p: round(c / kk, 4),
    })).filter((x) => x.p > 0);
    const aliveByWeek: { week: Week; p: number }[] = (req.regular_weeks ?? []).map((w) => ({
      week: w,
      p: 1,
    }));
    rounds.slice(0, bracketRounds).forEach((r, ri) => {
      for (const w of r.weeks)
        aliveByWeek.push({ week: w, p: round((base?.rounds[ri] ?? 0) / kk, 4) });
    });
    return {
      seeding_mode: mode,
      p_playoffs: round(pOf(base), 4),
      p_bye: round(bOf(base), 4),
      p_champion:
        simulateBracket && bracketRounds === roundsNeeded
          ? round((base?.champion ?? 0) / kk, 4)
          : null,
      seed_distribution: seedDist,
      p_alive_by_week: aliveByWeek,
      tiebreak_chain: [
        ...(mode === "espn_rule" && divisionAware ? ["division_winners_first"] : []),
        ...chain,
      ],
      cutoff: {
        seed_line: P,
        wins_gap: winsGap,
        pf_gap: round(pfGap, 2),
        pf_rank_needed: pfRankNeeded,
      },
      marginal_values: {
        plus_1_win: winV,
        plus_pf_20: mv("plus_pf_20"),
        plus_pf_40: mv("plus_pf_40"),
        plus_pf_80: mv("plus_pf_80"),
        plus_3_ppw: mv("plus_3_ppw"),
        sigma_x0_7: mv("sigma_x0_7"),
        sigma_x1_4: mv("sigma_x1_4"),
      },
      pf_per_win: pfPerWin,
      clinch: { clinched, eliminated, magic_number: magic },
      scenarios_applied: applied,
    };
  });

  const seeded = readings.find((x) => x.seeding_mode === "espn_rule");
  const divisionRule =
    checkDivisionRule && seeded !== undefined
      ? {
          divisions: divIds.length,
          p_playoffs_record_only: round(recordOnly.playoffs / Math.max(1, k), 4),
          p_bye_record_only: round(recordOnly.bye / Math.max(1, k), 4),
        }
      : null;
  if (divisionRule !== null && seeded !== undefined) {
    // three decimals: the numbers as the analytics tools print them (src/mcp ANALYTICS_DECIMALS)
    const p3 = (x: number): string => String(round(x, 3));
    assumptions.push(
      A(
        `espn_rule seeds the ${String(divisionRule.divisions)} division winners first (ESPN's documented rule; no league setting is known to confirm it): P(playoffs) ${p3(seeded.p_playoffs)}, P(bye) ${p3(seeded.p_bye)}; seeded by record alone ${p3(divisionRule.p_playoffs_record_only)} and ${p3(divisionRule.p_bye_record_only)}`,
        "the league's settings or a finished season show whether division winners are seeded first",
      ),
    );
  }
  const used = readings[0];
  const inputs = mergeInputs(collectInputs(req.stamps ?? [], req.clock), req.inputs ?? []);
  const p = used?.p_playoffs ?? 0;
  const se = Math.sqrt((p * (1 - p)) / Math.max(1, k));
  const modeUsed = req.seeding_mode === "both" ? "both" : (modes[0] ?? "espn_rule");
  const rec = {
    action:
      used === undefined
        ? "no season outlook"
        : `season outlook: P(playoffs) ${String(round(p, 3))}, P(bye) ${String(round(used.p_bye, 3))} under ${used.seeding_mode}`,
    subjects: [],
    lineup: null,
    point_estimate: round(p, 4),
    distribution: normalDist(p, se, "position_cv"),
    delta_vs_next: { value: 0, p10: round(-Z90 * se, 4), p90: round(Z90 * se, 4) },
    decision_metric: "p_playoffs",
    drivers:
      used === undefined
        ? []
        : [
            { name: "plus_1_win", contribution: used.marginal_values.plus_1_win.d_p_playoffs },
            { name: "plus_pf_40", contribution: used.marginal_values.plus_pf_40.d_p_playoffs },
          ],
    assumptions,
    confidence: { role_games: 0, inputs },
    as_of: newestAsOf(inputs, req.clock.nowIso()),
    latest_execution_time: null,
    no_move: true,
    log_id: null,
  } as const;
  const both = readings.length === 2 ? readings : null;
  return {
    data: {
      mode: "season",
      seeding: seedingStatus(modeUsed, req.seeding_config.confirmed_at),
      readings,
      divergence:
        both === null
          ? null
          : {
              p_playoffs_delta_between_readings: round(
                (both[0]?.p_playoffs ?? 0) - (both[1]?.p_playoffs ?? 0),
                4,
              ),
            },
      playoff_pct_espn: req.playoff_pct_espn ?? null,
      division_aware: divisionAware,
      division_rule: divisionRule,
      n_sims: k,
      rec,
      inputs,
    },
    partial: run.partial,
    warnings,
    marginal_weeks: remaining.reduce((sum, g) => sum + (g.h === me || g.a === me ? g.L : 0), 0),
    ...(medianOn
      ? {
          median: {
            periods: medPeriods,
            drawn_slots: medDraws,
            odd_n: n % 2 === 1,
            multi_week: medL.some((x) => x > 1),
          },
        }
      : {}),
    models: new Map(
      req.teams.map((t, i) => [
        t.team_id,
        { mu: round(mu[i] ?? 0, 3), sigma: round(sigma[i] ?? 0, 3) },
      ]),
    ),
  };
}
