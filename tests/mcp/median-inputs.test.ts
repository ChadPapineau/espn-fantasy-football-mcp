// median-inputs.test.ts — the season inputs under EFF_MEDIAN_GAME (roadmap C25 Stage 2b; design C25
// §1 p1-common.ts, §5 "add_past"; changelog §R21, R21-1): `off` returns exactly the inputs the code
// before C25 built (no `games_played`, nothing added, `median_state` null); `auto` changes nothing
// unless the standings count two results a week; `on` in a league whose standings count one result
// per game starts from H2H plus the past median results rebuilt from the scores and divides by the
// H2H games; a lagging standings view leaves the period it has not counted out of both; "mixed"
// warns and adds nothing; `withMedianNotes` passes an outcome through untouched when the median game
// is off. A synthetic 4-team league, placeholders only. Pure (no server).
import { describe, expect, it } from "vitest";
import type { LeagueRules, Matchup, Standings } from "../../src/domain/league/types.js";
import type { SeasonSimOutcome } from "../../src/domain/analytics/seeding.js";
import { seasonInputs, withMedianNotes } from "../../src/mcp/tools/p1-common.js";
import { referenceRules } from "../domain/analytics/helpers.js";

const decided = (period: number, h: number, a: number, hp: number, ap: number): Matchup =>
  ({
    matchup_id: period * 10 + h,
    matchup_period: period,
    playoff_tier: null,
    winner: hp > ap ? "HOME" : hp < ap ? "AWAY" : "TIE",
    is_bye: false,
    home: { team_id: h, points: hp, points_by_week: {} },
    away: { team_id: a, points: ap, points_by_week: {} },
  }) as unknown as Matchup;
const open = (period: number, h: number, a: number): Matchup =>
  ({
    matchup_id: period * 10 + h,
    matchup_period: period,
    playoff_tier: null,
    winner: "UNDECIDED",
    is_bye: false,
    home: { team_id: h, points: null, points_by_week: {} },
    away: { team_id: a, points: null, points_by_week: {} },
  }) as unknown as Matchup;

// periods 1–3 decided; 4 open. H2H: 1 3-0, 2 1-2, 3 2-1, 4 0-3.
// median (top two each period): p1 1 (120), 3 (110); p2 1 (100), 2 (105); p3 3 (130), 1 (115)
const MATCHUPS: Matchup[] = [
  decided(1, 1, 2, 120, 90),
  decided(1, 3, 4, 110, 80),
  decided(2, 1, 3, 100, 95),
  decided(2, 2, 4, 105, 70),
  decided(3, 1, 4, 115, 60),
  decided(3, 2, 3, 85, 130),
  open(4, 1, 2),
  open(4, 3, 4),
];
const H2H = { 1: [3, 0], 2: [1, 2], 3: [2, 1], 4: [0, 3] } as const;
const MEDIAN = { 1: [3, 0], 2: [1, 2], 3: [2, 1], 4: [0, 3] } as const;
const PF = { 1: 335, 2: 280, 3: 335, 4: 210 } as const;
const PA = { 1: 245, 2: 315, 3: 285, 4: 330 } as const;

type Rec = Readonly<Record<1 | 2 | 3 | 4, readonly [number, number]>>;
function standings(...recs: Rec[]): Standings {
  return {
    teams: ([1, 2, 3, 4] as const).map((id) => ({
      team_id: id,
      division_id: null,
      wins: recs.reduce((s, r) => s + r[id][0], 0),
      losses: recs.reduce((s, r) => s + r[id][1], 0),
      ties: 0,
      points_for: PF[id],
      points_against: PA[id],
    })),
  } as unknown as Standings;
}
const RULES: LeagueRules = referenceRules();

