// project.ts — E1 `v2-opportunity` (plan 07 E1: `model_version: "v2-opportunity"`, `basis:
// "player_sim"`, `meta.estimate: true`; plan 10 §3.3; sibling research 05 §1): for each target, the
// expectation (expectation.ts), P(active) (availability.ts), `n` simulated lines (simulate.ts) scored
// by the engine's scoreSamples into the model's own player_sim Dist, then the ensemble — ESPN's mean
// × weight_espn + the own mean × (1 − weight_espn), weight_espn = WEIGHT_ESPN_V2 (1.0: ESPN's mean is
// the point estimate, ADV OBJ-02) — whose distribution is the opportunity simulation re-run at that
// mean (ensemble.ts: the volume carries the difference) and pinned to it; the 25 % flag compares the
// two means. One target week per call (the decision week — E1's player_sim precedent); the rest of a
// horizon is E1's to compose. Three cooperative phases — set-up one target per step, sampling
// sample-major (a deadline-stopped run leaves every player with the same count), scoring a slice of
// one target's samples per step (V2_SIMS.scoreSlice; the engine's sampleScorer, the same answer) —
// each yielding every ≤ 12 ms (plan 01 §1.1; the 50 ms stall bound) under the 8 s CPU
// deadline (`partial` with the completed count, never cached — plan 07 E1, ADV OBJ-07). Samples are
// held as numbers until scored (SAMPLE_WIDTH per sample), so a 60-player call stays small. Pure:
// clock, rng, pacer injected. New here. Roadmap C12 Stage 2 (design C12 changes 3, 4, 11): a target
// carrying v1's ESPN-zero decision (V2Target.espn_zero) is re-estimated with v2's own active points
// and practice-cell P(active), anchored to that mean at weight 1 and labelled weight_espn 0.
// Roadmap C17 Stage B: every positional CV read here (the anchor-failed fallback, the C12 spread)
// takes the request's `cv_overrides` (human-applied `position_cv.<POS>`; absent: the shipped CVs).
import type { Rng } from "../../clock.js";
import type { Dist, ScoringSettings, StatLine } from "../../scoring/types.js";
import { score } from "../../scoring/engine.js";
import { LIMITS, SIMS } from "../constants.js";
import { RunBudget, loopPacer, runCooperative } from "../cooperative.js";
import { AnalyticsError, ensure } from "../errors.js";
import { collectInputs, mergeInputs } from "../inputs.js";
import { gammaDist, round, zeroDist } from "../math.js";
import { espnZeroEstimate, zeroInflatedGammaDist, type EspnZeroApplied } from "../espn-zero.js";
import { positionCv } from "../projection.js";
import type { Assumption, Driver, Projection, ProjectionWeek } from "../types.js";
import { pActiveV2 } from "./availability.js";
import {
  DEFAULT_V2_PARAMS,
  DEFAULT_V2_PRIORS,
  MODEL_VERSION_V2,
  V2_DISAGREEMENT_PCT,
  V2_SIMS,
  WEIGHT_ESPN_V2,
} from "./constants.js";
import { activePoints, anchorExpectation } from "./ensemble.js";
import { expectV2, quickSkipV2, type ExpectationResult } from "./expectation.js";
import { espnRatingOf } from "./matchup.js";
import {
  expectedCounts,
  expectedLine,
  linesOf,
  SAMPLE_WIDTH,
  simDist,
  simScorer,
  simulateInto,
} from "./simulate.js";
import type { TeamVolume } from "./team.js";
import { traceV2, type V2Trace } from "./trace.js";
import { turnoverTail } from "./turnover.js";
import type {
  V2ActiveEstimate,
  V2EspnZeroDetail,
  V2Expectation,
  V2Outcome,
  V2PlayerDetail,
  V2Request,
  V2Target,
} from "./types.js";
import { indexTeamGames } from "./window.js";

