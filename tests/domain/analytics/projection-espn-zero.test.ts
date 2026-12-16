// projection-espn-zero.test.ts — roadmap C12 Stage 2 in E1 v1 (design C12 §4 unit tests 1, 3–7,
// 9–13, 15 and the E2 block): under espn_zero_mode "estimate" a QUESTIONABLE first week ESPN projects
// at 0 is served as p · μ_A · h with the discounted P(active) reported, ESPN's 0 kept as the
// comparator (inputs.espn 0, weight_espn 0 for that week only), one assumption and one driver, the
// shape floor bypassed and the player_sim simulation skipped; every case outside the scope is
// byte-identical to mode `espn` (the default), and so is every other player of the call. E2 then
// starts him exactly when that mean beats his best reserve and names the inactives conditional.
// Synthetic league, schedule and lines; deterministic seeds; no network.
import { describe, expect, it } from "vitest";
import { ESPN_ZERO_Q, LINEUP } from "../../../src/domain/analytics/constants.js";
import {
  ESPN_ZERO_DRIVER,
  ESPN_ZERO_LATE,
  ESPN_ZERO_NO_RATE,
  ESPN_ZERO_OUT_LONGER,
} from "../../../src/domain/analytics/espn-zero.js";
import { analyzeLineup, type LineupPlayer } from "../../../src/domain/analytics/lineup.js";
import {
  projectPlayers,
  type ProjectionRequest,
  type ProjectionTarget,
  type TrailingLine,
} from "../../../src/domain/analytics/projection.js";
import { WEIGHT_ESPN_V1 } from "../../../src/domain/analytics/types.js";
import { asPositionId, type StatLine } from "../../../src/domain/scoring/types.js";
import {
  bare,
  clockAndRng,
  dist,
  ELIGIBLE,
  instantPacer,
  POSITION_ID,
  proSchedule,
  referenceSettings,
  referenceSlots,
} from "./helpers.js";

const SEASON = 2026;
const WEEKS = Array.from({ length: 18 }, (_, i) => i + 1);
/** Week 5's kickoffs are Oct 4 17:00Z (helpers.proSchedule); the clock is before them. */
const BEFORE = "2026-10-01T12:00:00.000Z";
const KICK5 = Date.UTC(SEASON, 9, 4, 17, 0, 0);
const H = ESPN_ZERO_Q.active_haircut;
const K = ESPN_ZERO_Q.shrink_k;

function rbLine(week: number, season = SEASON): TrailingLine {
  const values = {
    targets: 4,
    rec: 3,
    rec_yd: 24,
    rec_td: 0,
    rush_att: 16,
    rush_yd: 72,
    rush_td: 1,
    fum_lost: 0,
  };
  const line: StatLine = {
    values,
    present: Object.keys(values).sort(),
    position: asPositionId(2),
    position_class: "O",
    provisional: false,
    source: "nflverse",
  };
  return { season, week, line };
}

function rb(over: Partial<ProjectionTarget> = {}): ProjectionTarget {
  return {
    player_id: 202,
    gsis_id: "00-0000202",
    name: bare("Player 202"),
    position: "RB",
    position_id: POSITION_ID.RB ?? 2,
    pro_team_id: 1,
    injury_status: "QUESTIONABLE",
    espn_week: 0,
    espn_ros: 156,
    trailing: [rbLine(1), rbLine(2), rbLine(3), rbLine(4)],
    ...over,
  };
}

/** A healthy teammate on another NFL team (his output must not move with the mode). */
const other = (): ProjectionTarget =>
  rb({ player_id: 303, gsis_id: "00-0000303", pro_team_id: 5, injury_status: null, espn_week: 12 });

function request(over: Partial<ProjectionRequest> = {}): ProjectionRequest {
  const { clock, rng } = clockAndRng(BEFORE);
  return {
    targets: [rb(), other()],
    season: SEASON,
    horizon: "week",
    week: 5,
    final_week: 17,
    settings: referenceSettings(),
    schedule: proSchedule(SEASON, WEEKS, { byes: { "9": [1, 2] } }),
    clock,
    rng,
    pacer: instantPacer,
    deadline_ms: null,
    n_sims: 4000,
    ...over,
  };
}

