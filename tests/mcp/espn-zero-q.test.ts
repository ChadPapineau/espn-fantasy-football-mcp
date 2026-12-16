// espn-zero-q.test.ts — roadmap C12 Stage 2 end to end (design C12 §2; changelog §R21, R21-1): the
// EFF_ESPN_ZERO_Q override through the served tools. On fx-10h's questionable-late variant one Team 02
// starter (an RB) is QUESTIONABLE; a platform proxy sets ESPN's week-5 projection for him to 0 in
// every platform read (the case C12 covers; no committed fixture has it). The mode comes from the
// environment only (loadConfig → buildServices → McpServerOptions.espnZeroQ → project()'s
// espn_zero_mode → v1 and, under `full`, v2's merge), never from a test-side option.
// - `espn` (the default): his week is ESPN's point mass at 0, no override driver or text.
// - `estimate`: his week has a positive mean, the discounted P(active), the override driver and
//   assumption; every other player's week is byte-identical to mode `espn`; the result passes the
//   tool's strict output schema. E1, E2 and E3 (full) are checked.
// - Scope across tools (the CHANGELOG / README / eval-doc claim): espn_analyze_waivers under `full`
//   with value_source ensemble values players through E1, so it moves under `estimate`; with
//   value_source espn_ros (valueWeeks only), espn_analyze_trade and espn_analyze_replacement read
//   ESPN's raw weekly number and stay byte-identical (masked clocks only).
// Fixture mode, nflverse datasets seeded from fixtures, temp HOME, no network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { datasetDir, storePath } from "../../src/config/paths.js";
import { outputSchemaOf, type AnyToolDefinition } from "../../src/mcp/define.js";
import type { McpServices } from "../../src/mcp/services.js";
import {
  analyzeLineupTool,
  analyzeWaiversTool,
  projectPlayersTool,
} from "../../src/mcp/tools/analytics.js";
import { analyzeMatchupTool } from "../../src/mcp/tools/analytics-p1.js";
import { clearMatchupMemo } from "../../src/mcp/tools/projection-v2.js";
import { AGE_KEYS, maskVolatile } from "../golden/output-neutral.js";
import { seedDatasets } from "../integration/helpers/seed.js";
import { ESPN_FIXTURES, SEASON, call, connect, makeWorld } from "./helpers/world.js";

const DIR = path.join(ESPN_FIXTURES, "fx-10h", "questionable-late");
const manifest = JSON.parse(readFileSync(path.join(DIR, "manifest.json"), "utf8")) as {
  clock: string;
  my_team_id: number;
};

type J = Record<string, unknown>;
type Mode = "espn" | "estimate";
type Toolset = "core" | "full";

/** A deep copy of `v` with the targets' ESPN weekly projection 0 and their status QUESTIONABLE. */
function zeroed(v: unknown, ids: ReadonlySet<number>): unknown {
  if (Array.isArray(v)) return v.map((x) => zeroed(x, ids));
  if (v !== null && typeof v === "object") {
    const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, zeroed(x, ids)]));
    const ref = (v as { ref?: { id?: unknown } }).ref;
    if (
      typeof ref?.id === "number" &&
      ids.has(ref.id) &&
      Object.hasOwn(o, "projection_week_espn")
    ) {
      o.projection_week_espn = 0;
      o.injury_status = "QUESTIONABLE";
    }
    return o;
  }
  return v;
}

/** The services with every platform read's result passed through `zeroed`. */
function withEspnZero(services: McpServices, ids: ReadonlySet<number>): McpServices {
  const real = services.platform;
  const platform = new Proxy(real, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      const fn = (v as (...a: unknown[]) => unknown).bind(target);
      return (...args: unknown[]) => {
        const r = fn(...args);
        return r instanceof Promise ? r.then((x) => zeroed(x, ids)) : r;
      };
    },
  });
  return { ...services, platform };
}

/**
 * The QUESTIONABLE starter's player id on the variant and two other QB/RB/WR/TE starters (read once,
 * mode espn, no proxy).
 */
async function questionableIds(): Promise<{ id: number; others: number[] }> {
  const world = await makeWorld({
    env: { EFF_FIXTURE_DIR: DIR, EFF_TOOLSET: "core" },
    teamId: manifest.my_team_id,
    clock: manifest.clock,
  });
  const c = await connect(world, { options: { toolset: "core" } });
  try {
    const r = await call(c.client, "espn_get_roster", { week: 5 });
    const rows = (r.body.data as { players: J[] }).players;
    const q = rows.filter(
      (x) =>
        (x.slot_class === "starter" || x.slot_class === "flex") &&
        x.injury_status === "QUESTIONABLE",
    );
    expect(q).toHaveLength(1);
    expect(q[0]!.position).toBe("RB");
    const others = rows
      .filter(
        (x) =>
          x.player_id !== q[0]!.player_id &&
          (x.injury_status ?? "ACTIVE") === "ACTIVE" &&
          ["QB", "RB", "WR", "TE"].includes(x.position as string) &&
          (x.slot_class === "starter" || x.slot_class === "flex"),
      )
      .slice(0, 2)
      .map((x) => x.player_id as number);
    expect(others).toHaveLength(2);
    return { id: q[0]!.player_id as number, others };
  } finally {
    await c.close();
    world.cleanup();
  }
}

