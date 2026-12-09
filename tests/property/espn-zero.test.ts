// espn-zero.test.ts — roadmap C12 Stage 2 properties (design C12 §4 fast-check (a)–(g)) over random
// statuses, positions, ESPN values, kickoffs, rates and seeds (src/domain/analytics/espn-zero.ts and
// its E1 v1 integration, projection.ts): (a) the decision is null whenever a scope condition fails,
// and E1's output then equals mode `espn` byte for byte; (b) 0 ≤ mean ≤ μ_A·h ≤ mu_max·h; (c) the
// mean is non-decreasing in the trailing rate, ESPN's rate (above eps) and the designation's
// P(active); (d) E1's p_zero ≥ 1 − p − the sampling tolerance; (e) deterministic for a fixed seed;
// (f) an ESPN value above eps gives identical output in both modes; (g) no NaN or Infinity for any
// finite input. Synthetic values only.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ESPN_ZERO_Q } from "../../src/domain/analytics/constants.js";
import {
  espnZeroEstimate,
  espnZeroOverride,
  inEspnZeroScope,
  muMaxOf,
  type EspnZeroInput,
  type EspnZeroRates,
} from "../../src/domain/analytics/espn-zero.js";
import {
  projectPlayers,
  type ProjectionRequest,
  type ProjectionTarget,
  type TrailingLine,
} from "../../src/domain/analytics/projection.js";
import { asPositionId, type StatLine } from "../../src/domain/scoring/types.js";
import {
  bare,
  clockAndRng,
  instantPacer,
  POSITION_ID,
  proSchedule,
  referenceSettings,
} from "../domain/analytics/helpers.js";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const H = ESPN_ZERO_Q.active_haircut;
const POS = ["QB", "RB", "WR", "TE", "K"] as const;
const STATUSES = [
  "QUESTIONABLE",
  "DAY_TO_DAY",
  "OUT",
  "DOUBTFUL",
  "INJURY_RESERVE",
  "SUSPENSION",
  "ACTIVE",
  "GAME_TIME_DECISION",
  null,
] as const;

const finite = (min: number, max: number) =>
  fc.double({ min, max, noNaN: true, noDefaultInfinity: true });

const inputArb: fc.Arbitrary<EspnZeroInput> = fc.record({
  status: fc.constantFrom(...STATUSES),
  position: fc.constantFrom(...POS, "D/ST", "TQB"),
  espn: fc.oneof(finite(-0.2, 0.2), finite(-50, 50), fc.constant(null), fc.constant(Number.NaN)),
  playing: fc.boolean(),
  kickoff_ms: fc.oneof(
    fc.integer({ min: NOW - 86_400_000, max: NOW + 7 * 86_400_000 }),
    fc.constant(null),
  ),
  now_ms: fc.constant(NOW),
  p_designation: finite(0, 1),
  r_trail: fc.oneof(finite(-10, 1e6), fc.constant(null)),
  w_sum: finite(0, 5),
  espn_ros_share: fc.oneof(finite(0, 60), fc.constant(null)),
  espn_next: fc.oneof(finite(-1, 40), fc.constant(null)),
  next_missed: fc.boolean(),
  cv: finite(0.1, 1),
});

const ratesArb: fc.Arbitrary<EspnZeroRates> = fc.record({
  position: fc.constantFrom(...POS),
  p_designation: finite(0.01, 0.99),
  r_trail: fc.oneof(finite(0, 60), fc.constant(null)),
  w_sum: finite(0.01, 4.1),
  r_espn: fc.oneof(finite(ESPN_ZERO_Q.eps + 1e-6, 60), fc.constant(null)),
  cv: finite(0.2, 0.8),
  kickoff_ms: fc.integer({ min: NOW + 1, max: NOW + 7 * 86_400_000 }),
  now_ms: fc.constant(NOW),
});

describe("the pure decision", () => {
  it("(a) null exactly when a scope condition fails", () => {
    fc.assert(
      fc.property(inputArb, (i) => {
        const d = espnZeroOverride(i);
        expect(d === null).toBe(!inEspnZeroScope(i));
      }),
    );
  });

  it("(b) + (g): 0 ≤ mean ≤ μ_A·h ≤ mu_max·h, everything finite", () => {
    fc.assert(
      fc.property(inputArb, (i) => {
        const d = espnZeroOverride(i);
        if (!d?.applied) return;
        for (const x of [d.p, d.mu_active, d.mean, d.decided_by_ms, d.driver.contribution])
          expect(Number.isFinite(x)).toBe(true);
        expect(d.mean).toBeGreaterThanOrEqual(0);
        expect(d.mean).toBeLessThanOrEqual(d.mu_active * H + 1e-9);
        expect(d.mu_active).toBeLessThanOrEqual(muMaxOf(i.position) + 1e-9);
        expect(d.p).toBeGreaterThanOrEqual(0);
        expect(d.p).toBeLessThanOrEqual(1);
        expect(d.assumption.text).not.toMatch(/NaN|Infinity|undefined/);
      }),
    );
  });

  it("(c) the mean is non-decreasing in the trailing rate, ESPN's rate and the designation's P(active)", () => {
    const mean = (r: EspnZeroRates): number => {
      const d = espnZeroEstimate(r);
      return d.applied ? d.mean : 0;
    };
    fc.assert(
      fc.property(ratesArb, finite(0, 20), finite(0, 20), finite(0, 0.5), (r, dt, de, dp) => {
        const base = mean(r);
        if (r.r_trail !== null)
          expect(mean({ ...r, r_trail: r.r_trail + dt })).toBeGreaterThanOrEqual(base - 1e-9);
        if (r.r_espn !== null)
          expect(mean({ ...r, r_espn: r.r_espn + de })).toBeGreaterThanOrEqual(base - 1e-9);
        expect(
          mean({ ...r, p_designation: Math.min(0.999, r.p_designation + dp) }),
        ).toBeGreaterThanOrEqual(base - 1e-9);
      }),
    );
  });
});

