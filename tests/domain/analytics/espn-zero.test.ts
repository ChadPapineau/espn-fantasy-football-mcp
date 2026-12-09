// espn-zero.test.ts — roadmap C12 (design C12 §2, §4 unit tests): the pure decision and estimate of
// src/domain/analytics/espn-zero.ts. The odds-ratio discount keeps the practice cells' order (the
// constant-p bug of the first design: a min(p, 0.5) cap made every Questionable p 0.5); the scope
// gate refuses every case outside it (Out, IR, Suspension, Doubtful, ACTIVE, an unknown string, a
// non-zero or non-finite ESPN value, a bye, no kickoff, a kickoff passed, an unmodelled position);
// ESPN also zeroing the next game or the rest of the season keeps the week at 0, said; no rate keeps
// it at 0, said; μ_A is the shrinkage blend clamped to 3 × ESPN's rate and the positional ceiling;
// the late-inactives warning; hostile inputs stay finite. Synthetic values only.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ESPN_ZERO_Q,
  LINEUP,
  P_ACTIVE_BY_STATUS,
} from "../../../src/domain/analytics/constants.js";
import {
  ESPN_ZERO_DRIVER,
  ESPN_ZERO_LATE,
  ESPN_ZERO_NO_RATE,
  ESPN_ZERO_OUT_LONGER,
  discountP,
  easternClock,
  espnZeroEstimate,
  espnZeroOverride,
  inEspnZeroScope,
  muMaxOf,
  trailingWeight,
  zeroInflatedGammaDist,
  type EspnZeroApplied,
  type EspnZeroInput,
} from "../../../src/domain/analytics/espn-zero.js";
import { gammaDist } from "../../../src/domain/analytics/math.js";
import { P_ACTIVE_V2 } from "../../../src/domain/analytics/projections-v2/constants.js";

const NOW = Date.parse("2026-10-11T12:00:00.000Z");
const KICK = Date.parse("2026-10-11T17:00:00.000Z");
const H = ESPN_ZERO_Q.active_haircut;
const K = ESPN_ZERO_Q.shrink_k;

function input(over: Partial<EspnZeroInput> = {}): EspnZeroInput {
  return {
    status: "QUESTIONABLE",
    position: "WR",
    espn: 0,
    playing: true,
    kickoff_ms: KICK,
    now_ms: NOW,
    p_designation: P_ACTIVE_BY_STATUS.QUESTIONABLE ?? 0.71,
    r_trail: 15,
    w_sum: 3.5,
    espn_ros_share: 12,
    espn_next: null,
    next_missed: false,
    cv: 0.625,
    ...over,
  };
}

const applied = (d: ReturnType<typeof espnZeroOverride>): EspnZeroApplied => {
  if (!d?.applied) throw new Error(`not applied: ${JSON.stringify(d)}`);
  return d;
};

describe("discountP: the odds-ratio discount", () => {
  it("the design's worked values, and every value stays in [p_min, p]", () => {
    expect(discountP(0.71)).toBeCloseTo(0.4948, 3);
    expect(discountP(0.582)).toBeCloseTo(0.3577, 3);
    expect(discountP(0.82)).toBeCloseTo(0.6457, 3);
    expect(discountP(0.05)).toBe(0.05);
    expect(discountP(0.3)).toBe(ESPN_ZERO_Q.p_min);
    expect(discountP(0)).toBe(0);
    expect(discountP(-1)).toBe(0);
    expect(discountP(Number.NaN)).toBe(0);
    expect(discountP(1)).toBe(1);
    expect(discountP(1.5)).toBe(1);
    // a hostile odds ratio reads as 0 (then the floor holds)
    expect(discountP(0.71, Number.NaN)).toBe(ESPN_ZERO_Q.p_min);
    expect(discountP(0.71, -2)).toBe(ESPN_ZERO_Q.p_min);
  });

  it("keeps the practice cells' order (the constant-p bug: a cap made every cell 0.5)", () => {
    const keys = Object.keys(P_ACTIVE_V2).filter((k) => k.startsWith("Questionable|"));
    expect(keys.length).toBeGreaterThanOrEqual(4);
    for (const a of keys)
      for (const b of keys) {
        const pa = P_ACTIVE_V2[a] ?? 0;
        const pb = P_ACTIVE_V2[b] ?? 0;
        if (pa < pb) expect(discountP(pa), `${a} < ${b}`).toBeLessThan(discountP(pb));
      }
    // DNP plays least and FP most, after the discount as before it
    const dnp = discountP(P_ACTIVE_V2["Questionable|DNP"] ?? 0);
    const fp = discountP(P_ACTIVE_V2["Questionable|FP"] ?? 0);
    expect(dnp).toBeLessThan(fp);
    expect(new Set(keys.map((k) => discountP(P_ACTIVE_V2[k] ?? 0))).size).toBe(keys.length);
  });
});

