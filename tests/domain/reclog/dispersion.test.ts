// dispersion.test.ts — roadmap C17 Stages A and B (src/domain/reclog/dispersion.ts, tune.ts
// fitPositionCv / mergeDispersion; plan 10 §3.3 C9 re-fit; research 05 §1 step 9; §8.4 both halves):
// the closed-form Gamma and mixture CRPS against the sample CRPS, the rows a CV fit reads (every
// exclusion counted, hostile positions never a key), recovery of a simulated CV, scale and order
// invariance, coarse-to-fine against the exhaustive grid, the proposal gates (n, both halves, the
// value in effect, the one-step cap on the 0.005 grid, off-grid shipped values), coverage intervals,
// the stored block's validation and hash (junk drops the block only; the set's hash is unchanged),
// the merge rule (position_cv only in a set with no other proposal), the size cap and the stall bound.
// Synthetic numbers only: no league, team or player identifier.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Pacer } from "../../../src/domain/analytics/cooperative.js";
import { gammaDist, gammaDraw, sigmaOf } from "../../../src/domain/analytics/math.js";
import { seededRng, threadCpuClock, type Rng } from "../../../src/domain/clock.js";
import {
  CV_POSITIONS,
  DISPERSION,
  DISPERSION_EXCLUSIONS,
  NORMAL_1SD,
  clusteredInterval,
  compareRows,
  coverageReport,
  crpsArgmin,
  dispersionEvidence,
  dispersionReport,
  dispersionSha,
  gammaCrps,
  gridValue,
  halfCut,
  mixtureBandProbability,
  mixtureCrps,
  renderDispersion,
  toDispersionRows,
  validateDispersion,
  wilson,
  type CurrentCv,
  type DispersionRows,
} from "../../../src/domain/reclog/dispersion.js";
import { crpsFromSamples } from "../../../src/domain/reclog/metrics.js";
import type { PlayerForecast } from "../../../src/domain/reclog/retrospective.js";
import {
  fitPositionCv,
  halves,
  mergeDispersion,
  planApply,
  emptyTunedParameters,
  parseTunedParameters,
  proposalHash,
  shrinkStep,
  tunable,
  validateProposalSet,
  withinStep,
} from "../../../src/domain/reclog/tune.js";
import type {
  DispersionBlock,
  DispersionPosition,
  ParameterProposalSet,
} from "../../../src/domain/reclog/types.js";
import { instantPacer } from "../analytics/helpers.js";

const NOW = "2026-12-09T12:00:00.000Z";

/** One forecast: served Gamma(mean, servedCv), v1 by default, active unless said. */
function fc1(over: Partial<PlayerForecast> & { mean?: number; servedCv?: number } = {}) {
  const { mean = 10, servedCv = 0.6, ...rest } = over;
  return {
    week: 3,
    player_id: null,
    position: "RB",
    ours: gammaDist(mean, servedCv, "position_cv"),
    ours_samples: null,
    espn: null,
    outcome: 9,
    p_active: 1,
    active: true,
    model_version: "v1-ensemble",
    ...rest,
  } satisfies PlayerForecast;
}

/** Simulated rows: mA in [3, 25], P(active) p, outcome Gamma(mA, cv*) when active, else 0. */
function simulate(
  rng: Rng,
  n: number,
  cvTrue: number,
  over: {
    position?: string;
    p?: number;
    weeks?: number;
    scale?: number;
    model?: "v1-ensemble" | "v2-opportunity";
  } = {},
): PlayerForecast[] {
  const { position = "RB", p = 1, weeks = 6, scale = 1, model = "v1-ensemble" } = over;
  const a = 1 / (cvTrue * cvTrue);
  const out: PlayerForecast[] = [];
  for (let i = 0; i < n; i++) {
    const mA = (3 + rng.next() * 22) * scale;
    // v2's fallback serves ESPN's mean with no zero mass (p_shape 1): only active rows are simulated
    const pp = model === "v2-opportunity" ? 1 : p;
    const active = rng.next() < pp;
    const y = active ? (gammaDraw(rng, a) * mA) / a : 0;
    const mean = mA * Math.max(pp, 0.5);
    out.push(
      fc1({
        week: 1 + (i % weeks),
        position,
        mean,
        servedCv: cvTrue,
        outcome: y,
        p_active: pp,
        active,
        model_version: model,
      }),
    );
  }
  return out;
}

const evidence = (
  rows: DispersionRows,
  current: CurrentCv = { RB: 0.6 },
): Promise<DispersionBlock> => dispersionEvidence(rows, current, { pacer: instantPacer });

function baseSet(over: Partial<ParameterProposalSet> = {}): ParameterProposalSet {
  const base = {
    schema: 1 as const,
    created_at: NOW,
    season: 2026,
    week: 8,
    window: { first_week: 1, last_week: 8 },
    proposals: [] as ParameterProposalSet["proposals"],
    evaluated: [] as ParameterProposalSet["evaluated"],
    ...over,
  };
  return { ...base, hash: proposalHash(base.season, base.week, base.proposals) };
}

