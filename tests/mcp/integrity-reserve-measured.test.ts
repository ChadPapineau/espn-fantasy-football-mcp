// integrity-reserve-measured.test.ts — roadmap C7 Stage B's reserve audit, measured (the reviewed
// C7 design change 2, §7 request budget): for every rostersOf call site's tool, under core and full,
// the upstream requests the call makes AFTER its rosters are counted on a cold cache and must not
// exceed the reserve the site declares (src/mcp/integrity.ts INTEGRITY_RESERVE_AUDIT, integritySite).
// A reserve that under-counts would let a warn-mode re-read take a request a later read needs; this
// is the test that fails when it does. tests/mcp/integrity-sites.test.ts checks the call-site count
// and labels only.
//
// How: EFF_INTEGRITY=log (the read pattern of `off`, plus zero-request cache reads), a cold cache,
// and every read's budget swapped for an uncapped counting one, so a read the 3-request cap would
// have starved is still counted. A test-only wrapper around checkedRosters notes the call's count
// and the site's reserve when the rosters arrive; the requests after that point are the measure. Fixture mode only (no
// network), temp HOME, placeholder ids.
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { INTEGRITY_RESERVE_AUDIT, type IntegritySite } from "../../src/mcp/integrity.js";
import type { ToolContext } from "../../src/mcp/define.js";
import type { McpServices } from "../../src/mcp/services.js";
import type { UpstreamBudget } from "../../src/providers/platform.js";
import { ESPN_FIXTURES, call, connect, makeWorld, type World } from "./helpers/world.js";

/** What the wrapper saw when the call's rosters arrived (one call at a time). */
const seen: {
  budget: UpstreamBudget | null;
  reserve: number | null;
  /** The call's requests (its counting budget) when the rosters arrived. */
  mark: number;
  sites: number;
} = { budget: null, reserve: null, mark: 0, sites: 0 };

/** The call's budget as the wrapper noted it (read through a call: the mock sets it). */
function rostersBudget(): UpstreamBudget | null {
  return seen.budget;
}

/** Each budget a read was given, by the uncapped counting budget that replaced it. */
let swapped = new WeakMap<object, UpstreamBudget & { n: number }>();

vi.mock("../../src/mcp/integrity.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../src/mcp/integrity.js")>();
  return {
    ...m,
    checkedRosters: (
      ctx: ToolContext,
      w: number,
      got: Parameters<typeof m.checkedRosters>[2],
      inputs: Parameters<typeof m.checkedRosters>[3],
      site: IntegritySite | null,
      args?: Parameters<typeof m.checkedRosters>[5],
    ) => {
      // the first roster read of the call is the site's (a later one, e.g. a past week, is counted)
      if (seen.budget === null) {
        seen.budget = ctx.budget;
        seen.reserve = site === null ? null : site.reserve();
        seen.mark = swapped.get(ctx.budget)?.n ?? 0;
      }
      seen.sites++;
      return m.checkedRosters(ctx, w, got, inputs, site, args);
    },
  };
});

const FX = path.join(ESPN_FIXTURES, "fx-10h");
const CLOCK = (
  JSON.parse(readFileSync(path.join(FX, "manifest.json"), "utf8")) as { clock: string }
).clock;

/** An uncapped budget that counts the requests it lets start. */
function countingBudget(of: UpstreamBudget): UpstreamBudget & { n: number } {
  const b = {
    n: 0,
    request_id: of.request_id,
    deadline_at_ms: Number.MAX_SAFE_INTEGER,
    signal: of.signal,
    used: () => b.n,
    tryConsume: () => {
      b.n++;
      return true;
    },
    refund: () => {
      b.n = Math.max(0, b.n - 1);
    },
    canStart: () => true,
  };
  return b;
}

/**
 * The services with every read's budget swapped to an uncapped counting one (one per original
 * budget), so no read is starved by the 3-request cap. A zero-request budget (cachedOnly: the
 * hook's comparison reads) is left as it is: it can send nothing.
 */
