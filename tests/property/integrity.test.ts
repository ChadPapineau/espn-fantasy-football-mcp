// integrity.test.ts — roadmap C7 Stage A properties (docs/evals/c7-integrity.md §4 P1–P9) over
// random synthetic leagues (src/domain/league/integrity.ts,
// src/domain/analytics/integrity-status.ts): consistent bodies have no hard finding (current week
// with holders; past weeks with any pool fields), one injected fault per hard code is found
// exactly, findings do not depend on order, adding entries never lowers a count, the warning stays
// within its bounds whatever the counts and names, the checks are total, IR over its seats is never
// H5, the status ordinals and their asymmetry, and the binomial tail's shape. Synthetic ids only.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  binomialUpperTail,
  espnStatusOrdinal,
  officialStatusOrdinal,
  statusDisagreement,
} from "../../src/domain/analytics/integrity-status.js";
import {
  INTEGRITY_MAX_EXAMPLES,
  INTEGRITY_WARNING_MAX_CHARS,
  checkRosterSnapshot,
  hardOf,
  integrityWarning,
  type IntegrityReport,
  type RosterSnapshotCheck,
} from "../../src/domain/league/integrity.js";
import type { Roster } from "../../src/domain/league/types.js";
import { SLOTS, entry, player, roster } from "../domain/league/integrity-helpers.js";

const leagueOf = (n: number): Roster[] => Array.from({ length: n }, (_, i) => roster(i + 1));

function run(rosters: readonly Roster[], over: Partial<RosterSnapshotCheck> = {}): IntegrityReport {
  return checkRosterSnapshot({
    rosters,
    week: 5,
    current_week: 5,
    league_size: rosters.length,
    slots: SLOTS,
    settings_older_than_body: false,
    other_team_sets: {
      standings: rosters.map((r) => r.team.team_id),
      schedule: rosters.map((r) => r.team.team_id),
    },
    ...over,
  });
}

const countOf = (r: IntegrityReport, code: string): number =>
  r.findings.find((f) => f.code === code)?.count ?? 0;

const shuffled = <T>(xs: readonly T[], keys: readonly number[]): T[] =>
  xs
    .map((x, i) => ({ x, k: keys[i % Math.max(1, keys.length)] ?? 0, i }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((o) => o.x);

describe("P1: consistent means no hard finding", () => {
  it("current week, holders set", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 14 }), (n) => {
        expect(hardOf(run(leagueOf(n)))).toEqual([]);
      }),
    );
  });
  it("past week, arbitrary pool fields", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 12 }),
        fc.array(
          fc.record({
            status: fc.constantFrom(null, "FREEAGENT", "WAIVERS", "ONTEAM"),
            on: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        fc.integer({ min: 1, max: 4 }),
        (n, fields, back) => {
          let k = 0;
          const rosters = leagueOf(n).map((r) => ({
            ...r,
            entries: r.entries.map((e) => {
              const f = fields[k++ % fields.length];
              return {
                ...e,
                player: { ...e.player, status: f?.status ?? null, on_team_id: f?.on ?? null },
              };
            }),
          }));
          const r = run(rosters, { week: 5 - back, current_week: 5 });
          expect(hardOf(r)).toEqual([]);
          expect(r.unchecked).toContain("holder_mismatch");
        },
      ),
    );
  });
});