/** Calls `tool` once per argument set in a fresh world under `mode`/`toolset` (the env alone). */
async function run(
  mode: Mode | null,
  toolset: Toolset,
  ids: readonly number[],
  calls: readonly (readonly [string, J])[],
): Promise<{ body: J; raw: unknown; isError: boolean }[]> {
  const world = await makeWorld({
    env: {
      EFF_FIXTURE_DIR: DIR,
      EFF_TOOLSET: toolset,
      ...(mode === null ? {} : { EFF_ESPN_ZERO_Q: mode }),
    },
    teamId: manifest.my_team_id,
    clock: manifest.clock,
    publishEspn: false,
  });
  try {
    expect(world.options.espnZeroQ).toBe(mode ?? "espn");
    await seedDatasets(world.store, {
      storePath: storePath(world.cache),
      datasetDir: datasetDir(world.cache),
      cache: world.cache,
      clock: world.clock,
      season: SEASON,
      fixtureDir: DIR,
    });
    world.store.reopenChangedDatasets();
    clearMatchupMemo();
    const c = await connect(world, {
      options: { toolset, cpuDeadlineMs: null },
      services: withEspnZero(world.services, new Set(ids)),
    });
    try {
      const out: { body: J; raw: unknown; isError: boolean }[] = [];
      for (const [name, args] of calls) out.push(await call(c.client, name, args));
      return out;
    } finally {
      await c.close();
    }
  } finally {
    world.cleanup();
  }
}

interface Week {
  week: number;
  points: { mean: number; p_zero: number };
  p_active: number;
  inputs: { weight_espn: number; espn: number | null };
}
interface Player {
  player_id: number | null;
  weeks: Week[];
  drivers: { name: string; contribution: number }[];
  assumptions: { text: string }[];
}

const players = (b: J): Player[] => (b.data as { projections: Player[] }).projections;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const masked = (b: J): string => maskVolatile(JSON.stringify(b), AGE_KEYS);
const valid = (tool: AnyToolDefinition, b: J): boolean => outputSchemaOf(tool).safeParse(b).success;

const E1_ARGS = { players: { team_id: 2 }, horizon: "week", seed: 3, n_sims: 1000 } as const;
/** A few players, detail full: no budget step cuts their drivers or assumptions. */
const e1Few = (ids: readonly number[]): J => ({
  players: { player_ids: ids },
  horizon: "week",
  seed: 3,
  n_sims: 1000,
  detail: "full",
});
const E2_ARGS = { seed: 6 } as const;
const E3_ARGS = { mode: "pre", n_sims: 2000, seed: 8 } as const;
const WAIVERS_ENSEMBLE = { value_source: "ensemble" } as const;