function counted(services: McpServices): McpServices {
  const swap = (args: unknown[]): unknown[] =>
    args.map((a) => {
      const b = (a as { budget?: UpstreamBudget } | null)?.budget;
      if (a === null || typeof a !== "object" || b === undefined) return a;
      let c = swapped.get(b);
      if (c === undefined) {
        // a budget that cannot start one request is a cache-only read's: keep it
        if (!b.tryConsume()) return a;
        b.refund();
        c = countingBudget(b);
        swapped.set(b, c);
      }
      return { ...a, budget: c };
    });
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const v: unknown = Reflect.get(t, prop, receiver);
        if (typeof v !== "function") return v;
        const fn = (v as (...a: unknown[]) => unknown).bind(t);
        return (...a: unknown[]) => fn(...swap(a));
      },
    });
  return { ...services, platform: wrap(services.platform), espn: wrap(services.espn) };
}

interface Case {
  readonly site: string;
  readonly tool: string;
  readonly args: (ids: Ids) => Record<string, unknown>;
}
interface Ids {
  readonly myWr: number;
  readonly myRb: number;
  readonly theirRb: number;
}

const CASES: readonly Case[] = [
  { site: "get_roster", tool: "espn_get_roster", args: () => ({}) },
  { site: "get_roster", tool: "espn_get_roster", args: () => ({ all: true }) },
  { site: "select_players", tool: "espn_get_injuries", args: () => ({}) },
  {
    site: "select_players",
    tool: "espn_get_player_stats",
    args: () => ({ players: { team_id: 2 }, type: "season" }),
  },
  {
    site: "select_players",
    tool: "espn_project_players",
    args: () => ({ players: { team_id: 2 }, horizon: "week" }),
  },
  {
    site: "select_players",
    tool: "espn_get_player_usage",
    args: () => ({ players: { team_id: 2 } }),
  },
  { site: "analyze_lineup", tool: "espn_analyze_lineup", args: () => ({}) },
  { site: "analyze_waivers", tool: "espn_analyze_waivers", args: () => ({}) },
  {
    site: "analyze_waivers",
    tool: "espn_analyze_waivers",
    args: () => ({ positions: ["RB", "WR"] }),
  },
  {
    site: "analyze_waivers",
    tool: "espn_analyze_waivers",
    args: () => ({ positions: ["RB", "WR", "TE", "QB"] }),
  },
  {
    site: "analyze_trade",
    tool: "espn_analyze_trade",
    args: (p) => ({
      offer: { partner_team_id: 3, give: [p.myWr], get: [p.theirRb] },
      seed: 9,
    }),
  },
  {
    site: "analyze_trade",
    tool: "espn_analyze_trade",
    args: () => ({ find_partners: { need_position: "RB" }, seed: 9 }),
  },
  {
    site: "analyze_injury_cascade",
    tool: "espn_analyze_injury_cascade",
    args: (p) => ({ player: { player_ids: [p.myRb] }, assume_weeks_out: 2 }),
  },
  {
    site: "analyze_evidence",
    tool: "espn_analyze_evidence",
    args: (p) => ({ player: { player_ids: [p.myRb] } }),
  },
  {
    site: "analyze_league_activity",
    tool: "espn_analyze_league_activity",
    args: () => ({ since_days: 30 }),
  },
  {
    site: "analyze_league_activity",
    tool: "espn_analyze_league_activity",
    args: () => ({ since_days: 30, include_rival_needs: false }),
  },
  {
    site: "analyze_matchup_season",
    tool: "espn_analyze_matchup",
    args: () => ({ mode: "season", n_sims: 2000, seed: 1 }),
  },
  { site: "analyze_matchup", tool: "espn_analyze_matchup", args: () => ({ mode: "pre" }) },
  { site: "analyze_matchup", tool: "espn_analyze_matchup", args: () => ({ mode: "live" }) },
  {
    site: "analyze_replacement",
    tool: "espn_analyze_replacement",
    args: () => ({ horizon: "ros" }),
  },
  { site: "analyze_schedule", tool: "espn_analyze_schedule", args: () => ({}) },
  { site: "analyze_roster", tool: "espn_analyze_roster", args: () => ({}) },
  {
    site: "get_player_outlook",
    tool: "espn_get_player_outlook",
    args: () => ({ players: { team_id: 2 } }),
  },
];