const A = (text: string, revisit_trigger: string): Assumption => ({ text, revisit_trigger });
const fin = (x: number | null | undefined): x is number =>
  typeof x === "number" && Number.isFinite(x);

/**
 * Why a target v2 would have modelled was not: the CPU deadline came first (E1 keeps v1 for him —
 * plan 07 E1 [A-7]; Stage C finding analytics-cpu-deadline-per-run).
 */
export const V2_DEADLINE_SKIP = "cpu_deadline";

/** Samples per player-week for a request: n_sims shared down by the call's line budget. */
export function v2SampleCount(requested: number | undefined, simulations: number): number {
  const want = Math.round(requested ?? V2_SIMS.default);
  const capped = Math.min(V2_SIMS.max, Math.max(V2_SIMS.min, want));
  const budget = Math.floor(V2_SIMS.maxTotalLines / Math.max(1, simulations));
  return Math.max(V2_SIMS.min, Math.min(capped, budget));
}

/** The ensemble mean and the weight actually used (0 without an ESPN mean). */
export function ensembleMean(
  espn: number | null,
  own: number,
  weight: number,
): { readonly mean: number; readonly weight: number } {
  if (!fin(espn)) return { mean: own, weight: 0 };
  const w = Math.min(1, Math.max(0, weight));
  return { mean: w * espn + (1 - w) * own, weight: w };
}

/** A Dist's quantiles scaled by a positive factor (exact) with the mean set to `mean`. */
export function pinDist(d: Dist, mean: number): Dist {
  if (!(d.mean > 0) || !(mean > 0)) return d;
  const f = mean / d.mean;
  const s = (x: number): number => round(x * f);
  return {
    mean: round(mean),
    p10: s(d.p10),
    p25: s(d.p25),
    p50: s(d.p50),
    p75: s(d.p75),
    p90: s(d.p90),
    p_zero: d.p_zero,
    basis: d.basis,
  };
}

/** One target's plan (built in the set-up phase). */
interface Plan {
  readonly target: V2Target;
  readonly result: ExpectationResult | null;
  /** The tuning trace (plan 10 C9), when modelled. */
  readonly trace: V2Trace | null;
  readonly skipped: string | null;
  readonly active: V2ActiveEstimate;
  readonly rng: Rng;
  /** The own simulation's counts (SAMPLE_WIDTH per sample). */
  readonly buf: Float64Array;
  /** The ensemble's anchored expectation (null: no ESPN mean, weight 0, ruled out, anchor failed). */
  readonly anchored: V2Expectation | null;
  readonly abuf: Float64Array;
  readonly arng: Rng;
  /** The ensemble's weight and whether anchoring was impossible (gamma fallback). */
  readonly weight: number;
  readonly anchor_failed: boolean;
  readonly assumptions: Assumption[];
  /**
   * Roadmap C12: v1's override applied with v2's own active points (target.espn_zero set, modelled,
   * a positive rate); its mean is the ensemble's target at weight 1, reported weight_espn 0.
   */
  readonly zero: (EspnZeroApplied & { readonly w_sum: number }) | null;
  /**
   * The P(active) the own simulation runs at: the designation's (design C12 change 9 — `inputs.own`
   * keeps its meaning, the own-simulation mean); `active.p` (the C12-discounted p when the override
   * applies) drives the anchored run and is reported. Equal to `active.p` otherwise.
   */
  readonly own_p: number;
}

/**
 * v2-opportunity for one target week. Throws AnalyticsError `no_settings` without S and
 * `invalid_request` on bounds. Targets v2 does not model (K, D/ST, no team, no game history) are not
 * in `data.projections`; their `details[]` row names why (E1 keeps v1 for them).
 */
