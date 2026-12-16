// position-cv-overrides.test.ts — roadmap C17 Stage B (plan 10 §3.3 C9: a re-fitted parameter takes
// effect only once a human runs `eff tune --apply`): a human-applied `position_cv.<POS>` reaches every
// consumer of the positional CV — v1's spread (projectPlayers `cv_overrides`), v2's fallback and C12
// spread (applyTunedOverrides `cv_overrides`), E5's candidate and drop spreads (WaiverRequest
// `cv_overrides`) and the ESPN comparator helper (espnComparatorDist; the comparator E13 serves is
// retro-p3.ts's inline positionCv call, which threads ctx.options.tuned) — and with none
// applied (absent, null, an empty or unrelated document) every one of them is byte-identical to the
// shipped answer. Hostile values (out of bounds, a string, NaN, an inherited key) are never read.
// Synthetic players only.
import { describe, expect, it } from "vitest";
import { POSITION_CV, POSITION_CV_TUNABLE } from "../../../src/domain/analytics/constants.js";
import {
  cvKeyOf,
  positionCv,
  projectPlayers,
  tunedPositionCv,
  type ProjectionRequest,
  type ProjectionTarget,
} from "../../../src/domain/analytics/projection.js";
import { applyTunedOverrides } from "../../../src/domain/analytics/projections-v2/overrides.js";
import { DEFAULT_V2_PARAMS } from "../../../src/domain/analytics/projections-v2/index.js";
import { espnComparatorDist } from "../../../src/domain/analytics/rec.js";
import {
  analyzeWaivers,
  type WaiverCandidateInput,
  type WaiverPlayer,
  type WaiverRequest,
} from "../../../src/domain/analytics/waivers.js";
import {
  bare,
  clockAndRng,
  ELIGIBLE,
  instantPacer,
  POSITION_ID,
  proSchedule,
  referenceRules,
  referenceSettings,
  referenceSlots,
} from "./helpers.js";

const SEASON = 2026;
const WEEKS = Array.from({ length: 17 }, (_, i) => i + 1);

describe("tunedPositionCv / positionCv", () => {
  it("reads an own, finite, in-bounds position_cv.<POS> only", () => {
    expect(tunedPositionCv("RB", { "position_cv.RB": 0.7 })).toBe(0.7);
    expect(tunedPositionCv("TQB", { "position_cv.QB": 0.45 })).toBe(0.45);
    for (const v of [5, -1, "0.4", Number.NaN, Number.POSITIVE_INFINITY, 0.1999, 1.2001, null])
      expect(tunedPositionCv("QB", { "position_cv.QB": v as number })).toBeNull();
    const inherited = Object.create({ "position_cv.RB": 0.7 }) as Record<string, number>;
    expect(tunedPositionCv("RB", inherited)).toBeNull();
    expect(tunedPositionCv("D/ST", { "position_cv.D/ST": 0.7 })).toBeNull();
    expect(tunedPositionCv("__proto__", { "position_cv.__proto__": 0.7 })).toBeNull();
    expect(tunedPositionCv("RB", null)).toBeNull();
    expect(tunedPositionCv("RB", undefined)).toBeNull();
    expect(cvKeyOf("TQB")).toBe("QB");
    expect(cvKeyOf("HC")).toBeNull();
    expect(POSITION_CV_TUNABLE.positions).toEqual(["QB", "RB", "WR", "TE", "K"]);
  });

  it("a tuned QB value replaces the format-aware formula (and its clamp); other names are inert", () => {
    const s = referenceSettings(6);
    const shipped = positionCv("QB", 1, s);
    expect(shipped).toBeGreaterThan(0.39);
    expect(positionCv("QB", 1, s, { "position_cv.QB": 0.9 })).toBe(0.9);
    expect(positionCv("QB", 1, s, { "position_cv.RB": 0.9, weight_espn: 0.5 })).toBe(shipped);
    expect(positionCv("RB", 2, s, {})).toBe(POSITION_CV.RB);
    expect(positionCv("D/ST", 16, s, { "position_cv.QB": 0.9 })).toBe(POSITION_CV["D/ST"]);
  });
});

