// opponent-lineup-rate.test.ts — roadmap C35 Stage 1b (scripts/research/opponent-lineup-rate.ts):
// the offline measurement of how often a manager plays his best lineup. Synthetic team-weeks pin the
// per-week reading (best = set, a benched better player, a bye starter, unknown pro games, a missing
// projection or actual); the Wilson interval against known values; the summary's arithmetic; the
// CLI's usage exit; and the run over the committed held-out seasons (fixtures only, no network):
// deterministic, internally consistent, ids never printed.
import { describe, expect, it } from "vitest";
import {
  formatSummary,
  main,
  measureHistory,
  measureTeamWeek,
  summarise,
  teamsPlaying,
  wilson95,
  type RateEntry,
  type RateRow,
  type RateTeamWeek,
} from "../../scripts/research/opponent-lineup-rate.js";
import { ELIGIBLE, referenceSlots } from "../domain/analytics/helpers.js";

const e = (
  id: number,
  pos: string,
  slot: number,
  projected: number | null,
  actual: number | null,
  team = id,
): RateEntry => ({
  player_id: id,
  position: pos,
  eligible_slot_ids: ELIGIBLE[pos] ?? [],
  pro_team_id: team,
  slot_id: slot,
  projected,
  actual,
});

/** A full lineup as played plus a bench RB (projected `benchRb`, actual `benchActual`). */
function week(
  benchRb: number,
  benchActual: number,
  playing: Set<number> | null = null,
): RateTeamWeek {
  return {
    season: 2025,
    week: 3,
    team_id: 1,
    roster: referenceSlots(),
    teams_playing: playing,
    entries: [
      e(1, "QB", 0, 20, 18),
      e(2, "RB", 2, 14, 10),
      e(3, "RB", 2, 12, 20),
      e(4, "WR", 4, 13, 13),
      e(5, "WR", 4, 11, 9),
      e(6, "TE", 6, 9, 4),
      e(7, "WR", 23, 10, 6),
      e(8, "D/ST", 16, 7, 7),
      e(9, "K", 17, 8, 8),
      e(10, "RB", 20, benchRb, benchActual),
    ],
  };
}

describe("measureTeamWeek", () => {
  it("the played lineup is his best: no gap", () => {
    const r = measureTeamWeek(week(5, 30));
    expect(r.set_is_best).toBe(true);
    expect(r.ties_best).toBe(true);
    expect(r.mu_gap).toBe(0);
    expect(r.real_gap).toBe(0);
    expect(r.mu_set).toBe(104);
    expect(r.issues).toEqual({});
  });

  it("a better bench RB: the projected gap and the realised gap, either sign", () => {
    const r = measureTeamWeek(week(15, 2));
    expect(r.set_is_best).toBe(false);
    expect(r.ties_best).toBe(false);
    // he replaces the 10-point FLEX WR (actual 6)
    expect(r.mu_gap).toBe(5);
    expect(r.real_gap).toBe(-4);
    expect(measureTeamWeek(week(15, 12)).real_gap).toBe(6);
  });

  it("a starter whose NFL team has no game: no_game only when the week's games are known", () => {
    const playing = new Set(Array.from({ length: 10 }, (_, i) => i + 1).filter((t) => t !== 1));
    const known = measureTeamWeek({
      ...week(5, 0, playing),
      entries: [
        ...week(5, 0).entries.map((x) =>
          x.player_id === 1 ? { ...x, projected: 0, actual: null } : x,
        ),
        e(11, "QB", 20, 15, 12),
      ],
    });
    expect(known.issues).toEqual({ no_game: 1 });
    expect(known.mu_gap).toBe(15);
    expect(known.real_gap).toBe(12);
    const unknown = measureTeamWeek({
      ...week(5, 0, null),
      entries: week(5, 0).entries.map((x) => (x.player_id === 1 ? { ...x, projected: 0 } : x)),
    });
    expect(unknown.issues).toEqual({ zero_projection: 1 });
  });

  it("a missing projection reads 0 and a missing actual reads 0; an equal-value alternate ties", () => {
    const r = measureTeamWeek({
      ...week(10, 6),
      entries: week(10, 6).entries.map((x) => (x.player_id === 5 ? { ...x, projected: null } : x)),
    });
    expect(r.issues).toEqual({ zero_projection: 1 });
    expect(r.mu_gap).toBe(10);
    const tie = measureTeamWeek(week(10, 6));
    // the bench RB projects 10 like the FLEX WR: the stay bonus keeps the set lineup
    expect(tie.set_is_best).toBe(true);
    expect(tie.ties_best).toBe(true);
  });
});

