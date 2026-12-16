// espn-zero.ts — roadmap C12 Stage 2 (design C12 §2 "Rule and statistics"; changelog §R21, R21-1:
// behind EFF_ESPN_ZERO_Q, default `espn`, so the served output is unchanged unless the owner opts
// in). ESPN projects exactly 0 for a player it lists QUESTIONABLE (or DAY_TO_DAY) for the target
// week; E1 then serves a point mass at 0 while reporting P(active) 0.71 — the two disagree. With
// EFF_ESPN_ZERO_Q=estimate the week is X = B·Y instead: B ~ Bernoulli(p), p the designation's
// P(active) discounted by an odds ratio (ESPN's 0 is evidence he misses), Y his points if active —
// μ_A·h, μ_A a shrinkage blend of his trailing rate (EWM weight mass `w_sum`) and ESPN's per-game
// rest-of-season share, h a haircut for a player who plays limited. E[X] = p·μ_A·h. Nothing here
// reads ESPN, the clock or a store: every input is passed in, and the decision is made once (E1 v1,
// projection.ts) and handed to v2 (projections-v2/project.ts). New here.
import { ESPN_ZERO_Q, LINEUP, P_ACTIVE_BY_STATUS, TRAILING } from "./constants.js";
import type { Dist, DistBasis } from "../scoring/types.js";
import { clamp, gammaDist, gammaQuantile, round } from "./math.js";
import type { Assumption, Driver } from "./types.js";

/** EFF_ESPN_ZERO_Q: `espn` serves ESPN's 0 as today; `estimate` applies the override. */
export type EspnZeroMode = "espn" | "estimate";

/** The driver an overridden week carries (contribution: the served mean). */
export const ESPN_ZERO_DRIVER = "espn_zero_override";

/**
 * The weight of the `index`-th most recent trailing game (sibling research 05 §1 step 2): halved
 * every TRAILING.halfLifeGames games, a prior-season game × TRAILING.priorSeasonWeight. E1's
 * trailing window (projection.ts trailingOf) and the C12 backtest read the same weights.
 */
export function trailingWeight(index: number, sameSeason: boolean): number {
  return 0.5 ** (index / TRAILING.halfLifeGames) * (sameSeason ? 1 : TRAILING.priorSeasonWeight);
}

/**
 * The Dist of X = B·Y (design C12 §2 "Model"): B ~ Bernoulli(p), Y a gamma with mean `activeMean`
 * and coefficient of variation `cv`. Mean p·activeMean, zero mass 1 − p, deterministic quantiles
 * (a quantile at or below 1 − p is 0, above it the gamma's at (q − (1 − p)) / p). v2 serves it for
 * an override week its opportunity simulation cannot carry (project.ts assemble), so the served
 * zero mass agrees with the reported P(active).
 */
export function zeroInflatedGammaDist(
  activeMean: number,
  cv: number,
  p: number,
  basis: DistBasis,
): Dist {
  const pa = fin(p) ? clamp(p, 0, 1) : 0;
  if (!(activeMean > 0) || !(pa > 0))
    return { mean: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0, p_zero: 1, basis };
  if (!(cv > 0)) {
    const q = (x: number): number => (x <= 1 - pa ? 0 : round(activeMean));
    return {
      mean: round(pa * activeMean),
      p10: q(0.1),
      p25: q(0.25),
      p50: q(0.5),
      p75: q(0.75),
      p90: q(0.9),
      p_zero: round(1 - pa),
      basis,
    };
  }
  const shape = 1 / (cv * cv);
  const q = (x: number): number =>
    x <= 1 - pa ? 0 : round((activeMean * gammaQuantile((x - (1 - pa)) / pa, shape)) / shape);
  return {
    mean: round(pa * activeMean),
    p10: q(0.1),
    p25: q(0.25),
    p50: q(0.5),
    p75: q(0.75),
    p90: q(0.9),
    p_zero: round(1 - pa),
    basis,
  };
}

/** The odds-ratio discount of a P(active): odds(p) × `or`, floored at `pMin`, never above p. */
export function discountP(
  p: number,
  or: number = ESPN_ZERO_Q.odds_ratio,
  pMin: number = ESPN_ZERO_Q.p_min,
): number {
  if (!Number.isFinite(p) || p <= 0) return 0;
  if (p >= 1) return 1;
  const o = (p / (1 - p)) * (Number.isFinite(or) && or > 0 ? or : 0);
  return Math.min(p, Math.max(pMin, o / (1 + o)));
}