describe("closed-form CRPS", () => {
  it("Gamma and mixture CRPS equal the sample CRPS of 20 000 draws within 1 % (property)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.5, max: 40, noNaN: true }),
        fc.double({ min: 0.2, max: 1.2, noNaN: true }),
        fc.double({ min: -5, max: 80, noNaN: true }),
        fc.double({ min: 0.3, max: 1, noNaN: true }),
        fc.integer({ min: 1, max: 1e6 }),
        (mA, cv, y, p, seed) => {
          const rng = seededRng(seed);
          const a = 1 / (cv * cv);
          const g: number[] = [];
          const m: number[] = [];
          for (let i = 0; i < 20_000; i++) {
            const x = (gammaDraw(rng, a) * mA) / a;
            g.push(x);
            m.push(rng.next() < p ? x : 0);
          }
          // 1 % of the value, or about four Monte Carlo standard errors (σ/√n ≈ mA·cv/141) near 0;
          // the mixture's draws also carry the Bernoulli share's error (√(p(1−p)/n) ≤ 1/283, times a
          // CRPS slope in p of at most ~2·mA): about four of those added (0.03·mA·√(4p(1−p)))
          const tol = (ref: number) => Math.max(0.01 * ref, 0.03 * mA * cv + 1e-6);
          const tolMix = (ref: number) =>
            Math.max(0.01 * ref, 0.03 * mA * (cv + Math.sqrt(4 * p * (1 - p))) + 1e-6);
          const gs = crpsFromSamples(g, y);
          expect(Math.abs(gammaCrps(mA, cv, y) - gs)).toBeLessThan(tol(gs));
          const ms = crpsFromSamples(m, y);
          expect(Math.abs(mixtureCrps(mA, cv, p, y) - ms)).toBeLessThan(tolMix(ms));
        },
      ),
      { numRuns: 12 },
    );
  });

  it("finite and never negative; the mixture at p = 1 is the Gamma (property)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1e-3, max: 500, noNaN: true }),
        fc.double({ min: 0.2, max: 1.2, noNaN: true }),
        fc.double({ min: -100, max: 1000, noNaN: true }),
        fc.double({ min: 1e-3, max: 1, noNaN: true }),
        (mA, cv, y, p) => {
          const g = gammaCrps(mA, cv, y);
          const x = mixtureCrps(mA, cv, p, y);
          expect(Number.isFinite(g) && g >= 0).toBe(true);
          expect(Number.isFinite(x) && x >= 0).toBe(true);
          expect(mixtureCrps(mA, cv, 1, y)).toBeCloseTo(g, 9);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("the band probability counts the point mass only when 0 lies in the band", () => {
    expect(mixtureBandProbability(10, 0.5, 0.7, -1, 0)).toBeCloseTo(0.3, 12);
    expect(mixtureBandProbability(10, 0.5, 0.7, 5, 1)).toBe(0);
    const p = mixtureBandProbability(10, 0.5, 1, 5, 15);
    expect(p).toBeGreaterThan(0.6);
    expect(p).toBeLessThan(0.8);
  });
});

describe("the rows a CV fit reads", () => {
  it("each hostile or unusable forecast is excluded and counted by its first reason", () => {
    const bad = [
      fc1({ week: 0 }),
      fc1({ week: 19 }),
      fc1({ ours: { ...gammaDist(10, 0.6, "player_sim") } }),
      fc1({ position: "D/ST" }),
      fc1({ position: "__proto__" }),
      fc1({ position: "constructor" }),
      fc1({ outcome: Number.NaN }),
      fc1({ outcome: Number.POSITIVE_INFINITY }),
      fc1({ mean: -3 }),
      fc1({ ours: { ...gammaDist(10, 0.6, "position_cv"), mean: Number.NaN } }),
      fc1({ ours: { ...gammaDist(0, 0.6, "position_cv"), p_zero: 1 }, outcome: 4 }),
      fc1({ ours: { ...gammaDist(10, 0.6, "position_cv"), p10: 10, p90: 10 } }),
      fc1({ model_version: "v0" }),
      fc1({ model_version: null }),
      fc1({ p_active: null, ours: { ...gammaDist(10, 0.6, "position_cv"), p_zero: 1.5 } }),
      fc1({ active: null }),
      { ...fc1(), active: undefined } as unknown as PlayerForecast,
      fc1({ active: false, outcome: 3 }),
    ];
    const { rows, excluded } = toDispersionRows(bad);
    expect(rows).toEqual([]);
    expect(excluded).toEqual({
      week: 2,
      basis: 1,
      position: 3,
      model_version: 2,
      mean: 2,
      p_shape: 1,
      outcome: 2,
      point_mass: 1,
      active_unknown: 2,
      inactive_scored: 1,
      certain_zero_scored: 1,
    });
    expect(Object.keys(excluded)).toEqual([...DISPERSION_EXCLUSIONS]);
    expect(Object.hasOwn(Object.prototype, "QB")).toBe(false);
  });

  it("p_shape: v1 max(P(active), 0.5), else 1 − p_zero; v2's fallback 1; a C12 week its own p", () => {
    const { rows } = toDispersionRows([
      fc1({ p_active: 0.71, mean: 7.1 }),
      fc1({ p_active: 0.2 }),
      fc1({ p_active: null, ours: { ...gammaDist(9, 0.6, "position_cv"), p_zero: 0.25 } }),
      fc1({ model_version: "v2-opportunity", p_active: 0.3 }),
      fc1({ model_version: "v2-opportunity", espn_zero_p: 0.4 }),
      fc1({ position: "TQB" }),
      fc1({ active: false, outcome: 0 }),
    ]);
    expect(rows.map((r) => r.p_shape)).toEqual([0.71, 0.5, 0.75, 1, 0.4, 1, 1]);
    expect(rows[0]?.mA).toBeCloseTo(10, 12);
    expect(rows[5]?.position).toBe("QB");
    expect(rows[6]?.active).toBe(false);
  });
});