describe("the scope gate", () => {
  it("holds for QUESTIONABLE and DAY_TO_DAY at every modelled position", () => {
    for (const status of ESPN_ZERO_Q.statuses)
      for (const position of ESPN_ZERO_Q.positions)
        expect(inEspnZeroScope(input({ status, position })), `${status} ${position}`).toBe(true);
    // |ESPN| at eps still reads 0
    expect(inEspnZeroScope(input({ espn: ESPN_ZERO_Q.eps }))).toBe(true);
    expect(inEspnZeroScope(input({ espn: -ESPN_ZERO_Q.eps }))).toBe(true);
  });

  it("refuses every case outside it (null: the week is served exactly as mode espn)", () => {
    const out: Partial<EspnZeroInput>[] = [
      { status: "OUT" },
      { status: "INJURY_RESERVE" },
      { status: "SUSPENSION" },
      { status: "DOUBTFUL" },
      { status: "ACTIVE" },
      { status: null },
      { status: "GAME_TIME_DECISION" },
      { status: "Questionable" },
      { position: "D/ST" },
      { position: "TQB" },
      { espn: 0.3 },
      { espn: -0.3 },
      { espn: Number.NaN },
      { espn: Number.POSITIVE_INFINITY },
      { espn: null },
      { playing: false },
      { kickoff_ms: null },
      { kickoff_ms: NOW },
      { kickoff_ms: NOW - 1 },
      { kickoff_ms: Number.NaN },
      { now_ms: Number.NaN },
    ];
    for (const o of out) {
      expect(inEspnZeroScope(input(o)), JSON.stringify(o)).toBe(false);
      expect(espnZeroOverride(input(o)), JSON.stringify(o)).toBeNull();
    }
  });
});

describe("espnZeroOverride: kept at 0, said", () => {
  it("ESPN also zeroes his next game, leaves it out of its count, or projects no rest of season", () => {
    for (const o of [
      { espn_next: 0 },
      { espn_next: 0.04 },
      { espn_next: -0.01 },
      { next_missed: true },
      { espn_ros_share: 0 },
      { espn_ros_share: 0.05 },
    ]) {
      const d = espnZeroOverride(input(o));
      expect(d, JSON.stringify(o)).toEqual({
        applied: false,
        reason: "espn_out_longer",
        assumption: ESPN_ZERO_OUT_LONGER,
      });
    }
  });

  it("no trailing and no ESPN rate (or only non-positive ones): kept at 0", () => {
    for (const o of [
      { r_trail: null, espn_ros_share: null },
      { r_trail: Number.NaN, espn_ros_share: null },
      { r_trail: 12, w_sum: 0, espn_ros_share: null },
      { r_trail: 0, espn_ros_share: null },
      { r_trail: -4, espn_ros_share: null },
    ]) {
      const d = espnZeroOverride(input(o));
      expect(d, JSON.stringify(o)).toEqual({
        applied: false,
        reason: "no_rate",
        assumption: ESPN_ZERO_NO_RATE,
      });
    }
  });
});