export async function projectV2(req: V2Request): Promise<V2Outcome> {
  if (req.settings === null)
    throw new AnalyticsError("no_settings", "the league's scoring settings are not available");
  const settings = req.settings;
  ensure(
    req.targets.length >= 1 && req.targets.length <= LIMITS.maxTargets,
    "targets out of range",
    "players",
  );
  ensure(
    Number.isInteger(req.week) && req.week >= 1 && req.week <= LIMITS.maxWeeks,
    "week out of range",
    "week",
  );
  ensure(
    Number.isInteger(req.season) && req.season >= 1990 && req.season <= 2100,
    "season out of range",
    "season",
  );
  const requested = req.n_sims ?? V2_SIMS.default;
  ensure(
    Number.isInteger(requested) && requested >= V2_SIMS.min && requested <= SIMS.max,
    "n_sims out of range",
    "n_sims",
  );
  const weight = req.weight_espn ?? WEIGHT_ESPN_V2;
  ensure(fin(weight) && weight >= 0 && weight <= 1, "weight_espn out of range", "weight_espn");
  const params = req.params ?? DEFAULT_V2_PARAMS;
  const priors = req.priors ?? DEFAULT_V2_PRIORS;
  // roadmap C12: an override target's anchored run is not counted here, so one overridden player
  // never changes another's sample count (with a tuned weight_espn of 0 it costs one extra run)
  const anchoring = weight > 0 && req.targets.some((t) => fin(t.espn_mean));
  const n = v2SampleCount(requested, req.targets.length * (anchoring ? 2 : 1));
  const warnings: string[] = [];
  if (n < requested)
    warnings.push(`n_sims shared down to ${String(n)} over ${String(req.targets.length)} players`);
  const pacer = req.pacer ?? loopPacer(req.clock);
  const teamIndex = indexTeamGames(req.team_games);
  const memo = new Map<string, TeamVolume>();

  // ONE budget runs through the three phases (plan 07 E1 [A-7]: the deadline is per CALL; Stage C
  // finding analytics-cpu-deadline-per-run — set-up and scoring once ran with none): the set-up
  // spends what is left, the sampler a share of the rest, the scoring what remains; a target either
  // phase did not reach is skipped (V2_DEADLINE_SKIP) and E1 serves v1 for him
  const budget = new RunBudget(req.deadline_ms);
  // phase 1 — set-up, one target per step
  const plans: Plan[] = [];
  // a call with no CPU left at all plans nobody (each target keeps a reason of its own, if any)
  const setup = budget.spend(
    await runCooperative(
      budget.left() === 0 ? 0 : req.targets.length,
      (i) => {
        const t = req.targets[i];
        if (t !== undefined) plans.push(planOf(t, i));
      },
      { pacer, deadlineMs: budget.left() },
    ),
  );
  for (let i = setup.completed; i < req.targets.length; i++) {
    const t = req.targets[i];
    if (t !== undefined) plans.push(unreached(t, i));
  }

  /** A target the deadline reached first: nothing simulated (skipped, E1 keeps v1). */
  function unreached(t: V2Target, i: number): Plan {
    const key = `${String(t.player_id ?? t.gsis_id ?? i)}:${String(req.week)}`;
    const unreachedActive = pActiveV2(t.availability);
    return {
      target: t,
      result: null,
      trace: null,
      skipped: quickSkipV2(t) ?? V2_DEADLINE_SKIP,
      active: unreachedActive,
      rng: req.rng.fork(`v2:${key}`),
      buf: new Float64Array(0),
      anchored: null,
      abuf: new Float64Array(0),
      arng: req.rng.fork(`v2_anchor:${key}`),
      weight: 0,
      anchor_failed: false,
      assumptions: [],
      zero: null,
      own_p: unreachedActive.p,
    };
  }

  function planOf(t: V2Target, i: number): Plan {
    const assumptions: Assumption[] = [];
    const team = t.team;
    const out = expectV2(
      { position: t.position, position_id: t.position_id, team, games: t.games },
      {
        season: req.season,
        week: req.week,
        team_index: teamIndex,
        team_games: req.team_games,
        market: team === null ? null : (req.markets?.[team] ?? null),
        weather: team === null ? null : (req.weather?.[team] ?? null),
        opponent: team === null ? null : (req.opponents?.[team] ?? null),
        matchup: req.matchup ?? null,
        priors,
        params,
        volume_memo: memo,
      },
    );
    const designated = pActiveV2(t.availability);
    const result = typeof out === "string" ? null : out;
    // roadmap C12: v1 decided (on ESPN's raw status) that ESPN's 0 is replaced; v2 re-estimates with
    // its own active points and the practice cell's P(active), discounted (espn-zero.ts)
    const ez = t.espn_zero ?? null;
    const zeroEst =
      ez === null || result === null || designated.p === 0
        ? null
        : espnZeroEstimate({
            position: t.position,
            p_designation: designated.p,
            r_trail: activePoints(result.expectation, settings),
            w_sum: ez.w_sum,
            r_espn: ez.r_espn,
            cv: positionCv(t.position, t.position_id, settings, req.cv_overrides),
            kickoff_ms: ez.kickoff_ms,
            now_ms: ez.now_ms ?? req.clock.nowMs(),
          });
    const zero = zeroEst?.applied === true && ez !== null ? { ...zeroEst, w_sum: ez.w_sum } : null;
    const active: V2ActiveEstimate = zero === null ? designated : { ...designated, p: zero.p };
    if (result?.market_missing === true)
      assumptions.push(
        A(
          "no market line for the game: team volume and touchdown rates use the trailing environment",
          "the game's spread and total are published",
        ),
      );
    if (result !== null && result.expectation.role_games < 3)
      assumptions.push(
        A(
          `the role is ${String(result.expectation.role_games)} game(s) old: the role draw is widened`,
          "the role holds another game",
        ),
      );
    // v2 found no positive rate of its own: ESPN's 0 stands, said (v1's override text is dropped)
    if (zeroEst !== null && !zeroEst.applied) assumptions.push(zeroEst.assumption);
    if (active.p === 0)
      assumptions.push(
        A("the designation rules him out: the estimate is 0", "his status changes before kickoff"),
      );
    // the ensemble's anchor (ensemble.ts): the volume carries the difference to ESPN's mean
    const espn = fin(t.espn_mean) ? t.espn_mean : null;
    let anchored: V2Expectation | null = null;
    let anchorFailed = false;
    let w = 0;
    // the weight on ESPN's mean is reported whenever ESPN has one (E1's label, as v1 reports it —
    // a ruled-out player included); the anchored simulation runs only for a player who may play
    if (zero !== null && result !== null) {
      // the override's mean is the target, anchored at weight 1 (the label reports weight_espn 0)
      const a = anchorExpectation(
        result.expectation,
        active.p,
        zero.mean,
        settings,
        params.sim.anchor_role_scale,
      );
      if (a.expectation === null) anchorFailed = true;
      else anchored = a.expectation;
    } else if (result !== null && espn !== null) {
      w = weight;
      if (w > 0 && active.p > 0) {
        const ownDet = activePoints(result.expectation, settings) * active.p;
        const a = anchorExpectation(
          result.expectation,
          active.p,
          ensembleMean(espn, ownDet, w).mean,
          settings,
          params.sim.anchor_role_scale,
        );
        // the anchored expectation is always its own simulation (marked `anchored`: the own
        // simulation's per-position dispersion does not apply to an external mean)
        if (a.expectation === null) anchorFailed = espn > 0;
        else anchored = a.expectation;
      }
    }
    const key = `${String(t.player_id ?? t.gsis_id ?? i)}:${String(req.week)}`;
    return {
      target: t,
      result,
      trace:
        result === null ? null : traceV2(result, t.games, req.season, req.week, teamIndex, params),
      skipped: typeof out === "string" ? out : null,
      active,
      rng: req.rng.fork(`v2:${key}`),
      buf: new Float64Array(result === null ? 0 : n * SAMPLE_WIDTH),
      anchored,
      abuf: new Float64Array(anchored === null ? 0 : n * SAMPLE_WIDTH),
      arng: req.rng.fork(`v2_anchor:${key}`),
      weight: w,
      anchor_failed: anchorFailed,
      assumptions,
      zero,
      own_p: designated.p,
    };
  }

  // phase 2 — sampling, sample-major across the modelled targets
  const live = plans.filter((p) => p.result !== null);
  const run = budget.spend(
    await runCooperative(
      live.length === 0 ? 0 : n,
      (s) => {
        for (const p of live) {
          if (p.result === null) continue;
          simulateInto(p.result.expectation, p.own_p, params, p.rng, p.buf, s * SAMPLE_WIDTH);
          if (p.anchored !== null)
            simulateInto(p.anchored, p.active.p, params, p.arng, p.abuf, s * SAMPLE_WIDTH);
        }
      },
      { pacer, deadlineMs: budget.sampling() },
    ),
  );
  const k = live.length === 0 ? n : run.completed;
  if (run.partial)
    warnings.push(`partial: ${String(k)} of ${String(n)} samples before the CPU deadline`);

  // phase 3 — scoring and assembly, V2_SIMS.scoreSlice samples per step: a target's own simulation
  // is scored a slice at a time, then its anchored one (only when the assembly serves it), then the
  // target is assembled. One sample set scored in one step held the loop 30–48 ms of CPU under
  // parallel calls, 82 ms on a loaded machine (Stage C: stall-parallel's own-CPU evidence), past plan
  // 03 §1.2's ≤ 20 ms batch; a slice is a few ms, and the answer is the same (simScorer)
  const projections: Projection[] = [];
  const details: V2PlayerDetail[] = [];
  const slice = V2_SIMS.scoreSlice;
  const steps = scoringSteps(plans, k, Math.ceil(k / slice));
  const owns: (Dist | null)[] = plans.map(() => null);
  const anchors: (Dist | null)[] = plans.map(() => null);
  const scorers: (ReturnType<typeof simScorer> | null)[] = plans.map(() => null);
  const scoring = budget.spend(
    await runCooperative(
      budget.left() === 0 ? 0 : steps.length,
      (j) => {
        const st = steps[j];
        const p = st === undefined ? undefined : plans[st.i];
        if (st === undefined || p === undefined) return;
        const i = st.i;
        if (st.kind === "assemble") {
          const built = assemble(p, settings, k, req, owns[i] ?? null, anchors[i] ?? null);
          if (built.projection !== null) projections.push(built.projection);
          details.push(built.detail);
          return;
        }
        const position = p.result?.expectation.position_id ?? 0;
        if (st.slice === 0) {
          const own = owns[i] ?? null;
          // the anchored set is scored only when the assembly will serve it (its own condition)
          scorers[i] =
            st.kind === "own"
              ? simScorer(p.buf, position, settings)
              : own !== null && servesAnchored(p, k, own)
                ? simScorer(p.abuf, position, settings)
                : null;
        }
        const scorer = scorers[i] ?? null;
        if (scorer === null) return;
        scorer.addSlice(st.slice * slice, Math.min(k, (st.slice + 1) * slice));
        if (st.last) {
          if (st.kind === "own") owns[i] = scorer.dist();
          else anchors[i] = scorer.dist();
          scorers[i] = null;
        }
      },
      { pacer, deadlineMs: budget.left() },
    ),
  );
  // the targets the scoring did not reach (their assembly did not run): skipped (E1 keeps v1); a
  // skip of their own stays theirs
  const reached = steps.slice(0, scoring.completed).filter((s) => s.kind === "assemble").length;
  for (let i = reached; i < plans.length; i++) {
    const p = plans[i];
    if (p === undefined) continue;
    const q = p.result === null ? p : { ...p, result: null, skipped: V2_DEADLINE_SKIP };
    details.push(assemble(q, settings, k, req, null).detail);
  }
  const late = details.filter((d) => d.skipped === V2_DEADLINE_SKIP).length;
  const skipped = details.filter((d) => d.skipped !== null).length - late;
  if (skipped > 0) warnings.push(`${String(skipped)} players not modelled by v2`);
  if (late > 0)
    warnings.push(
      `partial: ${String(projections.length)} of ${String(projections.length + late)} players modelled by v2 before the CPU deadline (v1-ensemble serves the rest)`,
    );
  const inputs = mergeInputs(collectInputs(req.stamps ?? [], req.clock), req.inputs ?? []);
  return {
    data: { model_version: MODEL_VERSION_V2, projections, completed_samples: k, inputs },
    details,
    // a target the deadline reached first lost v2's answer (set-up or scoring); a run stopped with
    // nothing left that needed it lost nothing
    partial: run.partial || late > 0,
    warnings: [...new Set(warnings)],
  };
}

