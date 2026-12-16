// dispersion.ts — roadmap C17 Stages A and B: the position-CV re-fit's evidence and the coverage of the
// served bands (plan 10 §3.3 C9 "the weekly re-fit of the projection parameters proposed by retro and
// applied only by a human-run `eff tune --apply`"; research 05 §1 step 9, the positional CV; research
// 05 §8.4 "every claim of improvement must hold … in both halves"; design C17). Over the forecasts the
// retrospective scored (valid, deduplicated, no look-ahead), the rows a CV fit can read: basis
// `position_cv`, a fitted position (QB/TQB as QB, RB, WR, TE, K), a positive mean, a shape P(active) —
// v1: max(P(active), P_ACTIVE_SHAPE_FLOOR), else 1 − p_zero; v2's anchor-failed fallback: 1; a C12
// week: its own p — and a finite outcome; every exclusion is counted by reason (never a warning).
// The fit is on ACTIVE rows only: conditional on playing, points ≈ Gamma(mA = mean / p_shape, cv)
// (v1's turnover tail keeps the variance (cv·mA)² except where its clip widens it — an approximation),
// scored by the closed-form Gamma CRPS (Gneiting & Raftery 2007): with α = 1/cv², θ = mA·cv²,
// E|G − y| = y(2F_α(y/θ) − 1) − αθ(2F_{α+1}(y/θ) − 1) (y ≥ 0; αθ − y below), E|G − G′| = 2θ/B(½, α),
// CRPS = E|G − y| − ½E|G − G′|; the zero-inflated mixture's CRPS (mixtureCrps) is the same with the
// point mass's terms. Sufficient statistics per position and half (the both-halves split of tune.ts
// `halves`): CRPS sums on a coarse grid (0.05 over [0.20, 1.20]) and a fine one (0.005) within ±0.05
// of the coarse argmin, of the normalised argmin and of the value in effect, plus the sum at that
// value exactly — computed in cooperative steps (runCooperative; the 8 ms batch, plan 03 §1.2's stall
// bound), since one retro call can hold ~2k rows × ~80 CVs. Diagnostics, never proposed: the moment
// estimate and the argmin of the mean-normalised CRPS. Coverage, per position and pooled, on every
// valid row and on active rows: the served p10..p90 (ends inclusive; nominal 0.80) and the 1-sd band
// [mean − σ, mean + σ] (σ = sigmaOf; nominal: the model-implied probability at the value in effect,
// under each row's mixture on every valid row and under the active-conditional Gamma(mA, cv) on
// active rows — 0.683 is a normal reference only), with Wilson and week-clustered intervals
// (player-weeks within a week share shocks: n_eff = n / design effect). The stored block (sums to 6
// significant digits, ≤ 48 KiB) is validated strictly on every read and hashed apart from the set's
// proposals (`dispersion_sha256`). Rows are only players some E1-backed call projected before lock,
// inside the retrospective's 8-week window: a selection, not a census. The value in effect is the CV at
// retro time, not the CV each row was served with: after a mid-window `eff tune --apply`, rows served
// under the old CV are scored and their 1-sd nominal taken under the new one (the fit is unaffected —
// design change 8; the coverage verdict for those weeks can be skewed). The rows are put in a
// canonical order (compareRows) before any sum, so the block and its hash do not depend on the order
// the forecasts came in. Store and CLI only — nothing here reaches an MCP tool result. Pure (the pacer
// is injected). New here.
import { createHash } from "node:crypto";
import { P_ACTIVE_SHAPE_FLOOR, POSITION_CV_TUNABLE } from "../analytics/constants.js";
import { runCooperative, type Pacer } from "../analytics/cooperative.js";
import { gammaCdf, lnGamma, sigmaOf } from "../analytics/math.js";
import type { Week } from "../league/types.js";
import type { Dist } from "../scoring/types.js";
import { stableSum } from "./metrics.js";
import type { PlayerForecast } from "./retrospective.js";
import type {
  CoverageBlock,
  CoverageCounts,
  CoverageWeek,
  CvPosition,
  DispersionBlock,
  DispersionExclusion,
  DispersionPosition,
  ParameterProposalSet,
  ProposalOutcome,
} from "./types.js";

// --- constants ----------------------------------------------------------------------------------------

/** The fitted positions, in report order. */
export const CV_POSITIONS: readonly CvPosition[] = POSITION_CV_TUNABLE.positions;

/** The search and the stored block's bounds. */
export const DISPERSION = Object.freeze({
  /** Grid values are k / GRID_DIV for integer k (0.005 steps). */
  gridDiv: 200,
  /** The coarse grid's step in fine units (0.05). */
  coarseEvery: 10,
  /** The fine window's half-width in fine units (±0.05) around the coarse and normalised argmins. */
  fineHalf: 10,
  /** The fine window around the value in effect (±0.055: covers a proposal one step away, rounded). */
  currentHalf: 0.055,
  /** Rows per cooperative step (a step's cost is bounded whatever a position's n). */
  chunkRows: 256,
  /** Significant digits stored. */
  digits: 6,
  /** Largest stored block (JSON characters). */
  maxJsonChars: 48 * 1024,
  /** Most weeks a coverage or week list holds (an NFL regular season). */
  maxWeeks: 18,
});

/** The fixed exclusion reasons, in report order. */
export const DISPERSION_EXCLUSIONS: readonly DispersionExclusion[] = Object.freeze([
  "week",
  "basis",
  "position",
  "model_version",
  "mean",
  "p_shape",
  "outcome",
  "point_mass",
  "active_unknown",
  "inactive_scored",
  "certain_zero_scored",
]);

/** The 95 % normal quantile of the Wilson and clustered intervals. */
export const Z95 = 1.959963984540054;

