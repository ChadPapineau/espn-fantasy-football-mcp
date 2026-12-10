// integrity-status.ts — roadmap C7 Stage A (docs/evals/c7-integrity.md §3 "S4, ESPN vs the official
// status" and "S5"; change 10 puts this module in the analytics domain, beside wilsonInterval, since
// InjuryReport is an analytics type and domain/league must not import analytics). S4 compares ESPN's
// injury designation with the official report's, S5 ESPN's NFL team with the report's. Both are soft:
// logs and `eff integrity` only, never tool output. No system flag is raised until p0 is calibrated
// from about 300 player-week pairs (change 11): until then the CLI reports k/n and a Wilson interval.
// Pure; never throws on data.
import { ESPN_TO_NFLVERSE_TEAM } from "../crosswalk/types.js";
import { normalizeTeam } from "../crosswalk/teams.js";
import {
  INTEGRITY_MAX_EXAMPLES,
  type IntegrityFinding,
  type IntegrityReport,
} from "../league/integrity.js";
import type { CrosswalkMethod, InjuryStatus } from "../league/types.js";
import { wilsonInterval } from "./calibration/reliability.js";

/** An eligible pair's report is at most this old at the snapshot (C7 §3: within 72 h). */
export const STATUS_REPORT_MAX_AGE_MS = 72 * 3600 * 1000;
/** Pairs needed before p0 is trusted enough to flag (C7 change 11). */
export const STATUS_CALIBRATION_MIN_PAIRS = 300;
/** The family-wise level of the system flag, Bonferroni-split over the flags tested. */
export const STATUS_FLAG_ALPHA = 0.01;

/**
 * ESPN's designation as an ordinal (C7 §3): ACTIVE or none 0, QUESTIONABLE / DAY_TO_DAY 1,
 * DOUBTFUL 2, OUT / SUSPENSION 3, INJURY_RESERVE 4 capped at 3. An unknown value: null (no pair).
 */
export function espnStatusOrdinal(s: InjuryStatus | null | undefined): number | null {
  switch (s) {
    case null:
    case undefined:
    case "ACTIVE":
      return 0;
    case "QUESTIONABLE":
    case "DAY_TO_DAY":
      return 1;
    case "DOUBTFUL":
      return 2;
    case "OUT":
    case "SUSPENSION":
    case "INJURY_RESERVE":
      return 3;
    default:
      return null;
  }
}

/**
 * The official report's `report_status` as an ordinal: none 0, Questionable 1, Doubtful 2, Out 3
 * (case-insensitive). Another value (a note, a typo): null (no pair).
 */
export function officialStatusOrdinal(s: string | null | undefined): number | null {
  if (s === null || s === undefined) return 0;
  const t = s.trim().toLowerCase();
  if (t === "" || t === "none") return 0;
  if (t === "questionable") return 1;
  if (t === "doubtful") return 2;
  if (t === "out") return 3;
  return null;
}

/** How ESPN's designation stands against the official one. */
export type StatusAgreement = "agree" | "weak" | "strong";

/**
 * C7 §3's strong disagreement: ESPN ≥ 2 steps milder than the report (`espn ≤ official − 2`), or
 * ESPN rules him out (≥ 3) while the report lists nothing and his latest practice was `Full`. Any
 * other difference is weak. Null when either side is not an ordinal. Asymmetric by design: ESPN
 * stricter than the report is weak unless the practice says he was full.
 */
export function statusDisagreement(o: {
  readonly espn: InjuryStatus | null | undefined;
  readonly official: string | null | undefined;
  readonly practice_latest: string | null | undefined;
}): StatusAgreement | null {
  const e = espnStatusOrdinal(o.espn);
  const f = officialStatusOrdinal(o.official);
  if (e === null || f === null) return null;
  if (e <= f - 2) return "strong";
  const full = (o.practice_latest ?? "").trim().toLowerCase().startsWith("full");
  if (e >= 3 && f === 0 && full) return "strong";
  return e === f ? "agree" : "weak";
}