describe("TQB rows (tqbAsQb)", () => {
  it("fit as QB by default; counted as `position` when the caller says TQB's CV differs", () => {
    const fs = [fc1({ position: "TQB" }), fc1({ position: "QB" }), fc1({ position: "RB" })];
    const on = toDispersionRows(fs);
    expect(on.rows.map((r) => r.position)).toEqual(["QB", "QB", "RB"]);
    expect(on.excluded.position).toBe(0);
    const off = toDispersionRows(fs, { tqbAsQb: false });
    expect(off.rows.map((r) => r.position)).toEqual(["QB", "RB"]);
    expect(off.excluded.position).toBe(1);
  });
});

describe("the evidence and the fit", () => {
  it("recovers a simulated CV within ±0.03 at n = 3000 — v1 with inactive zeros, and v2 rows", async () => {
    for (const [cv, model, p] of [
      [0.55, "v1-ensemble", 0.85],
      [0.8, "v1-ensemble", 1],
      [0.4, "v2-opportunity", 1],
    ] as const) {
      const rows = toDispersionRows(simulate(seededRng(11), 3000, cv, { p, model }));
      const block = await evidence(rows);
      const got = crpsArgmin(block.positions.RB);
      expect(got, `${String(cv)} ${model}`).not.toBeNull();
      expect(Math.abs((got ?? 0) - cv), `${String(cv)} ${model}`).toBeLessThanOrEqual(0.03);
    }
  }, 120_000);

  it("scaling every mean and outcome leaves the fitted CV unchanged; permuting rows changes nothing", async () => {
    const base = simulate(seededRng(5), 400, 0.6);
    const scaled = base.map((f) => ({
      ...f,
      ours: gammaDist(f.ours.mean * 3, 0.6, "position_cv"),
      outcome: f.outcome * 3,
    }));
    const a = await evidence(toDispersionRows(base));
    const b = await evidence(toDispersionRows(scaled));
    expect(crpsArgmin(b.positions.RB)).toBe(crpsArgmin(a.positions.RB));
    const shuffled = [...base].reverse();
    const c = await evidence(toDispersionRows(shuffled));
    // the rows are put in a canonical order before any sum: the block is the same exactly
    expect(c).toEqual(a);
    expect(dispersionSha(c)).toBe(dispersionSha(a));
    expect(crpsArgmin(c.positions.RB)).toBe(crpsArgmin(a.positions.RB));
  });

  it("any permutation of the rows gives the same block and dispersion_sha256 exactly (property)", async () => {
    // > chunkRows rows over several positions and weeks, so chunk boundaries fall inside a position
    const base = [
      ...simulate(seededRng(11), 600, 0.55),
      ...simulate(seededRng(12), 300, 0.7, { position: "WR", p: 0.8 }),
      ...simulate(seededRng(13), 80, 0.4, { position: "TQB", weeks: 3 }),
    ];
    const current: CurrentCv = { QB: 0.45, RB: 0.6, WR: 0.65 };
    const ref = await dispersionEvidence(toDispersionRows(base), current, { pacer: instantPacer });
    const refSha = dispersionSha(ref);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 2 ** 31 - 1 }), async (seed) => {
        const rng = seededRng(seed);
        // a seeded shuffle: sort by an independent random key per row
        const perm = base
          .map((f) => ({ f, k: rng.next() }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.f);
        const b = await dispersionEvidence(toDispersionRows(perm), current, {
          pacer: instantPacer,
        });
        expect(dispersionSha(b)).toBe(refSha);
        expect(b).toEqual(ref);
      }),
      { numRuns: 8 },
    );
  });

  it("compareRows is a total order on the fields a sum reads (antisymmetric, ties only on equal rows)", () => {
    const rows = toDispersionRows([
      fc1({ week: 2, outcome: 3 }),
      fc1({ week: 1, outcome: 3 }),
      fc1({ week: 1, outcome: 4 }),
      fc1({ week: 1, outcome: 4, position: "WR" }),
      fc1({ week: 1, outcome: 4, mean: 12 }),
      fc1({ week: 1, outcome: 0, active: false }),
      fc1({ week: 1, outcome: 0, active: true }),
      fc1({ week: 1, outcome: 4, servedCv: 0.5 }),
    ]).rows;
    for (const a of rows)
      for (const b of rows) {
        expect(Math.sign(compareRows(a, b)) + Math.sign(compareRows(b, a))).toBe(0);
        if (compareRows(a, b) === 0) expect(a).toEqual(b);
      }
  });

  it("coarse-to-fine matches the exhaustive 0.005 grid (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1e6 }),
        fc.double({ min: 0.25, max: 1.1, noNaN: true }),
        async (seed, cv) => {
          const fcs = simulate(seededRng(seed), 60, cv, { weeks: 3 });
          const rows = toDispersionRows(fcs);
          const block = await evidence(rows, { RB: 0.585 });
          const got = crpsArgmin(block.positions.RB) ?? Number.NaN;
          const loss = (v: number) =>
            rows.rows
              .filter((r) => r.active)
              .reduce((s, r) => s + gammaCrps(r.mA, v, r.outcome), 0);
          let best = 0;
          let bestL = Number.POSITIVE_INFINITY;
          for (let k = 40; k <= 240; k++) {
            const l = loss(gridValue(k));
            if (l < bestL) {
              bestL = l;
              best = gridValue(k);
            }
          }
          const close = Math.abs(got - best) <= 0.005 + 1e-9;
          const asGood = loss(got) <= bestL * (1 + 1e-5);
          expect(close || asGood).toBe(true);
        },
      ),
      { numRuns: 15 },
    );
  }, 120_000);

  it("the stored grid always covers the value in effect ± one step on the 0.005 grid", async () => {
    const block = await evidence(toDispersionRows(simulate(seededRng(3), 200, 0.9)), { RB: 0.391 });
    const g = block.positions.RB.grid;
    for (let v = 0.345; v <= 0.44; v += 0.005)
      expect(
        g.some((x) => Math.abs(x - v) < 1e-9),
        v.toFixed(3),
      ).toBe(true);
    expect(block.positions.RB.current_a).not.toBeNull();
  });

  it("the half cut is tune.ts `halves`' rule", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 18 }), { maxLength: 40 }), (ws) => {
        const items = ws.map((week) => ({ week, x: 0 }));
        const h = halves(items);
        const cut = halfCut(ws);
        if (h === null) expect(cut === null || new Set(ws).size < 2).toBe(true);
        else expect(h[0].every((i) => cut !== null && i.week <= cut)).toBe(true);
      }),
    );
  });
});