/** The 1-sd band's probability under a normal law — printed as a reference, never a verdict's basis. */
export const NORMAL_1SD = 0.6826894921370859;

/** The p10..p90 band's nominal coverage. */
export const NOMINAL_80 = 0.8;

/** Coverage verdicts need at least this many rows. */
export const VERDICT_MIN_N = 30;

const GRID_MIN_K = Math.round(POSITION_CV_TUNABLE.min * DISPERSION.gridDiv);
const GRID_MAX_K = Math.round(POSITION_CV_TUNABLE.max * DISPERSION.gridDiv);

/** The grid value of fine index k (0.005 · k, the double nearest). */
export const gridValue = (k: number): number => k / DISPERSION.gridDiv;

// --- closed-form CRPS ---------------------------------------------------------------------------------

/** E|G − y| and E|G − G′| of a Gamma with mean `mA` and CV `cv` (both > 0). */
function gammaTerms(
  mA: number,
  cv: number,
  y: number,
): { eAbs: number; ePair: number; mean: number } {
  const a = 1 / (cv * cv);
  const th = mA * cv * cv;
  const mean = a * th;
  const eAbs =
    y <= 0
      ? mean - y
      : y * (2 * gammaCdf(a, y / th) - 1) - mean * (2 * gammaCdf(a + 1, y / th) - 1);
  // 2θ / B(½, α) = 2θ Γ(α + ½) / (Γ(½) Γ(α))
  const ePair = 2 * th * Math.exp(lnGamma(a + 0.5) - lnGamma(0.5) - lnGamma(a));
  return { eAbs, ePair, mean };
}

/** CRPS of Gamma(mean mA, CV cv) at y (closed form; mA > 0, cv > 0; never negative). */
export function gammaCrps(mA: number, cv: number, y: number): number {
  const t = gammaTerms(mA, cv, y);
  return Math.max(0, t.eAbs - 0.5 * t.ePair);
}

/**
 * CRPS at y of the mixture X = 0 with probability 1 − p, Gamma(mA, cv) with probability p
 * (p ∈ (0, 1]): E|X − y| = (1 − p)|y| + p E|G − y|, E|X − X′| = 2p(1 − p) E[G] + p² E|G − G′|.
 */
export function mixtureCrps(mA: number, cv: number, p: number, y: number): number {
  const t = gammaTerms(mA, cv, y);
  const eAbs = (1 - p) * Math.abs(y) + p * t.eAbs;
  const ePair = 2 * p * (1 - p) * t.mean + p * p * t.ePair;
  return Math.max(0, eAbs - 0.5 * ePair);
}

/** P(lo ≤ X ≤ hi) for the mixture above (the point mass at 0 counted when 0 lies in the band). */
export function mixtureBandProbability(
  mA: number,
  cv: number,
  p: number,
  lo: number,
  hi: number,
): number {
  if (!(hi >= lo)) return 0;
  const a = 1 / (cv * cv);
  const th = mA * cv * cv;
  const g = (x: number): number => (x <= 0 ? 0 : gammaCdf(a, x / th));
  const mass = lo <= 0 && hi >= 0 ? 1 - p : 0;
  return Math.min(1, Math.max(0, mass + p * (g(hi) - g(lo))));
}

// --- intervals ----------------------------------------------------------------------------------------

/** An interval around a proportion. */
export interface Interval {
  readonly lo: number;
  readonly hi: number;
}

/**
 * The Wilson score interval of k successes in n (both may be fractional — an effective sample);
 * null for n ≤ 0. Always holds k/n.
 */
export function wilson(k: number, n: number, z: number = Z95): Interval | null {
  if (!(n > 0) || !Number.isFinite(n) || !Number.isFinite(k)) return null;
  const p = Math.min(1, Math.max(0, k / n));
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return {
    lo: Math.min(p, Math.max(0, centre - half)),
    hi: Math.max(p, Math.min(1, centre + half)),
  };
}

/** A week-clustered interval: Wilson at n_eff = n / design effect. */
export interface ClusteredInterval extends Interval {
  readonly n_eff: number;
  readonly design_effect: number;
}

/**
 * The week-clustered interval of a proportion (player-weeks within a week share shocks — ESPN's bias,
 * weather): the ratio estimator's between-week variance Σ(k_w − p̂ n_w)² · W/(W − 1) / n² over the
 * binomial p̂(1 − p̂)/n is the design effect (at least 1), and the Wilson interval is taken at
 * n_eff = n / effect around the same p̂. Null with fewer than two weeks holding rows.
 */
export function clusteredInterval(
  weeks: readonly { readonly n: number; readonly k: number }[],
  z: number = Z95,
): ClusteredInterval | null {
  const used = weeks.filter((w) => w.n > 0);
  const n = stableSum(used.map((w) => w.n));
  const k = stableSum(used.map((w) => w.k));
  if (used.length < 2 || !(n > 0)) return null;
  const p = k / n;
  const W = used.length;
  const between = (stableSum(used.map((w) => (w.k - p * w.n) ** 2)) * (W / (W - 1))) / (n * n);
  const binomial = (p * (1 - p)) / n;
  const effect = binomial > 0 ? Math.max(1, between / binomial) : 1;
  const nEff = n / effect;
  const w = wilson(p * nEff, nEff, z);
  if (w === null) return null;
  return { ...w, n_eff: nEff, design_effect: effect };
}

// --- rows ---------------------------------------------------------------------------------------------

/** One player-week the position-CV fit can read. */
export interface DispersionRow {
  readonly week: Week;
  readonly position: CvPosition;
  /** The served mean (> 0). */
  readonly mean: number;
  /** The shape's P(active) in (0, 1]. */
  readonly p_shape: number;
  /** The active-conditional mean, mean / p_shape. */
  readonly mA: number;
  readonly active: boolean;
  readonly outcome: number;
  readonly served: Dist;
}