/** Points of a canonical line under S (0 when the engine refuses it — never thrown here). */
function pointsOf(line: StatLine, settings: ScoringSettings): number {
  try {
    return score(line, settings).points_exact;
  } catch {
    return 0;
  }
}

/** The drivers of one expectation (signed points, sib §0's ranked contributions). */
function driversOf(
  e: V2Expectation,
  pActive: number,
  settings: ScoringSettings,
  espn: number | null,
  own: number,
  turnoverE: number,
): Driver[] {
  const base = pointsOf(expectedLine(e), settings);
  const tdFree = pointsOf(
    expectedLine({ ...e, td_per_att: 0, td_per_target: 0, td_per_carry: 0 }),
    settings,
  );
  const mm = e.market_mult;
  const noMarket = pointsOf(
    expectedLine({
      ...e,
      td_per_att: e.td_per_att / mm,
      td_per_target: e.td_per_target / mm,
      td_per_carry: e.td_per_carry / mm,
    }),
    settings,
  );
  const m = e.matchup_mult;
  const noMatchup = pointsOf(
    expectedLine({
      ...e,
      yards_per_cmp: e.yards_per_cmp / m,
      yards_per_rec: e.yards_per_rec / m,
      yards_per_carry: e.yards_per_carry / m,
      td_per_att: e.td_per_att / m,
      td_per_target: e.td_per_target / m,
      td_per_carry: e.td_per_carry / m,
    }),
    settings,
  );
  const out: Driver[] = [];
  const add = (name: string, c: number): void => {
    if (Number.isFinite(c) && Math.abs(c) >= 0.005) out.push({ name, contribution: round(c, 2) });
  };
  if (espn !== null) add("espn_projection", espn);
  add("opportunity_and_yardage", tdFree * pActive);
  add("touchdowns_location", (base - tdFree) * pActive);
  add("market_implied_total", (base - noMarket) * pActive);
  add("matchup_regressed", (base - noMatchup) * pActive);
  add("availability", -(1 - pActive) * base);
  add("turnover_tail", turnoverE * pActive);
  if (espn !== null) add("own_minus_espn", own - espn);
  return out.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));
}