describe("fitPositionCv: the gates of propose()", () => {
  const RB = tunable("position_cv.RB");
  it("is registered: linear, [0.2, 1.2], step 0.05, resolution 0.005, 150 rows, prior 200", () => {
    expect(RB).toMatchObject({
      fit: "position_cv",
      key: "RB",
      min: 0.2,
      max: 1.2,
      max_step: 0.05,
      resolution: 0.005,
      min_evidence: 150,
      prior_n: 200,
      min_move: 0.02,
    });
    for (const p of CV_POSITIONS) expect(tunable(`position_cv.${p}`)).toBeDefined();
    expect(tunable("position_cv.D/ST")).toBeUndefined();
    expect(tunable("position_cv.__proto__")).toBeUndefined();
  });

  it("a wide truth with enough rows proposes one capped step up, on the grid, within bounds", async () => {
    const block = await evidence(toDispersionRows(simulate(seededRng(9), 1200, 0.95)), { RB: 0.6 });
    const r = fitPositionCv(block.positions.RB, "RB");
    expect(r.evaluation.outcome).toBe("proposed");
    expect(r.proposal?.proposed).toBe(0.65);
    expect(r.proposal?.loss_proposed).toBeLessThan(r.proposal?.loss_current ?? 0);
  });

  it("proposals are within bounds, within one step and on the 0.005 grid (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1e6 }),
        fc.double({ min: 0.25, max: 1.15, noNaN: true }),
        fc.double({ min: 0.2, max: 1.2, noNaN: true }),
        async (seed, truth, current) => {
          const block = await evidence(toDispersionRows(simulate(seededRng(seed), 300, truth)), {
            RB: current,
          });
          const r = fitPositionCv(block.positions.RB, "RB");
          if (r.proposal === null) return;
          const v = r.proposal.proposed;
          expect(v).toBeGreaterThanOrEqual(0.2);
          expect(v).toBeLessThanOrEqual(1.2);
          expect(RB !== undefined && withinStep(RB, current, v)).toBe(true);
          expect(Math.abs(v * 200 - Math.round(v * 200))).toBeLessThan(1e-6);
        },
      ),
      { numRuns: 20 },
    );
  }, 120_000);

  it("off-grid shipped values (the QB formula) never round past one step", () => {
    const qb = tunable("position_cv.QB");
    if (qb === undefined) throw new Error("no registry entry");
    for (const c of [0.391, 0.393, 0.401, 0.411, 0.3, 0.5])
      for (const f of [0.2, 0.9, 1.2]) {
        const v = shrinkStep(qb, c, f, 100_000);
        expect(withinStep(qb, c, v), `${String(c)} ${String(f)}`).toBe(true);
      }
  });

  /** A synthetic position: n active rows over `weeks`, sums making `best` the argmin. */
  function synthetic(
    n: number,
    weeks: readonly number[],
    current: number | null,
    lossA: (v: number) => number,
    lossB: (v: number) => number = lossA,
  ): DispersionPosition {
    const grid: number[] = [];
    for (let k = 40; k <= 240; k++) grid.push(gridValue(k));
    const per = Math.floor(n / weeks.length);
    const wk = weeks.map((week, i) => ({
      week,
      n_active: i === weeks.length - 1 ? n - per * (weeks.length - 1) : per,
    }));
    const cut = halfCut(weeks);
    const nA = wk.filter((w) => cut === null || w.week <= cut).reduce((s, w) => s + w.n_active, 0);
    const nB = n - nA;
    const empty = { n: 0, k80: 0, k1sd: 0, nominal_1sd: 0, weeks: [] };
    return {
      n,
      n_active: n,
      current,
      weeks: wk,
      grid,
      crps_a: grid.map((v) => lossA(v) * nA),
      crps_b: grid.map((v) => (nB === 0 ? 0 : lossB(v) * nB)),
      current_a: current === null ? null : lossA(current) * nA,
      current_b: current === null ? null : nB === 0 ? 0 : lossB(current) * nB,
      norm_argmin: null,
      moment_cv: null,
      coverage: {
        all: {
          ...empty,
          n,
          weeks: wk.map((w) => ({ week: w.week, n: w.n_active, k80: 0, k1sd: 0 })),
        },
        active: {
          ...empty,
          n,
          weeks: wk.map((w) => ({ week: w.week, n: w.n_active, k80: 0, k1sd: 0 })),
        },
      },
    };
  }
  const bowl = (best: number) => (v: number) => 5 + (v - best) ** 2 * 10;

  it("n = 149 → n_too_small; 150 → proposed", () => {
    expect(
      fitPositionCv(synthetic(149, [1, 2, 3, 4], 0.6, bowl(0.9)), "RB").evaluation.outcome,
    ).toBe("n_too_small");
    expect(
      fitPositionCv(synthetic(150, [1, 2, 3, 4], 0.6, bowl(0.9)), "RB").evaluation.outcome,
    ).toBe("proposed");
  });

  it("a gain in one half only → not_held; one week → the overall check only", () => {
    const flat = () => 5;
    expect(
      fitPositionCv(synthetic(600, [1, 2, 3, 4], 0.6, bowl(0.9), flat), "RB").evaluation.outcome,
    ).toBe("not_held");
    const one = fitPositionCv(synthetic(600, [5], 0.6, bowl(0.9)), "RB");
    expect(one.evaluation.outcome).toBe("proposed");
    expect(one.proposal?.proposed).toBe(0.65);
  });

  it("the value in effect unknown or out of bounds → current_unknown", () => {
    expect(fitPositionCv(synthetic(600, [1, 2], null, bowl(0.9)), "RB").evaluation.outcome).toBe(
      "current_unknown",
    );
    const out = { ...synthetic(600, [1, 2], 0.6, bowl(0.9)), current: 1.5 };
    expect(fitPositionCv(out, "RB").evaluation.outcome).toBe("current_unknown");
  });

  it("a proposed value the stored grid lacks is never proposed (not_held)", () => {
    const s = synthetic(600, [1, 2, 3, 4], 0.6, bowl(0.9));
    const keep = s.grid.map((g) => Math.abs(g - 0.65) > 1e-9);
    const holed = {
      ...s,
      grid: s.grid.filter((_, i) => keep[i]),
      crps_a: s.crps_a.filter((_, i) => keep[i]),
      crps_b: s.crps_b.filter((_, i) => keep[i]),
    };
    expect(fitPositionCv(holed, "RB").evaluation.outcome).toBe("not_held");
  });

  it("planApply refuses a position_cv step too large and a stale value in effect", () => {
    const set = baseSet();
    const prop = (current: number, proposed: number) => ({
      ...set,
      proposals: [
        {
          parameter: "position_cv.RB",
          current,
          proposed,
          evidence_n: 300,
          fit: "position_cv" as const,
          loss_current: 5,
          loss_proposed: 4,
        },
      ],
    });
    expect(planApply(emptyTunedParameters(), prop(0.585, 0.7), NOW).refused).toEqual([
      { parameter: "position_cv.RB", reason: "step_too_large" },
    ]);
    const doc = { ...emptyTunedParameters(), values: { "position_cv.RB": 0.62 } };
    expect(planApply(doc, prop(0.585, 0.6), NOW).refused).toEqual([
      { parameter: "position_cv.RB", reason: "stale_current" },
    ]);
    const ok = planApply(emptyTunedParameters(), prop(0.585, 0.635), NOW);
    expect(ok.changes).toEqual([
      {
        parameter: "position_cv.RB",
        before: null,
        after: 0.635,
        effective_before: 0.585,
        evidence_n: 300,
      },
    ]);
    expect(parseTunedParameters(JSON.stringify(ok.next)).values).toEqual({
      "position_cv.RB": 0.635,
    });
  });

  it("the tuned document refuses an out-of-bounds or non-number position_cv", () => {
    for (const v of [5, -1, "0.4", null, 1.2001])
      expect(() =>
        parseTunedParameters(
          JSON.stringify({
            schema: 1,
            updated_at: null,
            values: { "position_cv.QB": v },
            history: [],
          }),
        ),
      ).toThrow();
  });
});