const run = (over: Partial<ProjectionRequest> = {}, mode: "espn" | "estimate" = "estimate") =>
  projectPlayers(request({ ...over, espn_zero_mode: mode }));

/** Mode `estimate` is byte-identical to mode `espn` (and to the field left out). */
async function sameAsEspn(over: Partial<ProjectionRequest>): Promise<void> {
  const est = JSON.stringify(await run(over, "estimate"));
  expect(est).toBe(JSON.stringify(await run(over, "espn")));
  expect(est).toBe(JSON.stringify(await projectPlayers(request(over))));
}

describe("test 1: a QUESTIONABLE week ESPN projects at 0", () => {
  it("serves p · μ_A · h with P(active) discounted; ESPN's 0 kept as the comparator", async () => {
    const out = await run({ horizon: "ros" });
    const pp = out.players[0]!;
    const w0 = pp.weeks[0]!;
    const z = w0.espn_zero!;
    // the trailing rate (four identical games) and ESPN's share: 156 over the 12 open weeks of
    // 5–18 (bye 9), week 5's 0 subtracted
    const own = w0.own!;
    const wSum = 1 + 0.5 ** (1 / 3) + 0.5 ** (2 / 3) + 0.5;
    const mu = (wSum * own + K * 13) / (wSum + K);
    expect(z.r_espn).toBeCloseTo(13, 10);
    expect(z.w_sum).toBeCloseTo(wSum, 10);
    expect(z.source).toBe("blend");
    expect(z.p).toBe(0.495);
    expect(z.mu_active).toBeCloseTo(mu, 3);
    expect(z.mean).toBeCloseTo(0.495 * mu * H, 10);
    expect(z.decided_by_ms).toBe(KICK5 - LINEUP.inactivesLeadMs);
    const pw = pp.projection.weeks[0]!;
    expect(pw.points.mean).toBeCloseTo(z.mean, 2);
    expect(pw.points.p_zero).toBeGreaterThan(1 - 0.495 - 0.03);
    expect(pw.points.p_zero).toBeLessThan(1 - 0.495 + 0.03);
    expect(pw.p_active).toBe(0.495);
    expect(w0.p_active).toBe(0.495);
    expect(pw.inputs).toEqual({ espn: 0, own: Number(own.toFixed(2)), weight_espn: 0 });
    expect(pw.disagreement).toEqual({ pct: null, flagged: false });
    // later weeks keep ESPN's weight, and no internal marker
    for (const w of pp.projection.weeks.slice(1)) expect(w.inputs.weight_espn).toBe(WEIGHT_ESPN_V1);
    for (const w of pp.weeks.slice(1)) expect(w.espn_zero).toBeUndefined();
    // one assumption and one driver; ESPN's 0 still a driver
    const texts = pp.projection.assumptions.map((a) => a.text);
    expect(texts.filter((t) => t.startsWith("ESPN projects 0 while listing him"))).toHaveLength(1);
    expect(texts.some((t) => t.includes("is below"))).toBe(false);
    expect(z.assumption_text).toBe(texts.find((t) => t.startsWith("ESPN projects 0 while")));
    expect(pp.projection.drivers).toContainEqual({
      name: ESPN_ZERO_DRIVER,
      contribution: Number(z.mean.toFixed(2)),
    });
    expect(pp.projection.drivers).toContainEqual({ name: "espn_projection", contribution: 0 });
    // the ROS total carries the override's mean
    const espnMode = await run({ horizon: "ros" }, "espn");
    const delta =
      (pp.projection.ros_total?.mean ?? 0) - (espnMode.players[0]!.projection.ros_total?.mean ?? 0);
    expect(delta).toBeCloseTo(z.mean, 1);
  });

  it("mode espn (and the field left out) serves ESPN's 0 exactly as before", async () => {
    for (const out of [await run({}, "espn"), await projectPlayers(request())]) {
      const pw = out.players[0]!.projection.weeks[0]!;
      expect(pw.points.mean).toBe(0);
      expect(pw.points.p_zero).toBe(1);
      expect(pw.p_active).toBe(0.71);
      expect(pw.inputs.weight_espn).toBe(WEIGHT_ESPN_V1);
      expect(out.players[0]!.weeks[0]!.espn_zero).toBeUndefined();
      expect(out.players[0]!.projection.drivers.map((d) => d.name)).not.toContain(ESPN_ZERO_DRIVER);
    }
  });

  it("every other player of the call is byte-identical across the modes (forked streams)", async () => {
    const est = await run();
    const esp = await run({}, "espn");
    expect(JSON.stringify(est.players[1])).toBe(JSON.stringify(esp.players[1]));
    expect(est.warnings).toEqual(esp.warnings);
    // deterministic by seed
    expect(JSON.stringify(await run())).toBe(JSON.stringify(est));
  });

  it("DAY_TO_DAY, QB, WR, TE and K are in scope too; |ESPN| ≤ eps reads 0", async () => {
    for (const [pos, status, espn] of [
      ["RB", "DAY_TO_DAY", 0],
      ["WR", "QUESTIONABLE", 0.05],
      ["TE", "QUESTIONABLE", -0.02],
      ["QB", "QUESTIONABLE", 0],
      ["K", "QUESTIONABLE", 0],
    ] as const) {
      const out = await run({
        targets: [
          rb({
            position: pos,
            position_id: POSITION_ID[pos] ?? 1,
            injury_status: status,
            espn_week: espn,
          }),
        ],
      });
      expect(out.players[0]!.weeks[0]!.espn_zero, `${pos} ${status}`).toBeDefined();
    }
  });
});