// --- through E1 v1 ------------------------------------------------------------------------------

function line(week: number, yd: number): TrailingLine {
  const values = { targets: 6, rec: 4, rec_yd: yd, rec_td: 0, fum_lost: 0 };
  const l: StatLine = {
    values,
    present: Object.keys(values).sort(),
    position: asPositionId(3),
    position_class: "O",
    provisional: false,
    source: "nflverse",
  };
  return { season: 2026, week, line: l };
}

interface E1Case {
  readonly status: (typeof STATUSES)[number];
  readonly pos: (typeof POS)[number];
  readonly espn: number;
  readonly ros: number | null;
  readonly yd: number;
  readonly games: number;
  readonly seed: number;
}

const e1Arb: fc.Arbitrary<E1Case> = fc.record({
  status: fc.constantFrom(...STATUSES),
  pos: fc.constantFrom(...POS),
  espn: fc.oneof(fc.constant(0), finite(-0.05, 0.05), finite(0.06, 30)),
  ros: fc.oneof(fc.constant(null), finite(0, 200)),
  yd: finite(0, 200),
  games: fc.integer({ min: 0, max: 6 }),
  seed: fc.integer({ min: 0, max: 1000 }),
});

function e1(c: E1Case, mode: "espn" | "estimate" | undefined): ProjectionRequest {
  const { clock, rng } = clockAndRng("2026-10-01T12:00:00.000Z", c.seed);
  const t: ProjectionTarget = {
    player_id: 11,
    gsis_id: null,
    name: bare("Player 11"),
    position: c.pos,
    position_id: POSITION_ID[c.pos] ?? 3,
    pro_team_id: 1,
    injury_status: c.status,
    espn_week: c.espn,
    espn_ros: c.ros,
    trailing: Array.from({ length: c.games }, (_, i) => line(i + 1, c.yd)),
  };
  return {
    targets: [t],
    season: 2026,
    horizon: "week",
    week: 5,
    final_week: 17,
    settings: referenceSettings(),
    schedule: proSchedule(
      2026,
      Array.from({ length: 18 }, (_, i) => i + 1),
    ),
    clock,
    rng,
    pacer: instantPacer,
    deadline_ms: null,
    n_sims: 1000,
    ...(mode === undefined ? {} : { espn_zero_mode: mode }),
  };
}

describe("through E1 v1", () => {
  it("(a) + (f): out of scope (any ESPN value above eps included) both modes are byte-identical", async () => {
    await fc.assert(
      fc.asyncProperty(e1Arb, async (c) => {
        const est = await projectPlayers(e1(c, "estimate"));
        const z = est.players[0]?.weeks[0]?.espn_zero;
        const inScope =
          (c.status === "QUESTIONABLE" || c.status === "DAY_TO_DAY") &&
          Math.abs(c.espn) <= ESPN_ZERO_Q.eps;
        if (!inScope) {
          expect(z).toBeUndefined();
          const espn = JSON.stringify(await projectPlayers(e1(c, "espn")));
          expect(JSON.stringify(est)).toBe(espn);
          expect(JSON.stringify(await projectPlayers(e1(c, undefined)))).toBe(espn);
        }
      }),
      { numRuns: 60 },
    );
  });

  it("(d) + (e) + (g): p_zero ≥ 1 − p − tolerance, deterministic by seed, finite", async () => {
    await fc.assert(
      fc.asyncProperty(
        e1Arb.map((c) => ({ ...c, status: "QUESTIONABLE" as const, espn: 0 })),
        async (c) => {
          const a = await projectPlayers(e1(c, "estimate"));
          const b = await projectPlayers(e1(c, "estimate"));
          expect(JSON.stringify(b)).toBe(JSON.stringify(a));
          const w = a.data.projections[0]!.weeks[0]!;
          for (const v of [
            w.points.mean,
            w.points.p10,
            w.points.p90,
            w.points.p_zero,
            w.p_active ?? 0,
          ])
            expect(Number.isFinite(v)).toBe(true);
          const z = a.players[0]!.weeks[0]!.espn_zero;
          if (z === undefined) {
            expect(w.points.mean).toBe(0);
            return;
          }
          expect(w.p_active).toBe(z.p);
          // 1 000 samples: a 4-sigma band on a binomial share, plus a draw at exactly 0 when active
          expect(w.points.p_zero).toBeGreaterThanOrEqual(1 - z.p - 0.07);
          expect(w.points.mean).toBeLessThanOrEqual(muMaxOf(c.pos) * H + 1e-6);
        },
      ),
      { numRuns: 40 },
    );
  });
});