describe("P2: one injected fault per hard code is found exactly", () => {
  it("H1, H2, H3 (current week), H4, H5, H6", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 10 }),
        fc.nat(),
        fc.nat(),
        fc.constantFrom("H1", "H2", "H3", "H4", "H5", "H6"),
        (n, a, b, which) => {
          const rosters = leagueOf(n);
          const t1 = a % n;
          const t2 = (t1 + 1 + (b % (n - 1))) % n;
          const r1 = rosters[t1]!;
          const r2 = rosters[t2]!;
          const bench = r1.entries[9];
          if (bench === undefined) throw new Error("fixture");
          let want: string;
          let id: number;
          switch (which) {
            case "H1":
              rosters[t2] = {
                ...r2,
                entries: [
                  ...r2.entries.slice(0, 9),
                  { ...bench, player: { ...bench.player, on_team_id: r2.team.team_id } },
                  ...r2.entries.slice(10),
                ],
              };
              want = "player_on_two_rosters";
              id = bench.player.ref.id;
              break;
            case "H2":
              rosters[t1] = {
                ...r1,
                entries: [...r1.entries.slice(0, 10), bench, ...r1.entries.slice(11)],
              };
              want = "player_twice_in_roster";
              id = bench.player.ref.id;
              break;
            case "H3":
              rosters[t1] = {
                ...r1,
                entries: r1.entries.map((e, i) =>
                  i === 9 ? { ...e, player: { ...e.player, on_team_id: r2.team.team_id } } : e,
                ),
              };
              want = "holder_mismatch";
              id = bench.player.ref.id;
              break;
            case "H4":
              rosters.splice(t1, 1);
              want = "team_set";
              id = r1.team.team_id;
              break;
            case "H5": {
              const extra = entry(player(9000 + a, "K"), 17);
              rosters[t1] = { ...r1, entries: [...r1.entries.slice(0, 11), extra] };
              want = "slot_overflow";
              id = r1.team.team_id;
              break;
            }
            default: {
              const odd = entry(player(9000 + a, "WR", { eligible_slot_ids: [3, 20] }), 3);
              rosters[t1] = { ...r1, entries: [...r1.entries.slice(0, 11), odd] };
              want = "slot_not_in_league";
              id = odd.player.ref.id;
            }
          }
          const hard = hardOf(
            run(rosters, {
              league_size: n,
              other_team_sets: {
                standings: leagueOf(n).map((r) => r.team.team_id),
                schedule: null,
              },
            }),
          );
          expect(hard.map((f) => f.code)).toEqual([want]);
          expect(hard[0]?.count).toBe(1);
          expect(hard[0]?.examples).toEqual([id]);
        },
      ),
    );
  });
});

describe("P3 permutation invariance and P4 monotonicity", () => {
  it("shuffling rosters and entries leaves the report unchanged", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 20 }),
        fc.boolean(),
        (n, keys, fault) => {
          const rosters = leagueOf(n);
          if (fault) {
            const r = rosters[0]!;
            rosters[0] = {
              ...r,
              entries: [...r.entries, r.entries[0]!],
            };
          }
          const a = run(rosters);
          const b = run(
            shuffled(rosters, keys).map((r) => ({ ...r, entries: shuffled(r.entries, keys) })),
          );
          expect(b).toEqual(a);
        },
      ),
    );
  });
  it("adding entries never lowers a count", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 8 }),
        fc.array(fc.tuple(fc.nat(), fc.nat(), fc.constantFrom(0, 2, 4, 20, 21, 3)), {
          minLength: 1,
          maxLength: 6,
        }),
        (n, adds) => {
          const rosters = leagueOf(n);
          const before = run(rosters);
          const more = rosters.map((r) => ({ ...r, entries: [...r.entries] }));
          for (const [t, src, slot] of adds) {
            const from = rosters[src % n]!;
            const e = from.entries[src % from.entries.length]!;
            (more[t % n] as { entries: Roster["entries"][number][] }).entries.push({
              ...e,
              slot_id: slot as Roster["entries"][number]["slot_id"],
            });
          }
          const after = run(more);
          for (const f of before.findings)
            expect(countOf(after, f.code)).toBeGreaterThanOrEqual(f.count);
        },
      ),
    );
  });
});

describe("P5: the warning's bounds", () => {
  it("≤ 400 chars, ASCII, ≤ 3 examples per code then +N more; no name ever", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 12 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 1, max: 9999 }),
        fc.string({ maxLength: 60 }),
        fc.constantFrom(
          "persisted",
          "not_reread_budget",
          "not_reread_outage",
          "not_reread_session",
          "not_reread_gate",
          "not_reread_used",
        ),
        fc.boolean(),
        (n, dups, week, name, outcome, waiver) => {
          const rosters = leagueOf(n).map((r) => ({
            ...r,
            team_name: {
              untrusted_text: {
                value: `HOSTILE${name}`,
                source: "espn.team.name",
                chars: 1,
                truncated: false,
              },
            } as never,
            entries: r.entries.map((e) => ({
              ...e,
              player: { ...e.player, name: `HOSTILE${name}` as never },
            })),
          }));
          // the same players on every roster: H1 with many examples; size off: H4
          const shared = (rosters[0] as Roster).entries.slice(0, Math.min(12, dups));
          const all = rosters.map((r, i) =>
            i === 0 ? r : { ...r, entries: [...r.entries, ...shared] },
          );
          const r = run(all, { league_size: n + 1 });
          const line = integrityWarning(r, { week, outcome, waiver_window: waiver });
          expect(line).not.toBeNull();
          const l = line ?? "";
          expect(l.length).toBeLessThanOrEqual(INTEGRITY_WARNING_MAX_CHARS);
          expect(/^[\x20-\x7e]*$/.test(l)).toBe(true);
          expect(l).not.toContain("HOSTILE");
          for (const m of l.matchAll(/\((?:players?|teams?) ([\d, ]+)/g))
            expect((m[1] ?? "").split(",").length).toBeLessThanOrEqual(INTEGRITY_MAX_EXAMPLES);
        },
      ),
    );
  });
});