describe("tests 3, 15: the shape floor and player_sim", () => {
  it("a discounted p below P_ACTIVE_SHAPE_FLOOR is honoured, with no floor assumption", async () => {
    const out = await run();
    const pw = out.players[0]!.projection.weeks[0]!;
    expect(pw.p_active).toBeLessThan(0.5);
    // the floor would hold the zero mass at 0.5 exactly; 0.505 within sampling
    expect(pw.points.p_zero).toBeGreaterThan(0.48);
    expect(out.players[0]!.projection.assumptions.some((a) => a.text.includes("is below"))).toBe(
      false,
    );
  });

  it("player_sim is not run for an overridden week (the gamma sampler serves it)", async () => {
    const est = await run({ player_sim: true });
    expect(est.players[0]!.projection.weeks[0]!.points.basis).toBe("position_cv");
    // the healthy RB with the same lines gets the simulation (it does run under player_sim)
    expect(est.players[1]!.projection.weeks[0]!.points.basis).toBe("player_sim");
  });
});

describe("tests 4–8: outside the scope, byte-identical to mode espn", () => {
  it("Out, IR, Suspension, Doubtful, ACTIVE, none and an unknown status", async () => {
    for (const s of [
      "OUT",
      "INJURY_RESERVE",
      "SUSPENSION",
      "DOUBTFUL",
      "ACTIVE",
      null,
      "GAME_TIME_DECISION",
    ])
      await sameAsEspn({
        targets: [rb({ injury_status: s }), other()],
      });
  });

  it("kickoff passed, a bye, no NFL team, a position out of scope", async () => {
    await sameAsEspn({ clock: clockAndRng("2026-10-04T17:00:00.000Z").clock });
    await sameAsEspn({ week: 9 });
    await sameAsEspn({ targets: [rb({ pro_team_id: null }), other()] });
    await sameAsEspn({ targets: [rb({ pro_team_id: 0 }), other()] });
    await sameAsEspn({ targets: [rb({ position: "D/ST", position_id: 16 }), other()] });
  });

  it("ESPN 0.3, negative, or no weekly value", async () => {
    for (const espn_week of [0.3, -1.5, null])
      await sameAsEspn({ targets: [rb({ espn_week }), other()] });
  });

  it("test 12: a later week ESPN projects at 0 is unchanged (the first week only)", async () => {
    const over = {
      horizon: "ros" as const,
      targets: [
        rb({ injury_status: "QUESTIONABLE", espn_week: 11, espn_by_week: { "7": 0 } }),
        other(),
      ],
    };
    await sameAsEspn(over);
    const out = await run(over);
    expect(out.players[0]!.projection.weeks.find((w) => w.week === 7)?.points.mean).toBe(0);
  });
});

