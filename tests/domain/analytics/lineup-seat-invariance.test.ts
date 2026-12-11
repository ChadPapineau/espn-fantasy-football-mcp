// lineup-seat-invariance.test.ts — sib QA-2-062 (ported from sibling @733f2cf and @51f224d,
// adapted; R21-4): E2's decision is a function of the players and their Dists alone, never of the
// order the caller lists them in. Two players with the same Dist are a tie the assignment breaks by
// its row order; the seating of the entrants among the seats they take is a free choice among
// lineups of the same total; and every lineup total is a floating-point sum whose last bits follow
// the order it is added in. So: the solve reads the players in player-id order, every total sums its
// members in player-id order, and the seating is chosen by (1) the made changes' gain, (2) their
// worst case, (3) a fixed order of ids and seats. Permuting the input must leave the whole result —
// Δ (value, p10, p90), no_move, the told changes, the totals, P(win), the swaps — unchanged (the two
// lists kept in the told lineup's own order, `conditionals` and `rec.subjects`, compared as sets).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  analyzeLineup,
  type LineupPlayer,
  type LineupRequest,
} from "../../../src/domain/analytics/lineup.js";
import type { LineupData } from "../../../src/domain/analytics/types.js";
import type { Dist } from "../../../src/domain/scoring/types.js";
import { bare, clockAndRng, dist, ELIGIBLE, referenceSlots } from "./helpers.js";

const SLOT = { QB: 0, RB: 2, WR: 4, TE: 6, FLEX: 23, DST: 16, K: 17, BE: 20, IR: 21 } as const;
const SUNDAY = "2026-10-11T17:00:00.000Z";
const NOW = "2026-10-08T12:00:00.000Z";
const Z = 1.2815515655446004;