describe("espnZeroOverride: the estimate", () => {
  it("test 1: trailing 15 (w_sum 3.5), ROS share 12 — p, the blend, the mean and the texts", () => {
    const d = applied(espnZeroOverride(input()));
    const mu = (3.5 * 15 + K * 12) / (3.5 + K);
    expect(d.p).toBe(0.495);
    expect(d.source).toBe("blend");
    expect(d.mu_active).toBeCloseTo(mu, 3);
    expect(d.mean).toBeCloseTo(0.495 * mu * H, 10);
    expect(d.r_espn).toBe(12);
    expect(d.decided_by_ms).toBe(KICK - LINEUP.inactivesLeadMs);
    expect(d.late).toBe(false);
    expect(d.late_assumption).toBeNull();
    expect(d.driver).toEqual({ name: ESPN_ZERO_DRIVER, contribution: Number(d.mean.toFixed(2)) });
    expect(d.assumption.text).toMatch(
      /^ESPN projects 0 while listing him questionable: if active, about [\d.]+ points \(p10 to p90 [\d.]+–[\d.]+\); if inactive, 0; P\(active\) 0\.495 after ESPN's 0 is read as evidence he misses; decided by Sun 11:30 ET$/,
    );
    // ascii and our own words only: no third-party text can reach it
    expect(d.assumption.text).not.toMatch(/[<>{}]/);
  });

  it("one source alone: the trailing rate, or ESPN's (ROS share first, else his next week)", () => {
    const t = applied(espnZeroOverride(input({ espn_ros_share: null })));
    expect([t.source, t.mu_active, t.r_espn]).toEqual(["trailing", 15, null]);
    const e = applied(espnZeroOverride(input({ r_trail: null, w_sum: 0 })));
    expect([e.source, e.mu_active]).toEqual(["espn_ros", 12]);
    const n = applied(
      espnZeroOverride(input({ r_trail: null, espn_ros_share: null, espn_next: 9 })),
    );
    expect([n.source, n.mu_active, n.r_espn]).toEqual(["espn_ros", 9, 9]);
    // the ROS share wins over a next-week value
    const both = applied(espnZeroOverride(input({ r_trail: null, espn_next: 30 })));
    expect(both.mu_active).toBe(12);
  });

  it("μ_A is clamped to 3 × ESPN's rate and to the positional ceiling", () => {
    const three = applied(espnZeroOverride(input({ r_trail: 400, w_sum: 4, espn_ros_share: 5 })));
    expect(three.mu_active).toBe(15);
    const cap = applied(espnZeroOverride(input({ r_trail: 1e9, espn_ros_share: null })));
    expect(cap.mu_active).toBe(muMaxOf("WR"));
    for (const p of ["QB", "RB", "WR", "TE", "K"])
      expect(muMaxOf(p)).toBe((ESPN_ZERO_Q.mu_max as Record<string, number>)[p]);
    expect(muMaxOf("XX")).toBe(ESPN_ZERO_Q.mu_max_default);
    const te = applied(
      espnZeroOverride(input({ position: "TE", r_trail: 1e9, espn_ros_share: 1e9 })),
    );
    expect(te.mu_active).toBe(ESPN_ZERO_Q.mu_max.TE);
  });

  it("test 10: at or past decided_by the late warning is added", () => {
    const at = applied(espnZeroOverride(input({ now_ms: KICK - LINEUP.inactivesLeadMs })));
    expect(at.late).toBe(true);
    expect(at.late_assumption).toEqual(ESPN_ZERO_LATE);
    const before = applied(espnZeroOverride(input({ now_ms: KICK - LINEUP.inactivesLeadMs - 1 })));
    expect(before.late_assumption).toBeNull();
  });

  it("test 11: hostile trailing (1e9, NaN, Infinity weights) with and without ESPN's rate stays finite", () => {
    for (const o of [
      { r_trail: 1e9 },
      { r_trail: 1e9, espn_ros_share: null },
      { r_trail: 1e9, w_sum: Number.POSITIVE_INFINITY },
      { r_trail: 20, w_sum: Number.POSITIVE_INFINITY, espn_ros_share: null },
      { r_trail: Number.NaN },
      { r_trail: Number.POSITIVE_INFINITY },
      { w_sum: 1e300 },
      { cv: Number.NaN },
      { cv: 0 },
    ]) {
      const d = espnZeroOverride(input(o));
      if (!d?.applied) {
        expect(d?.applied, JSON.stringify(o)).toBe(false);
        continue;
      }
      expect(Number.isFinite(d.mean), JSON.stringify(o)).toBe(true);
      expect(d.mu_active).toBeLessThanOrEqual(muMaxOf("WR"));
      expect(d.mean).toBeLessThanOrEqual(muMaxOf("WR") * H);
      expect(d.assumption.text).not.toMatch(/NaN|Infinity/);
    }
  });

  it("espnZeroEstimate keeps a week with p 0 at 0", () => {
    const d = espnZeroEstimate({
      position: "RB",
      p_designation: 0,
      r_trail: 10,
      w_sum: 2,
      r_espn: 8,
      cv: 0.585,
      kickoff_ms: KICK,
      now_ms: NOW,
    });
    expect(d).toEqual({ applied: false, reason: "no_rate", assumption: ESPN_ZERO_NO_RATE });
  });
});

