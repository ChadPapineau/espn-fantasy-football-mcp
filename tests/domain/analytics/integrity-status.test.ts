// integrity-status.test.ts — roadmap C7 Stage A (docs/evals/c7-integrity.md §3 S4/S5, change 11):
// the status ordinals, the strong-disagreement rule and its asymmetry, the S5 team map, pair
// eligibility, the exact binomial tail, the k/n summaries and the system flag that stays silent
// until p0 is calibrated from ≥ 300 pairs. Synthetic ids only.
import { describe, expect, it } from "vitest";
import {
  STATUS_CALIBRATION_MIN_PAIRS,
  STATUS_REPORT_MAX_AGE_MS,
  binomialUpperTail,
  eligibleStatusPair,
  espnStatusOrdinal,
  latestPractice,
  nflTeamDisagrees,
  officialReport,
  officialStatusOrdinal,
  rateOf,
  statusDisagreement,
  statusFindings,
  statusSystemFlag,
  teamFindings,
} from "../../../src/domain/analytics/integrity-status.js";

describe("ordinals", () => {
  it("ESPN: ACTIVE/null 0, Q/DTD 1, D 2, OUT/SUSP 3, IR capped at 3; unknown null", () => {
    expect([null, undefined, "ACTIVE"].map((s) => espnStatusOrdinal(s))).toEqual([0, 0, 0]);
    expect(espnStatusOrdinal("QUESTIONABLE")).toBe(1);
    expect(espnStatusOrdinal("DAY_TO_DAY")).toBe(1);
    expect(espnStatusOrdinal("DOUBTFUL")).toBe(2);
    expect(espnStatusOrdinal("OUT")).toBe(3);
    expect(espnStatusOrdinal("SUSPENSION")).toBe(3);
    expect(espnStatusOrdinal("INJURY_RESERVE")).toBe(3);
    expect(espnStatusOrdinal("PROBABLE")).toBeNull();
  });
  it("official: none 0, Questionable 1, Doubtful 2, Out 3, case-insensitive; a note null", () => {
    expect([null, undefined, "", "None"].map((s) => officialStatusOrdinal(s))).toEqual([
      0, 0, 0, 0,
    ]);
    expect(officialStatusOrdinal(" questionable ")).toBe(1);
    expect(officialStatusOrdinal("Doubtful")).toBe(2);
    expect(officialStatusOrdinal("OUT")).toBe(3);
    expect(officialStatusOrdinal("Note")).toBeNull();
  });
});

describe("strong disagreement (S4)", () => {
  it("ESPN two steps milder than the report is strong; equal agrees; one step is weak", () => {
    expect(
      statusDisagreement({ espn: "ACTIVE", official: "Doubtful", practice_latest: null }),
    ).toBe("strong");
    expect(
      statusDisagreement({ espn: "QUESTIONABLE", official: "Out", practice_latest: null }),
    ).toBe("strong");
    expect(statusDisagreement({ espn: "OUT", official: "Out", practice_latest: null })).toBe(
      "agree",
    );
    expect(
      statusDisagreement({ espn: "QUESTIONABLE", official: "Doubtful", practice_latest: null }),
    ).toBe("weak");
  });
  it("ESPN out while the report lists nothing: strong only after a Full practice (asymmetry)", () => {
    expect(
      statusDisagreement({
        espn: "OUT",
        official: null,
        practice_latest: "Full Participation in Practice",
      }),
    ).toBe("strong");
    expect(
      statusDisagreement({ espn: "OUT", official: null, practice_latest: "Did Not Participate" }),
    ).toBe("weak");
    expect(statusDisagreement({ espn: "OUT", official: null, practice_latest: null })).toBe("weak");
  });
  it("an unknown value on either side is no pair", () => {
    expect(
      statusDisagreement({ espn: "PROBABLE", official: "Out", practice_latest: null }),
    ).toBeNull();
    expect(statusDisagreement({ espn: "OUT", official: "Note", practice_latest: null })).toBeNull();
  });
  it("latestPractice reads the last entry", () => {
    expect(
      latestPractice([
        { day: "Wed", status: "Limited" },
        { day: "Thu", status: "Full" },
      ]),
    ).toBe("Full");
    expect(latestPractice([])).toBeNull();
    expect(latestPractice(null)).toBeNull();
  });
});

describe("S5: ESPN's NFL team against the report's", () => {
  it("maps WSH → WAS and LAR → LA before comparing", () => {
    expect(nflTeamDisagrees("WSH", "WAS")).toBe(false);
    expect(nflTeamDisagrees("LAR", "LA")).toBe(false);
    expect(nflTeamDisagrees("KC", "BUF")).toBe(true);
    expect(nflTeamDisagrees(null, "BUF")).toBeNull();
    expect(nflTeamDisagrees("ZZZ", "BUF")).toBeNull();
  });
});