/** The largest believable active-conditional mean of a position (ESPN_ZERO_Q.mu_max). */
export function muMaxOf(position: string): number {
  const table: Readonly<Record<string, number>> = ESPN_ZERO_Q.mu_max;
  return Object.hasOwn(table, position)
    ? (table[position] ?? ESPN_ZERO_Q.mu_max_default)
    : ESPN_ZERO_Q.mu_max_default;
}

const fin = (x: number | null | undefined): x is number =>
  typeof x === "number" && Number.isFinite(x);

const ET_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** An instant as `Sun 11:30 ET` (the inactives deadline a reader acts on). */
export function easternClock(ms: number): string {
  const parts = ET_TIME.formatToParts(new Date(ms));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("hour")}:${get("minute")} ET`;
}

/** Where μ_A came from: his trailing rate, ESPN's rest-of-season share, or their blend. */
export type EspnZeroSource = "trailing" | "espn_ros" | "blend";

/** What the estimate reads once the scope holds (design C12 §2 "μ_A" and "p"). */
export interface EspnZeroRates {
  readonly position: string;
  /** The designation's P(active) before the discount (v1: P_ACTIVE_BY_STATUS; v2: its practice cell). */
  readonly p_designation: number;
  /** His trailing rate, conditional on playing (v1: the EWM; v2: the expectation's active points). */
  readonly r_trail: number | null;
  /** The EWM weight mass behind `r_trail` (≤ about 4.08) — the shrinkage's unit. */
  readonly w_sum: number;
  /** ESPN's per-game rate for his other games (the rest-of-season share, else his next week's value). */
  readonly r_espn: number | null;
  /** The positional CV of his active points (the `if active` interval of the assumption). */
  readonly cv: number;
  readonly kickoff_ms: number;
  readonly now_ms: number;
}

/** An applied override. */
export interface EspnZeroApplied {
  readonly applied: true;
  /** The discounted P(active), rounded to 3 decimals, used for the sampler and reported. */
  readonly p: number;
  /** μ_A before the haircut (clamped). */
  readonly mu_active: number;
  /** E[X] = p · μ_A · h. */
  readonly mean: number;
  readonly source: EspnZeroSource;
  readonly r_espn: number | null;
  /** When inactives are published: kickoff − LINEUP.inactivesLeadMs. */
  readonly decided_by_ms: number;
  readonly late: boolean;
  readonly assumption: Assumption;
  readonly late_assumption: Assumption | null;
  readonly driver: Driver;
}

/** An in-scope week the override leaves at 0, and why (said in an assumption). */
export interface EspnZeroKept {
  readonly applied: false;
  readonly reason: "no_rate" | "espn_out_longer";
  readonly assumption: Assumption;
}

/** null: out of scope (the week is exactly as mode `espn` serves it). */
export type EspnZeroDecision = EspnZeroApplied | EspnZeroKept | null;

/** The fixed text of a week kept at 0 because no rate exists. */
export const ESPN_ZERO_NO_RATE: Assumption = Object.freeze({
  text: "ESPN projects 0 while listing him questionable and there is no trailing or rest-of-season rate: kept at 0",
  revisit_trigger: "he plays a game or ESPN projects his rest of season",
});
/** The fixed text of a week kept at 0 because ESPN also zeroes his following games. */
export const ESPN_ZERO_OUT_LONGER: Assumption = Object.freeze({
  text: "ESPN projects 0 for this week and for his next game too: an absence ESPN expects to last, kept at 0",
  revisit_trigger: "ESPN projects his next game",
});
/** The warning of an override read at or after the inactives time. */
export const ESPN_ZERO_LATE: Assumption = Object.freeze({
  text: "past inactives time and ESPN still lists him questionable: read the inactives list before relying on this",
  revisit_trigger: "the inactives list is published",
});

/**
 * The estimate once the scope holds (v1 after its gate; v2 on v1's decision): p discounted, μ_A
 * blended and clamped, the mean, the texts. Kept at 0 (`no_rate`) when no positive rate exists.
 */
export function espnZeroEstimate(r: EspnZeroRates): EspnZeroApplied | EspnZeroKept {
  const Q = ESPN_ZERO_Q;
  const p = round(discountP(r.p_designation), 3);
  const trail = fin(r.r_trail) && fin(r.w_sum) && r.w_sum > 0 ? Math.max(0, r.r_trail) : null;
  const espn = fin(r.r_espn) && r.r_espn > Q.eps ? r.r_espn : null;
  // the shrinkage weight of the trailing rate in its own unit (EWM weight mass), never unbounded
  const w = trail === null ? 0 : Math.min(r.w_sum, 1e6);
  let mu: number;
  let source: EspnZeroSource;
  if (trail !== null && espn !== null) {
    mu = (w * trail + Q.shrink_k * espn) / (w + Q.shrink_k);
    source = "blend";
  } else if (trail !== null) {
    mu = trail;
    source = "trailing";
  } else if (espn !== null) {
    mu = espn;
    source = "espn_ros";
  } else return { applied: false, reason: "no_rate", assumption: ESPN_ZERO_NO_RATE };
  const cap =
    espn === null ? muMaxOf(r.position) : Math.min(Q.max_rescale * espn, muMaxOf(r.position));
  mu = clamp(mu, 0, cap);
  if (!(mu > 0) || !(p > 0))
    return { applied: false, reason: "no_rate", assumption: ESPN_ZERO_NO_RATE };
  const active = mu * Q.active_haircut;
  const mean = p * active;
  const decided = r.kickoff_ms - LINEUP.inactivesLeadMs;
  const late = r.now_ms >= decided;
  const a = gammaDist(active, fin(r.cv) && r.cv > 0 ? r.cv : 0, "position_cv");
  return {
    applied: true,
    p,
    mu_active: round(mu, 3),
    mean,
    source,
    r_espn: espn,
    decided_by_ms: decided,
    late,
    assumption: {
      text: `ESPN projects 0 while listing him questionable: if active, about ${String(round(active, 1))} points (p10 to p90 ${String(round(a.p10, 1))}–${String(round(a.p90, 1))}); if inactive, 0; P(active) ${String(p)} after ESPN's 0 is read as evidence he misses; decided by ${easternClock(decided)}`,
      revisit_trigger: "the inactives list or ESPN's projection changes",
    },
    late_assumption: late ? ESPN_ZERO_LATE : null,
    driver: { name: ESPN_ZERO_DRIVER, contribution: round(mean, 2) },
  };
}