describe("coverage and its intervals", () => {
  it("Wilson and the clustered interval lie in [0, 1] and hold p̂ (property)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc
            .integer({ min: 0, max: 60 })
            .chain((n) => fc.record({ n: fc.constant(n), k: fc.integer({ min: 0, max: n }) })),
          { minLength: 1, maxLength: 18 },
        ),
        (weeks) => {
          const n = weeks.reduce((s, w) => s + w.n, 0);
          const k = weeks.reduce((s, w) => s + w.k, 0);
          const w = wilson(k, n);
          if (n === 0) expect(w).toBeNull();
          else {
            const p = k / n;
            expect(w !== null && w.lo >= 0 && w.hi <= 1 && w.lo <= p && p <= w.hi).toBe(true);
          }
          const c = clusteredInterval(weeks);
          if (c !== null) {
            const p = k / n;
            expect(c.lo >= 0 && c.hi <= 1 && c.lo <= p + 1e-12 && p <= c.hi + 1e-12).toBe(true);
            expect(c.design_effect).toBeGreaterThanOrEqual(1);
            expect(c.n_eff).toBeLessThanOrEqual(n + 1e-9);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("week-to-week swings widen the clustered interval past Wilson's", () => {
    const weeks = [
      { n: 50, k: 45 },
      { n: 50, k: 20 },
      { n: 50, k: 44 },
      { n: 50, k: 22 },
    ];
    const w = wilson(131, 200);
    const c = clusteredInterval(weeks);
    expect(c).not.toBeNull();
    expect((c?.hi ?? 0) - (c?.lo ?? 0)).toBeGreaterThan((w?.hi ?? 0) - (w?.lo ?? 0));
    expect(clusteredInterval([{ n: 40, k: 20 }])).toBeNull();
  });

  it("well-calibrated served bands give no verdict; a too-narrow served band says so", async () => {
    const good = await evidence(toDispersionRows(simulate(seededRng(21), 2000, 0.6)), { RB: 0.6 });
    const g = coverageReport(good.positions.RB.coverage.active);
    expect(g.p10_p90.verdict).toBeNull();
    expect(g.one_sd.verdict).toBeNull();
    expect(g.one_sd.nominal).toBeGreaterThan(0.5);
    const narrow = simulate(seededRng(22), 2000, 0.9).map((f) => ({
      ...f,
      ours: gammaDist(f.ours.mean, 0.3, "position_cv"),
    }));
    const n = await evidence(toDispersionRows(narrow), { RB: 0.3 });
    expect(coverageReport(n.positions.RB.coverage.all).p10_p90.verdict).toBe("too_narrow");
  }, 60_000);
});

describe("the stored block: validation, hash and the merge", () => {
  it("validateProposalSet carries a valid block through a JSON round trip unchanged (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1e6 }), async (seed) => {
        const rng = seededRng(seed);
        const fcs = [
          ...simulate(rng, 80, 0.6, { position: "WR" }),
          ...simulate(rng, 40, 0.4, { position: "QB" }),
        ];
        const block = await evidence(toDispersionRows(fcs), { WR: 0.625, QB: 0.391 });
        const set = mergeDispersion(baseSet(), block);
        const back = validateProposalSet(JSON.parse(JSON.stringify(set)));
        expect(back).toEqual(set);
        expect(back?.dispersion_sha256).toBe(dispersionSha(block));
      }),
      { numRuns: 8 },
    );
  });

  it("junk in the block never throws and drops the block only (property)", async () => {
    const block = await evidence(toDispersionRows(simulate(seededRng(2), 60, 0.6)));
    const set = mergeDispersion(baseSet(), block);
    const json = JSON.parse(JSON.stringify(set)) as Record<string, unknown>;
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.constant({ ...block, positions: { ...block.positions, RB: { __proto__: null } } }),
          fc.constant({ ...block, version: 2 }),
          fc.constant({ ...block, excluded: { ...block.excluded, week: -1 } }),
          fc.constant({
            ...block,
            positions: {
              ...block.positions,
              RB: { ...block.positions.RB, grid: block.positions.RB.grid.map(() => Number.NaN) },
            },
          }),
          fc.constant({
            ...block,
            positions: {
              ...block.positions,
              RB: { ...block.positions.RB, crps_a: block.positions.RB.crps_a.slice(1) },
            },
          }),
          fc.constant({
            ...block,
            positions: { ...block.positions, RB: { ...block.positions.RB, n_active: 10_000 } },
          }),
        ),
        (junk) => {
          const v = validateProposalSet({ ...json, dispersion: junk });
          expect(v).not.toBeNull();
          if (v?.dispersion !== undefined) expect(v.dispersion).toEqual(block);
          expect(v?.proposals).toEqual(set.proposals);
          expect(v?.hash).toBe(set.hash);
        },
      ),
      { numRuns: 200 },
    );
    // a block whose own hash does not match is dropped too
    const tampered = validateProposalSet({ ...json, dispersion_sha256: "0".repeat(64) });
    expect(tampered?.dispersion).toBeUndefined();
    expect(tampered?.dispersion_sha256).toBeUndefined();
    const edited = JSON.parse(JSON.stringify(set)) as ParameterProposalSet & {
      dispersion: { excluded: { week: number } };
    };
    edited.dispersion.excluded.week += 1;
    expect(validateProposalSet(edited)?.dispersion).toBeUndefined();
  });

  it("a set stored before C17 (no block) still validates; proposalHash is unchanged", () => {
    const old = baseSet({
      proposals: [
        {
          parameter: "weight_espn",
          current: 1,
          proposed: 0.75,
          evidence_n: 400,
          fit: "weight_espn",
          loss_current: 4,
          loss_proposed: 3.5,
        },
      ],
    });
    const fixed = { ...old, hash: proposalHash(old.season, old.week, old.proposals) };
    expect(validateProposalSet(JSON.parse(JSON.stringify(fixed)))).toEqual(fixed);
    // the formula's own pin (season, week, proposals only): any other field never moves it
    expect(proposalHash(2026, 8, [])).toBe(baseSet().hash);
  });

  it("position_cv proposals join only a set with no other proposal; the hash follows the proposals", async () => {
    const block = await evidence(toDispersionRows(simulate(seededRng(9), 1200, 0.95)), { RB: 0.6 });
    const empty = mergeDispersion(baseSet(), block);
    expect(empty.proposals.map((p) => p.parameter)).toEqual(["position_cv.RB"]);
    expect(empty.hash).toBe(proposalHash(2026, 8, empty.proposals));
    expect(empty.evaluated.map((e) => e.parameter)).toEqual(
      CV_POSITIONS.map((p) => `position_cv.${p}`),
    );
    const other = baseSet({
      proposals: [
        {
          parameter: "matchup_beta.RB",
          current: 0.2,
          proposed: 0.3,
          evidence_n: 300,
          fit: "matchup_beta",
          loss_current: 9,
          loss_proposed: 8,
        },
      ],
    });
    const merged = mergeDispersion(other, block);
    expect(merged.proposals).toEqual(other.proposals);
    expect(merged.hash).toBe(other.hash);
    expect(merged.dispersion).toBeDefined();
    const report = dispersionReport(merged);
    expect(report?.positions.find((p) => p.position === "RB")).toMatchObject({
      outcome: "proposed",
      proposed: null,
      held_back: true,
    });
    expect(renderDispersion(report ?? ({} as never)).join("\n")).toMatch(/held back/);
  });

  it("a block over the size cap is dropped and the set kept as it was", async () => {
    const block = await evidence(toDispersionRows(simulate(seededRng(2), 60, 0.6)));
    const fat = {
      ...block,
      pooled: {
        ...block.pooled,
        all: {
          ...block.pooled.all,
          nominal_1sd: 0.5,
        },
      },
      positions: {
        ...block.positions,
        RB: {
          ...block.positions.RB,
          crps_a: block.positions.RB.crps_a.map(() => 0.123456789012345),
          crps_b: block.positions.RB.crps_b.map(() => 0.123456789012345),
        },
      },
    };
    // pad every position to the full grid at 17 digits until over the cap
    const grid: number[] = [];
    for (let k = 40; k <= 240; k++) grid.push(gridValue(k));
    const padded: DispersionBlock = {
      ...fat,
      positions: Object.fromEntries(
        CV_POSITIONS.map((p) => [
          p,
          {
            ...fat.positions[p],
            grid,
            crps_a: grid.map((g) => 1.2345678901234567e21 * (1 + g)),
            crps_b: grid.map((g) => 2.3456789012345678e21 * (1 + g)),
          },
        ]),
      ) as unknown as DispersionBlock["positions"],
    };
    expect(JSON.stringify(padded).length).toBeGreaterThan(DISPERSION.maxJsonChars);
    expect(validateDispersion(padded)).toBeNull();
    const set = baseSet();
    expect(mergeDispersion(set, padded)).toBe(set);
    // the real worst case (every position at ~2000 rows) stays far under the cap
    const fcs = CV_POSITIONS.flatMap((p, i) =>
      simulate(seededRng(30 + i), 400, 0.6, { position: p, weeks: 8 }),
    );
    const real = await evidence(toDispersionRows(fcs), {
      QB: 0.391,
      RB: 0.585,
      WR: 0.625,
      TE: 0.665,
      K: 0.55,
    });
    expect(JSON.stringify(real).length).toBeLessThan(DISPERSION.maxJsonChars / 2);
  }, 60_000);

  it("the report renders numbers and fixed words; a set without a block reports null", async () => {
    expect(dispersionReport(baseSet())).toBeNull();
    const block = await evidence(toDispersionRows(simulate(seededRng(4), 300, 0.6)));
    const r = dispersionReport(mergeDispersion(baseSet(), block));
    expect(r?.normal_1sd_reference).toBe(NORMAL_1SD);
    const text = renderDispersion(r ?? ({} as never)).join("\n");
    expect(text).toMatch(/^dispersion \(/);
    expect(text).toMatch(/RB: n 300/);
    expect(text).toMatch(/QB: n 0 \(active 0\)/);
    expect(text).toMatch(/0\.3-0\.5 clamp/);
  });
});

