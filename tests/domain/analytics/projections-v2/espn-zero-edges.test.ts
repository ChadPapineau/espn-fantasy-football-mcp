// espn-zero-edges.test.ts — roadmap C12 Stage 2 edges (design C12 §2 "Model", changes 3, 4, 9;
// review of the C12 build): (a) a sampler the deadline stops before its first sample (k = 0) still
// serves an overridden week as X = B·Y — zero mass 1 − p, the reported P(active)'s complement — in
// v1 and in v2, while every other week keeps its k = 0 shape; (b) v2 judges "late" at v1's clock
// read, so one call never warns in one model and not the other; (c) a week v1 kept at ESPN's 0 loses
// its "kept at 0" text when v2 serves a positive mean (a tuned weight_espn below 1), and keeps it at
// the default; (d) with weight_espn tuned to 0 and every target overridden, the simulated lines stay
// within twice V2_SIMS.maxTotalLines (the override's anchored run is not counted in the sample
// budget, a deliberate trade) and the CPU deadline still stops the run. Synthetic data, counted
// calls (no wall time), deterministic seeds, no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixedClock, seededRng } from "../../../../src/domain/clock.js";
import { LINEUP } from "../../../../src/domain/analytics/constants.js";
import type * as Cooperative from "../../../../src/domain/analytics/cooperative.js";
import { ESPN_ZERO_LATE, ESPN_ZERO_NO_RATE } from "../../../../src/domain/analytics/espn-zero.js";
import type * as V1 from "../../../../src/domain/analytics/projection.js";
import { projectPlayers } from "../../../../src/domain/analytics/projection.js";
import { V2_SIMS } from "../../../../src/domain/analytics/projections-v2/constants.js";
import type * as Project from "../../../../src/domain/analytics/projections-v2/project.js";
import { projectV2 } from "../../../../src/domain/analytics/projections-v2/project.js";
import type * as Simulate from "../../../../src/domain/analytics/projections-v2/simulate.js";
import type { V2Request, V2Target } from "../../../../src/domain/analytics/projections-v2/types.js";
import { mergeV2 } from "../../../../src/mcp/tools/projection-v2.js";
import { bare, instantPacer, POSITION_ID, proSchedule, steppingPacer } from "../helpers.js";
import { rbGame, settings, target, teamSeason, wrGame } from "./helpers/synthetic.js";

const COOPERATIVE = "../../../../src/domain/analytics/cooperative.js";
const SIMULATE = "../../../../src/domain/analytics/projections-v2/simulate.js";
const V1_PATH = "../../../../src/domain/analytics/projection.js";
const V2_PATH = "../../../../src/domain/analytics/projections-v2/project.js";

const NOW = "2025-11-01T12:00:00Z";
const KICK = Date.parse("2025-11-02T18:00:00Z");
const N = 1000;
const weeks = [1, 2, 3, 4, 5, 6, 7, 8];

const qWr = (over: Partial<V2Target> = {}): V2Target =>
  target(
    "WR",
    weeks.map((w) => wrGame(w)),
    {
      espn_mean: 0,
      availability: { designation: "QUESTIONABLE", practice: "Limited Participation in Practice" },
      espn_zero: { r_espn: 12, w_sum: 3, kickoff_ms: KICK },
      ...over,
    },
  );
const rb = target(
  "RB",
  weeks.map((w) => rbGame(w)),
  { espn_mean: 12 },
);

const req = (targets: V2Target[], over: Partial<V2Request> = {}): V2Request => ({
  targets,
  season: 2025,
  week: 9,
  settings: settings(),
  team_games: teamSeason(8),
  markets: { AAA: { implied: 23, spread: 2, total: 44 } },
  weather: { AAA: { roof: "outdoors", temp_f: 55, wind_mph: 6, precip_prob: null } },
  opponents: { AAA: "BBB" },
  matchup: null,
  clock: fixedClock(NOW),
  rng: seededRng(42),
  pacer: instantPacer,
  deadline_ms: null,
  n_sims: N,
  ...over,
});