describe("seasonInputs under EFF_MEDIAN_GAME", () => {
  it("off (and the default): exactly the inputs before C25, median_state null", () => {
    const s = standings(H2H);
    const dflt = seasonInputs(MATCHUPS, s, RULES);
    const off = seasonInputs(MATCHUPS, s, RULES, "off");
    expect(off).toEqual(dflt);
    expect(off.median_state).toBeNull();
    for (const t of off.teams) expect("games_played" in t).toBe(false);
    expect(off.teams.map((t) => [t.wins, t.losses])).toEqual([
      [3, 0],
      [1, 2],
      [2, 1],
      [0, 3],
    ]);
    expect(off.played).toHaveLength(6);
    expect(off.remaining).toHaveLength(2);
  });

  it("auto in a league counting one result per game: off's teams, the median game disabled", () => {
    const s = standings(H2H);
    const auto = seasonInputs(MATCHUPS, s, RULES, "auto");
    const off = seasonInputs(MATCHUPS, s, RULES, "off");
    expect(auto.teams).toEqual(off.teams);
    expect(auto.played).toEqual(off.played);
    expect(auto.remaining).toEqual(off.remaining);
    expect(auto.median_state).toMatchObject({ enabled: false, verdict: "single", source: "off" });
  });

  it("auto in a median league: enabled, nothing added, games_played the H2H games", () => {
    const s = standings(H2H, MEDIAN);
    const auto = seasonInputs(MATCHUPS, s, RULES, "auto");
    expect(auto.median_state).toMatchObject({
      enabled: true,
      add_past: false,
      verdict: "median",
      source: "auto_inferred",
    });
    expect(auto.teams.map((t) => [t.wins, t.losses, t.games_played])).toEqual([
      [6, 0, 3],
      [2, 4, 3],
      [4, 2, 3],
      [0, 6, 3],
    ]);
  });

  it("on with H2H standings (a commissioner's median): H2H plus the rebuilt median, games_played H2H", () => {
    const on = seasonInputs(MATCHUPS, standings(H2H), RULES, "on");
    const want = seasonInputs(MATCHUPS, standings(H2H, MEDIAN), RULES, "auto");
    expect(on.median_state).toMatchObject({ enabled: true, add_past: true, source: "config_on" });
    expect(on.teams).toEqual(want.teams);
    expect(on.median_state?.notes.join(" ")).toContain(
      "past median results computed from the scores",
    );
    // PF and PA never move
    expect(on.teams.map((t) => [t.points_for, t.points_against])).toEqual(
      seasonInputs(MATCHUPS, standings(H2H), RULES).teams.map((t) => [
        t.points_for,
        t.points_against,
      ]),
    );
  });

  it("on without a standings read: the H2H standings from the results, plus the median", () => {
    const on = seasonInputs(MATCHUPS, null, RULES, "on");
    expect(on.median_state).toMatchObject({ enabled: true, add_past: true, verdict: "single" });
    expect(on.teams.map((t) => [t.team_id, t.wins, t.losses, t.games_played])).toEqual([
      [1, 6, 0, 3],
      [2, 2, 4, 3],
      [3, 4, 2, 3],
      [4, 0, 6, 3],
    ]);
  });

  it("a lagging standings view: the period it has not counted stays out of games_played and the rebuild", () => {
    // the standings count periods 1–2 only (H2H: 1 2-0, 2 1-1, 3 1-1, 4 0-2)
    const lag = { 1: [2, 0], 2: [1, 1], 3: [1, 1], 4: [0, 2] } as const;
    const on = seasonInputs(MATCHUPS, standings(lag), RULES, "on");
    expect(on.median_state).toMatchObject({
      verdict: "lagging",
      effective_verdict: "single",
      add_past: true,
    });
    // periods 1–2 median: 1 2-0, 2 1-1, 3 1-1, 4 0-2
    expect(on.teams.map((t) => [t.wins, t.losses, t.games_played])).toEqual([
      [4, 0, 2],
      [2, 2, 2],
      [2, 2, 2],
      [0, 4, 2],
    ]);
    expect(on.median_state?.notes[0]).toContain("one period behind");
    // the lagging period's median result is dropped for the whole run, and said so
    expect(on.median_state?.notes).toContain(
      "period 3's game and median results are left out of this season run (decided, not yet in the standings)",
    );
  });

  it("two periods decided: a single league also reads as a lagging median one; on rebuilds nothing and warns", () => {
    const two = MATCHUPS.filter((m) => m.matchup_period <= 2);
    // periods 1–2 H2H: 1 2-0, 2 1-1, 3 1-1, 4 0-2
    const h = { 1: [2, 0], 2: [1, 1], 3: [1, 1], 4: [0, 2] } as const;
    const on = seasonInputs(two, standings(h), RULES, "on");
    expect(on.median_state).toMatchObject({ enabled: true, add_past: false, verdict: "single" });
    expect(on.median_state?.warnings).toEqual([
      "standings may count the median game one period behind; past median results not reconstructed",
    ]);
    // nothing added: the standings as read, games_played the H2H games
    expect(on.teams.map((t) => [t.wins, t.losses, t.games_played])).toEqual([
      [2, 0, 2],
      [1, 1, 2],
      [1, 1, 2],
      [0, 2, 2],
    ]);
    // auto stays off there, as before
    expect(seasonInputs(two, standings(h), RULES, "auto").median_state?.enabled).toBe(false);
  });

  it("a period only part decided: a median league's standings without that period's median result still read as median", () => {
    // period 4: 1 v 2 decided (1 wins 101-99), 3 v 4 still open
    const part = [
      ...MATCHUPS.filter((m) => m.matchup_period <= 3),
      decided(4, 1, 2, 101, 99),
      open(4, 3, 4),
    ];
    const p4 = { 1: [1, 0], 2: [0, 1], 3: [0, 0], 4: [0, 0] } as const;
    const auto = seasonInputs(part, standings(H2H, MEDIAN, p4), RULES, "auto");
    expect(auto.median_state).toMatchObject({ enabled: true, verdict: "median", add_past: false });
    expect(auto.teams.map((t) => t.games_played)).toEqual([4, 4, 3, 3]);
  });

  it("on with inconsistent standings: simulated, nothing added, a warning", () => {
    const odd = { 1: [5, 0], 2: [1, 2], 3: [2, 1], 4: [0, 3] } as const;
    const on = seasonInputs(MATCHUPS, standings(odd), RULES, "on");
    expect(on.median_state).toMatchObject({ enabled: true, add_past: false, verdict: "mixed" });
    expect(on.median_state?.warnings).toEqual([
      "standings count an inconsistent number of results; median results not reconstructed",
    ]);
    expect(on.teams.map((t) => t.wins)).toEqual([5, 1, 2, 0]);
  });

  it("a period with a team missing its score is named and not rebuilt", () => {
    const short = MATCHUPS.filter((m) => !(m.matchup_period === 2 && m.home.team_id === 2));
    const s = standings(H2H);
    const on = seasonInputs(short, s, RULES, "on");
    // standings no longer match the results (period 2's 2 v 4 is gone): mixed, nothing rebuilt
    expect(on.median_state?.verdict).toBe("mixed");
    const derived = seasonInputs(short, null, RULES, "on");
    expect(derived.median_state?.notes.join(" ")).toContain(
      "no median result rebuilt for period 2",
    );
  });
});

