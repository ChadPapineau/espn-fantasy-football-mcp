// opponent-lineup.test.ts — roadmap C35 Stage 1 properties (design §6 P1–P7) over random rosters and
// random lineups as set (src/domain/analytics/opponent-lineup.ts; matchup.ts `opponent_lineup`):
// the risk is never negative for a legal set lineup that fills as many seats as his best; a set
// lineup equal to the best gives a risk of 0 and equal numbers; the option never moves `p_win`;
// promoting a better reserve never raises the risk; issues name only set starters and count every
// empty seat; a held player is never re-seated; the reading's bounds hold. Synthetic ids only.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LineupPlayer } from "../../src/domain/analytics/lineup.js";
import { analyzeMatchupWin, type MatchupPlayer } from "../../src/domain/analytics/matchup.js";
import { OPPONENT_LINEUP, readOpponentLineup } from "../../src/domain/analytics/opponent-lineup.js";
import { canOccupySlot } from "../../src/domain/league/slots.js";
import { seededRng } from "../../src/domain/clock.js";
import { dist, referenceSlots } from "../domain/analytics/helpers.js";
import { fullRoster, gmp, gp, scenarioRequest } from "../golden/output-neutral.js";

const ROSTER = referenceSlots();
/** One entry per starting seat, display order. */
const SEATS: readonly number[] = ROSTER.slots
  .filter((s) => s.class === "starter" || s.class === "flex")
  .flatMap((s) => Array.from({ length: s.count }, () => s.slot_id));
const POSITIONS = ["QB", "RB", "RB", "WR", "WR", "TE", "K", "D/ST"] as const;

interface Gen {
  readonly players: { pos: string; mean: number; cv: number; locked: boolean }[];
  /** Per seat: the index (mod eligible count) of the player put there, or -1 for empty. */
  readonly picks: number[];
}

const genArb: fc.Arbitrary<Gen> = fc.record({
  players: fc.array(
    fc.record({
      pos: fc.constantFrom(...POSITIONS),
      mean: fc.double({ min: 0, max: 30, noNaN: true }),
      cv: fc.double({ min: 0.1, max: 0.7, noNaN: true }),
      locked: fc.boolean(),
    }),
    { minLength: 6, maxLength: 16 },
  ),
  picks: fc.array(fc.integer({ min: -1, max: 20 }), {
    minLength: SEATS.length,
    maxLength: SEATS.length,
  }),
});

/** A roster whose set lineup is a random legal assignment (every seat one eligible player or empty). */
function build(g: Gen, withLocks = false): LineupPlayer[] {
  const ps = g.players.map((x, i) =>
    gp(300 + i, x.pos, Math.round(x.mean * 100) / 100, 20, {
      points: dist(Math.round(x.mean * 100) / 100, x.cv),
      locked: withLocks && x.locked,
    }),
  );
  const used = new Set<number>();
  SEATS.forEach((slot, k) => {
    const pick = g.picks[k] ?? -1;
    if (pick < 0) return;
    const free = ps.filter((p) => !used.has(p.player_id) && canOccupySlot(slot, p));
    const p = free[pick % Math.max(1, free.length)];
    if (p === undefined) return;
    used.add(p.player_id);
    ps[ps.indexOf(p)] = { ...p, slot_id: slot };
  });
  return ps;
}

const asMp = (ps: readonly LineupPlayer[]): MatchupPlayer[] => ps.map((p) => gmp(p));

/** Places `ids` into the starting seats (a DFS matching), everyone else on the bench. */
function placed(ps: readonly LineupPlayer[], ids: ReadonlySet<number>): LineupPlayer[] {
  const who = ps.filter((p) => ids.has(p.player_id));
  const seatOf = new Map<number, number>();
  const taken = new Array<number | null>(SEATS.length).fill(null);
  const tryPlace = (i: number, seen: Set<number>): boolean => {
    const p = who[i];
    if (p === undefined) return false;
    for (let s = 0; s < SEATS.length; s++) {
      const slot = SEATS[s];
      if (slot === undefined || seen.has(s) || !canOccupySlot(slot, p)) continue;
      seen.add(s);
      const cur = taken[s];
      if (cur === null || cur === undefined || tryPlace(cur, seen)) {
        taken[s] = i;
        seatOf.set(p.player_id, slot);
        return true;
      }
    }
    return false;
  };
  who.forEach((_, i) => tryPlace(i, new Set()));
  return ps.map((p) => ({ ...p, slot_id: seatOf.get(p.player_id) ?? 20 }));
}

const read = (ps: readonly MatchupPlayer[], held: (p: MatchupPlayer) => boolean = () => false) =>
  readOpponentLineup({ roster: ROSTER, opponent: ps, held, schedule_known: true });

const normalOn = (ps: readonly LineupPlayer[]) =>
  analyzeMatchupWin({
    ...scenarioRequest({ method: "normal", opponent: asMp(ps) }),
    opponent_lineup: true,
  });

const risk = async (ps: readonly LineupPlayer[]): Promise<number> => {
  const r = (await normalOn(ps)).data.opponent_lineup;
  if (r === undefined) throw new Error("no reading");
  return r.points_at_risk.mean;
};

