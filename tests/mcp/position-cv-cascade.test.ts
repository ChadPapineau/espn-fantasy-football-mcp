// position-cv-cascade.test.ts — roadmap C17 Stage B (design change 9: a tuned override reaches every
// consumer): espn_analyze_injury_cascade's claim evaluation (market-p1.ts waiverBase ->
// analyzeWaiversP1) reads the human-applied position_cv.<POS> exactly as espn_analyze_waivers does,
// and a document holding no position_cv serves the cascade byte-identically (R21-1). Fixture mode
// (fx-10h, where a rostered player's cascade has waivers beneficiaries), temp HOME, no network. Placeholders only (league id 0).
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TunedOverrides } from "../../src/mcp/services.js";
import { AGE_KEYS, maskVolatileValue } from "../golden/output-neutral.js";
import { ESPN_FIXTURES, call, connect, makeWorld, type World } from "./helpers/world.js";

const FX = path.join(ESPN_FIXTURES, "fx-10h");

/** Every claim evaluation the cascade hands E5: its cv_overrides and its verdicts. */
const seen: { cv: unknown; verdicts: string }[] = [];
vi.mock("../../src/domain/analytics/phase2.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../src/domain/analytics/phase2.js")>();
  return {
    ...m,
    analyzeWaiversP1: async (req: Parameters<typeof m.analyzeWaiversP1>[0]) => {
      const res = await m.analyzeWaiversP1(req);
      seen.push({
        cv: req.cv_overrides,
        verdicts: JSON.stringify(res.data.candidates),
      });
      return res;
    },
  };
});

let world: World;
/** The first rostered QB/RB/WR/TE whose cascade prices at least one available beneficiary. */
let subject = 0;
beforeAll(async () => {
  const m = JSON.parse(readFileSync(path.join(FX, "manifest.json"), "utf8")) as {
    clock: string;
    my_team_id: number;
  };
  world = await makeWorld({
    env: { EFF_FIXTURE_DIR: FX, EFF_TOOLSET: "full" },
    teamId: m.my_team_id,
    clock: m.clock,
    publishEspn: true,
    publishNflverse: true,
  });
  const c = await connect(world, { options: { toolset: "full", cpuDeadlineMs: null } });
  try {
    const r = await call(c.client, "espn_get_roster", { week: 5 });
    const mine = (r.body.data as { players: { player_id: number; position: string }[] }).players;
    for (const p of mine.filter((x) => ["QB", "RB", "WR", "TE"].includes(x.position))) {
      seen.length = 0;
      const e = await call(c.client, "espn_analyze_injury_cascade", {
        player: { player_ids: [p.player_id] },
      });
      if (!e.isError && seen.some((s) => s.verdicts !== "[]")) {
        subject = p.player_id;
        break;
      }
    }
  } finally {
    seen.length = 0;
    await c.close();
  }
  expect(subject).toBeGreaterThan(0);
}, 600_000);
afterAll(() => {
  world.cleanup();
});

/** The cascade's served data under `tuned` (clock stamps and the datasets' running age masked). */
async function cascade(tuned: TunedOverrides | null): Promise<string> {
  const c = await connect(world, { options: { tuned, cpuDeadlineMs: null, toolset: "full" } });
  try {
    const r = await call(c.client, "espn_analyze_injury_cascade", {
      player: { player_ids: [subject] },
    });
    expect(r.isError, JSON.stringify(r.body).slice(0, 300)).toBe(false);
    return JSON.stringify(maskVolatileValue(r.body.data, AGE_KEYS));
  } finally {
    await c.close();
  }
}

const ALL_AT_BOUND: TunedOverrides = {
  values: {
    "position_cv.QB": 1.2,
    "position_cv.RB": 1.2,
    "position_cv.WR": 1.2,
    "position_cv.TE": 1.2,
    "position_cv.K": 1.2,
  },
  updated_at: "2026-10-01T00:00:00.000Z",
};

describe("espn_analyze_injury_cascade reads the tuned position_cv; none applied serves as shipped", () => {
  it("no position_cv in the document: the cascade's data is byte-identical to no document", async () => {
    const base = await cascade(null);
    for (const tuned of [
      { values: {}, updated_at: null },
      { values: { "shrink_k.yards_per_target": 50 }, updated_at: "2026-10-01T00:00:00.000Z" },
    ] satisfies TunedOverrides[])
      expect(await cascade(tuned)).toBe(base);
  }, 240_000);

  it("the claim evaluation carries the applied values and its verdict inputs move with them", async () => {
    seen.length = 0;
    await cascade(null);
    const shipped = seen.splice(0);
    await cascade(ALL_AT_BOUND);
    const tuned = seen.splice(0);
    // the cascade priced at least one claim (otherwise this test proves nothing)
    expect(shipped.some((s) => s.verdicts !== "[]")).toBe(true);
    expect(tuned.length).toBe(shipped.length);
    for (const s of shipped) expect(s.cv).toBeNull();
    for (const t of tuned) expect(t.cv).toEqual(ALL_AT_BOUND.values);
    // the evaluation's own result (each candidate's verdict and value) changes
    expect(tuned.map((t) => t.verdicts)).not.toEqual(shipped.map((s) => s.verdicts));
  }, 240_000);
});