/** The rows and how many forecasts each reason excluded. */
export interface DispersionRows {
  readonly rows: readonly DispersionRow[];
  readonly excluded: Readonly<Record<DispersionExclusion, number>>;
}

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** The fitted position of a display position (QB and TQB as QB), or null. */
export function cvPositionOf(position: unknown): CvPosition | null {
  if (typeof position !== "string") return null;
  const key = position === "TQB" ? "QB" : position;
  return (CV_POSITIONS as readonly string[]).includes(key) ? (key as CvPosition) : null;
}

/** The empty exclusion counts. */
function noExclusions(): Record<DispersionExclusion, number> {
  return Object.fromEntries(DISPERSION_EXCLUSIONS.map((r) => [r, 0])) as Record<
    DispersionExclusion,
    number
  >;
}

/** The shape P(active) of a forecast (see the header), or null when it cannot be told. */
function pShapeOf(f: PlayerForecast): number | null {
  const z = f.espn_zero_p;
  if (fin(z) && z > 0 && z <= 1) return z;
  if (f.model_version === "v2-opportunity") return 1;
  const pa = f.p_active;
  if (fin(pa) && pa > 0 && pa <= 1) return Math.max(pa, P_ACTIVE_SHAPE_FLOOR);
  const pz = f.ours.p_zero;
  return fin(pz) && 1 - pz > 0 && 1 - pz <= 1 ? 1 - pz : null;
}

/** toDispersionRows's options. */
export interface DispersionRowOptions {
  /**
   * Fit TQB rows as QB (default true). The caller passes false when the CV in effect at TQB's
   * position id differs from QB's (a league scoring pass TDs differently for the TQB unit): one
   * "current" per fitted position could not describe both, so TQB rows are counted as `position`.
   */
  readonly tqbAsQb?: boolean;
}

/** The forecasts a CV fit can read, each exclusion counted by its first failing reason. */
export function toDispersionRows(
  forecasts: readonly PlayerForecast[],
  opts: DispersionRowOptions = {},
): DispersionRows {
  const tqbAsQb = opts.tqbAsQb ?? true;
  const excluded = noExclusions();
  const rows: DispersionRow[] = [];
  const drop = (r: DispersionExclusion): void => {
    excluded[r] += 1;
  };
  for (const f of forecasts) {
    const raw: unknown = f;
    if (typeof raw !== "object" || raw === null) {
      drop("week");
      continue;
    }
    if (!Number.isInteger(f.week) || f.week < 1 || f.week > DISPERSION.maxWeeks) {
      drop("week");
      continue;
    }
    const d = f.ours as Dist | null | undefined;
    if (d?.basis !== "position_cv") {
      drop("basis");
      continue;
    }
    const position = !tqbAsQb && f.position === "TQB" ? null : cvPositionOf(f.position);
    if (position === null) {
      drop("position");
      continue;
    }
    if (!fin(f.outcome)) {
      drop("outcome");
      continue;
    }
    if (!fin(d.mean) || !(d.mean > 0)) {
      drop(fin(d.p_zero) && d.p_zero >= 1 && f.outcome > 0 ? "certain_zero_scored" : "mean");
      continue;
    }
    if (!fin(d.p10) || !fin(d.p90) || !(d.p90 > d.p10)) {
      drop("point_mass");
      continue;
    }
    if (f.model_version !== "v1-ensemble" && f.model_version !== "v2-opportunity") {
      drop("model_version");
      continue;
    }
    const p = pShapeOf(f);
    if (p === null || !(p > 0 && p <= 1)) {
      drop("p_shape");
      continue;
    }
    if (typeof f.active !== "boolean") {
      drop("active_unknown");
      continue;
    }
    if (!f.active && f.outcome !== 0) {
      drop("inactive_scored");
      continue;
    }
    rows.push({
      week: f.week,
      position,
      mean: d.mean,
      p_shape: p,
      mA: d.mean / p,
      active: f.active,
      outcome: f.outcome,
      served: d,
    });
  }
  return { rows, excluded };
}

// --- the evidence -------------------------------------------------------------------------------------

/**
 * The canonical row order: every field a sum reads (week, position, mean, p_shape, outcome, active,
 * the served p10 and p90). Rows equal on all of them add the same terms, so with this order the
 * per-chunk partial sums — and the stored block and its hash — are the same for any input order.
 */
export function compareRows(a: DispersionRow, b: DispersionRow): number {
  return (
    a.week - b.week ||
    CV_POSITIONS.indexOf(a.position) - CV_POSITIONS.indexOf(b.position) ||
    a.mean - b.mean ||
    a.p_shape - b.p_shape ||
    a.outcome - b.outcome ||
    Number(a.active) - Number(b.active) ||
    a.served.p10 - b.served.p10 ||
    a.served.p90 - b.served.p90
  );
}

/**
 * The both-halves cut of a set of weeks (tune.ts `halves`: weeks ≤ the median distinct week are the
 * first half); null with fewer than two distinct weeks (one half only).
 */
export function halfCut(weeks: Iterable<number>): number | null {
  const ws = [...new Set(weeks)].sort((a, b) => a - b);
  if (ws.length < 2) return null;
  return ws[Math.floor((ws.length - 1) / 2)] ?? null;
}

/** A number to `DISPERSION.digits` significant digits (0 and non-finite kept as given). */
export const sig = (x: number): number =>
  x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(DISPERSION.digits));

/** The value in effect per position (tuned, else shipped); null or absent = unknown. */
export type CurrentCv = Partial<Readonly<Record<CvPosition, number | null>>>;

