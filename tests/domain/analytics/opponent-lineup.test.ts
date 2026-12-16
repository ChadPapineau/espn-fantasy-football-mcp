// opponent-lineup.test.ts — roadmap C35 Stage 1 (design §6 tests 1–16): the opponent's lineup as set
// against his best (src/domain/analytics/opponent-lineup.ts) and its numbers on E3's paths
// (src/domain/analytics/matchup.ts, `opponent_lineup: true`). Synthetic rosters, fixed seeds, ids
// only. Adversarial: an abandoned team, an overfilled and an ineligible seat, a negative-projection
// filler, IR and unknown slots, a deadline cut, a decided game whose other lineup is not decided, a
// carried period score, and the bit-identity of every existing field with the option on.
import { describe, expect, it } from "vitest";
import {
  analyzeMatchupWin,
  contributionOf,
  liveMoments,
  type MatchupPlayer,
  type MatchupWinOutcome,
} from "../../../src/domain/analytics/matchup.js";
import { Z90 } from "../../../src/domain/analytics/constants.js";
import type { LineupPlayer } from "../../../src/domain/analytics/lineup.js";
import { normalCdf, round, sigmaOf } from "../../../src/domain/analytics/math.js";
import {
  OPPONENT_LINEUP,
  readOpponentLineup,
} from "../../../src/domain/analytics/opponent-lineup.js";
import type { OpponentLineupReading } from "../../../src/domain/analytics/types.js";
import type { Dist } from "../../../src/domain/scoring/types.js";
import {
  SCENARIO_NOW,
  fullRoster,
  gmp,
  gp,
  scenarioRequest,
  weakOpponent,
} from "../../golden/output-neutral.js";
import { dist, referenceSlots, steppingPacer } from "./helpers.js";

const NOW = Date.parse(SCENARIO_NOW);
const ZERO: Dist = {
  mean: 0,
  p10: 0,
  p25: 0,
  p50: 0,
  p75: 0,
  p90: 0,
  p_zero: 1,
  basis: "position_cv",
};
const point = (x: number): Dist => ({
  mean: x,
  p10: x,
  p25: x,
  p50: x,
  p75: x,
  p90: x,
  p_zero: 0,
  basis: "position_cv",
});

const ol = (o: MatchupWinOutcome): OpponentLineupReading => {
  const r = o.data.opponent_lineup;
  if (r === undefined) throw new Error("no opponent_lineup");
  return r;
};
const notes = (o: MatchupWinOutcome) => {
  const n = o.opponent_lineup_notes;
  if (n === undefined) throw new Error("no notes");
  return n;
};
const on = { opponent_lineup: true } as const;
const opp = (ps: readonly LineupPlayer[]): MatchupPlayer[] => ps.map((p) => gmp(p));
/** My roster with all-point-mass Dists (a decided side). */
const decidedMe = (): MatchupPlayer[] =>
  fullRoster(100).map((p) => gmp({ ...p, points: point(p.points.mean) }));

describe("C35 the set lineup is the best lineup", () => {
  it("set_is_best, a risk of exactly 0, equal numbers, no issues (pre, mc and normal)", async () => {
    for (const method of ["mc", "normal"] as const) {
      const o = await analyzeMatchupWin(
        scenarioRequest({ method, opponent: opp(fullRoster(200, 0.95)), ...on }),
      );
      const r = ol(o);
      expect(r.set_is_best).toBe(true);
      expect(r.points_at_risk).toEqual({ mean: 0, p10: 0, p90: 0 });
      expect(r.p_win_vs_set).toBe(r.p_win_vs_best);
      expect(r.p_win_vs_best).toBe(o.data.p_win);
      expect(r.mu_set).toBe(r.mu_best);
      expect(r.issues).toEqual([]);
      expect(notes(o).warnings).toEqual([]);
    }
  });
});

