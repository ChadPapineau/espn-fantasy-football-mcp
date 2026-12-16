// espn-zero.test.ts — roadmap C12 Stage 2 in E1 v2 and the merge (design C12 §4 unit tests 2, 8,
// 14; changes 3, 4, 11, 12): v2 never decides from its own designation — only a target carrying v1's
// decision (V2Target.espn_zero) is overridden, at p = the practice cell's P(active) discounted (the
// cells keep their order), mean p · blend(its own active points, ESPN's rate) · h, reached through
// the existing anchor at weight 1 while the label reports weight_espn 0; an anchor that cannot carry
// it falls back to the positional CV, said. mergeV2 serves v2's override (its numbers replace v1's
// assumption), drops v1's when v2 did not apply one, and keeps v1 for a player v2 did not model; the
// stored trace marks the week (store-only). Everything else is byte-identical with the field absent.
// Synthetic games; deterministic seeds; no network.
import { describe, expect, it } from "vitest";
import { fixedClock, seededRng } from "../../../../src/domain/clock.js";
import { ESPN_ZERO_Q, LINEUP } from "../../../../src/domain/analytics/constants.js";
import {
  ESPN_ZERO_DRIVER,
  ESPN_ZERO_LATE,
  ESPN_ZERO_NO_RATE,
  discountP,
} from "../../../../src/domain/analytics/espn-zero.js";
import {
  projectPlayers,
  type ProjectedWeek,
  type ProjectionOutcome,
} from "../../../../src/domain/analytics/projection.js";
import { P_ACTIVE_V2 } from "../../../../src/domain/analytics/projections-v2/constants.js";
import { activePoints } from "../../../../src/domain/analytics/projections-v2/ensemble.js";
import { projectV2 } from "../../../../src/domain/analytics/projections-v2/project.js";
import type { V2Request, V2Target } from "../../../../src/domain/analytics/projections-v2/types.js";
import {
  ESPN_ZERO_TRACE_KEY,
  SERVED_DIST_KEY,
  mergeV2,
  storeProjections,
} from "../../../../src/mcp/tools/projection-v2.js";
import type { ToolContext } from "../../../../src/mcp/define.js";
import { bare, instantPacer, POSITION_ID, proSchedule } from "../helpers.js";
import { rbGame, settings, target, teamSeason, wrGame } from "./helpers/synthetic.js";

const NOW = "2025-11-01T12:00:00Z";
const KICK = Date.parse("2025-11-02T18:00:00Z");
const H = ESPN_ZERO_Q.active_haircut;
const K = ESPN_ZERO_Q.shrink_k;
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
  n_sims: 1000,
  ...over,
});

