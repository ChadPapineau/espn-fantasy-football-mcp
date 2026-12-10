// position-cv-tuned.test.ts — roadmap C17 Stage B through the real composition root (fixture mode,
// league-a; no network, temp HOME): the applied tuned values the server read at start
// (McpServerOptions.tuned, from `tuned-parameters.json`) reach E1's served spread — a human-applied
// `position_cv.<POS>` widens that position's Dists and nothing else's — and a document holding no
// position_cv (absent, empty, or only other parameters v1 does not read) serves E1 byte-identically
// (E5's spreads: tests/domain/analytics/position-cv-overrides.test.ts and the golden's roster calls).
// The review's follow-up: espn_analyze_replacement, espn_analyze_schedule and espn_analyze_roster
// now read the tuned value too, and serve byte-identically with no position_cv applied; each tool's
// output changes at the bound, and every engine site it reaches is handed the applied values.
// Placeholders only (league id 0).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TunedOverrides } from "../../src/mcp/services.js";
import { AGE_KEYS, maskVolatileValue } from "../golden/output-neutral.js";
import { call, connect, makeWorld, type World } from "./helpers/world.js";

/**
 * Every E4 / E8 / E9 engine call and the cv_overrides it was handed (pass-through: the served bytes
 * are the real engines'). A site that drops the override shows here even where the fixture's state
 * leaves that site's numbers unread (no streamed seat in E8, every rostered player with a ROS total
 * in E9's droppables, E9's replacement read only for streamability).
 */
const engineCalls: { engine: string; cv: unknown }[] = [];
vi.mock("../../src/domain/analytics/seasonRoster.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../src/domain/analytics/seasonRoster.js")>();
  const spy =
    <A extends { cv_overrides?: unknown }, R>(engine: string, f: (a: A) => R) =>
    (a: A): R => {
      engineCalls.push({ engine, cv: a.cv_overrides });
      return f(a);
    };
  return {
    ...m,
    analyzeReplacement: spy("replacement", m.analyzeReplacement),
    analyzeSchedule: spy("schedule", m.analyzeSchedule),
    analyzeRoster: spy("roster", m.analyzeRoster),
  };
});

let world: World;
beforeAll(async () => {
  world = await makeWorld({});
}, 120_000);
afterAll(() => {
  world.cleanup();
});

interface Proj {
  player_id: number;
  position: string;
  weeks: { points: { mean: number; p10: number; p90: number } }[];
}

const ARGS = { players: { team_id: 1 }, horizon: "week", week: 4, seed: 4, n_sims: 1000 };

/** One call's data under `tuned` (clock stamps and the datasets' running age masked). */
async function served(tool: string, args: Record<string, unknown>, tuned: TunedOverrides | null) {
  const c = await connect(world, { options: { tuned, cpuDeadlineMs: null, toolset: "full" } });
  try {
    const r = await call(c.client, tool, args);
    expect(r.isError, JSON.stringify(r.body).slice(0, 300)).toBe(false);
    return maskVolatileValue(r.body.data, AGE_KEYS) as Record<string, unknown>;
  } finally {
    await c.close();
  }
}

describe("a tuned position_cv reaches E1; none applied serves as shipped", () => {
  it("no position_cv in the document: E1's data is byte-identical to no document", async () => {
    const base = JSON.stringify(await served("espn_project_players", ARGS, null));
    for (const tuned of [
      { values: {}, updated_at: null },
      { values: { "shrink_k.yards_per_target": 50 }, updated_at: "2026-10-01T00:00:00.000Z" },
    ])
      expect(JSON.stringify(await served("espn_project_players", ARGS, tuned))).toBe(base);
  }, 120_000);

  it("position_cv.RB widens every RB's first week and leaves the means and other positions alone", async () => {
    const a = (await served("espn_project_players", ARGS, null)).projections as Proj[];
    const b = (
      await served("espn_project_players", ARGS, {
        values: { "position_cv.RB": 1.2 },
        updated_at: "2026-10-01T00:00:00.000Z",
      })
    ).projections as Proj[];
    let widened = 0;
    for (const p of a) {
      const q = b.find((x) => x.player_id === p.player_id);
      const pa = p.weeks[0]?.points;
      const pb = q?.weeks[0]?.points;
      if (pa === undefined || pb === undefined) continue;
      expect(pb.mean).toBe(pa.mean);
      if (p.position === "RB" && pa.mean > 0) {
        expect(pb.p90 - pb.p10).toBeGreaterThan(pa.p90 - pa.p10);
        widened += 1;
      } else if (p.position !== "RB") expect(pb).toEqual(pa);
    }
    expect(widened).toBeGreaterThan(0);
  }, 120_000);
});

describe("E4, E8 and E9 read the tuned position_cv; none applied serves as shipped", () => {
  const NONE: TunedOverrides[] = [
    { values: {}, updated_at: null },
    { values: { "shrink_k.yards_per_target": 50 }, updated_at: "2026-10-01T00:00:00.000Z" },
  ];
  for (const [tool, args] of [
    ["espn_analyze_replacement", { detail: "full" }],
    ["espn_analyze_schedule", { seed: 2 }],
    ["espn_analyze_roster", { seed: 2 }],
  ] as const)
    it(`${tool}: no position_cv in the document is byte-identical to no document`, async () => {
      const base = JSON.stringify(await served(tool, args, null));
      for (const tuned of NONE) expect(JSON.stringify(await served(tool, args, tuned))).toBe(base);
    }, 120_000);

  it("position_cv at the bound changes each of E4, E8 and E9 (the override is wired at every site)", async () => {
    const tuned: TunedOverrides = {
      values: {
        "position_cv.QB": 1.2,
        "position_cv.RB": 1.2,
        "position_cv.WR": 1.2,
        "position_cv.TE": 1.2,
        "position_cv.K": 1.2,
      },
      updated_at: "2026-10-01T00:00:00.000Z",
    };
    for (const [tool, args, engines] of [
      ["espn_analyze_replacement", { detail: "full" }, ["replacement"]],
      ["espn_analyze_schedule", { seed: 2 }, ["schedule"]],
      ["espn_analyze_roster", { seed: 2 }, ["replacement", "roster"]],
    ] as const) {
      engineCalls.length = 0;
      const a = JSON.stringify(await served(tool, args, null));
      const shipped = engineCalls.splice(0);
      const b = JSON.stringify(await served(tool, args, tuned));
      const applied = engineCalls.splice(0);
      expect(b, `${tool} ignores the tuned position_cv`).not.toBe(a);
      // every engine site the tool reaches is handed the applied values (none: null)
      for (const e of engines) {
        expect(
          shipped.some((c) => c.engine === e),
          `${tool} never ran ${e}`,
        ).toBe(true);
        expect(
          applied.some((c) => c.engine === e),
          `${tool} never ran ${e}`,
        ).toBe(true);
      }
      for (const c of shipped) expect(c.cv, `${tool} ${c.engine}`).toBeNull();
      for (const c of applied) expect(c.cv, `${tool} ${c.engine}`).toEqual(tuned.values);
    }
  }, 240_000);
});