describe("wilson95 and summarise", () => {
  it("known Wilson intervals; degenerate counts stay in [0, 1]", () => {
    expect(wilson95(50, 100)).toEqual([0.4038, 0.5962]);
    expect(wilson95(0, 10)).toEqual([0, 0.2775]);
    expect(wilson95(10, 10)).toEqual([0.7225, 1]);
    expect(wilson95(0, 0)).toEqual([0, 1]);
  });

  it("rates, quantiles, issues and seasons add up", () => {
    const row = (season: number, best: boolean, mu: number, real: number): RateRow => ({
      season,
      week: 1,
      team_id: 1,
      set_is_best: best,
      ties_best: best,
      mu_set: 100,
      mu_best: 100 + mu,
      mu_gap: mu,
      real_set: 90,
      real_best: 90 + real,
      real_gap: real,
      issues: best ? {} : { empty_seat: 1 },
    });
    const s = summarise([
      row(2024, true, 0, 0),
      row(2024, false, 2, -3),
      row(2025, false, 8, 5),
      row(2025, true, 0, 0),
    ]);
    expect(s.team_weeks).toBe(4);
    expect(s.set_is_best).toMatchObject({ count: 2, rate: 0.5 });
    expect(s.mu_gap).toEqual({
      mean: 2.5,
      median: 0,
      p90: 8,
      share_over_1: 0.5,
      share_over_5: 0.25,
    });
    expect(s.real_gap).toEqual({
      mean: 0.5,
      median: 0,
      share_positive: 0.25,
      share_negative: 0.25,
    });
    expect(s.issues).toEqual({ empty_seat: 2 });
    expect(s.by_season).toEqual([
      { season: 2024, team_weeks: 2, set_is_best_rate: 0.5 },
      { season: 2025, team_weeks: 2, set_is_best_rate: 0.5 },
    ]);
    expect(summarise([]).team_weeks).toBe(0);
    expect(summarise([]).mu_gap.mean).toBe(0);
    expect(formatSummary(summarise([]))).toContain("seat issues: none");
  });

  it("teamsPlaying: the week's two sides of every game, or null when none is listed", () => {
    const g = (week: number, home: number, away: number) =>
      ({ week, home_pro_team_id: home, away_pro_team_id: away }) as never;
    expect(teamsPlaying({ games: [g(1, 1, 2), g(1, 3, 4), g(2, 5, 6)] }, 1)).toEqual(
      new Set([1, 2, 3, 4]),
    );
    expect(teamsPlaying({ games: [g(1, 1, 2)] }, 9)).toBeNull();
  });
});

describe("the run over the committed held-out seasons (fixtures only)", () => {
  it("is deterministic and consistent: a best lineup has no gap; seasons sum to the total", () => {
    const a = measureHistory();
    const b = measureHistory();
    expect(a).toEqual(b);
    const s = a.summary;
    expect(s.team_weeks).toBeGreaterThan(100);
    expect(s.by_season.reduce((t, x) => t + x.team_weeks, 0)).toBe(s.team_weeks);
    expect(s.set_is_best.rate).toBeGreaterThan(0);
    expect(s.set_is_best.rate).toBeLessThan(1);
    expect(s.set_is_best.wilson95[0]).toBeLessThanOrEqual(s.set_is_best.rate);
    expect(s.set_is_best.wilson95[1]).toBeGreaterThanOrEqual(s.set_is_best.rate);
    expect(s.ties_best.count).toBeGreaterThanOrEqual(s.set_is_best.count);
    for (const r of a.rows) {
      if (r.set_is_best) {
        expect(r.mu_gap).toBe(0);
        expect(r.real_gap).toBe(0);
      }
      expect(r.mu_gap).toBeCloseTo(r.mu_best - r.mu_set, 3);
    }
  });

  it("the CLI prints the summary (text or JSON), never a team id; anything else is usage (2)", () => {
    const out: string[] = [];
    expect(main([], (s) => out.push(s))).toBe(0);
    expect(out.join("")).toMatch(/^held-out team-weeks: \d+\n/);
    expect(out.join("")).not.toMatch(/team_id/);
    const js: string[] = [];
    expect(main(["--json"], (s) => js.push(s))).toBe(0);
    const parsed = JSON.parse(js.join("")) as Record<string, unknown>;
    expect(Object.keys(parsed)).toContain("set_is_best");
    expect(js.join("")).not.toMatch(/team_id/);
    // usage goes to stderr only: nothing on stdout, so `--json` output is never mixed with it
    for (const argv of [
      ["--league", "1"],
      ["--json", "--extra"],
    ]) {
      const badOut: string[] = [];
      const badErr: string[] = [];
      expect(
        main(
          argv,
          (s) => badOut.push(s),
          (s) => badErr.push(s),
        ),
      ).toBe(2);
      expect(badOut, argv.join(" ")).toEqual([]);
      expect(badErr.join(""), argv.join(" ")).toMatch(/^usage:/);
    }
  });
});