describe("C35 seat issues", () => {
  it("an empty FLEX with an eligible bench WR: empty_seat, fixable, the risk is his contribution", async () => {
    const ps = fullRoster(200).map((p) => (p.player_id === 207 ? { ...p, slot_id: 20 } : p));
    const o = await analyzeMatchupWin(
      scenarioRequest({ method: "normal", opponent: opp(ps), ...on }),
    );
    const r = ol(o);
    expect(r.issues).toEqual([
      { slot: "FLEX", player_id: null, kind: "empty_seat", fixable: true },
    ]);
    const wr = ps.find((p) => p.player_id === 207);
    if (wr === undefined) throw new Error("no 207");
    const sd = sigmaOf(wr.points);
    expect(r.points_at_risk.mean).toBe(round(wr.points.mean));
    expect(r.points_at_risk.p10).toBe(round(wr.points.mean - Z90 * sd));
    expect(r.points_at_risk.p90).toBe(round(wr.points.mean + Z90 * sd));
    expect(r.set_is_best).toBe(false);
    expect(r.mu_best - r.mu_set).toBeCloseTo(wr.points.mean, 3);
  });

  it("a starter with no game and an OUT starter: no_game and ruled_out, both re-filled in the best lineup", async () => {
    const ps: LineupPlayer[] = [
      ...fullRoster(200).map((p) =>
        p.player_id === 202
          ? { ...p, injury_status: "OUT", p_active: 0, points: ZERO }
          : p.player_id === 201
            ? { ...p, points: ZERO }
            : p,
      ),
      gp(212, "QB", 15, 20),
    ];
    const players = ps.map((p) => gmp(p, p.player_id === 201 ? "bye" : "pre"));
    const known = await analyzeMatchupWin(
      scenarioRequest({ method: "normal", opponent: players, ...on, schedule_known: true }),
    );
    expect(ol(known).issues).toEqual([
      { slot: "QB", player_id: 201, kind: "no_game", fixable: true },
      { slot: "RB", player_id: 202, kind: "ruled_out", fixable: true },
    ]);
    const read = readOpponentLineup({
      roster: referenceSlots(),
      opponent: players,
      held: (p) => p.player.locked,
      schedule_known: true,
    });
    const best = read.best.map((p) => p.player.player_id);
    expect(best).toContain(212);
    expect(best).toContain(210);
    expect(best).not.toContain(201);
    expect(best).not.toContain(202);
    // an unread schedule: a `bye` state is not a bye — no `no_game`, only what the Dist says
    const unknown = await analyzeMatchupWin(
      scenarioRequest({ method: "normal", opponent: players, ...on }),
    );
    expect(ol(unknown).issues.map((i) => i.kind)).toEqual(["zero_projection", "ruled_out"]);
    expect(ol(unknown).issues.some((i) => i.kind === "no_game")).toBe(false);
  });

  it("a Questionable starter projected at a point mass of 0 is zero_projection; a Doubtful one doubtful", async () => {
    const ps = fullRoster(200).map((p) =>
      p.player_id === 204
        ? { ...p, injury_status: "QUESTIONABLE", points: ZERO }
        : p.player_id === 205
          ? { ...p, injury_status: "DOUBTFUL", p_active: 0.25 }
          : p,
    );
    const o = await analyzeMatchupWin(
      scenarioRequest({ method: "normal", opponent: opp(ps), ...on }),
    );
    expect(ol(o).issues).toEqual([
      { slot: "WR", player_id: 204, kind: "zero_projection", fixable: true },
      { slot: "WR", player_id: 205, kind: "doubtful", fixable: true },
    ]);
  });

  it("IR and unknown or absent slot ids never start in the set lineup", () => {
    const ps = [
      ...fullRoster(200),
      gp(220, "RB", 30, 21),
      gp(221, "WR", 30, 3),
      gp(222, "WR", 30, 24),
    ];
    const read = readOpponentLineup({
      roster: referenceSlots(),
      opponent: opp(ps),
      held: () => false,
      schedule_known: true,
    });
    const set = read.set.map((p) => p.player.player_id);
    for (const id of [220, 221, 222]) expect(set).not.toContain(id);
    expect(set).toHaveLength(9);
    // IR stays on IR in the best lineup too; the other two are movable reserves the solve promotes
    const best = read.best.map((p) => p.player.player_id);
    expect(best).not.toContain(220);
    expect(best).toContain(221);
  });

  it("an overfilled seat and an ineligible seat: both issues, warnings, scored as listed, no throw", async () => {
    const ps = fullRoster(200).map((p) =>
      p.player_id === 210 ? { ...p, slot_id: 2 } : p.player_id === 209 ? { ...p, slot_id: 6 } : p,
    );
    // 209 (a K) sits in TE with the TE; 210 is a third RB in two RB seats
    const o = await analyzeMatchupWin(
      scenarioRequest({ method: "normal", opponent: opp(ps), ...on }),
    );
    const r = ol(o);
    expect(r.issues).toEqual([
      { slot: "RB", player_id: null, kind: "seat_overfilled", fixable: true },
      { slot: "TE", player_id: null, kind: "seat_overfilled", fixable: true },
      // no movable TE-eligible reserve projected above 0 is left (210 moved to RB, 211 is a WR)
      { slot: "TE", player_id: 209, kind: "ineligible_seat", fixable: false },
      { slot: "K", player_id: null, kind: "empty_seat", fixable: false },
    ]);
    const w = notes(o).warnings;
    expect(w.filter((x) => x.includes("not legal")).length).toBeGreaterThanOrEqual(3);
    // scored as listed: the set lineup holds 11 players' worth of means, more than his best
    expect(r.mu_set).toBeGreaterThan(r.mu_best);
    expect(r.points_at_risk.mean).toBeLessThan(0);
    expect(w.some((x) => /points_at_risk is negative .* not legal/.test(x))).toBe(true);
  });

  it("a negative-projection D/ST as the only filler: a signed negative risk with a warning, no throw", async () => {
    const ps = fullRoster(200).map((p) =>
      p.player_id === 208 ? { ...p, slot_id: 20, points: dist(-2, 0.5) } : p,
    );
    const o = await analyzeMatchupWin(
      scenarioRequest({ method: "normal", opponent: opp(ps), ...on }),
    );
    const r = ol(o);
    expect(r.points_at_risk.mean).toBe(-2);
    expect(r.issues).toEqual([
      { slot: "D/ST", player_id: null, kind: "empty_seat", fixable: false },
    ]);
    expect(notes(o).warnings).toEqual([
      "opponent lineup: points_at_risk is negative (-2): his best lineup fills a seat the set lineup leaves empty, with a negative projection",
    ]);
    // pre: p_win is against his best (with the negative D/ST), so it is the higher of the two here
    expect(r.p_win_vs_best).toBe(o.data.p_win);
    expect(r.p_win_vs_best).toBeGreaterThan(r.p_win_vs_set);
  });

  it("an abandoned team (pre): no throw, mu_set 0, every empty seat listed, p_win still vs his best", async () => {
    const ps = fullRoster(200).map((p) => ({ ...p, slot_id: 20 }));
    const o = await analyzeMatchupWin(
      scenarioRequest({
        method: "normal",
        opponent: opp(ps),
        ...on,
        banked: { me: 10, opponent: 30 },
      }),
    );
    const r = ol(o);
    expect(r.mu_set).toBe(0);
    expect(r.mu_best).toBe(o.data.mu_o);
    expect(r.issues).toHaveLength(9);
    expect(r.issues.every((i) => i.kind === "empty_seat" && i.fixable)).toBe(true);
    expect(r.p_win_vs_best).toBe(o.data.p_win);
    expect(r.p_win_vs_set).toBe(1);
  });

  it("issues are capped at 30 in display order, the rest counted in a warning", () => {
    const roster = referenceSlots({ "2": 20, "4": 20 });
    const ps = fullRoster(200).map((p) => ({ ...p, slot_id: 20 }));
    const read = readOpponentLineup({
      roster,
      opponent: opp(ps),
      held: () => false,
      schedule_known: false,
    });
    expect(read.issues).toHaveLength(OPPONENT_LINEUP.maxIssues);
    // QB 1 + RB 20 + WR 20 + TE + FLEX + D/ST + K
    expect(read.issues_total).toBe(45);
    expect(read.issues[0]?.slot).toBe("QB");
    expect(read.issues.slice(1, 21).every((i) => i.slot === "RB")).toBe(true);
    expect(read.warnings).toEqual(["15 more of the opponent's seat issues not listed"]);
  });
});