/** A modelled target's own player_sim Dist (a point mass at 0 when ruled out or unsampled). */
function ownDist(p: Plan, settings: ScoringSettings, k: number): Dist | null {
  if (p.result === null) return null;
  if (p.active.p === 0 || k === 0) return zeroDist("player_sim");
  return simDist(linesOf(p.buf, 0, k, p.result.expectation.position_id), settings);
}

/** One step of the scoring phase: a slice of a target's own or anchored samples, or its assembly. */
type ScoringStep =
  | {
      readonly kind: "own" | "anchored";
      readonly i: number;
      readonly slice: number;
      readonly last: boolean;
    }
  | { readonly kind: "assemble"; readonly i: number };

/**
 * The scoring phase's steps, target by target: its own samples in `slices` slices when ownDist
 * would score them, its anchored samples in as many when the assembly may serve them (decided at
 * the first slice, from the own mean: servesAnchored), then its assembly.
 */
function scoringSteps(plans: readonly Plan[], k: number, slices: number): ScoringStep[] {
  const steps: ScoringStep[] = [];
  plans.forEach((p, i) => {
    const sampled = p.result !== null && p.active.p !== 0 && k > 0;
    const sets: ("own" | "anchored")[] = !sampled
      ? []
      : !p.anchor_failed && p.anchored !== null
        ? ["own", "anchored"]
        : ["own"];
    for (const kind of sets)
      for (let s = 0; s < slices; s++) steps.push({ kind, i, slice: s, last: s === slices - 1 });
    steps.push({ kind: "assemble", i });
  });
  return steps;
}