describe("pair eligibility", () => {
  const at = Date.parse("2026-10-10T12:00:00Z");
  const base = {
    confidence: 1,
    report_week: 5,
    week: 5,
    report_as_of_ms: at - 3600_000,
    at_ms: at,
    kickoff_ms: at + 3600_000,
  };
  it("confidence 1, same week, report ≤ 72 h old, game not kicked off", () => {
    expect(eligibleStatusPair(base)).toBe(true);
    expect(eligibleStatusPair({ ...base, confidence: 0.92 })).toBe(false);
    expect(eligibleStatusPair({ ...base, report_week: 4 })).toBe(false);
    expect(
      eligibleStatusPair({ ...base, report_as_of_ms: at - STATUS_REPORT_MAX_AGE_MS - 1 }),
    ).toBe(false);
    expect(eligibleStatusPair({ ...base, report_as_of_ms: at + 1 })).toBe(false);
    expect(eligibleStatusPair({ ...base, kickoff_ms: at })).toBe(false);
    expect(eligibleStatusPair({ ...base, kickoff_ms: null })).toBe(false);
    expect(eligibleStatusPair({ ...base, report_as_of_ms: Number.NaN })).toBe(false);
  });
});

describe("binomial upper tail", () => {
  it("exact small cases and the edges", () => {
    expect(binomialUpperTail(0, 10, 0.3)).toBe(1);
    expect(binomialUpperTail(11, 10, 0.3)).toBe(0);
    expect(binomialUpperTail(1, 1, 0.25)).toBeCloseTo(0.25, 12);
    expect(binomialUpperTail(2, 2, 0.5)).toBeCloseTo(0.25, 12);
    expect(binomialUpperTail(1, 3, 0.5)).toBeCloseTo(0.875, 12);
    expect(binomialUpperTail(3, 5, 0)).toBe(0);
    expect(binomialUpperTail(3, 5, 1)).toBe(1);
  });
  it("invalid input is NaN", () => {
    expect(binomialUpperTail(1, -1, 0.5)).toBeNaN();
    expect(binomialUpperTail(1, 2.5, 0.5)).toBeNaN();
    expect(binomialUpperTail(1, 5, 1.5)).toBeNaN();
    expect(binomialUpperTail(Number.NaN, 5, 0.5)).toBeNaN();
  });
  it("a large n stays finite", () => {
    const v = binomialUpperTail(600, 20_000, 0.03);
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThanOrEqual(1);
  });
});

describe("summaries and the flag", () => {
  it("statusFindings counts strong pairs, overall and by crosswalk method", () => {
    const { finding, summary } = statusFindings([
      { player_id: 9, method: "id", agreement: "strong" },
      { player_id: 3, method: "id", agreement: "agree" },
      { player_id: 7, method: "match", agreement: "strong" },
      { player_id: 5, method: "override", agreement: "weak" },
    ]);
    expect(finding).toMatchObject({
      code: "status_disagrees_official",
      severity: "soft",
      count: 2,
      examples: [7, 9],
    });
    expect(summary.k).toBe(2);
    expect(summary.n).toBe(4);
    expect(summary.by_method.id).toMatchObject({ k: 1, n: 2 });
    expect(summary.by_method.match).toMatchObject({ k: 1, n: 1 });
    expect(summary.wilson?.[0]).toBeGreaterThan(0);
  });
  it("teamFindings and officialReport", () => {
    const t = teamFindings([
      { player_id: 4, disagrees: true },
      { player_id: 2, disagrees: false },
    ]);
    expect(t.finding).toMatchObject({
      code: "nfl_team_disagrees_official",
      count: 1,
      examples: [4],
    });
    expect(t.summary).toMatchObject({ k: 1, n: 2 });
    const r = officialReport(statusFindings([]).finding, t.finding);
    expect(r.findings.map((f) => f.code)).toEqual(["nfl_team_disagrees_official"]);
    expect(r.checked).toEqual(["status_disagrees_official", "nfl_team_disagrees_official"]);
    expect(officialReport(null, null).unchecked).toHaveLength(2);
    expect(rateOf(0, 0).wilson).toBeNull();
  });
  it("no flag without a calibration of ≥ 300 pairs; with one, the Bonferroni tail decides", () => {
    expect(statusSystemFlag({ k: 30, n: 40, calibration: null, m: 3 })).toBeNull();
    expect(
      statusSystemFlag({
        k: 30,
        n: 40,
        calibration: { k0: 3, n0: STATUS_CALIBRATION_MIN_PAIRS - 1 },
        m: 3,
      }),
    ).toBeNull();
    const cal = { k0: 9, n0: 300 };
    expect(statusSystemFlag({ k: 30, n: 40, calibration: cal, m: 3 })).toBe(true);
    expect(statusSystemFlag({ k: 1, n: 40, calibration: cal, m: 3 })).toBe(false);
    expect(statusSystemFlag({ k: 1, n: 0, calibration: cal, m: 3 })).toBeNull();
    expect(statusSystemFlag({ k: 1, n: 5, calibration: { k0: 400, n0: 300 }, m: 3 })).toBeNull();
  });
});