interface PosWork {
  readonly pos: CvPosition;
  readonly rows: readonly DispersionRow[];
  readonly active: readonly DispersionRow[];
  /** 0 = first half, 1 = second. */
  readonly half: Uint8Array;
  readonly current: number | null;
  readonly chunks: number;
  /** Per fine index k evaluated: [sumA, sumB, sumNorm] partials by chunk. */
  readonly partials: Map<number, Float64Array>;
  /** The same at `current` exactly. */
  readonly currentPartials: Float64Array;
}

/** Steps of one cooperative phase: (position, fine index or −1 = current, chunk). */
interface EvalStep {
  readonly w: PosWork;
  readonly k: number;
  readonly chunk: number;
}

function evalStep(s: EvalStep): void {
  const { w, k, chunk } = s;
  const cv = k < 0 ? (w.current ?? 0) : gridValue(k);
  const from = chunk * DISPERSION.chunkRows;
  const to = Math.min(w.active.length, from + DISPERSION.chunkRows);
  const a: number[] = [];
  const b: number[] = [];
  const nrm: number[] = [];
  for (let i = from; i < to; i++) {
    const r = w.active[i];
    if (r === undefined) continue;
    const c = gammaCrps(r.mA, cv, r.outcome);
    if (w.half[i] === 0) a.push(c);
    else b.push(c);
    nrm.push(c / r.mA);
  }
  const target = k < 0 ? w.currentPartials : w.partials.get(k);
  if (target === undefined) return;
  target[chunk * 3] = stableSum(a);
  target[chunk * 3 + 1] = stableSum(b);
  target[chunk * 3 + 2] = stableSum(nrm);
}

/** The reduced sums of one evaluated CV: [A, B, normalised]. */
function reduce(p: Float64Array, chunks: number): [number, number, number] {
  const a: number[] = [];
  const b: number[] = [];
  const n: number[] = [];
  for (let c = 0; c < chunks; c++) {
    a.push(p[c * 3] ?? 0);
    b.push(p[c * 3 + 1] ?? 0);
    n.push(p[c * 3 + 2] ?? 0);
  }
  return [stableSum(a), stableSum(b), stableSum(n)];
}

/** The index of the smallest value; ties go to the grid value nearest `current` (else the first). */
export function argminNearest(
  grid: readonly number[],
  loss: readonly number[],
  current: number | null,
): number | null {
  let best: number | null = null;
  for (let i = 0; i < grid.length; i++) {
    const l = loss[i];
    if (l === undefined || !Number.isFinite(l)) continue;
    if (best === null) {
      best = i;
      continue;
    }
    const bl = loss[best] ?? Number.POSITIVE_INFINITY;
    if (l < bl - 1e-12) best = i;
    else if (
      Math.abs(l - bl) <= 1e-12 &&
      current !== null &&
      Math.abs((grid[i] ?? 0) - current) < Math.abs((grid[best] ?? 0) - current)
    )
      best = i;
  }
  return best;
}

/** The fine indices of [lo, hi] within the bounds. */
function kRange(lo: number, hi: number): number[] {
  const out: number[] = [];
  const a = Math.max(GRID_MIN_K, Math.ceil(lo * DISPERSION.gridDiv - 1e-9));
  const b = Math.min(GRID_MAX_K, Math.floor(hi * DISPERSION.gridDiv + 1e-9));
  for (let k = a; k <= b; k++) out.push(k);
  return out;
}

/**
 * Coverage counts over rows, the 1-sd nominal at `cv` under each row's mixture — or, for the
 * active subset (`active`), under the active-conditional Gamma(mA, cv) (p = 1), the law the CRPS fit
 * scores: given that the player played, the point mass at 0 and the p-scaling do not apply.
 */
function coverageOf(
  rows: readonly DispersionRow[],
  cv: number | null,
  active: boolean,
): CoverageCounts {
  const byWeek = new Map<Week, { n: number; k80: number; k1sd: number }>();
  const nominal: number[] = [];
  let k80 = 0;
  let k1sd = 0;
  for (const r of rows) {
    const d = r.served;
    const sd = sigmaOf(d);
    const in80 = r.outcome >= d.p10 && r.outcome <= d.p90;
    const in1 = r.outcome >= r.mean - sd && r.outcome <= r.mean + sd;
    if (in80) k80 += 1;
    if (in1) k1sd += 1;
    nominal.push(
      cv === null
        ? NORMAL_1SD
        : mixtureBandProbability(r.mA, cv, active ? 1 : r.p_shape, r.mean - sd, r.mean + sd),
    );
    const w = byWeek.get(r.week) ?? { n: 0, k80: 0, k1sd: 0 };
    w.n += 1;
    if (in80) w.k80 += 1;
    if (in1) w.k1sd += 1;
    byWeek.set(r.week, w);
  }
  const weeks: CoverageWeek[] = [...byWeek.entries()]
    .sort(([a], [b]) => a - b)
    .map(([week, w]) => ({ week, n: w.n, k80: w.k80, k1sd: w.k1sd }));
  return {
    n: rows.length,
    k80,
    k1sd,
    nominal_1sd: rows.length === 0 ? 0 : sig(stableSum(nominal) / rows.length),
    weeks,
  };
}

/** Coverage on every row and on active rows. */
function coverageBlockOf(rows: readonly DispersionRow[], cv: number | null): CoverageBlock {
  return {
    all: coverageOf(rows, cv, false),
    active: coverageOf(
      rows.filter((r) => r.active),
      cv,
      true,
    ),
  };
}

/** What dispersionEvidence needs besides the rows. */
export interface DispersionOptions {
  readonly pacer: Pacer;
  /** CPU per batch (default COOPERATIVE.batchMs). */
  readonly batchMs?: number;
}