describe("tests 6, 9, 13: kept at 0, said; the CPU deadline's thin plan", () => {
  it("no trailing line and no ESPN rest-of-season total: kept at 0 with the assumption", async () => {
    const out = await run({ targets: [rb({ trailing: [], espn_ros: null })] });
    const pp = out.players[0]!;
    expect(pp.projection.weeks[0]!.points.mean).toBe(0);
    expect(pp.projection.weeks[0]!.p_active).toBe(0.71);
    expect(pp.weeks[0]!.espn_zero).toBeUndefined();
    expect(pp.projection.assumptions).toContainEqual(ESPN_ZERO_NO_RATE);
  });

  it("ESPN also zeroes his next game, or its game count leaves it out: kept at 0", async () => {
    for (const t of [
      rb({ espn_by_week: { "6": 0 } }),
      // stat 210: ESPN counts 11 of his 12 games left — his next one (week 6) is read as missed
      rb({ espn_ros_games: 11 }),
    ]) {
      const out = await run({ targets: [t] });
      const pp = out.players[0]!;
      expect(pp.projection.weeks[0]!.points.mean).toBe(0);
      expect(pp.weeks[0]!.espn_zero).toBeUndefined();
      expect(pp.projection.assumptions).toContainEqual(ESPN_ZERO_OUT_LONGER);
    }
  });

  it("a next week ESPN projects is the rate when no rest-of-season total exists", async () => {
    const out = await run({
      targets: [rb({ trailing: [], espn_ros: null, espn_by_week: { "6": 9 } })],
    });
    const z = out.players[0]!.weeks[0]!.espn_zero!;
    expect([z.source, z.r_espn, z.mu_active]).toEqual(["espn_ros", 9, 9]);
  });

  it("test 13: a plan the CPU deadline left thin reads ESPN's rate only", async () => {
    const out = await run({ deadline_ms: 0 });
    const z = out.players[0]!.weeks[0]!.espn_zero!;
    expect(out.partial).toBe(true);
    expect(z.source).toBe("espn_ros");
    expect(z.mean).toBeCloseTo(0.495 * 13 * H, 10);
    expect(out.players[0]!.projection.weeks[0]!.points.mean).toBeCloseTo(z.mean, 2);
  });

  it("test 10: past the inactives time and still QUESTIONABLE: the late warning", async () => {
    const late = new Date(KICK5 - 30 * 60_000).toISOString();
    const out = await run({ clock: clockAndRng(late).clock });
    expect(out.players[0]!.projection.assumptions).toContainEqual(ESPN_ZERO_LATE);
    const early = await run();
    expect(early.players[0]!.projection.assumptions).not.toContainEqual(ESPN_ZERO_LATE);
  });

  it("test 11: hostile trailing lines keep the week finite and under the ceiling", async () => {
    const huge = rbLine(4);
    const hostile: TrailingLine = {
      ...huge,
      line: { ...huge.line, values: { ...huge.line.values, rush_yd: 1e9 } },
    };
    for (const espn_ros of [156, null]) {
      const out = await run({
        targets: [rb({ trailing: Array.from({ length: 8 }, () => hostile), espn_ros })],
      });
      const z = out.players[0]!.weeks[0]!.espn_zero!;
      expect(z.mu_active).toBeLessThanOrEqual(ESPN_ZERO_Q.mu_max.RB);
      expect(Number.isFinite(out.players[0]!.projection.weeks[0]!.points.mean)).toBe(true);
    }
  });
});