function target(over: Partial<ProjectionTarget> = {}): ProjectionTarget {
  return {
    player_id: 101,
    gsis_id: null,
    name: bare("Player 101"),
    position: "RB",
    position_id: 2,
    pro_team_id: 1,
    injury_status: "ACTIVE",
    espn_week: 14,
    espn_ros: 160,
    trailing: [],
    ...over,
  };
}

function request(over: Partial<ProjectionRequest> = {}): ProjectionRequest {
  const { clock, rng } = clockAndRng("2026-10-01T12:00:00.000Z");
  return {
    targets: [
      target(),
      target({ player_id: 102, position: "QB", position_id: 1, espn_week: 21 }),
      target({ player_id: 103, position: "WR", position_id: 3, espn_week: 0 }),
    ],
    season: SEASON,
    horizon: "week",
    week: 5,
    final_week: 17,
    settings: referenceSettings(),
    schedule: proSchedule(SEASON, WEEKS),
    clock,
    rng,
    pacer: instantPacer,
    deadline_ms: null,
    n_sims: 1000,
    ...over,
  };
}

describe("E1 v1-ensemble reads cv_overrides", () => {
  it("absent, null, {} or an unrelated document: byte-identical to the shipped answer", async () => {
    const base = JSON.stringify(await projectPlayers(request()));
    for (const cv_overrides of [null, {}, { weight_espn: 0.75, "matchup_beta.RB": 0.3 }])
      expect(JSON.stringify(await projectPlayers(request({ cv_overrides })))).toBe(base);
  });

  it("position_cv.RB widens the RB spread only; the means stay ESPN's", async () => {
    const a = await projectPlayers(request());
    const b = await projectPlayers(request({ cv_overrides: { "position_cv.RB": 1.1 } }));
    const rb = (o: typeof a) => o.data.projections[0]?.weeks[0]?.points;
    const qb = (o: typeof a) => o.data.projections[1]?.weeks[0]?.points;
    expect(rb(b)?.mean).toBe(rb(a)?.mean);
    expect((rb(b)?.p90 ?? 0) - (rb(b)?.p10 ?? 0)).toBeGreaterThan(
      (rb(a)?.p90 ?? 0) - (rb(a)?.p10 ?? 0),
    );
    expect(b.players[0]?.weeks[0]?.cv).toBe(1.1);
    expect(qb(b)).toEqual(qb(a));
  });
});

describe("v2 recognises position_cv.<POS>", () => {
  it("applied and passed as cv_overrides, never ignored; out-of-bounds ignored; params unchanged", () => {
    const t = applyTunedOverrides(DEFAULT_V2_PARAMS, {
      "position_cv.RB": 0.7,
      "position_cv.QB": 0.45,
      "position_cv.WR": 5,
      "position_cv.TE": Number.NaN,
    });
    expect(t.cv_overrides).toEqual({ "position_cv.QB": 0.45, "position_cv.RB": 0.7 });
    expect(t.applied).toEqual(["position_cv.QB", "position_cv.RB"]);
    expect(t.ignored).toEqual(["position_cv.TE", "position_cv.WR"]);
    expect(t.params).toEqual(DEFAULT_V2_PARAMS);
    expect(applyTunedOverrides(DEFAULT_V2_PARAMS, {}).cv_overrides).toEqual({});
  });
});

describe("the retrospective's ESPN comparator", () => {
  it("takes a tuned CV; none applied → the shipped Dist", () => {
    const s = referenceSettings();
    const shipped = espnComparatorDist(12, "WR", 3, s);
    expect(espnComparatorDist(12, "WR", 3, s, null)).toEqual(shipped);
    expect(espnComparatorDist(12, "WR", 3, s, {})).toEqual(shipped);
    const tuned = espnComparatorDist(12, "WR", 3, s, { "position_cv.WR": 1 });
    expect(tuned?.mean).toBe(shipped?.mean);
    expect((tuned?.p90 ?? 0) - (tuned?.p10 ?? 0)).toBeGreaterThan(
      (shipped?.p90 ?? 0) - (shipped?.p10 ?? 0),
    );
  });
});