describe("C35 properties", () => {
  it("P1: a legal set lineup filling as many seats as his best never has a negative risk", async () => {
    await fc.assert(
      fc.asyncProperty(genArb, async (g) => {
        const ps = build(g);
        const r = read(asMp(ps));
        if (r.legal && r.filled_set === r.filled_best)
          expect(await risk(ps)).toBeGreaterThanOrEqual(0);
        expect(r.legal).toBe(true);
      }),
      { numRuns: 150 },
    );
  });

  it("P2: a set lineup equal to the best gives a risk of 0 and equal numbers", async () => {
    await fc.assert(
      fc.asyncProperty(genArb, async (g) => {
        const ps0 = build(g);
        const best = new Set(read(asMp(ps0)).best.map((p) => p.player.player_id));
        const ps = placed(ps0, best);
        const o = await normalOn(ps);
        const r = o.data.opponent_lineup;
        expect(r?.set_is_best).toBe(true);
        expect(r?.points_at_risk).toEqual({ mean: 0, p10: 0, p90: 0 });
        expect(r?.p_win_vs_set).toBe(r?.p_win_vs_best);
        expect(r?.p_win_vs_best).toBe(o.data.p_win);
      }),
      { numRuns: 100 },
    );
  });

  it("P3: the option never moves p_win, for every seed and mode", async () => {
    await fc.assert(
      fc.asyncProperty(
        genArb,
        fc.integer({ min: 0, max: 2 ** 31 - 1 }),
        fc.constantFrom("pre" as const, "live" as const),
        async (g, seed, mode) => {
          const ps = build(g);
          if (mode === "live" && read(asMp(ps)).set.length === 0) return;
          const base = () =>
            scenarioRequest({ mode, opponent: asMp(ps), n_sims: 1000, rng: seededRng(seed) });
          const off = await analyzeMatchupWin(base());
          const on = await analyzeMatchupWin({ ...base(), opponent_lineup: true });
          expect(on.data.p_win).toBe(off.data.p_win);
          expect(on.data.interval).toEqual(off.data.interval);
          expect(on.completed_paths).toBe(off.completed_paths);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("P4: promoting a higher-mean eligible reserve into a legal set lineup never raises the risk", async () => {
    await fc.assert(
      fc.asyncProperty(genArb, fc.nat(), async (g, which) => {
        const ps = build(g);
        const starters = ps.filter((p) => p.slot_id !== 20);
        const swaps = starters.flatMap((s) =>
          ps
            .filter(
              (r) =>
                r.slot_id === 20 && r.points.mean > s.points.mean && canOccupySlot(s.slot_id, r),
            )
            .map((r) => [s, r] as const),
        );
        const sw = swaps[which % Math.max(1, swaps.length)];
        if (sw === undefined) return;
        const [s, r] = sw;
        const after = ps.map((p) =>
          p.player_id === s.player_id
            ? { ...p, slot_id: 20 }
            : p.player_id === r.player_id
              ? { ...p, slot_id: s.slot_id }
              : p,
        );
        expect(await risk(after)).toBeLessThanOrEqual((await risk(ps)) + 1e-4);
      }),
      { numRuns: 120 },
    );
  });

  it("P5: issues name only set starters; empty_seat counts equal seats minus occupants per slot", () => {
    fc.assert(
      fc.property(genArb, (g) => {
        const ps = asMp(build(g));
        const r = read(ps);
        const setIds = new Set(r.set.map((p) => p.player.player_id));
        for (const i of r.issues)
          expect(i.player_id === null || setIds.has(i.player_id)).toBe(true);
        expect(r.issues_total).toBeLessThanOrEqual(OPPONENT_LINEUP.maxIssues);
        for (const s of ROSTER.slots.filter((x) => x.class === "starter" || x.class === "flex")) {
          const occ = r.set.filter((p) => p.player.slot_id === s.slot_id).length;
          const empties = r.issues.filter((i) => i.slot === s.name && i.kind === "empty_seat");
          expect(empties).toHaveLength(Math.max(0, s.count - occ));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("P6: a held player is never re-seated (a held starter stays in, a held reserve stays out)", () => {
    fc.assert(
      fc.property(genArb, (g) => {
        const ps = asMp(build(g, true));
        const r = read(ps, (p) => p.player.locked);
        const best = new Set(r.best.map((p) => p.player.player_id));
        for (const p of ps) {
          if (!p.player.locked) continue;
          if (p.player.slot_id === 20) expect(best.has(p.player.player_id)).toBe(false);
          else expect(best.has(p.player.player_id)).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("P7: the reading's bounds hold", async () => {
    await fc.assert(
      fc.asyncProperty(
        genArb,
        fc.constantFrom("mc" as const, "normal" as const),
        async (g, method) => {
          const ps = [...build(g), ...fullRoster(400).slice(9)];
          const o = await analyzeMatchupWin({
            ...scenarioRequest({ method, opponent: asMp(ps), n_sims: 1000 }),
            opponent_lineup: true,
            schedule_known: true,
          });
          const r = o.data.opponent_lineup;
          if (r === undefined) throw new Error("no reading");
          for (const p of [r.p_win_vs_set, r.p_win_vs_best]) {
            expect(p).toBeGreaterThanOrEqual(0);
            expect(p).toBeLessThanOrEqual(1);
          }
          expect(r.points_at_risk.p10).toBeLessThanOrEqual(r.points_at_risk.mean);
          expect(r.points_at_risk.p90).toBeGreaterThanOrEqual(r.points_at_risk.mean);
          expect(r.issues.length).toBeLessThanOrEqual(30);
          expect(Number.isFinite(r.mu_set) && Number.isFinite(r.mu_best)).toBe(true);
          const names = new Set(ROSTER.slots.map((s) => s.name));
          for (const i of r.issues) expect(i.slot === null || names.has(i.slot)).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });
});