/** v1 for one QUESTIONABLE WR ESPN projects at 0 and one healthy WR (week 9, 2025). */
function v1Req(
  espnRos: number | null,
  over: Partial<V1.ProjectionRequest> = {},
): V1.ProjectionRequest {
  return {
    targets: [
      {
        player_id: qWr().player_id,
        gsis_id: qWr().gsis_id,
        name: bare("Player WR"),
        position: "WR",
        position_id: POSITION_ID.WR ?? 3,
        pro_team_id: 1,
        injury_status: "QUESTIONABLE",
        espn_week: 0,
        espn_ros: espnRos,
        trailing: [],
      },
      {
        player_id: 77,
        gsis_id: null,
        name: bare("Player H"),
        position: "WR",
        position_id: POSITION_ID.WR ?? 3,
        pro_team_id: 3,
        injury_status: null,
        espn_week: 11,
        espn_ros: 99,
        trailing: [],
      },
    ],
    season: 2025,
    horizon: "week",
    week: 9,
    final_week: 17,
    settings: settings(),
    schedule: proSchedule(
      2025,
      Array.from({ length: 18 }, (_, i) => i + 1),
    ),
    clock: fixedClock("2025-10-30T12:00:00.000Z"),
    rng: seededRng(5),
    pacer: instantPacer,
    deadline_ms: null,
    n_sims: N,
    espn_zero_mode: "estimate",
    ...over,
  };
}

/** The cooperative runner with the sampler (the run of exactly `units` steps) stopped at 0. */
function withEmptySampler(units: number): { readonly stopped: () => number } {
  vi.resetModules();
  let stopped = 0;
  vi.doMock(COOPERATIVE, async (importOriginal) => {
    const m = await importOriginal<typeof Cooperative>();
    return {
      ...m,
      runCooperative: (
        n: number,
        step: (i: number) => void,
        opts: Cooperative.CooperativeOptions,
      ) => {
        if (n !== units) return m.runCooperative(n, step, opts);
        stopped += 1;
        return Promise.resolve({
          completed: 0,
          partial: true,
          cpu_ms: 0,
          batches: 0,
          max_batch_ms: 0,
        });
      },
    };
  });
  return { stopped: () => stopped };
}

afterEach(() => {
  vi.doUnmock(COOPERATIVE);
  vi.doUnmock(SIMULATE);
  vi.resetModules();
});

describe("(a) no sample at all (k = 0): an overridden week is still X = B·Y", () => {
  it("v1: zero mass 1 − p at the override's mean; the healthy player keeps the old k = 0 shape", async () => {
    const run = withEmptySampler(N);
    const v1 = (await import(V1_PATH)) as typeof V1;
    const out = await v1.projectPlayers(v1Req(96));
    expect(run.stopped()).toBe(1);
    expect(out.warnings.some((w) => w.startsWith("partial: 0 of"))).toBe(true);
    const w0 = out.players[0]!.weeks[0]!;
    const z = w0.espn_zero!;
    expect(z).toBeDefined();
    expect(w0.p_active).toBe(z.p);
    expect(w0.dist.mean).toBeCloseTo(z.mean, 2);
    expect(w0.dist.p_zero).toBeCloseTo(1 - z.p, 3);
    expect(w0.dist.p_zero).toBeGreaterThan(0);
    expect(w0.dist.p10).toBe(0);
    expect(w0.dist.p90).toBeGreaterThan(0);
    // the healthy player: exactly the k = 0 shape before C12 (mean, no spread, p_zero 0)
    const h = out.players[1]!.weeks[0]!;
    expect(h.espn_zero).toBeUndefined();
    expect(h.dist.p_zero).toBe(0);
    expect(h.dist.p10).toBe(0);
    expect(h.dist.p90).toBe(0);
    // mode espn: the Q player's week is ESPN's 0, untouched
    const espn = await v1.projectPlayers(v1Req(96, { espn_zero_mode: "espn" }));
    expect(espn.players[0]!.weeks[0]!.dist.mean).toBe(0);
    expect(espn.players[0]!.weeks[0]!.dist.p_zero).toBe(1);
  });

  it("v2: the override week serves X = B·Y, not the own run pinned at the designation's p", async () => {
    const run = withEmptySampler(N);
    const v2 = (await import(V2_PATH)) as typeof Project;
    const out = await v2.projectV2(req([qWr(), rb]));
    expect(run.stopped()).toBe(1);
    expect(out.partial).toBe(true);
    const i = out.data.projections.findIndex((x) => x.player_id === qWr().player_id);
    const w = out.data.projections[i]!.weeks[0]!;
    const z = out.details.find((d) => d.player_id === qWr().player_id)!.espn_zero!;
    expect(w.points.mean).toBeCloseTo(z.mean, 2);
    expect(w.p_active).toBe(z.p);
    expect(w.points.p_zero).toBeCloseTo(1 - z.p, 3);
    expect(w.points.basis).toBe("position_cv");
  });
});