/**
 * The stored evidence of the position-CV fit and the band coverage (see the header), computed in
 * cooperative steps: the coarse grid, then the fine windows and the value in effect, then coverage.
 * Deterministic: the sums are reduced per fixed chunk, whatever the pacing.
 */
export async function dispersionEvidence(
  input: DispersionRows,
  current: CurrentCv,
  opts: DispersionOptions,
): Promise<DispersionBlock> {
  const coop = { pacer: opts.pacer, deadlineMs: null, batchMs: opts.batchMs };
  const sorted = [...input.rows].sort(compareRows);
  const works: PosWork[] = CV_POSITIONS.map((pos) => {
    const rows = sorted.filter((r) => r.position === pos);
    const active = rows.filter((r) => r.active);
    const cut = halfCut(active.map((r) => r.week));
    const half = new Uint8Array(active.length);
    active.forEach((r, i) => {
      half[i] = cut === null || r.week <= cut ? 0 : 1;
    });
    const c = current[pos];
    const chunks = Math.ceil(active.length / DISPERSION.chunkRows);
    return {
      pos,
      rows,
      active,
      half,
      current: fin(c) && c >= POSITION_CV_TUNABLE.min && c <= POSITION_CV_TUNABLE.max ? c : null,
      chunks,
      partials: new Map(),
      currentPartials: new Float64Array(chunks * 3),
    };
  });
  const run = async (steps: readonly EvalStep[]): Promise<void> => {
    await runCooperative(
      steps.length,
      (i) => {
        const s = steps[i];
        if (s !== undefined) evalStep(s);
      },
      coop,
    );
  };
  const stepsFor = (w: PosWork, ks: readonly number[]): EvalStep[] => {
    const out: EvalStep[] = [];
    for (const k of ks) {
      if (k >= 0) {
        if (w.partials.has(k)) continue;
        w.partials.set(k, new Float64Array(w.chunks * 3));
      }
      for (let c = 0; c < w.chunks; c++) out.push({ w, k, chunk: c });
    }
    return out;
  };
  // phase 1: the coarse grid
  const coarse: number[] = [];
  for (let k = GRID_MIN_K; k <= GRID_MAX_K; k += DISPERSION.coarseEvery) coarse.push(k);
  await run(works.flatMap((w) => stepsFor(w, coarse)));
  // phase 2: the fine windows (coarse argmin, normalised argmin, the value in effect) and the value
  for (const w of works) {
    if (w.active.length === 0) continue;
    const sums = coarse.map((k) => reduce(w.partials.get(k) ?? new Float64Array(0), w.chunks));
    const grid = coarse.map(gridValue);
    const i0 = argminNearest(
      grid,
      sums.map((s) => s[0] + s[1]),
      w.current,
    );
    const n0 = argminNearest(
      grid,
      sums.map((s) => s[2]),
      w.current,
    );
    const ks = new Set<number>();
    for (const i of [i0, n0]) {
      const k = i === null ? undefined : coarse[i];
      if (k === undefined) continue;
      for (let j = k - DISPERSION.fineHalf; j <= k + DISPERSION.fineHalf; j++)
        if (j >= GRID_MIN_K && j <= GRID_MAX_K) ks.add(j);
    }
    if (w.current !== null)
      for (const k of kRange(
        w.current - DISPERSION.currentHalf,
        w.current + DISPERSION.currentHalf,
      ))
        ks.add(k);
    const fine = [...ks].sort((a, b) => a - b);
    if (w.current !== null) fine.push(-1);
    await run(stepsFor(w, fine));
  }
  // phase 3: coverage (one position a step; a row costs two CDF reads)
  const coverage = new Map<CvPosition, CoverageBlock>();
  await runCooperative(
    works.length,
    (i) => {
      const w = works[i];
      if (w !== undefined) coverage.set(w.pos, coverageBlockOf(w.rows, w.current));
    },
    coop,
  );
  const positions = {} as Record<CvPosition, DispersionPosition>;
  for (const w of works) {
    const ks = [...w.partials.keys()].sort((a, b) => a - b);
    const sums = ks.map((k) => reduce(w.partials.get(k) ?? new Float64Array(0), w.chunks));
    const grid = ks.map(gridValue);
    const ni = argminNearest(
      grid,
      sums.map((s) => s[2]),
      w.current,
    );
    const cur =
      w.current === null || w.active.length === 0 ? null : reduce(w.currentPartials, w.chunks);
    const mom = w.active.length === 0 ? null : momentCv(w.active);
    const weeks = new Map<Week, number>();
    for (const r of w.active) weeks.set(r.week, (weeks.get(r.week) ?? 0) + 1);
    positions[w.pos] = {
      n: w.rows.length,
      n_active: w.active.length,
      current: w.current,
      weeks: [...weeks.entries()]
        .sort(([a], [b]) => a - b)
        .map(([week, n_active]) => ({ week, n_active })),
      grid,
      crps_a: sums.map((s) => sig(s[0])),
      crps_b: sums.map((s) => sig(s[1])),
      current_a: cur === null ? null : sig(cur[0]),
      current_b: cur === null ? null : sig(cur[1]),
      // no active rows: no fit, so no argmin (the all-zero coarse sums would name a grid point)
      norm_argmin: ni === null || w.active.length === 0 ? null : (grid[ni] ?? null),
      moment_cv: mom === null ? null : sig(mom),
      coverage: coverage.get(w.pos) ?? coverageBlockOf([], null),
    };
  }
  const pooled: CoverageBlock = {
    all: poolCoverage(works.map((w) => positions[w.pos].coverage.all)),
    active: poolCoverage(works.map((w) => positions[w.pos].coverage.active)),
  };
  return { version: 1, positions, pooled, excluded: { ...input.excluded } };
}