describe("the stall bound (plan 03 §1.2)", () => {
  it("2 000 rows: no span of this thread's CPU between yields over 20 ms, many yields, under 1 s in all", async () => {
    // the thread's CPU, not wall time: a loaded machine that preempts the process stretches wall
    // spans without the code holding the loop any longer (the cooperative runner's own measure)
    const cpu = () => threadCpuClock.cpuMs();
    let last = cpu();
    let longest = 0;
    let yields = 0;
    const pacer: Pacer = {
      nowMs: () => performance.now(),
      cpuMs: cpu,
      yieldToLoop: () => {
        longest = Math.max(longest, cpu() - last);
        yields += 1;
        return new Promise((r) => {
          setImmediate(() => {
            last = cpu();
            r();
          });
        });
      },
    };
    const fcs = [
      ...simulate(seededRng(1), 1000, 0.6, { position: "RB" }),
      ...simulate(seededRng(2), 1000, 0.6, { position: "WR" }),
    ];
    const rows = toDispersionRows(fcs);
    last = cpu();
    const start = cpu();
    await dispersionEvidence(rows, { RB: 0.585, WR: 0.625 }, { pacer });
    const total = cpu() - start;
    // the span after the last yield (the final assembly: reduce, moments, pooled coverage) counts too
    longest = Math.max(longest, cpu() - last);
    expect(yields).toBeGreaterThan(5);
    // plan 03 §1.2's per-batch ≤ 20 ms (COOPERATIVE.batchMs 8 ms plus one step)
    expect(longest).toBeLessThan(20);
    // the whole fit's CPU at the design's ~2k rows (E13 runs it before the store write; ~50 ms here):
    // far inside the 8 s analytics budget, and nothing in E13 reads the CPU deadline after it
    expect(total).toBeLessThan(1000);
  }, 60_000);
});