describe("(b) late is judged at v1's clock read", () => {
  const decided = KICK - LINEUP.inactivesLeadMs;
  it("v1 read before the inactives time: no late warning even if v2's clock is past it", async () => {
    const out = await projectV2(
      req([qWr({ espn_zero: { r_espn: 12, w_sum: 3, kickoff_ms: KICK, now_ms: decided - 1 } })], {
        clock: fixedClock(new Date(decided + 60_000).toISOString()),
      }),
    );
    expect(out.data.projections[0]!.assumptions).not.toContainEqual(ESPN_ZERO_LATE);
  });
  it("v1 read after it: the late warning even if v2's clock is before it", async () => {
    const out = await projectV2(
      req([qWr({ espn_zero: { r_espn: 12, w_sum: 3, kickoff_ms: KICK, now_ms: decided } })]),
    );
    expect(out.data.projections[0]!.assumptions).toContainEqual(ESPN_ZERO_LATE);
  });
  it("v1's ProjectedWeek carries the instant it decided at", async () => {
    const at = "2025-10-30T12:00:00.000Z";
    const out = await projectPlayers(v1Req(96));
    expect(out.players[0]!.weeks[0]!.espn_zero!.now_ms).toBe(Date.parse(at));
  });
});

describe("(c) a week v1 kept at ESPN's 0 and v2's served mean", () => {
  async function merged(weight: number) {
    const one = await projectPlayers(v1Req(null));
    expect(one.players[0]!.projection.assumptions).toContainEqual(ESPN_ZERO_NO_RATE);
    expect(one.players[0]!.weeks[0]!.espn_zero).toBeUndefined();
    // v2 is not told (only an applied decision reaches it): it serves its ensemble
    const out = await projectV2(req([qWr({ espn_zero: null })], { weight_espn: weight }));
    return mergeV2(one, { outcome: out, skipped: new Map() }, false).players[0]!;
  }
  it("a tuned weight_espn of 0 serves v2's own mean: the 'kept at 0' text is dropped", async () => {
    const pp = await merged(0);
    expect(pp.weeks[0]!.dist.mean).toBeGreaterThan(0);
    expect(pp.projection.assumptions).not.toContainEqual(ESPN_ZERO_NO_RATE);
  });
  it("the default weight serves ESPN's 0: the text stays", async () => {
    const pp = await merged(1);
    expect(pp.weeks[0]!.dist.mean).toBe(0);
    expect(pp.projection.assumptions).toContainEqual(ESPN_ZERO_NO_RATE);
  });
});

describe("(d) weight_espn 0 with every target overridden: the sample budget", () => {
  it("simulated lines stay within twice V2_SIMS.maxTotalLines, and the deadline still stops", async () => {
    vi.resetModules();
    let lines = 0;
    vi.doMock(SIMULATE, async (importOriginal) => {
      const m = await importOriginal<typeof Simulate>();
      return {
        ...m,
        simulateInto: (...a: Parameters<typeof m.simulateInto>) => {
          lines += 1;
          m.simulateInto(...a);
        },
      };
    });
    const v2 = (await import(V2_PATH)) as typeof Project;
    const many: V2Target[] = Array.from({ length: 64 }, (_, i) => ({
      ...qWr(),
      player_id: 7000 + i,
      gsis_id: `00-00${String(70000 + i)}`,
    }));
    const out = await v2.projectV2(req(many, { weight_espn: 0, n_sims: 2000 }));
    const applied = out.details.filter((d) => d.espn_zero !== undefined).length;
    expect(applied).toBe(64);
    // one own run per target, one anchored run per override: k · (64 + 64)
    expect(lines).toBe(out.data.completed_samples * (64 + applied));
    expect(lines).toBeLessThanOrEqual(2 * V2_SIMS.maxTotalLines);
    // the CPU deadline is the time bound, override or not
    const cut = await v2.projectV2(
      req(many, { weight_espn: 0, n_sims: 2000, pacer: steppingPacer(5), deadline_ms: 20 }),
    );
    expect(cut.partial).toBe(true);
    expect(cut.details).toHaveLength(64);
  });
});