/** Everything the v1 gate reads for the target week (design C12 §2 "Scope"). */
export interface EspnZeroInput extends Omit<EspnZeroRates, "r_espn" | "kickoff_ms"> {
  /** ESPN's raw `injuryStatus` (never v2's normalised designation, never the official report). */
  readonly status: string | null;
  /** ESPN's own weekly value for the target week (null: none given). */
  readonly espn: number | null;
  /** He has an NFL team and a game this week (not a bye). */
  readonly playing: boolean;
  readonly kickoff_ms: number | null;
  /** ESPN's per-game rest-of-season share (projection.ts rosShare), when ESPN gives a total. */
  readonly espn_ros_share: number | null;
  /** ESPN's weekly value for his next playing week, when given. */
  readonly espn_next: number | null;
  /** ESPN's own game count leaves his next playing week out (projection.ts rosMissed). */
  readonly next_missed: boolean;
}

/** Whether the week is in C12's scope (every condition of design C12 §2 "Scope"). */
export function inEspnZeroScope(
  i: Pick<EspnZeroInput, "status" | "position" | "espn" | "playing" | "kickoff_ms" | "now_ms">,
): boolean {
  const Q = ESPN_ZERO_Q;
  return (
    i.status !== null &&
    (Q.statuses as readonly string[]).includes(i.status) &&
    Object.hasOwn(P_ACTIVE_BY_STATUS, i.status) &&
    (Q.positions as readonly string[]).includes(i.position) &&
    i.playing &&
    fin(i.kickoff_ms) &&
    fin(i.now_ms) &&
    i.kickoff_ms > i.now_ms &&
    fin(i.espn) &&
    Math.abs(i.espn) <= Q.eps
  );
}

/**
 * The v1 decision for the target week: null out of scope; kept at 0 when ESPN also zeroes his next
 * game (its value ≤ eps or its own game count leaving it out) or his rest-of-season share is ≤ eps;
 * else the estimate (r_espn: the rest-of-season share, else his next week's value above eps).
 */
export function espnZeroOverride(i: EspnZeroInput): EspnZeroDecision {
  if (!inEspnZeroScope(i) || i.kickoff_ms === null) return null;
  const eps = ESPN_ZERO_Q.eps;
  const nextZero = i.next_missed || (fin(i.espn_next) && Math.abs(i.espn_next) <= eps);
  const rosZero = fin(i.espn_ros_share) && i.espn_ros_share <= eps;
  if (nextZero || rosZero)
    return { applied: false, reason: "espn_out_longer", assumption: ESPN_ZERO_OUT_LONGER };
  const rEspn = fin(i.espn_ros_share)
    ? i.espn_ros_share
    : fin(i.espn_next) && i.espn_next > eps
      ? i.espn_next
      : null;
  return espnZeroEstimate({ ...i, kickoff_ms: i.kickoff_ms, r_espn: rEspn });
}