describe("C35 live: held players", () => {
  const kickPast = NOW - 30 * 60 * 1000;
  it("a locked OUT starter is fixable:false, sits in both lineups, and adds 0 to the risk", async () => {
    const ps = fullRoster(200).map((p) =>
      p.player_id === 202
        ? gmp(
            { ...p, injury_status: "OUT", p_active: 0, points: ZERO, locked: true },
            "in",
            0,
            kickPast,
          )
        : gmp(p),
    );
    const o = await analyzeMatchupWin(
      scenarioRequest({ mode: "live", method: "normal", opponent: ps, ...on }),
    );
    const r = ol(o);
    expect(r.issues).toEqual([{ slot: "RB", player_id: 202, kind: "ruled_out", fixable: false }]);
    expect(r.set_is_best).toBe(true);
    expect(r.points_at_risk).toEqual({ mean: 0, p10: 0, p90: 0 });
    expect(r.p_win_vs_set).toBe(o.data.p_win);
    expect(r.mu_set).toBe(o.data.mu_o);
  });

  it("a player past his lock_at (locked false) is held; with every seat held, the set lineup is the best", async () => {
    const past = new Date(NOW - 60_000).toISOString();
    // the FLEX WR is worse than a bench RB, but his lock_at has passed: he keeps the seat
    const ps = fullRoster(200).map((p) =>
      p.player_id === 207
        ? gmp({ ...p, points: dist(3), lock_at: past })
        : p.player_id === 210
          ? gmp({ ...p, points: dist(15) })
          : gmp(p),
    );
    const read = readOpponentLineup({
      roster: referenceSlots(),
      opponent: ps,
      held: (p) => p.player.lock_at !== null,
      schedule_known: true,
    });
    expect(read.best.map((p) => p.player.player_id)).toContain(207);
    const o = await analyzeMatchupWin(
      scenarioRequest({ mode: "live", method: "normal", opponent: ps, ...on }),
    );
    // 210 can still replace another starter he is eligible for (an RB at 14 or 12): one swap
    expect(ol(o).set_is_best).toBe(false);
    expect(ol(o).points_at_risk.mean).toBeCloseTo(15 - 12, 6);
    // every seat held: nothing can change
    const all = fullRoster(200).map((p) =>
      gmp({ ...p, points: p.player_id === 207 ? dist(3) : p.points, lock_at: past }),
    );
    const allHeld = await analyzeMatchupWin(
      scenarioRequest({
        mode: "live",
        method: "normal",
        opponent: [...all, gmp(gp(230, "RB", 40, 20, { lock_at: past }))],
        ...on,
      }),
    );
    expect(ol(allHeld).set_is_best).toBe(true);
    expect(ol(allHeld).points_at_risk.mean).toBe(0);
  });
});