/** √(Σ(y − mA)² / Σ mA²) over active rows, or null. */
function momentCv(rows: readonly DispersionRow[]): number | null {
  const num = stableSum(rows.map((r) => (r.outcome - r.mA) ** 2));
  const den = stableSum(rows.map((r) => r.mA * r.mA));
  return den > 0 ? Math.sqrt(num / den) : null;
}

/** Coverage summed over positions (the nominal weighted by n). */
function poolCoverage(parts: readonly CoverageCounts[]): CoverageCounts {
  const n = parts.reduce((s, c) => s + c.n, 0);
  const byWeek = new Map<Week, { n: number; k80: number; k1sd: number }>();
  for (const c of parts)
    for (const w of c.weeks) {
      const x = byWeek.get(w.week) ?? { n: 0, k80: 0, k1sd: 0 };
      x.n += w.n;
      x.k80 += w.k80;
      x.k1sd += w.k1sd;
      byWeek.set(w.week, x);
    }
  return {
    n,
    k80: parts.reduce((s, c) => s + c.k80, 0),
    k1sd: parts.reduce((s, c) => s + c.k1sd, 0),
    nominal_1sd: n === 0 ? 0 : sig(stableSum(parts.map((c) => c.nominal_1sd * c.n)) / n),
    weeks: [...byWeek.entries()]
      .sort(([a], [b]) => a - b)
      .map(([week, x]) => ({ week, n: x.n, k80: x.k80, k1sd: x.k1sd })),
  };
}

// --- the stored block: hash and validation ------------------------------------------------------------

/** Canonical JSON (sorted keys) — the same rule as tune.ts proposalHash's. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** The block's content id: sha256 (64 lowercase hex) of its canonical JSON. */
export function dispersionSha(block: DispersionBlock): string {
  return createHash("sha256").update(canonical(block), "utf8").digest("hex");
}

const isCount = (x: unknown, max: number): x is number =>
  typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max;
const isWeekNo = (x: unknown): x is number =>
  typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= DISPERSION.maxWeeks;
const inGrid = (x: unknown): x is number =>
  fin(x) && x >= POSITION_CV_TUNABLE.min - 1e-9 && x <= POSITION_CV_TUNABLE.max + 1e-9;
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.hasOwn(o, k) ? o[k] : undefined;

function checkCoverage(v: unknown): CoverageCounts | null {
  if (!isObj(v)) return null;
  const n = own(v, "n");
  if (!isCount(n, Number.MAX_SAFE_INTEGER)) return null;
  const k80 = own(v, "k80");
  const k1sd = own(v, "k1sd");
  const nominal = own(v, "nominal_1sd");
  const weeksRaw = own(v, "weeks");
  if (
    !isCount(k80, n) ||
    !isCount(k1sd, n) ||
    !fin(nominal) ||
    nominal < 0 ||
    nominal > 1 ||
    !Array.isArray(weeksRaw) ||
    weeksRaw.length > DISPERSION.maxWeeks
  )
    return null;
  const weeks: CoverageWeek[] = [];
  let sumN = 0;
  let prev = 0;
  for (const raw of weeksRaw as unknown[]) {
    if (!isObj(raw)) return null;
    const week = own(raw, "week");
    const wn = own(raw, "n");
    const w80 = own(raw, "k80");
    const w1 = own(raw, "k1sd");
    if (!isWeekNo(week) || week <= prev || !isCount(wn, n) || !isCount(w80, wn) || !isCount(w1, wn))
      return null;
    prev = week;
    sumN += wn;
    weeks.push({ week, n: wn, k80: w80, k1sd: w1 });
  }
  if (sumN !== n) return null;
  return { n, k80, k1sd, nominal_1sd: nominal, weeks };
}

function checkBlockCoverage(v: unknown): CoverageBlock | null {
  if (!isObj(v)) return null;
  const all = checkCoverage(own(v, "all"));
  const active = checkCoverage(own(v, "active"));
  if (all === null || active === null || active.n > all.n) return null;
  return { all, active };
}

function checkPosition(v: unknown): DispersionPosition | null {
  if (!isObj(v)) return null;
  const n = own(v, "n");
  const nA = own(v, "n_active");
  const current = own(v, "current");
  const weeksRaw = own(v, "weeks");
  const grid = own(v, "grid");
  const a = own(v, "crps_a");
  const b = own(v, "crps_b");
  const ca = own(v, "current_a");
  const cb = own(v, "current_b");
  const na = own(v, "norm_argmin");
  const mc = own(v, "moment_cv");
  if (
    !isCount(n, Number.MAX_SAFE_INTEGER) ||
    !isCount(nA, n) ||
    (current !== null && !inGrid(current)) ||
    !Array.isArray(weeksRaw) ||
    weeksRaw.length > DISPERSION.maxWeeks ||
    !Array.isArray(grid) ||
    !Array.isArray(a) ||
    !Array.isArray(b) ||
    grid.length > GRID_MAX_K - GRID_MIN_K + 1 ||
    a.length !== grid.length ||
    b.length !== grid.length ||
    (ca !== null && !(fin(ca) && ca >= 0)) ||
    (cb !== null && !(fin(cb) && cb >= 0)) ||
    (ca === null) !== (cb === null) ||
    (ca !== null && current === null) ||
    (na !== null && !inGrid(na)) ||
    (mc !== null && !(fin(mc) && mc >= 0))
  )
    return null;
  const gridOut: number[] = [];
  for (let i = 0; i < grid.length; i++) {
    const g: unknown = grid[i];
    const x: unknown = a[i];
    const y: unknown = b[i];
    if (!inGrid(g) || !fin(x) || x < 0 || !fin(y) || y < 0) return null;
    const last = gridOut.at(-1);
    if (last !== undefined && !(g > last)) return null;
    gridOut.push(g);
  }
  const weeks: { week: Week; n_active: number }[] = [];
  let sum = 0;
  let prev = 0;
  for (const raw of weeksRaw as unknown[]) {
    if (!isObj(raw)) return null;
    const week = own(raw, "week");
    const wn = own(raw, "n_active");
    if (!isWeekNo(week) || week <= prev || !isCount(wn, nA)) return null;
    prev = week;
    sum += wn;
    weeks.push({ week, n_active: wn });
  }
  if (sum !== nA) return null;
  const coverage = checkBlockCoverage(own(v, "coverage"));
  if (coverage?.all.n !== n || coverage.active.n !== nA) return null;
  return {
    n,
    n_active: nA,
    current: current,
    weeks,
    grid: gridOut,
    crps_a: (a as number[]).slice(),
    crps_b: (b as number[]).slice(),
    current_a: ca,
    current_b: cb,
    norm_argmin: na,
    moment_cv: mc,
    coverage,
  };
}