describe("helpers", () => {
  it("trailingWeight halves every TRAILING.halfLifeGames games; a prior season × 0.5", () => {
    expect(trailingWeight(0, true)).toBe(1);
    expect(trailingWeight(3, true)).toBeCloseTo(0.5, 12);
    expect(trailingWeight(0, false)).toBe(0.5);
  });

  it("easternClock names the Eastern weekday and time (DST-aware)", () => {
    expect(easternClock(Date.parse("2026-10-11T15:30:00.000Z"))).toBe("Sun 11:30 ET");
    expect(easternClock(Date.parse("2026-12-14T01:15:00.000Z"))).toBe("Sun 20:15 ET");
    expect(easternClock(Date.parse("2026-12-15T04:00:00.000Z"))).toBe("Mon 23:00 ET");
  });
});

describe("zeroInflatedGammaDist (X = B·Y; v2's fallback for an override week)", () => {
  it("p = 1 is the gamma itself; p ≤ 0 or no active mean is a point mass at 0", () => {
    expect(zeroInflatedGammaDist(12, 0.6, 1, "position_cv")).toEqual(
      gammaDist(12, 0.6, "position_cv"),
    );
    for (const [m, p] of [
      [12, 0],
      [12, -1],
      [0, 0.5],
      [-3, 0.5],
      [Number.NaN, 0.5],
      [12, Number.NaN],
    ] as const)
      expect(zeroInflatedGammaDist(m, 0.6, p, "position_cv")).toEqual({
        mean: 0,
        p10: 0,
        p25: 0,
        p50: 0,
        p75: 0,
        p90: 0,
        p_zero: 1,
        basis: "position_cv",
      });
  });

  it("a worked case: p 0.36, active mean 10 — zero mass 0.64, p10…p50 0, p75 and p90 positive", () => {
    const d = zeroInflatedGammaDist(10, 0.6, 0.36, "position_cv");
    expect(d.mean).toBeCloseTo(3.6, 6);
    expect(d.p_zero).toBeCloseTo(0.64, 6);
    expect([d.p10, d.p25, d.p50]).toEqual([0, 0, 0]);
    expect(d.p75).toBeGreaterThan(0);
    expect(d.p90).toBeGreaterThan(d.p75);
  });

  it("no spread (cv ≤ 0): the active mean above the zero mass", () => {
    const d = zeroInflatedGammaDist(10, 0, 0.5, "position_cv");
    expect(d).toMatchObject({ mean: 5, p10: 0, p25: 0, p50: 0, p75: 10, p90: 10, p_zero: 0.5 });
  });

  it("property: mean p·μ, zero mass 1 − p, quantiles monotone, 0 at or below 1 − p", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.1, max: 60, noNaN: true }),
        fc.double({ min: 0.05, max: 2, noNaN: true }),
        fc.double({ min: 0.01, max: 1, noNaN: true }),
        (mu, cv, p) => {
          const d = zeroInflatedGammaDist(mu, cv, p, "position_cv");
          expect(d.mean).toBeCloseTo(p * mu, 2);
          expect(d.p_zero).toBeCloseTo(1 - p, 2);
          const qs = [d.p10, d.p25, d.p50, d.p75, d.p90];
          for (let i = 1; i < qs.length; i++) expect(qs[i]!).toBeGreaterThanOrEqual(qs[i - 1]!);
          for (const [q, v] of [0.1, 0.25, 0.5, 0.75, 0.9].map((x, i) => [x, qs[i]!] as const))
            if (q <= 1 - p) expect(v).toBe(0);
            else expect(v).toBeGreaterThanOrEqual(0);
          for (const v of qs) expect(Number.isFinite(v)).toBe(true);
        },
      ),
    );
  });
});