describe("C35 live with the live facts unread", () => {
  it("an unread game state does not hold a player; ESPN's lock and a passed lock_at still do", async () => {
    const past = new Date(NOW - 60_000).toISOString();
    // a bench RB at 15 whose game state reads `final`: read, he is held on the bench; unread, the
    // state is not trusted and the best lineup may seat him
    const ps = (over: Partial<LineupPlayer>): MatchupPlayer[] =>
      fullRoster(200).map((p) =>
        p.player_id === 210 ? gmp({ ...p, points: dist(15), ...over }, "final", 0) : gmp(p),
      );
    const run = (opponent: MatchupPlayer[], unread: boolean) =>
      analyzeMatchupWin({
        ...scenarioRequest({
          mode: "live",
          method: "normal",
          opponent,
          ...(unread ? { live_unread: ["the box score's points so far"] } : {}),
        }),
        ...on,
      });
    const read = await run(ps({}), false);
    expect(ol(read).set_is_best).toBe(true);
    const unread = await run(ps({}), true);
    expect(ol(unread).set_is_best).toBe(false);
    // he takes the FLEX from the WR at 10 (the lowest starter he is eligible to replace)
    expect(ol(unread).points_at_risk.mean).toBeCloseTo(15 - 10, 6);
    // unread, but ESPN's lock or a passed lock_at holds him
    for (const over of [{ locked: true }, { lock_at: past }]) {
      const held = await run(ps(over), true);
      expect(ol(held).set_is_best, JSON.stringify(over)).toBe(true);
      expect(ol(held).points_at_risk.mean).toBe(0);
    }
    // the option changes no existing field in the unread case either
    const off = await analyzeMatchupWin(
      scenarioRequest({
        mode: "live",
        method: "normal",
        opponent: ps({}),
        live_unread: ["the box score's points so far"],
      }),
    );
    const { opponent_lineup: _x, ...data } = unread.data;
    expect(JSON.stringify(data)).toBe(JSON.stringify(off.data));
  });
});