/**
 * A stored block re-validated (never trust the store): fixed position keys as own properties, every
 * number finite, counts integers within their totals, grids ascending within [0.2, 1.2] with sums of
 * the same length, weeks ascending, at most DISPERSION.maxJsonChars of JSON. Null when malformed
 * (the caller drops the block and keeps the set). Never throws.
 */
export function validateDispersion(v: unknown): DispersionBlock | null {
  try {
    if (!isObj(v) || own(v, "version") !== 1) return null;
    const ps = own(v, "positions");
    const ex = own(v, "excluded");
    if (!isObj(ps) || !isObj(ex)) return null;
    const positions = {} as Record<CvPosition, DispersionPosition>;
    for (const pos of CV_POSITIONS) {
      const p = checkPosition(own(ps, pos));
      if (p === null) return null;
      positions[pos] = p;
    }
    const pooled = checkBlockCoverage(own(v, "pooled"));
    if (pooled === null) return null;
    const excluded = noExclusions();
    for (const r of DISPERSION_EXCLUSIONS) {
      const c = own(ex, r);
      if (!isCount(c, Number.MAX_SAFE_INTEGER)) return null;
      excluded[r] = c;
    }
    const block: DispersionBlock = { version: 1, positions, pooled, excluded };
    if (JSON.stringify(block).length > DISPERSION.maxJsonChars) return null;
    return block;
  } catch {
    return null;
  }
}

// --- the fit's reading of one position ----------------------------------------------------------------

/** The overall CRPS sum (both halves) per grid value of a position. */
export function overallSums(p: DispersionPosition): number[] {
  return p.grid.map((_, i) => (p.crps_a[i] ?? 0) + (p.crps_b[i] ?? 0));
}

/** The grid value minimising the overall CRPS (ties nearest the value in effect), or null. */
export function crpsArgmin(p: DispersionPosition): number | null {
  if (p.n_active === 0) return null;
  const i = argminNearest(p.grid, overallSums(p), p.current);
  return i === null ? null : (p.grid[i] ?? null);
}

/** The stored sums (first, second half) at a CV: the value in effect exactly, else the grid's. */
export function sumsAt(
  p: DispersionPosition,
  v: number | "current",
): { readonly a: number; readonly b: number } | null {
  if (v === "current") {
    if (p.current_a === null || p.current_b === null) return null;
    return { a: p.current_a, b: p.current_b };
  }
  const i = p.grid.findIndex((g) => Math.abs(g - v) <= 1e-9);
  if (i < 0) return null;
  return { a: p.crps_a[i] ?? 0, b: p.crps_b[i] ?? 0 };
}

// --- the report (`eff tune`) --------------------------------------------------------------------------

/** One band's coverage, with its intervals and verdict. */
export interface BandReport {
  readonly n: number;
  readonly observed: number | null;
  /**
   * The model-implied nominal; null for the 1-sd band when the CV in effect is unknown (the stored
   * count then holds the normal reference only, never a verdict basis — design change 12).
   */
  readonly nominal: number | null;
  readonly wilson: Interval | null;
  readonly clustered: ClusteredInterval | null;
  /** Only when n ≥ VERDICT_MIN_N and the nominal lies outside the clustered interval. */
  readonly verdict: "too_narrow" | "too_wide" | null;
}

/** Both bands over one set of rows. */
export interface CoverageReport {
  readonly p10_p90: BandReport;
  readonly one_sd: BandReport;
}

function band(
  n: number,
  k: number,
  nominal: number | null,
  weeks: readonly { readonly n: number; readonly k: number }[],
): BandReport {
  const clustered = clusteredInterval(weeks);
  const verdict =
    n < VERDICT_MIN_N || clustered === null || nominal === null
      ? null
      : nominal > clustered.hi
        ? "too_narrow"
        : nominal < clustered.lo
          ? "too_wide"
          : null;
  return {
    n,
    observed: n === 0 ? null : k / n,
    nominal,
    wilson: wilson(k, n),
    clustered,
    verdict,
  };
}

/**
 * The coverage report of stored counts. `cvKnown` false (the CV in effect was unknown when the rows
 * were counted, so the stored 1-sd nominal is only the normal reference): the 1-sd band carries no
 * nominal and no verdict.
 */
export function coverageReport(c: CoverageCounts, cvKnown = true): CoverageReport {
  return {
    p10_p90: band(
      c.n,
      c.k80,
      NOMINAL_80,
      c.weeks.map((w) => ({ n: w.n, k: w.k80 })),
    ),
    one_sd: band(
      c.n,
      c.k1sd,
      cvKnown ? c.nominal_1sd : null,
      c.weeks.map((w) => ({ n: w.n, k: w.k1sd })),
    ),
  };
}