describe("withMedianNotes", () => {
  const sim = {
    data: { rec: { assumptions: [{ text: "a", revisit_trigger: "r" }] } },
    warnings: ["w"],
  } as unknown as SeasonSimOutcome;

  it("null or a disabled state: the same object back", () => {
    expect(withMedianNotes(sim, null)).toBe(sim);
    const off = seasonInputs(MATCHUPS, standings(H2H), RULES, "auto").median_state;
    expect(withMedianNotes(sim, off)).toBe(sim);
  });

  it("enabled: the notes as assumptions after the simulator's, the warnings once", () => {
    const state = seasonInputs(
      MATCHUPS,
      standings({ 1: [5, 0], 2: [1, 2], 3: [2, 1], 4: [0, 3] }),
      RULES,
      "on",
    ).median_state;
    const out = withMedianNotes({ ...sim, warnings: [...(state?.warnings ?? [])] }, state);
    expect(out.warnings).toEqual(state?.warnings);
    const on = seasonInputs(MATCHUPS, standings(H2H), RULES, "on").median_state;
    const o2 = withMedianNotes(sim, on);
    expect(o2.data.rec.assumptions[0]).toEqual({ text: "a", revisit_trigger: "r" });
    expect(o2.data.rec.assumptions.slice(1).map((a) => a.text)).toEqual(on?.notes);
    expect(sim.data.rec.assumptions).toHaveLength(1);
  });
});