describe("v2 applies v1's decision with its own active points", () => {
  it("test 1 (v2): p discounted, the mean p · blend · h anchored, weight_espn 0, labels", async () => {
    const out = await projectV2(req([qWr(), rb]));
    const d = out.details.find((x) => x.player_id === qWr().player_id)!;
    const z = d.espn_zero!;
    const own = activePoints(d.expectation!, settings());
    const mu = (3 * own + K * 12) / (3 + K);
    const p = Number(discountP(P_ACTIVE_V2["Questionable|LP"] ?? 0).toFixed(3));
    expect(z.p).toBe(p);
    expect(d.p_active).toBe(p);
    expect(z.source).toBe("blend");
    expect(z.mu_active).toBeCloseTo(mu, 3);
    expect(z.mean).toBeCloseTo(p * mu * H, 10);
    expect(z.decided_by_ms).toBe(KICK - LINEUP.inactivesLeadMs);
    const proj = out.data.projections.find((x) => x.player_id === qWr().player_id)!;
    const w = proj.weeks[0]!;
    expect(w.points.mean).toBeCloseTo(z.mean, 2);
    expect(w.points.basis).toBe("player_sim");
    expect(w.inputs.espn).toBe(0);
    expect(w.inputs.weight_espn).toBe(0);
    expect(d.weight_espn).toBe(0);
    expect(w.p_active).toBe(p);
    expect(proj.drivers[0]).toEqual({
      name: ESPN_ZERO_DRIVER,
      contribution: Number(z.mean.toFixed(2)),
    });
    expect(proj.assumptions.filter((a) => a.text.startsWith("ESPN projects 0 while"))).toHaveLength(
      1,
    );
    expect(proj.assumptions).not.toContainEqual(ESPN_ZERO_LATE);
  });

  it("test 2: the practice cells keep their order after the discount", async () => {
    const pOf = async (practice: string | null): Promise<number> => {
      const out = await projectV2(
        req([qWr({ availability: { designation: "QUESTIONABLE", practice } })]),
      );
      return out.details[0]!.p_active;
    };
    const dnp = await pOf("Did Not Participate In Practice");
    const lp = await pOf("Limited Participation in Practice");
    const none = await pOf(null);
    const fp = await pOf("Full Participation in Practice");
    expect(dnp).toBeLessThan(lp);
    expect(lp).toBeLessThan(none);
    expect(none).toBeLessThan(fp);
  });

  it("test 8: without v1's decision v2 serves ESPN's 0 whatever its own designation says", async () => {
    for (const availability of [
      { designation: "Questionable", practice: "Limited" },
      { designation: "QUESTIONABLE", practice: null },
      { designation: "GAME_TIME_DECISION", practice: null },
    ]) {
      const out = await projectV2(req([qWr({ espn_zero: null, availability })]));
      const w = out.data.projections[0]!.weeks[0]!;
      expect(w.points.mean).toBe(0);
      expect(out.details[0]!.espn_zero).toBeUndefined();
    }
  });

  it("the field null or absent is byte-identical; the other players never move", async () => {
    const absent = target(
      "WR",
      weeks.map((w) => wrGame(w)),
      { espn_mean: 0, availability: qWr().availability },
    );
    const a = await projectV2(req([absent, rb]));
    const b = await projectV2(req([{ ...absent, espn_zero: null }, rb]));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    const c = await projectV2(req([qWr(), rb]));
    const rbOf = (o: typeof a) =>
      JSON.stringify(o.data.projections.find((x) => x.position === "RB"));
    expect(rbOf(c)).toBe(rbOf(a));
  });

  it("with weight_espn tuned to 0, an overridden player still never moves another's output", async () => {
    const absent = target(
      "WR",
      weeks.map((w) => wrGame(w)),
      { espn_mean: 0, availability: qWr().availability },
    );
    // the most targets a call takes (64): the sample-sharing cap binds once runs are doubled
    // counting the override's anchored run there would halve every other player's samples
    const rbs = Array.from({ length: 63 }, (_, i) => ({
      ...rb,
      player_id: 5000 + i,
      gsis_id: `00-00${String(90000 + i)}`,
    }));
    const a = await projectV2(req([absent, ...rbs], { weight_espn: 0, n_sims: 2000 }));
    const c = await projectV2(req([qWr(), ...rbs], { weight_espn: 0, n_sims: 2000 }));
    const rbOf = (o: typeof a) =>
      JSON.stringify(o.data.projections.filter((x) => x.position === "RB"));
    expect(rbOf(c)).toBe(rbOf(a));
    expect(c.data.completed_samples).toBe(a.data.completed_samples);
    // the override itself still applies at weight 0 (its anchored run is its own)
    expect(c.details.find((x) => x.player_id === qWr().player_id)!.espn_zero).toBeDefined();
  });

  it("inputs.own keeps its meaning: the own simulation runs at the designation's P(active)", async () => {
    const absent = target(
      "WR",
      weeks.map((w) => wrGame(w)),
      { espn_mean: 0, availability: qWr().availability },
    );
    const a = await projectV2(req([absent]));
    const c = await projectV2(req([qWr()]));
    // same expectation, same rng fork, same p: the own-simulation mean is unchanged
    expect(c.details[0]!.own).toEqual(a.details[0]!.own);
    expect(c.data.projections[0]!.weeks[0]!.inputs.own).toBe(
      a.data.projections[0]!.weeks[0]!.inputs.own,
    );
    // while the served P(active) is the discounted one
    expect(c.details[0]!.p_active).toBeLessThan(a.details[0]!.p_active);
  });

  it("a ruled-out designation in v2 keeps 0 (no override); a late read adds the warning", async () => {
    const out = await projectV2(
      req([qWr({ availability: { designation: "OUT", practice: null } })]),
    );
    expect(out.data.projections[0]!.weeks[0]!.points.mean).toBe(0);
    expect(out.details[0]!.espn_zero).toBeUndefined();
    const late = await projectV2(req([qWr()], { clock: fixedClock("2025-11-02T17:00:00Z") }));
    expect(late.data.projections[0]!.assumptions).toContainEqual(ESPN_ZERO_LATE);
  });

  it("an anchor that cannot carry the mean falls back to X = B·Y (zero mass 1 − p), said", async () => {
    const out = await projectV2(
      req([qWr({ espn_zero: { r_espn: 39, w_sum: 0.1, kickoff_ms: KICK } })]),
    );
    const w = out.data.projections[0]!.weeks[0]!;
    const z = out.details[0]!.espn_zero!;
    expect(w.points.basis).toBe("position_cv");
    expect(w.points.mean).toBeCloseTo(z.mean, 2);
    // the served zero mass is the reported P(active)'s complement, never 0 (the design's property d)
    expect(w.p_active).toBe(z.p);
    expect(w.points.p_zero).toBeCloseTo(1 - z.p, 3);
    expect(w.points.p_zero).toBeGreaterThan(0);
    // quantiles at or below 1 − p are 0; the upper ones are his points if active
    for (const [q, v] of [
      [0.1, w.points.p10],
      [0.25, w.points.p25],
      [0.5, w.points.p50],
      [0.75, w.points.p75],
      [0.9, w.points.p90],
    ] as const)
      if (q <= 1 - z.p) expect(v, String(q)).toBe(0);
      else expect(v, String(q)).toBeGreaterThan(0);
    const texts = out.data.projections[0]!.assumptions.map((a) => a.text);
    expect(
      texts.some((t) =>
        t.startsWith("the opportunity simulation could not carry the estimate for ESPN's 0"),
      ),
    ).toBe(true);
    // never the ensemble fallback's text (it speaks of ESPN's projection agreeing)
    expect(texts.some((t) => t.includes("ESPN's projection agree more closely"))).toBe(false);
  });

  it("no positive rate in v2 (no ESPN rate, own active points 0): kept at ESPN's 0", async () => {
    // a scoring with no rule: every line scores 0, so v2's own active points are 0
    const none = { ...settings(), rules: [] };
    const out = await projectV2(
      req([qWr({ espn_zero: { r_espn: null, w_sum: 3, kickoff_ms: KICK } })], { settings: none }),
    );
    const d = out.details[0]!;
    expect(d.skipped).toBeNull();
    expect(d.espn_zero).toBeUndefined();
    expect(out.data.projections[0]!.weeks[0]!.points.mean).toBe(0);
    expect(d.p_active).toBe(P_ACTIVE_V2["Questionable|LP"]);
    expect(out.data.projections[0]!.assumptions).toContainEqual(ESPN_ZERO_NO_RATE);
  });
});