/** One position's line of the report. */
export interface DispersionReportPosition {
  readonly position: CvPosition;
  readonly n: number;
  readonly n_active: number;
  readonly current: number | null;
  readonly crps_argmin: number | null;
  readonly norm_argmin: number | null;
  readonly moment_cv: number | null;
  /** The moment estimate differs from the CRPS argmin by more than 0.1 (a heavy tail). */
  readonly heavy_tail: boolean;
  /** The fit's outcome (the set's `position_cv.<POS>` evaluation), or null when not evaluated. */
  readonly outcome: ProposalOutcome | null;
  /** The proposal the set carries for this position, or null. */
  readonly proposed: number | null;
  /** The fit proposed a step but the set carries another parameter's proposal, so it was held back. */
  readonly held_back: boolean;
  readonly coverage: { readonly all: CoverageReport; readonly active: CoverageReport };
}

/** The `eff tune` dispersion section (numbers, position keys and fixed words only). */
export interface DispersionReport {
  readonly positions: readonly DispersionReportPosition[];
  readonly pooled: { readonly all: CoverageReport; readonly active: CoverageReport };
  readonly excluded: Readonly<Record<DispersionExclusion, number>>;
  readonly normal_1sd_reference: number;
}

/** The report of a set's dispersion block, or null when the set carries none. */
export function dispersionReport(set: ParameterProposalSet): DispersionReport | null {
  const d = set.dispersion;
  if (d === undefined) return null;
  const positions = CV_POSITIONS.map((pos): DispersionReportPosition => {
    const p = d.positions[pos];
    const name = `position_cv.${pos}`;
    const ev = set.evaluated.find((e) => e.parameter === name);
    const prop = set.proposals.find((x) => x.parameter === name);
    const argmin = crpsArgmin(p);
    return {
      position: pos,
      n: p.n,
      n_active: p.n_active,
      current: p.current,
      crps_argmin: argmin,
      norm_argmin: p.norm_argmin,
      moment_cv: p.moment_cv,
      heavy_tail: argmin !== null && p.moment_cv !== null && Math.abs(p.moment_cv - argmin) > 0.1,
      outcome: ev?.outcome ?? null,
      proposed: prop?.proposed ?? null,
      held_back: ev?.outcome === "proposed" && prop === undefined,
      coverage: {
        all: coverageReport(p.coverage.all, p.current !== null),
        active: coverageReport(p.coverage.active, p.current !== null),
      },
    };
  });
  return {
    positions,
    // pooled: a model-implied 1-sd nominal only when every position contributing rows had its CV
    pooled: {
      all: coverageReport(
        d.pooled.all,
        CV_POSITIONS.every(
          (pos) => d.positions[pos].coverage.all.n === 0 || d.positions[pos].current !== null,
        ),
      ),
      active: coverageReport(
        d.pooled.active,
        CV_POSITIONS.every(
          (pos) => d.positions[pos].coverage.active.n === 0 || d.positions[pos].current !== null,
        ),
      ),
    },
    excluded: d.excluded,
    normal_1sd_reference: NORMAL_1SD,
  };
}

const f2 = (x: number | null): string => (x === null ? "-" : x.toFixed(2));
const f3 = (x: number | null): string => (x === null ? "-" : x.toFixed(3));
const ci = (i: Interval | null): string => (i === null ? "-" : `${f2(i.lo)}-${f2(i.hi)}`);

function bandLine(label: string, b: BandReport, extra: string): string {
  const v = b.verdict === null ? "" : `  ${b.verdict.replace("_", " ")}`;
  return `      ${label}: ${f2(b.observed)} of ${String(b.n)} (nominal ${f2(b.nominal)}${extra}; Wilson ${ci(b.wilson)}, week-clustered ${ci(b.clustered)})${v}`;
}

/** The human lines of the report (numbers, position keys and fixed words only). */
export function renderDispersion(r: DispersionReport): string[] {
  const lines: string[] = [
    "dispersion (position CV fit and band coverage; position_cv is proposed only in a set with no other proposal):",
  ];
  const ref = `; normal reference ${f3(r.normal_1sd_reference)}`;
  for (const p of r.positions) {
    const step =
      p.proposed !== null
        ? `proposed ${f3(p.current)} -> ${f3(p.proposed)}`
        : p.held_back
          ? "held back (the set proposes another parameter)"
          : p.outcome === null
            ? "not evaluated"
            : `not proposed (${p.outcome.replace(/_/g, " ")})`;
    lines.push(
      `  ${p.position}: n ${String(p.n)} (active ${String(p.n_active)}), cv in effect ${f3(p.current)}, CRPS argmin ${f3(p.crps_argmin)}, normalised ${f3(p.norm_argmin)}, moment ${f3(p.moment_cv)}${p.heavy_tail ? " (heavy tail)" : ""}; ${step}`,
    );
    lines.push(bandLine("p10-p90 all", p.coverage.all.p10_p90, ""));
    lines.push(bandLine("1-sd all", p.coverage.all.one_sd, ref));
    lines.push(bandLine("1-sd active", p.coverage.active.one_sd, ref));
  }
  lines.push("  pooled:");
  lines.push(bandLine("p10-p90 all", r.pooled.all.p10_p90, ""));
  lines.push(bandLine("1-sd all", r.pooled.all.one_sd, ref));
  const ex = DISPERSION_EXCLUSIONS.filter((k) => r.excluded[k] > 0).map(
    (k) => `${k.replace(/_/g, " ")} ${String(r.excluded[k])}`,
  );
  lines.push(`  excluded: ${ex.length === 0 ? "none" : ex.join(", ")}`);
  lines.push(
    "  note: a tuned position_cv.QB replaces the format-aware QB CV formula and its 0.3-0.5 clamp (bounds 0.2-1.2 apply)",
  );
  return lines;
}