// Review follow-ups (roadmap C17 Stage A): a position with no active rows names no argmin, and an
// unknown CV in effect gives the 1-sd band no nominal and no verdict (design change 12: 0.683 is a
// reference only).
describe("no fit without rows; no 1-sd verdict without the CV in effect", () => {
  it("a position with zero active rows has norm_argmin null (and no CRPS argmin)", async () => {
    const empty = await evidence(toDispersionRows([]), {});
    for (const pos of ["QB", "RB", "WR", "TE", "K"] as const) {
      expect(empty.positions[pos].n_active).toBe(0);
      expect(empty.positions[pos].norm_argmin).toBeNull();
    }
    const withCurrent = await evidence(toDispersionRows([]), { QB: 0.391, RB: 0.585 });
    expect(withCurrent.positions.QB.norm_argmin).toBeNull();
    expect(withCurrent.positions.RB.norm_argmin).toBeNull();
    const r = dispersionReport(mergeDispersion(baseSet(), withCurrent));
    expect(r?.positions.every((p) => p.norm_argmin === null && p.crps_argmin === null)).toBe(true);
    // a stored block with norm_argmin null still validates through the set
    const set = mergeDispersion(baseSet(), empty);
    expect(validateProposalSet(JSON.parse(JSON.stringify(set)))).toEqual(set);
  });

  it("current null: the 1-sd band has no nominal and no verdict, even badly calibrated", async () => {
    const narrow = simulate(seededRng(31), 2000, 0.9).map((f) => ({
      ...f,
      ours: gammaDist(f.ours.mean, 0.3, "position_cv"),
    }));
    const rows = toDispersionRows(narrow);
    const known = await evidence(rows, { RB: 0.3 });
    const unknown = await evidence(rows, {});
    expect(unknown.positions.RB.current).toBeNull();
    const rk = dispersionReport(mergeDispersion(baseSet(), known));
    const ru = dispersionReport(mergeDispersion(baseSet(), unknown));
    const kb = rk?.positions.find((p) => p.position === "RB")?.coverage.all;
    const ub = ru?.positions.find((p) => p.position === "RB")?.coverage.all;
    expect(kb?.one_sd.nominal).not.toBeNull();
    expect(ub?.one_sd.nominal).toBeNull();
    expect(ub?.one_sd.verdict).toBeNull();
    // the p10-p90 band's nominal is the quantile definition: its verdict stands either way
    expect(ub?.p10_p90.verdict).toBe("too_narrow");
    expect(ub?.p10_p90.nominal).toBe(kb?.p10_p90.nominal);
    // pooled: one contributing position without its CV suppresses the pooled 1-sd nominal
    expect(ru?.pooled.all.one_sd.nominal).toBeNull();
    expect(ru?.pooled.all.one_sd.verdict).toBeNull();
    expect(rk?.pooled.all.one_sd.nominal).not.toBeNull();
    // the rendered line shows "-" for the missing nominal
    expect(renderDispersion(ru ?? ({} as never)).join("\n")).toMatch(
      /1-sd all: [0-9.]+ of 2000 \(nominal -;/,
    );
  }, 60_000);

  it("coverageReport(c, false) never carries a 1-sd nominal or verdict (property)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            n: fc.integer({ min: 1, max: 80 }),
            f: fc.double({ min: 0, max: 1, noNaN: true }),
          }),
          {
            minLength: 1,
            maxLength: 10,
          },
        ),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (ws, nominal) => {
          const weeks = ws.map((w, i) => {
            const k = Math.round(w.n * w.f);
            return { week: i + 1, n: w.n, k80: k, k1sd: k };
          });
          const n = weeks.reduce((t, w) => t + w.n, 0);
          const k = weeks.reduce((t, w) => t + w.k1sd, 0);
          const c = { n, k80: k, k1sd: k, nominal_1sd: nominal, weeks };
          const off = coverageReport(c, false);
          expect(off.one_sd.nominal).toBeNull();
          expect(off.one_sd.verdict).toBeNull();
          expect(off.p10_p90).toEqual(coverageReport(c, true).p10_p90);
          expect(coverageReport(c).one_sd.nominal).toBe(nominal);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// Review follow-up (roadmap C17 Stage A): the 1-sd nominal on ACTIVE rows is the active-conditional
// Gamma(mA, cv) band probability (p = 1, the law the CRPS fit scores), never the zero-inflated mixture's;
// on every valid row it stays the mixture's.
describe("the active 1-sd nominal is the conditional Gamma's", () => {
  it("p_shape < 1: active nominal = Gamma band probability; all-rows nominal = the mixture's", async () => {
    // mean 3, served CV 1.2: σ = 3.6 > mean, so the band [mean − σ, mean + σ] holds 0 (the case where
    // the mixture would add 1 − p); and mean 10, served CV 0.3: the band excludes 0 (the p-scaling)
    for (const [mean, servedCv] of [
      [3, 1.2],
      [10, 0.3],
    ] as const) {
      const f = fc1({ mean, servedCv, p_active: 0.8, outcome: mean });
      const rows = toDispersionRows([f]);
      const r = rows.rows[0];
      expect(r?.p_shape).toBe(0.8);
      expect(r?.active).toBe(true);
      const cv = 0.585;
      const block = await evidence(rows, { RB: cv });
      const cov = block.positions.RB.coverage;
      const sd = sigmaOf(f.ours);
      const lo = mean - sd;
      const hi = mean + sd;
      const gamma = mixtureBandProbability(r?.mA ?? 0, cv, 1, lo, hi);
      const mixture = mixtureBandProbability(r?.mA ?? 0, cv, 0.8, lo, hi);
      expect(Math.abs(gamma - mixture)).toBeGreaterThan(0.01);
      expect(cov.active.nominal_1sd).toBeCloseTo(gamma, 5);
      expect(cov.all.nominal_1sd).toBeCloseTo(mixture, 5);
    }
  });
});