/** The last practice entry's status, or null. */
export function latestPractice(
  practice: readonly { readonly day: string; readonly status: string }[] | null | undefined,
): string | null {
  if (practice === null || practice === undefined || practice.length === 0) return null;
  const last: { readonly status?: unknown } | undefined = practice[practice.length - 1];
  return typeof last?.status === "string" ? last.status : null;
}

/** Whether ESPN's pro-team abbreviation names another NFL team than the report's (S5). */
export function nflTeamDisagrees(
  espnAbbrev: string | null,
  reportTeam: string | null,
): boolean | null {
  if (espnAbbrev === null || reportTeam === null) return null;
  const espn = ESPN_TO_NFLVERSE_TEAM[espnAbbrev] ?? normalizeTeam(espnAbbrev);
  const report = normalizeTeam(reportTeam);
  if (espn === null || report === null) return null;
  return espn !== report;
}

/**
 * Whether a player-week is an eligible S4/S5 pair (C7 §3): a confidence-1.0 crosswalk pair, the
 * report of the same week, a report at most 72 h old at the snapshot, and his game not yet kicked off
 * (a bye or an unknown kickoff: not eligible).
 */
export function eligibleStatusPair(o: {
  readonly confidence: number;
  readonly report_week: number;
  readonly week: number;
  readonly report_as_of_ms: number;
  readonly at_ms: number;
  readonly kickoff_ms: number | null;
}): boolean {
  return (
    o.confidence === 1 &&
    o.report_week === o.week &&
    Number.isFinite(o.report_as_of_ms) &&
    Number.isFinite(o.at_ms) &&
    o.report_as_of_ms <= o.at_ms &&
    o.at_ms - o.report_as_of_ms <= STATUS_REPORT_MAX_AGE_MS &&
    o.kickoff_ms !== null &&
    Number.isFinite(o.kickoff_ms) &&
    o.kickoff_ms > o.at_ms
  );
}

/**
 * P(X ≥ k) for X ~ Binomial(n, p): the exact sum (log space), clamped to [0, 1]. k ≤ 0 → 1;
 * k > n → 0. Invalid input (n not a non-negative integer, p outside [0, 1]) → NaN.
 */
export function binomialUpperTail(k: number, n: number, p: number): number {
  if (!Number.isInteger(n) || n < 0 || !Number.isFinite(p) || p < 0 || p > 1 || Number.isNaN(k))
    return Number.NaN;
  const kk = Math.ceil(k);
  if (kk <= 0) return 1;
  if (kk > n) return 0;
  if (p === 0) return 0;
  if (p === 1) return 1;
  const lp = Math.log(p);
  const lq = Math.log1p(-p);
  // log C(n, i) built incrementally from i = 0
  let logC = 0;
  const terms: number[] = [];
  for (let i = 0; i <= n; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    if (i >= kk) terms.push(logC + i * lp + (n - i) * lq);
  }
  let m = -Infinity;
  for (const t of terms) if (t > m) m = t;
  let s = 0;
  for (const t of terms) s += Math.exp(t - m);
  const v = Math.exp(m + Math.log(s));
  return Math.min(1, Math.max(0, v));
}

/** One eligible S4 pair (ids and vocabulary only). */
export interface StatusPair {
  readonly player_id: number;
  readonly method: Exclude<CrosswalkMethod, "none">;
  readonly agreement: StatusAgreement;
}

/** k of n with its Wilson 95 % interval (null when n = 0). */
export interface RateSummary {
  readonly k: number;
  readonly n: number;
  readonly wilson: readonly [number, number] | null;
}

/** k/n with the Wilson interval. */
export function rateOf(k: number, n: number): RateSummary {
  return { k, n, wilson: n >= 1 && k >= 0 && k <= n ? wilsonInterval(k, n) : null };
}