function player(
  id: number,
  position: string,
  mean: number,
  slot: number,
  over: Partial<LineupPlayer> = {},
): LineupPlayer {
  return {
    player_id: id,
    gsis_id: null,
    name: bare(`Player ${String(id)}`),
    position,
    eligible_slot_ids: ELIGIBLE[position] ?? [20],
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

function request(
  players: readonly LineupPlayer[],
  over: Partial<LineupRequest> = {},
): LineupRequest {
  return {
    roster: referenceSlots(),
    players,
    opponent: null,
    seeding_config: { mode: "espn_rule", confirmed_at: null },
    clock: clockAndRng(NOW).clock,
    ...over,
  };
}

/** The result with the two lists that follow the told lineup's own order compared as sets. */
function normalised(d: LineupData): unknown {
  const bySerial = <T>(xs: readonly T[]): T[] =>
    [...xs].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    ...d,
    conditionals: bySerial(d.conditionals),
    rec: { ...d.rec, subjects: bySerial(d.rec.subjects) },
  };
}

/** The roster's starting seats by slot id (reference slots), filled in this order. */
const SEATS: readonly number[] = [
  SLOT.QB,
  SLOT.RB,
  SLOT.RB,
  SLOT.WR,
  SLOT.WR,
  SLOT.TE,
  SLOT.FLEX,
  SLOT.DST,
  SLOT.K,
];

interface Spec {
  readonly pos: "QB" | "RB" | "WR" | "TE" | "K" | "D/ST";
  /** Small integers: equal Dists (ties) are common. */
  readonly mean: number;
  readonly cv: 0.2 | 0.6;
  readonly shape: "normal" | "bye" | "skewed";
  readonly seat: "start" | "bench";
  readonly team: number;
  readonly locked: boolean;
  /** A tenth added to the mean: floating-point sums whose last bits follow the order. */
  readonly tenths: number;
}

function pointsOf(s: Spec): Dist {
  const mean = s.mean + s.tenths / 10;
  if (s.shape === "bye") return dist(0);
  if (s.shape === "skewed")
    return { ...dist(mean, s.cv), p10: 0, p_zero: 0.2, p90: mean * (1 + 2 * s.cv) };
  return dist(mean, s.cv);
}

/** Players 1…n; a "start" player takes the first free seat he can hold, else the bench. */
function rosterOf(specs: readonly Spec[]): LineupPlayer[] {
  const taken = new Set<number>();
  return specs.map((s, i) => {
    const eligible = ELIGIBLE[s.pos] ?? [];
    const seat =
      s.seat === "start"
        ? SEATS.findIndex((slot, k) => !taken.has(k) && eligible.includes(slot))
        : -1;
    if (seat >= 0) taken.add(seat);
    const points = pointsOf(s);
    return player(i + 1, s.pos, points.mean, seat >= 0 ? (SEATS[seat] ?? SLOT.BE) : SLOT.BE, {
      points,
      pro_team_id: s.team,
      p_active: s.shape === "bye" ? 0 : 1,
      locked: s.locked,
    });
  });
}

const SPECS = fc.array(
  fc.record({
    pos: fc.constantFrom("QB", "RB", "RB", "WR", "WR", "TE", "K", "D/ST"),
    mean: fc.integer({ min: 0, max: 16 }),
    cv: fc.constantFrom(0.2, 0.6),
    shape: fc.constantFrom("normal", "normal", "normal", "bye", "skewed"),
    seat: fc.constantFrom("start", "start", "bench"),
    team: fc.integer({ min: 1, max: 4 }),
    locked: fc.constantFrom(false, false, false, false, true),
    tenths: fc.integer({ min: 0, max: 9 }),
  }),
  { minLength: 2, maxLength: 16 },
) as fc.Arbitrary<Spec[]>;

describe("sib QA-2-062 — the lineup decision never follows the input order", () => {
  it("property: any order of the players (and of the opponent's) gives the same result", () => {
    fc.assert(
      fc.property(
        SPECS,
        fc.option(SPECS, { nil: null }),
        fc.array(fc.nat({ max: 1000 }), { minLength: 16, maxLength: 16 }),
        fc.constantFrom<"auto" | "mean" | "pwin" | "points_only">(
          "auto",
          "mean",
          "pwin",
          "points_only",
        ),
        fc.boolean(),
        (specs, oppSpecs, order, objective, withExclude) => {
          const players = rosterOf(specs);
          const opponent =
            oppSpecs === null
              ? null
              : rosterOf(oppSpecs).map((p) => ({ ...p, player_id: 100 + p.player_id }));
          const exclude = withExclude ? [players[0]?.player_id ?? 1] : [];
          const base = analyzeLineup(request(players, { opponent, objective, exclude }));
          const rank = new Map(players.map((p, i) => [p, (order[i] ?? 0) * 16 + i]));
          const shuffled = [...players].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
          for (const order2 of [[...players].reverse(), shuffled]) {
            const v = analyzeLineup(
              request(order2, {
                opponent: opponent === null ? null : [...opponent].reverse(),
                objective,
                exclude,
              }),
            );
            expect(normalised(v)).toEqual(normalised(base));
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it("two bench players with the same Dist: the lower id starts, in any order", () => {
    // RB 10 and RB 11 both project 12 at the same spread; one takes the FLEX from WR 7 (2)
    const players = [
      player(1, "QB", 20, SLOT.QB),
      player(2, "RB", 14, SLOT.RB),
      player(3, "RB", 13, SLOT.RB),
      player(4, "WR", 13, SLOT.WR),
      player(5, "WR", 12, SLOT.WR),
      player(6, "TE", 9, SLOT.TE),
      player(7, "WR", 2, SLOT.FLEX, { points: dist(2, 0.2) }),
      player(8, "D/ST", 7, SLOT.DST),
      player(9, "K", 8, SLOT.K),
      player(10, "RB", 12, SLOT.BE, { points: dist(12, 0.2) }),
      player(11, "RB", 12, SLOT.BE, { points: dist(12, 0.2) }),
    ];
    for (const order of [players, [...players].reverse()]) {
      const out = analyzeLineup(request(order));
      expect(out.swaps.map((s) => [s.out, s.in])).toEqual([[7, 10]]);
      expect((out.rec.lineup ?? []).map((s) => s.player_id)).toContain(10);
      expect((out.rec.lineup ?? []).map((s) => s.player_id)).not.toContain(11);
    }
  });

  it("a tie on the made gain is broken by the higher worst case, then by ids — never by the solve", () => {
    // RB 3 on bye (a seat that scores 0) and the FLEX WR 7 (1, tight): RB 10 (12, wide) and RB 11
    // (12, tight) both start. Either seating makes both changes and gains 12 + 11 alike; the worst
    // cases differ: a bye seat is priced by the entrant's own p10, a swap by the normal
    // approximation (√(σ_in² + σ_out²) pads the wide entrant's spread less), so the tight RB 11 takes
    // the bye seat and the wide RB 10 replaces WR 7
    const players = [
      player(1, "QB", 20, SLOT.QB),
      player(2, "RB", 14, SLOT.RB),
      player(3, "RB", 0, SLOT.RB, { points: dist(0), p_active: 0 }),
      player(4, "WR", 13, SLOT.WR),
      player(5, "WR", 12, SLOT.WR),
      player(6, "TE", 9, SLOT.TE),
      player(7, "WR", 1, SLOT.FLEX, { points: dist(1, 0.2) }),
      player(8, "D/ST", 7, SLOT.DST),
      player(9, "K", 8, SLOT.K),
      player(10, "RB", 12, SLOT.BE, { points: dist(12, 0.6) }),
      player(11, "RB", 12, SLOT.BE, { points: dist(12, 0.2) }),
    ];
    const p10Zero = (mean: number, cv: number): number => mean - Z * mean * cv;
    const p10Swap = (mean: number, cv: number): number =>
      mean - 1 - Z * Math.sqrt((mean * cv) ** 2 + 0.2 ** 2);
    // the seating chosen has the higher worst case of the two
    expect(p10Zero(12, 0.2) + p10Swap(12, 0.6)).toBeGreaterThan(
      p10Zero(12, 0.6) + p10Swap(12, 0.2),
    );
    for (const order of [players, [...players].reverse()]) {
      const out = analyzeLineup(request(order));
      expect(out.no_move).toBe(false);
      expect(out.swaps.find((s) => s.out === 3)).toMatchObject({ in: 11, coin_flip: false });
      expect(out.swaps.find((s) => s.out === 7)).toMatchObject({ in: 10, coin_flip: false });
      expect(out.rec.delta_vs_next.value).toBeCloseTo(23, 4);
    }
  });

  it("totals sum in player-id order: a reversed roster rounds every total alike", () => {
    // nine means whose sum lands on a rounding boundary: added 1…9 it is 115.76365, added 9…1
    // 115.76364999999998 — the 4-decimal totals (e_points_before, point_estimate) split by order
    const means = [
      10.81588, 12.49612, 7.213, 13.8078, 17.68363, 13.85163, 19.33113, 13.34219, 7.22227,
    ] as const;
    const positions = ["QB", "RB", "RB", "WR", "WR", "TE", "WR", "D/ST", "K"] as const;
    const players = means.map((m, i) =>
      player(i + 1, positions[i] ?? "WR", m, SEATS[i] ?? SLOT.BE),
    );
    players.push(player(10, "RB", 1, SLOT.BE));
    expect(means.reduce((x, m) => x + m, 0)).not.toBe(
      [...means].reverse().reduce((x, m) => x + m, 0),
    );
    const a = analyzeLineup(request(players));
    const b = analyzeLineup(request([...players].reverse()));
    expect(a.e_points_before).toBe(b.e_points_before);
    expect(a.rec.point_estimate).toBe(b.rec.point_estimate);
    expect(normalised(b)).toEqual(normalised(a));
    // and with an opponent listed in either order: P(win), the mode basis and Δ alike
    const opponent = players.map((p) => ({ ...p, player_id: 100 + p.player_id }));
    const c = analyzeLineup(request(players, { opponent }));
    const d = analyzeLineup(request([...players].reverse(), { opponent: [...opponent].reverse() }));
    expect(normalised(d)).toEqual(normalised(c));
  });
});