describe("mergeV2 and the stored trace (test 14)", () => {
  const SEASON = 2025;
  const at = "2025-10-30T12:00:00.000Z";
  async function v1(): Promise<ProjectionOutcome> {
    return projectPlayers({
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
          espn_ros: 96,
          trailing: [],
        },
        {
          player_id: 77,
          gsis_id: null,
          name: bare("Player K"),
          position: "K",
          position_id: POSITION_ID.K ?? 5,
          pro_team_id: 3,
          injury_status: "QUESTIONABLE",
          espn_week: 0,
          espn_ros: 72,
          trailing: [],
        },
      ],
      season: SEASON,
      horizon: "week",
      week: 9,
      final_week: 17,
      settings: settings(),
      schedule: proSchedule(
        SEASON,
        Array.from({ length: 18 }, (_, i) => i + 1),
      ),
      clock: fixedClock(at),
      rng: seededRng(5),
      pacer: instantPacer,
      deadline_ms: null,
      n_sims: 1000,
      espn_zero_mode: "estimate",
    });
  }

  it("v2's override is served and its assumption replaces v1's; K keeps v1's override", async () => {
    const one = await v1();
    const w0 = one.players[0]!.weeks[0]!;
    const z1 = w0.espn_zero!;
    expect(z1).toBeDefined();
    const out = await projectV2(
      req(
        [qWr({ espn_zero: { r_espn: z1.r_espn, w_sum: z1.w_sum, kickoff_ms: w0.kickoff_ms! } })],
        {
          clock: fixedClock(at),
        },
      ),
    );
    const merged = mergeV2(one, { outcome: out, skipped: new Map() }, false);
    const pp = merged.players[0]!;
    const d = out.details[0]!;
    expect(pp.weeks[0]!.dist).toEqual(d.dist);
    expect(pp.weeks[0]!.p_active).toBe(d.p_active);
    expect(pp.weeks[0]!.espn_zero).toMatchObject({
      ...d.espn_zero,
      assumption_text: z1.assumption_text,
    });
    const texts = pp.projection.assumptions.map((a) => a.text);
    expect(texts).not.toContain(z1.assumption_text);
    expect(texts.filter((t) => t.startsWith("ESPN projects 0 while"))).toHaveLength(1);
    expect(pp.projection.drivers.map((x) => x.name)).toContain(ESPN_ZERO_DRIVER);
    expect(pp.projection.weeks[0]!.inputs.weight_espn).toBe(0);
    // K is not modelled by v2: v1's override stands untouched
    expect(merged.players[1]).toBe(one.players[1]);
    expect(merged.players[1]!.weeks[0]!.espn_zero).toBeDefined();
  });

  it("v2 not applying the override (ruled out there) leaves no override label behind", async () => {
    const one = await v1();
    const w0 = one.players[0]!.weeks[0]!;
    const out = await projectV2(
      req([qWr({ availability: { designation: "OUT", practice: null } })], {
        clock: fixedClock(at),
      }),
    );
    const merged = mergeV2(one, { outcome: out, skipped: new Map() }, false);
    const pp = merged.players[0]!;
    expect(pp.weeks[0]!.espn_zero).toBeUndefined();
    expect(Object.keys(pp.weeks[0]!)).not.toContain("espn_zero");
    const texts = pp.projection.assumptions.map((a) => a.text);
    expect(texts).not.toContain(w0.espn_zero!.assumption_text);
    expect(texts).not.toContain(ESPN_ZERO_LATE.text);
  });

  it("the stored first-week trace marks an overridden week, and only it", async () => {
    const one = await v1();
    const rows: { trace: Readonly<Record<string, unknown>> }[] = [];
    const ctx = {
      pacer: { ...instantPacer, throwIfCancelled: () => undefined },
      services: {
        clock: fixedClock(at),
        projections: {
          put: (r: { trace: Readonly<Record<string, unknown>> }) => {
            rows.push(r);
            return { written: true };
          },
        },
      },
    } as unknown as ToolContext;
    // the kicker's week without the override (a healthy week as mode espn stores it)
    const { espn_zero: _z, ...healthy } = one.players[1]!.weeks[0]!;
    const plain: ProjectedWeek = healthy;
    const stored = await storeProjections(
      ctx,
      {
        ...one,
        players: [
          one.players[0]!,
          {
            ...one.players[1]!,
            weeks: [plain],
          },
        ],
      },
      null,
      SEASON,
      9,
      [],
    );
    expect(stored).toBe(2);
    const z = one.players[0]!.weeks[0]!.espn_zero!;
    expect(rows[0]!.trace[ESPN_ZERO_TRACE_KEY]).toEqual({
      p: z.p,
      mu_active: z.mu_active,
      mean: z.mean,
      r_espn: z.r_espn,
      w_sum: z.w_sum,
      source: z.source,
      decided_by_ms: z.decided_by_ms,
    });
    expect(Object.keys(rows[0]!.trace)).toEqual([SERVED_DIST_KEY, ESPN_ZERO_TRACE_KEY]);
    expect(Object.keys(rows[1]!.trace)).toEqual([SERVED_DIST_KEY]);
    expect(Object.keys(plain)).not.toContain("espn_zero");
  });
});