/** S4's summary: strong disagreements of the eligible pairs, overall and by crosswalk method. */
export interface StatusSummary extends RateSummary {
  readonly by_method: Readonly<Partial<Record<Exclude<CrosswalkMethod, "none">, RateSummary>>>;
}

/** S4 over eligible pairs: its finding (strong disagreements) and the k/n summary. */
export function statusFindings(pairs: readonly StatusPair[]): {
  readonly finding: IntegrityFinding;
  readonly summary: StatusSummary;
} {
  const strong = pairs.filter((p) => p.agreement === "strong");
  const ids = [...new Set(strong.map((p) => p.player_id))].sort((a, b) => a - b);
  const by: Partial<Record<Exclude<CrosswalkMethod, "none">, RateSummary>> = {};
  for (const m of ["id", "match", "override"] as const) {
    const of = pairs.filter((p) => p.method === m);
    if (of.length > 0) by[m] = rateOf(of.filter((p) => p.agreement === "strong").length, of.length);
  }
  return {
    finding: Object.freeze({
      code: "status_disagrees_official",
      severity: "soft",
      count: ids.length,
      example_kind: "player",
      examples: Object.freeze(ids.slice(0, INTEGRITY_MAX_EXAMPLES)),
    }),
    summary: { ...rateOf(strong.length, pairs.length), by_method: by },
  };
}

/** S5 over eligible pairs: the players whose ESPN team differs from the report's. */
export function teamFindings(
  pairs: readonly { readonly player_id: number; readonly disagrees: boolean }[],
): { readonly finding: IntegrityFinding; readonly summary: RateSummary } {
  const ids = [...new Set(pairs.filter((p) => p.disagrees).map((p) => p.player_id))].sort(
    (a, b) => a - b,
  );
  return {
    finding: Object.freeze({
      code: "nfl_team_disagrees_official",
      severity: "soft",
      count: ids.length,
      example_kind: "player",
      examples: Object.freeze(ids.slice(0, INTEGRITY_MAX_EXAMPLES)),
    }),
    summary: rateOf(pairs.filter((p) => p.disagrees).length, pairs.length),
  };
}

/** The S4 and S5 report (merged into a body's with mergeIntegrityReports). */
export function officialReport(
  s4: IntegrityFinding | null,
  s5: IntegrityFinding | null,
): IntegrityReport {
  const findings = [s4, s5].filter((f): f is IntegrityFinding => f !== null && f.count > 0);
  return {
    findings,
    checked: [
      ...(s4 === null ? [] : (["status_disagrees_official"] as const)),
      ...(s5 === null ? [] : (["nfl_team_disagrees_official"] as const)),
    ],
    unchecked: [
      ...(s4 === null ? (["status_disagrees_official"] as const) : []),
      ...(s5 === null ? (["nfl_team_disagrees_official"] as const) : []),
    ],
  };
}

/**
 * The system flag (C7 §3): P(X ≥ k | n, p0_hi) < α / m, p0_hi the Wilson upper bound of the
 * calibrated base rate. `null` (no verdict) until the calibration holds at least
 * STATUS_CALIBRATION_MIN_PAIRS pairs or when n = 0: a made-up p0 makes the test meaningless.
 */
export function statusSystemFlag(o: {
  readonly k: number;
  readonly n: number;
  readonly calibration: { readonly k0: number; readonly n0: number } | null;
  /** Flags tested together (Bonferroni). */
  readonly m: number;
}): boolean | null {
  const c = o.calibration;
  if (c === null || c.n0 < STATUS_CALIBRATION_MIN_PAIRS || o.n < 1 || o.m < 1) return null;
  if (!Number.isInteger(c.k0) || c.k0 < 0 || c.k0 > c.n0) return null;
  const p0hi = wilsonInterval(c.k0, c.n0)[1];
  const tail = binomialUpperTail(o.k, o.n, p0hi);
  return Number.isFinite(tail) ? tail < STATUS_FLAG_ALPHA / o.m : null;
}