describe("E2 with an overridden starter (design C12 §4 E2)", () => {
  const SLOT = { QB: 0, RB: 2, WR: 4, TE: 6, FLEX: 23, DST: 16, K: 17, BE: 20 } as const;
  const SUNDAY = "2026-10-04T17:00:00.000Z";
  const MONDAY = "2026-10-06T00:15:00.000Z";

  function lp(
    id: number,
    pos: string,
    mean: number,
    slot: number,
    over: Partial<LineupPlayer> = {},
  ): LineupPlayer {
    return {
      player_id: id,
      gsis_id: null,
      name: bare(`Player ${String(id)}`),
      position: pos,
      eligible_slot_ids: ELIGIBLE[pos] ?? [20],
      injury_status: null,
      pro_team_id: id,
      slot_id: slot,
      locked: false,
      lock_at: SUNDAY,
      points: dist(mean, 0.6),
      p_active: 1,
      espn_projection: mean,
      percent_started: 50,
      role_games: 4,
      ...over,
    };
  }

  async function lineupWith(mode: "espn" | "estimate", reserve: number) {
    const out = await run({ targets: [rb()] }, mode);
    const w = out.players[0]!.weeks[0]!;
    const q = lp(2, "RB", 0, SLOT.RB, {
      injury_status: "QUESTIONABLE",
      points: w.dist,
      p_active: w.p_active ?? 1,
      espn_projection: 0,
      lock_at: MONDAY,
    });
    const players = [
      lp(1, "QB", 20, SLOT.QB),
      q,
      lp(3, "RB", 12, SLOT.RB),
      lp(4, "WR", 13, SLOT.WR),
      lp(5, "WR", 10, SLOT.WR),
      lp(6, "TE", 9, SLOT.TE),
      lp(7, "WR", 11, SLOT.FLEX),
      lp(8, "D/ST", 7, SLOT.DST),
      lp(9, "K", 8, SLOT.K),
      // the reserve plays Monday too, so a conditional on the late decision can name him
      lp(10, "RB", reserve, SLOT.BE, { lock_at: MONDAY }),
      // a Sunday bench RB: the direct swap the option value is priced on (changelog §R10, R10-24)
      lp(14, "RB", 1, SLOT.BE),
    ];
    const lineup = analyzeLineup({
      roster: referenceSlots(),
      players,
      opponent: null,
      seeding_config: { mode: "espn_rule", confirmed_at: null },
      clock: clockAndRng(BEFORE).clock,
      compare: [{ out: 2, in: 14 }],
    });
    return { lineup, mean: w.dist.mean, p: w.p_active ?? 1 };
  }

  const starts = (l: ReturnType<typeof analyzeLineup>, id: number): boolean =>
    l.recommended_lineup.some((s) => s.player_id === id && s.slot !== "BE");

  it("he starts exactly when p · μ_A · h beats the best reserve; espn mode benches him", async () => {
    const { lineup: low, mean } = await lineupWith("estimate", 2);
    expect(mean).toBeGreaterThan(2);
    expect(starts(low, 2)).toBe(true);
    expect(starts(low, 10)).toBe(false);
    const { lineup: high } = await lineupWith("estimate", mean + 1.5);
    expect(starts(high, 2)).toBe(false);
    expect(starts(high, 10)).toBe(true);
    const { lineup: espn } = await lineupWith("espn", 2);
    expect(starts(espn, 2)).toBe(false);
  });

  it("as a starter his conditional is decided 90 minutes before his kickoff; the option uses (1 − p)", async () => {
    const { lineup, p } = await lineupWith("estimate", 2);
    const c = lineup.conditionals.find((x) => x.if.player_id === 2);
    expect(c?.if.decided_by).toBe(
      new Date(Date.parse(MONDAY) - LINEUP.inactivesLeadMs).toISOString(),
    );
    expect(c?.then.in).toBe(10);
    // (1 − p) × the best reserve still open once his status is known (RB 10, Monday)
    const swap = lineup.swaps.find((s) => s.out === 2 && s.in === 14);
    expect(swap?.option_value?.kind).toBe("monday");
    expect(swap?.option_value?.value).toBeCloseTo((1 - p) * 2, 3);
  });
});