/**
 * The mean a target's week is served at and the weight reported: the C12 override's mean at weight 0
 * when it applies, else the ensemble of ESPN's mean and the own mean.
 */
function targetOf(p: Plan, own: number): { readonly mean: number; readonly weight: number } {
  return p.zero === null
    ? ensembleMean(espnOf(p), own, p.weight)
    : { mean: p.zero.mean, weight: 0 };
}

/** The ESPN mean a target's ensemble reads (null when not a finite number). */
function espnOf(p: Plan): number | null {
  return fin(p.target.espn_mean) ? p.target.espn_mean : null;
}

/**
 * Whether the assembly serves the anchored simulation (assemble's own branch: not ruled out, an
 * ensemble mean not ≤ 0, anchoring possible, an anchored expectation and samples).
 */
function servesAnchored(p: Plan, k: number, own: Dist): boolean {
  const ens = targetOf(p, own.mean);
  return p.active.p !== 0 && !(ens.mean <= 0) && !p.anchor_failed && p.anchored !== null && k > 0;
}

/**
 * Builds one target's Projection (null when skipped) and detail; `ownIn` and `anchoredIn` are the
 * own and anchored Dists the scoring phase built (null: scored here).
 */
function assemble(
  p: Plan,
  settings: ScoringSettings,
  k: number,
  req: V2Request,
  ownIn: Dist | null,
  anchoredIn: Dist | null = null,
): { projection: Projection | null; detail: V2PlayerDetail } {
  const t = p.target;
  const espn = espnOf(p);
  if (p.result === null) {
    return {
      projection: null,
      detail: {
        player_id: t.player_id,
        gsis_id: t.gsis_id,
        own: null,
        dist: null,
        weight_espn: 0,
        p_active: p.active.p,
        p_active_basis: p.active.basis,
        expectation: null,
        opportunity: null,
        matchup: null,
        turnover: null,
        skipped: p.skipped,
      },
    };
  }
  const r = p.result;
  const e = r.expectation;
  const ruledOut = p.active.p === 0;
  // scored in the step before (phase 3); recomputed only when a caller passes none
  const own: Dist = ownIn ?? ownDist(p, settings, k) ?? zeroDist("player_sim");
  const ens = targetOf(p, own.mean);
  let served: Dist;
  const assumptions = [...p.assumptions];
  if (ruledOut || ens.mean <= 0) served = zeroDist("player_sim");
  else if (p.zero !== null && (p.anchor_failed || p.anchored === null || k === 0)) {
    // roadmap C12: X = B·Y — zero mass 1 − p (the P(active) reported), the active mean μ_A·h
    // spread by the positional CV; never a gamma with no mass at 0 for a likely-inactive player.
    // Also when the deadline left no sample (k = 0): the own run is at the undiscounted designation
    // p, so pinning it would serve a zero mass that disagrees with the reported P(active)
    served = zeroInflatedGammaDist(
      p.zero.mean / p.zero.p,
      positionCv(t.position, t.position_id, settings, req.cv_overrides),
      p.zero.p,
      "position_cv",
    );
    assumptions.push(
      A(
        "the opportunity simulation could not carry the estimate for ESPN's 0: the positional CV spreads his points if active",
        "his opportunity inputs change",
      ),
    );
  } else if (p.anchor_failed) {
    served = gammaDist(
      ens.mean,
      positionCv(t.position, t.position_id, settings, req.cv_overrides),
      "position_cv",
    );
    assumptions.push(
      A(
        "the opportunity simulation could not carry the ensemble mean: the positional CV spreads it",
        "the opportunity inputs and ESPN's projection agree more closely",
      ),
    );
  } else if (p.anchored !== null && k > 0)
    served = pinDist(
      anchoredIn ?? simDist(linesOf(p.abuf, 0, k, e.position_id), settings),
      ens.mean,
    );
  else served = pinDist(own, ens.mean);
  if (espn === null)
    assumptions.push(
      A(
        "no ESPN projection: the opportunity model's own mean is the estimate",
        "ESPN publishes a projection",
      ),
    );
  const zero = p.zero;
  if (zero !== null) {
    assumptions.push(zero.assumption);
    if (zero.late_assumption !== null) assumptions.push(zero.late_assumption);
  }
  const touches = expectedCounts(e);
  const tail = turnoverTail(
    settings,
    e.position_id,
    { pass_att: e.pass_att, touches: (touches.rec ?? 0) + e.carries + (touches.sacked ?? 0) },
    { int_per_att: e.int_per_att, fumble_per_touch: e.fumble_per_touch },
  );
  const team = t.team;
  const opponent = team === null ? null : (req.opponents?.[team] ?? null);
  const implied = team === null ? null : (req.markets?.[team]?.implied ?? null);
  const pct = espn !== null && espn > 0 ? Math.abs(espn - own.mean) / espn : null;
  const week: ProjectionWeek = {
    week: req.week,
    points: served,
    p_active: p.active.p,
    opponent,
    implied_total: fin(implied) ? implied : null,
    inputs: {
      espn: espn === null ? null : round(espn),
      own: round(own.mean),
      weight_espn: ens.weight,
    },
    disagreement: {
      pct: pct === null ? null : round(pct, 3),
      flagged: pct !== null && pct > V2_DISAGREEMENT_PCT,
    },
  };
  const projection: Projection = {
    player_id: t.player_id,
    gsis_id: t.gsis_id,
    name: t.name,
    position: t.position,
    weeks: [week],
    ros_total: null,
    ...(req.include_stat_line === true ? { stat_line_expectation: expectedCounts(e) } : {}),
    drivers:
      zero === null
        ? driversOf(e, p.active.p, settings, espn, own.mean, tail.expected_points)
        : [
            zero.driver,
            ...driversOf(e, p.active.p, settings, espn, own.mean, tail.expected_points),
          ],
    role_confidence_games: e.role_games,
    assumptions,
  };
  return {
    projection,
    detail: {
      player_id: t.player_id,
      gsis_id: t.gsis_id,
      own,
      dist: served,
      weight_espn: ens.weight,
      p_active: p.active.p,
      p_active_basis: p.active.basis,
      expectation: e,
      opportunity: {
        pass_att: round(e.pass_att, 2),
        targets: round(e.targets, 2),
        carries: round(e.carries, 2),
        rz_share: r.rz_share,
      },
      matchup: {
        opponent,
        mult: round(e.matchup_mult, 4),
        afpa: r.matchup_cell?.afpa ?? null,
        espn_rating: espnRatingOf(req.espn_ratings, opponent, e.position),
      },
      turnover: tail,
      ...(req.include_stat_line === true ? { stat_line_expectation: expectedCounts(e) } : {}),
      ...(p.trace === null ? {} : { trace: p.trace }),
      skipped: null,
      ...(zero === null ? {} : { espn_zero: zeroDetail(zero) }),
    },
  };
}

/** The override's detail row (V2PlayerDetail.espn_zero). */
function zeroDetail(z: EspnZeroApplied & { readonly w_sum: number }): V2EspnZeroDetail {
  return {
    p: z.p,
    mu_active: z.mu_active,
    mean: z.mean,
    r_espn: z.r_espn,
    w_sum: z.w_sum,
    source: z.source,
    decided_by_ms: z.decided_by_ms,
  };
}