describe("C35 numbers on E3's own paths", () => {
  it("option on: p_win, interval, means, sigmas, cov and paths are the option-off values; the matching number is p_win", async () => {
    for (const mode of ["pre", "live"] as const)
      for (const method of ["mc", "normal"] as const) {
        const base = scenarioRequest({ mode, method });
        const off = await analyzeMatchupWin(base);
        const with_ = await analyzeMatchupWin({ ...scenarioRequest({ mode, method }), ...on });
        const { opponent_lineup: _x, ...data } = with_.data;
        expect(data).toEqual(off.data);
        expect(JSON.stringify(data)).toBe(JSON.stringify(off.data));
        expect(with_.completed_paths).toBe(off.completed_paths);
        expect(with_.warnings).toEqual(off.warnings);
        expect(with_.partial).toBe(off.partial);
        expect("opponent_lineup" in off.data).toBe(false);
        expect(off.opponent_lineup_notes).toBeUndefined();
        const r = ol(with_);
        if (mode === "pre") {
          expect(r.p_win_vs_best).toBe(off.data.p_win);
          expect(r.mu_best).toBe(off.data.mu_o);
        } else {
          expect(r.p_win_vs_set).toBe(off.data.p_win);
          expect(r.mu_set).toBe(off.data.mu_o);
        }
      }
  });

  it("the weak opponent's set lineup is worth less: risk > 0, and P(win) vs set is the higher here", async () => {
    const o = await analyzeMatchupWin({ ...scenarioRequest({ n_sims: 8000 }), ...on });
    const r = ol(o);
    expect(r.set_is_best).toBe(false);
    expect(r.points_at_risk.mean).toBeCloseTo(r.mu_best - r.mu_set, 3);
    expect(r.points_at_risk.mean).toBeGreaterThan(15);
    expect(r.points_at_risk.p10).toBeLessThan(r.points_at_risk.mean);
    expect(r.points_at_risk.p90).toBeGreaterThan(r.points_at_risk.mean);
    expect(r.p_win_vs_set).toBeGreaterThan(r.p_win_vs_best);
    // the MC alternate agrees with its closed form
    const n = await analyzeMatchupWin({ ...scenarioRequest({ method: "normal" }), ...on });
    expect(Math.abs(ol(n).p_win_vs_set - r.p_win_vs_set)).toBeLessThan(0.03);
    expect(notes(o).alt_completed_paths).toBeNull();
    expect(notes(o).assumptions.map((a) => a.revisit_trigger)).toContain(
      "opponent_lineup.set_is_best is false",
    );
  });

  it("a deadline cut: the three numbers share the completed paths", async () => {
    const o = await analyzeMatchupWin({
      ...scenarioRequest({ n_sims: 20_000, pacer: steppingPacer(40), deadline_ms: 1000 }),
      ...on,
    });
    expect(o.partial).toBe(true);
    const c = o.completed_paths;
    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThan(20_000);
    const r = ol(o);
    for (const p of [o.data.p_win, r.p_win_vs_set, r.p_win_vs_best]) {
      const halves = p * c * 2;
      expect(Math.abs(halves - Math.round(halves))).toBeLessThan(0.01);
    }
  });

  it("p_win's run skipped (sd 0) while the set lineup still has spread: its own opp-alt-only run", async () => {
    // my side and his best are point masses; his set lineup starts a spread bench-grade RB at FLEX
    const ps = fullRoster(200).map((p) =>
      p.player_id === 207
        ? { ...p, slot_id: 20, points: point(p.points.mean) }
        : p.player_id === 210
          ? { ...p, slot_id: 23, points: dist(9, 0.8) }
          : { ...p, points: point(p.points.mean) },
    );
    const o = await analyzeMatchupWin({
      ...scenarioRequest({ me: decidedMe(), opponent: opp(ps), n_sims: 4000 }),
      ...on,
    });
    expect(o.completed_paths).toBe(0);
    expect(o.data.p_win).toBe(0.5);
    expect(notes(o).alt_completed_paths).toBe(4000);
    const r = ol(o);
    expect(r.p_win_vs_best).toBe(0.5);
    expect(r.p_win_vs_set).toBeGreaterThan(0.5);
    expect(r.p_win_vs_set).toBeLessThan(1);
    // the same under a deadline cut: partial noted, never thrown
    const cut = await analyzeMatchupWin({
      ...scenarioRequest({
        me: decidedMe(),
        opponent: opp(ps),
        n_sims: 20_000,
        pacer: steppingPacer(40),
        deadline_ms: 1000,
      }),
      ...on,
    });
    expect(notes(cut).warnings.some((w) => w.startsWith("opponent lineup partial:"))).toBe(true);
    // and with no spread anywhere: the closed form, no run
    const flat = fullRoster(200).map((p) =>
      p.player_id === 207
        ? { ...p, slot_id: 20, points: point(1) }
        : { ...p, points: point(p.points.mean) },
    );
    const none = await analyzeMatchupWin({
      ...scenarioRequest({ me: decidedMe(), opponent: opp(flat) }),
      ...on,
    });
    expect(notes(none).alt_completed_paths).toBeNull();
    expect(ol(none).p_win_vs_set).toBe(1);
  });

  it("a multi-week period: the carried score moves both numbers", async () => {
    const lead = await analyzeMatchupWin({
      ...scenarioRequest({ method: "normal", banked: { me: 200, opponent: 0 } }),
      ...on,
    });
    const trail = await analyzeMatchupWin({
      ...scenarioRequest({ method: "normal", banked: { me: 0, opponent: 200 } }),
      ...on,
    });
    expect(ol(lead).p_win_vs_set).toBe(1);
    expect(ol(lead).p_win_vs_best).toBe(1);
    expect(ol(trail).p_win_vs_set).toBe(0);
    expect(ol(trail).p_win_vs_best).toBe(0);
    const mcLead = await analyzeMatchupWin({
      ...scenarioRequest({ banked: { me: 200, opponent: 0 } }),
      ...on,
    });
    expect(ol(mcLead).p_win_vs_set).toBe(1);
    // the means exclude the banked points, as mu_o does
    expect(ol(lead).mu_best).toBe(lead.data.mu_o);
  });

  it("a mid-range carry on Monte Carlo paths: both numbers match the closed form once, not twice or reversed", async () => {
    // the extra-sampler path (pre: the set lineup is the other one; live: the best) and the
    // opp-alt-only path each add the carry; applying it twice, with the wrong sign or on one side
    // only would move a mid-range number by far more than the tolerance checked here
    const banked = { me: 3.5, opponent: 11 };
    const c = banked.me - banked.opponent;
    for (const mode of ["pre", "live"] as const) {
      const req = scenarioRequest({ mode, n_sims: 20_000, banked });
      const o = await analyzeMatchupWin({ ...req, ...on });
      const read = readOpponentLineup({
        roster: req.roster,
        opponent: req.opponent ?? [],
        held: () => false,
        schedule_known: false,
      });
      const mine = req.me
        .filter((p) => p.player.slot_id !== 20)
        .map((p) => contributionOf(p, "me", mode, NOW));
      const closed = (ps: readonly MatchupPlayer[], carry: number): number => {
        const mo = liveMoments(
          mine,
          ps.map((p) => contributionOf(p, "opp", mode, NOW)),
        );
        return normalCdf((mo.mu_m - mo.mu_o + carry) / Math.sqrt(mo.v_m + mo.v_o - 2 * mo.cov));
      };
      for (const [got, ps] of [
        [ol(o).p_win_vs_set, read.set],
        [ol(o).p_win_vs_best, read.best],
      ] as const) {
        const want = closed(ps, c);
        expect(want, mode).toBeGreaterThan(0.1);
        expect(want, mode).toBeLessThan(0.9);
        expect(Math.abs(got - want), mode).toBeLessThan(0.03);
        // the tolerance tells a correct carry from a doubled, reversed or dropped one
        for (const wrong of [2 * c, -c, 0])
          expect(Math.abs(closed(ps, wrong) - want), `${mode} ${String(wrong)}`).toBeGreaterThan(
            0.06,
          );
      }
    }
    // the opp-alt-only run: my side and his best decided, his set lineup spread at FLEX; his
    // roster is scaled up so that the carry needed for a mid-range number is large
    const ps = fullRoster(200, 1.5).map((p) =>
      p.player_id === 207
        ? { ...p, slot_id: 20, points: point(p.points.mean) }
        : p.player_id === 210
          ? { ...p, slot_id: 23, points: dist(9, 0.8) }
          : { ...p, points: point(p.points.mean) },
    );
    const me = decidedMe();
    const set = readOpponentLineup({
      roster: referenceSlots(),
      opponent: opp(ps),
      held: () => false,
      schedule_known: false,
    }).set;
    const mo = liveMoments(
      me.filter((p) => p.player.slot_id !== 20).map((p) => contributionOf(p, "me", "pre", NOW)),
      set.map((p) => contributionOf(p, "opp", "pre", NOW)),
    );
    const sd = Math.sqrt(mo.v_m + mo.v_o - 2 * mo.cov);
    // a carry that leaves a mean margin of +1.5 points against the set lineup's spread FLEX
    const carry2 = 1.5 - (mo.mu_m - mo.mu_o);
    expect(Math.abs(carry2)).toBeGreaterThan(20);
    const alone = await analyzeMatchupWin({
      ...scenarioRequest({
        me,
        opponent: opp(ps),
        n_sims: 20_000,
        banked: { me: Math.max(0, carry2), opponent: Math.max(0, -carry2) },
      }),
      ...on,
    });
    expect(alone.completed_paths).toBe(0);
    expect(notes(alone).alt_completed_paths).toBe(20_000);
    const want = normalCdf((mo.mu_m - mo.mu_o + carry2) / sd);
    expect(want).toBeGreaterThan(0.55);
    expect(want).toBeLessThan(0.9);
    const got = ol(alone).p_win_vs_set;
    expect(Math.abs(got - want)).toBeLessThan(0.04);
    for (const wrong of [2 * carry2, -carry2, 0]) {
      const bad = normalCdf((mo.mu_m - mo.mu_o + wrong) / sd);
      expect(Math.abs(bad - want), String(wrong)).toBeGreaterThan(0.08);
    }
  });

  it("method normal: each number is liveMoments' closed form plus the carry", async () => {
    const banked = { me: 12, opponent: 3.5 };
    for (const mode of ["pre", "live"] as const) {
      const req = scenarioRequest({ mode, method: "normal", banked });
      const o = await analyzeMatchupWin({ ...req, ...on });
      const read = readOpponentLineup({
        roster: req.roster,
        opponent: req.opponent ?? [],
        held: () => false,
        schedule_known: false,
      });
      const mine = req.me
        .filter((p) => p.player.slot_id !== 20)
        .map((p) => contributionOf(p, "me", mode, NOW));
      const closed = (ps: readonly MatchupPlayer[]): number => {
        const mo = liveMoments(
          mine,
          ps.map((p) => contributionOf(p, "opp", mode, NOW)),
        );
        const sd = Math.sqrt(mo.v_m + mo.v_o - 2 * mo.cov);
        return round(normalCdf((mo.mu_m - mo.mu_o + banked.me - banked.opponent) / sd));
      };
      expect(ol(o).p_win_vs_set, mode).toBeCloseTo(closed(read.set), 12);
      expect(ol(o).p_win_vs_best, mode).toBeCloseTo(closed(read.best), 12);
    }
  });

  it("the reading serialises ids, numbers, booleans, slot names and kinds only", async () => {
    const o = await analyzeMatchupWin({
      ...scenarioRequest({ opponent: opp(weakOpponent(200)) }),
      ...on,
      schedule_known: true,
    });
    const r = ol(o);
    expect(Object.keys(r).sort()).toEqual(
      [
        "issues",
        "mu_best",
        "mu_set",
        "p_win_vs_best",
        "p_win_vs_set",
        "points_at_risk",
        "set_is_best",
      ].sort(),
    );
    const slots = new Set(referenceSlots().slots.map((s) => s.name));
    const kinds = new Set([
      "empty_seat",
      "no_game",
      "ruled_out",
      "doubtful",
      "zero_projection",
      "seat_overfilled",
      "ineligible_seat",
    ]);
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(r);
    expect(strings.length).toBeGreaterThan(0);
    for (const s of strings) expect(slots.has(s) || kinds.has(s), s).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/P2\d\d/);
    for (const i of r.issues) {
      expect(Object.keys(i).sort()).toEqual(["fixable", "kind", "player_id", "slot"]);
      expect(i.player_id === null || Number.isInteger(i.player_id)).toBe(true);
    }
  });
});