describe("P6 totality and P7 IR overflow", () => {
  it("never throws; slots null sends the slot checks to unchecked", () => {
    fc.assert(
      fc.property(
        fc.anything(),
        fc.anything(),
        fc.option(fc.integer(), { nil: null }),
        (a, b, cw) => {
          const r = checkRosterSnapshot({
            rosters: [a, b] as never,
            week: 3,
            current_week: cw,
            league_size: null,
            slots: null,
            settings_older_than_body: false,
          });
          expect(r.unchecked).toEqual(
            expect.arrayContaining(["slot_overflow", "slot_not_in_league"]),
          );
        },
      ),
    );
  });
  it("IR over its seats never yields H5", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 6 }), fc.integer({ min: 2, max: 5 }), (n, k) => {
        const rosters = leagueOf(n);
        const r = rosters[0]!;
        const ir = Array.from({ length: k }, (_, i) =>
          entry(
            player(8000 + i, "RB", { injury_status: "OUT", status: "ONTEAM", on_team_id: 1 }),
            21,
          ),
        );
        rosters[0] = { ...r, entries: [...r.entries, ...ir] };
        const rep = run(rosters);
        expect(countOf(rep, "slot_overflow")).toBe(0);
        expect(countOf(rep, "ir_illegal")).toBe(1);
      }),
    );
  });
});

describe("P8 status ordinals and P9 the binomial tail", () => {
  const ESPN = [
    null,
    "ACTIVE",
    "QUESTIONABLE",
    "DAY_TO_DAY",
    "DOUBTFUL",
    "OUT",
    "SUSPENSION",
    "INJURY_RESERVE",
  ] as const;
  const OFFICIAL = [null, "Questionable", "Doubtful", "Out"] as const;
  it("ordinals lie in 0..3; strong only when ESPN is ≥ 2 milder, or out against a Full practice", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ESPN),
        fc.constantFrom(...OFFICIAL),
        fc.constantFrom(null, "Full", "Limited", "DNP"),
        (e, f, p) => {
          const eo = espnStatusOrdinal(e) ?? -1;
          const fo = officialStatusOrdinal(f) ?? -1;
          expect(eo).toBeGreaterThanOrEqual(0);
          expect(eo).toBeLessThanOrEqual(3);
          expect(fo).toBeGreaterThanOrEqual(0);
          const d = statusDisagreement({ espn: e, official: f, practice_latest: p });
          const strong = eo <= fo - 2 || (eo >= 3 && fo === 0 && p === "Full");
          expect(d === "strong").toBe(strong);
          if (!strong) expect(d).toBe(eo === fo ? "agree" : "weak");
        },
      ),
    );
  });
  it("in [0,1], non-increasing in k, non-decreasing in p, exact for n ≤ 30", () => {
    const exact = (k: number, n: number, p: number): number => {
      let s = 0;
      let c = 1;
      for (let i = 0; i <= n; i++) {
        if (i > 0) c = (c * (n - i + 1)) / i;
        if (i >= k) s += c * p ** i * (1 - p) ** (n - i);
      }
      return Math.min(1, s);
    };
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 31 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (n, k, p, q) => {
          const v = binomialUpperTail(k, n, p);
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
          expect(binomialUpperTail(k + 1, n, p)).toBeLessThanOrEqual(v + 1e-12);
          const [lo, hi] = p <= q ? [p, q] : [q, p];
          expect(binomialUpperTail(k, n, lo)).toBeLessThanOrEqual(
            binomialUpperTail(k, n, hi) + 1e-12,
          );
          expect(v).toBeCloseTo(exact(k, n, p), 9);
        },
      ),
    );
  });
});