let ids: Ids;
const results: string[] = [];
/** The audited sites a case measured (every one must be). */
const measured = new Set<string>();

beforeAll(async () => {
  // the probe's world is thrown away: the measured worlds start cold
  const world = await makeWorld({
    env: { EFF_FIXTURE_DIR: FX, EFF_TOOLSET: "full" },
    teamId: 2,
    clock: CLOCK,
  });
  try {
    const ref = world.services.league;
    const rows = async (team: number) =>
      (await world.services.platform.getRoster({ league: ref, team_id: team }, 5)).value.entries;
    const mine = await rows(2);
    const theirs = await rows(3);
    const pick = (r: typeof mine, pos: string): number => {
      const p = r.find((e) => e.player.position === pos)?.player.ref.id;
      if (p === undefined) throw new Error(`fixture: no ${pos}`);
      return p;
    };
    ids = { myWr: pick(mine, "WR"), myRb: pick(mine, "RB"), theirRb: pick(theirs, "RB") };
  } finally {
    world.cleanup();
  }
});
afterAll(() => {
  // the measured table, for the audit's reader (counts only)
  process.stderr.write(`${results.join("\n")}\n`);
});

async function measure(
  toolset: "core" | "full",
  c: Case,
  publishEspn: boolean,
): Promise<{ after: number; reserve: number | null; skipped: boolean }> {
  const world: World = await makeWorld({
    env: { EFF_FIXTURE_DIR: FX, EFF_TOOLSET: toolset, EFF_INTEGRITY: "log" },
    teamId: 2,
    clock: CLOCK,
    publishEspn,
  });
  try {
    // everything cold: every read the call makes is a request
    seen.budget = null;
    seen.reserve = null;
    seen.mark = 0;
    seen.sites = 0;
    swapped = new WeakMap();
    const services = counted(world.services);
    const conn = await connect(world, {
      services,
      options: { toolset, integrity: "log", cpuDeadlineMs: null },
    });
    try {
      const listed = await conn.client.listTools();
      if (!listed.tools.some((t) => t.name === c.tool))
        return { after: 0, reserve: null, skipped: true };
      const r = await call(conn.client, c.tool, c.args(ids));
      expect(r.isError, `${c.tool} ${JSON.stringify(r.body).slice(0, 300)}`).toBe(false);
    } finally {
      await conn.close();
    }
    expect(seen.sites, `${c.tool}: the rosters went through the hook`).toBeGreaterThan(0);
    const budget = rostersBudget();
    const total = budget === null ? 0 : (swapped.get(budget)?.n ?? 0);
    const after = total - seen.mark;
    return { after, reserve: seen.reserve, skipped: false };
  } finally {
    world.cleanup();
  }
}

describe("the reserve audit, measured: requests after the rosters <= the site's reserve", () => {
  for (const toolset of ["core", "full"] as const)
    for (const publishEspn of [true, false])
      for (const c of CASES)
        it(`${toolset} ${publishEspn ? "datasets" : "no datasets"} ${c.tool} ${JSON.stringify(c.args({ myWr: 0, myRb: 0, theirRb: 0 }))}`, async () => {
          const m = await measure(toolset, c, publishEspn);
          if (m.skipped) return;
          measured.add(c.site);
          results.push(
            `${toolset}\t${publishEspn ? "ds" : "no-ds"}\t${c.site}\t${c.tool}\tafter=${String(m.after)}\treserve=${String(m.reserve)}`,
          );
          expect(m.reserve, `${c.site}: a declared reserve`).not.toBeNull();
          expect(m.after, `${c.site} ${c.tool}`).toBeLessThanOrEqual(m.reserve ?? -1);
        }, 300_000);
  it("every audited call site was measured", () => {
    expect([...measured].sort()).toEqual(Object.keys(INTEGRITY_RESERVE_AUDIT).sort());
  });
});