describe("E5 waivers read cv_overrides", () => {
  const WEEK = 4;
  const WWEEKS = Array.from({ length: 14 }, (_, i) => WEEK + i);
  const SLOT = { QB: 0, RB: 2, WR: 4, TE: 6, FLEX: 23, DST: 16, K: 17, BE: 20, IR: 21 } as const;
  const p = (id: number, position: string, perWeek: number, slot: number): WaiverPlayer => ({
    player_id: id,
    gsis_id: null,
    name: bare(`Player ${String(id)}`),
    position,
    position_id: POSITION_ID[position] ?? 1,
    eligible_slot_ids: ELIGIBLE[position] ?? [20],
    injury_status: null,
    pro_team_id: (id % 32) + 1,
    slot_id: slot,
    locked: false,
    droppable: true,
    weekly: WWEEKS.map(() => perWeek),
    percent_owned: 10,
  });
  const c = (id: number, position: string, perWeek: number): WaiverCandidateInput => ({
    ...p(id, position, perWeek, SLOT.BE),
    status: "WAIVERS",
    waiver_process_date: null,
    percent_change: 1.5,
  });
  const req = (over: Partial<WaiverRequest> = {}): WaiverRequest => ({
    roster: referenceSlots(),
    rules: referenceRules(),
    league_size: 10,
    week: WEEK,
    weeks: WWEEKS,
    mine: [
      p(1, "QB", 18, SLOT.QB),
      p(2, "RB", 14, SLOT.RB),
      p(3, "RB", 10, SLOT.RB),
      p(4, "WR", 12, SLOT.WR),
      p(5, "WR", 8, SLOT.WR),
      p(6, "TE", 8, SLOT.TE),
      p(7, "RB", 7.5, SLOT.FLEX),
      p(8, "D/ST", 7, SLOT.DST),
      p(9, "K", 8, SLOT.K),
      p(10, "RB", 6, SLOT.BE),
      p(11, "WR", 5, SLOT.BE),
      p(12, "WR", 4, SLOT.BE),
    ],
    candidates: [c(101, "WR", 14), c(102, "RB", 10.5), c(104, "QB", 18.3)],
    k: 2,
    rivals: Array.from({ length: 9 }, (_, i) => ({
      team_id: i + 2,
      waiver_rank: i < 1 ? 1 : i + 2,
      ir_blocked: false,
    })),
    clock: clockAndRng("2026-10-06T20:00:00.000Z").clock,
    pacer: instantPacer,
    ...over,
  });

  it("none applied → byte-identical; position_cv.WR moves the WR candidate's spread only", async () => {
    for (const settings of [undefined, referenceSettings()]) {
      const s = settings === undefined ? {} : { settings };
      const base = await analyzeWaivers(req(s));
      for (const cv_overrides of [null, {}, { weight_espn: 0.5 }])
        expect(JSON.stringify(await analyzeWaivers(req({ ...s, cv_overrides })))).toBe(
          JSON.stringify(base),
        );
      const tuned = await analyzeWaivers(req({ ...s, cv_overrides: { "position_cv.WR": 1.2 } }));
      const of = (o: typeof base, id: number) =>
        o.data.candidates.find((x) => x.player_id === id)?.value;
      const wr0 = of(base, 101);
      const wr1 = of(tuned, 101);
      expect(wr1?.mean).toBe(wr0?.mean);
      expect((wr1?.p90 ?? 0) - (wr1?.p10 ?? 0)).toBeGreaterThan((wr0?.p90 ?? 0) - (wr0?.p10 ?? 0));
      expect(of(tuned, 102)).toEqual(of(base, 102));
    }
  });
});