describe("C12 EFF_ESPN_ZERO_Q end to end (a QUESTIONABLE starter ESPN projects at 0)", () => {
  for (const toolset of ["core", "full"] as const)
    it(`${toolset}: espn serves ESPN's 0; estimate overrides him alone, schema-valid`, async () => {
      const { id, others: two } = await questionableIds();
      const calls: [string, J][] = [
        ["espn_project_players", E1_ARGS],
        ["espn_analyze_lineup", E2_ARGS],
        ["espn_project_players", e1Few([id, ...two])],
        ...(toolset === "full" ? ([["espn_analyze_matchup", E3_ARGS]] as [string, J][]) : []),
      ];
      const dflt = await run(null, toolset, [id], calls);
      const espn = await run("espn", toolset, [id], calls);
      const est = await run("estimate", toolset, [id], calls);
      for (const r of [...dflt, ...espn, ...est])
        expect(r.isError, JSON.stringify(r.body).slice(0, 300)).toBe(false);
      // the default is mode espn, byte for byte
      expect(dflt.map((r) => masked(r.body))).toEqual(espn.map((r) => masked(r.body)));

      // E1: mode espn serves ESPN's 0 for him
      const e1Espn = players(espn[0]!.body);
      const e1Est = players(est[0]!.body);
      const him = (ps: Player[]): Player => ps.find((p) => p.player_id === id)!;
      const wEspn = him(e1Espn).weeks[0]!;
      const wEst = him(e1Est).weeks[0]!;
      expect(wEspn.points.mean).toBe(0);
      expect(wEspn.points.p_zero).toBe(1);
      // him and two others at detail full: every driver and assumption served (the team-wide call
      // fits a 10 000-character budget, so his longer assumption text moves what it trims for others)
      const oneEspn = him(players(espn[2]!.body));
      const oneEst = him(players(est[2]!.body));
      expect(oneEspn.weeks[0]!.points.mean).toBe(0);
      expect(oneEspn.drivers.some((d) => d.name === "espn_zero_override")).toBe(false);
      expect(oneEspn.assumptions.some((a) => a.text.startsWith("ESPN projects 0 while"))).toBe(
        false,
      );
      // mode estimate: a positive mean, a discounted P(active) below the designation's, zero mass
      // at least 1 − p (X = B·Y), the driver, the assumption, weight_espn 0 for that week
      expect(wEst.points.mean).toBeGreaterThan(0);
      expect(wEst.p_active).toBeGreaterThan(0);
      expect(wEst.p_active).toBeLessThan(wEspn.p_active);
      // (sampled: 1 000 paths in v1, so within 0.05 of 1 − p)
      expect(wEst.points.p_zero).toBeGreaterThanOrEqual(1 - wEst.p_active - 0.05);
      expect(wEst.points.p_zero).toBeLessThan(1);
      expect(wEst.inputs.weight_espn).toBe(0);
      expect(wEst.inputs.espn).toBe(0);
      const drv = oneEst.drivers.find((d) => d.name === "espn_zero_override");
      expect(drv).toBeDefined();
      expect(drv!.contribution).toBeGreaterThan(0);
      expect(
        oneEst.assumptions.some((a) =>
          a.text.startsWith("ESPN projects 0 while listing him questionable: if active"),
        ),
      ).toBe(true);
      // every other player is byte-identical between the modes (the untrimmed call)
      const others = (ps: Player[]): string => JSON.stringify(ps.filter((p) => p.player_id !== id));
      expect(players(est[2]!.body)).toHaveLength(3);
      expect(others(players(est[2]!.body))).toBe(others(players(espn[2]!.body)));
      // the team-wide call: the others' zero mass and P(active) never move (at the 0.01 the budget
      // may round them to)
      const core = (ps: Player[]): string =>
        JSON.stringify(
          ps
            .filter((p) => p.player_id !== id)
            .map((p) => [p.player_id, p.weeks.map((w) => [r2(w.points.p_zero), w.p_active])]),
        );
      expect(core(e1Est)).toBe(core(e1Espn));
      // the strict output schemas accept both modes
      expect(valid(projectPlayersTool, espn[0]!.body)).toBe(true);
      expect(valid(projectPlayersTool, est[0]!.body)).toBe(true);
      expect(valid(projectPlayersTool, espn[2]!.body)).toBe(true);
      expect(valid(projectPlayersTool, est[2]!.body)).toBe(true);
      // E2 and E3 read E1: they move under estimate, and stay schema-valid
      expect(masked(est[1]!.body)).not.toBe(masked(espn[1]!.body));
      expect(valid(analyzeLineupTool, espn[1]!.body)).toBe(true);
      expect(valid(analyzeLineupTool, est[1]!.body)).toBe(true);
      if (toolset === "full") {
        expect(masked(est[3]!.body)).not.toBe(masked(espn[3]!.body));
        expect(valid(analyzeMatchupTool, espn[3]!.body)).toBe(true);
        expect(valid(analyzeMatchupTool, est[3]!.body)).toBe(true);
      }
    }, 600_000);

  it("full: waivers (ensemble) move under estimate; waivers (espn_ros), trade and replacement do not", async () => {
    const { id } = await questionableIds();
    // a waiver candidate the override can reach: the best-valued QB/RB/WR/TE of the ensemble run
    const [probe] = await run("espn", "full", [], [["espn_analyze_waivers", WAIVERS_ENSEMBLE]]);
    const cand = (
      probe!.body.data as { candidates: { player_id: number; position: string }[] }
    ).candidates.find((c) => ["QB", "RB", "WR", "TE"].includes(c.position));
    expect(cand).toBeDefined();
    const ids = [id, cand!.player_id];
    const calls: [string, J][] = [
      ["espn_analyze_waivers", WAIVERS_ENSEMBLE],
      ["espn_analyze_waivers", { value_source: "espn_ros" }],
      ["espn_analyze_trade", { find_partners: { need_position: "RB", max_partners: 2 }, seed: 9 }],
      ["espn_analyze_replacement", {}],
    ];
    const espn = await run("espn", "full", ids, calls);
    const est = await run("estimate", "full", ids, calls);
    for (const [i, r] of [...espn, ...est].entries())
      expect(r.isError, `${String(i)} ${JSON.stringify(r.body).slice(0, 300)}`).toBe(false);
    // E9 with value_source ensemble reads E1 (projectMany): the override reaches it
    expect(masked(est[0]!.body)).not.toBe(masked(espn[0]!.body));
    expect(valid(analyzeWaiversTool, est[0]!.body)).toBe(true);
    // valueWeeks (ESPN's raw weekly number): unchanged
    expect(masked(est[1]!.body)).toBe(masked(espn[1]!.body));
    expect(masked(est[2]!.body)).toBe(masked(espn[2]!.body));
    expect(masked(est[3]!.body)).toBe(masked(espn[3]!.body));
  }, 600_000);
});
