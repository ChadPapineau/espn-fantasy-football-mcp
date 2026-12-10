// integrity-reread.test.ts — roadmap C7 Stage B (docs/evals/c7-integrity.md §3, §4 "MCP tests"
// (a)–(m)): the EFF_INTEGRITY hook over a counting fake platform on the fx-10h fixture league.
// `warn` is the path that changes served output, so it is driven here only: the re-read within the
// call site's reserve, its outcomes (cleared, persisted, budget, gate, outage, session, a bug →
// INTERNAL), the memo and in-flight map, the stamp taken once, X1's older-view re-read, and
// `log`/`off` leaving the result byte-identical. Fixture mode only (no network), temp HOME,
// placeholder ids; logs are checked to carry codes and counts only.
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIntegrityLog, sayIntegrity } from "../../src/mcp/integrity-log.js";
import {
  INTEGRITY_RESERVE_AUDIT,
  checkedDirect,
  checkedRosters,
  clearIntegrityMemo,
  crossChecked,
  integrityMemoSizes,
  integritySite,
  settingsOlderThanBody,
} from "../../src/mcp/integrity.js";
import { toolContext, type ToolContext } from "../../src/mcp/define.js";
import type { InputStamp } from "../../src/mcp/envelope.js";
import type { McpServices } from "../../src/mcp/services.js";
import type { PlatformPlayer, Roster, Stamped } from "../../src/domain/league/types.js";
import { UpstreamBudgetExhausted } from "../../src/providers/platform.js";
import { maskVolatile } from "../golden/output-neutral.js";
import { coded, faulty } from "./helpers/faults.js";
import { ESPN_FIXTURES, call, connect, makeWorld, type World } from "./helpers/world.js";

const FX = path.join(ESPN_FIXTURES, "fx-10h");
const CLOCK = (
  JSON.parse(readFileSync(path.join(FX, "manifest.json"), "utf8")) as { clock: string }
).clock;
const WEEK = 5;
const OLD = "2026-10-07T00:59:00.000Z";
const NEW = "2026-10-07T00:59:30.000Z";

type Mode = "off" | "log" | "warn";
/** What a forced roster read answers. */
type Forced =
  | "clean"
  | "bad"
  | "same_fetched"
  | "same_as_of"
  | "degraded"
  | "budget"
  | "outage"
  | "session"
  | "bug"
  | "slow_clean";

interface Fake {
  readonly world: World;
  readonly services: McpServices;
  /** Forced getRosters calls the fake saw. */
  forced: number;
  /** All getRosters calls. */
  reads: number;
  /** listPlayers calls with force_refresh. */
  poolForced: number;
}

/** A corrupted copy: team 3's bench gets team 2's first bench player (H1). */
function corrupt(rosters: readonly Roster[]): Roster[] {
  const t2 = rosters.find((r) => r.team.team_id === 2);
  const moved = t2?.entries.find((e) => e.slot_class === "bench");
  if (moved === undefined) throw new Error("fixture: team 2 has no bench");
  return rosters.map((r) =>
    r.team.team_id === 3
      ? { ...r, entries: [...r.entries, { ...moved, player: { ...moved.player, on_team_id: 3 } }] }
      : r,
  );
}

const stamped = (
  base: Stamped<readonly Roster[]>,
  value: readonly Roster[],
  at: string,
  asOf = at,
  degraded = false,
): Stamped<readonly Roster[]> => ({
  value,
  stamp: {
    ...base.stamp,
    fetched_at: at,
    as_of: asOf,
    degraded: degraded
      ? { code: "ESPN_UPSTREAM_UNAVAILABLE", served: "stale_cache", hard_limit_suspended: false }
      : null,
  },
});

async function fake(
  mode: Mode,
  o: {
    readonly bad?: boolean;
    readonly forced?: Forced;
    readonly pastWeekWaivers?: boolean;
    readonly poolFault?: "older" | "newer" | null;
    /** Read the league and settings into the cache first (default true). */
    readonly warm?: boolean;
    /** A non-forced roster read spends one request (an uncached answer from ESPN). */
    readonly spend?: boolean;
    /** After a forced roster read, the cache serves its body (as the provider's cache does). */
    readonly cacheServesReread?: boolean;
  } = {},
): Promise<Fake> {
  const world = await makeWorld({
    env: { EFF_FIXTURE_DIR: FX, EFF_TOOLSET: "full", EFF_INTEGRITY: mode },
    teamId: 2,
    clock: CLOCK,
  });
  clearIntegrityMemo();
  // warm the league, the settings, the standings and the season schedule (the basis is cached)
  const ref = world.services.league;
  if (o.warm !== false) {
    await world.services.platform.getLeague(ref);
    await world.services.platform.getRosterSlots(ref);
    await world.services.platform.getStandings(ref);
    await world.services.platform.getMatchups(ref);
  }
  const real = await world.services.platform.getRosters(ref, WEEK);
  const past = await world.services.platform.getRosters(ref, 3);
  const f: Fake = { world, services: world.services, forced: 0, reads: 0, poolForced: 0 };
  const body = o.bad === true ? corrupt(real.value) : real.value;
  let lastForced: Stamped<readonly Roster[]> | null = null;
  const services = faulty(world.services, {
    getRosters: async (realRosters, ...args) => {
      const w = args[1] as number;
      const opts = (args[2] ?? {}) as { force_refresh?: boolean; budget?: unknown };
      f.reads++;
      if (w !== WEEK) {
        if (o.pastWeekWaivers !== true) return past;
        return stamped(
          past,
          past.value.map((r) => ({
            ...r,
            entries: r.entries.map((e) => ({
              ...e,
              player: { ...e.player, status: "WAIVERS", on_team_id: 0 },
            })),
          })),
          OLD,
        );
      }
      if (opts.force_refresh !== true) {
        if (o.spend === true) await realRosters(args[0], w, { ...opts, force_refresh: true });
        if (o.cacheServesReread === true && lastForced !== null) return lastForced;
        return stamped(real, body, OLD);
      }
      f.forced++;
      const answer = await forcedAnswer();
      lastForced = answer;
      return answer;
    },
    listPlayers: async (realList, ...args) => {
      const opts = (args[3] ?? {}) as { force_refresh?: boolean };
      if (opts.force_refresh === true) f.poolForced++;
      const got = (await realList(...args)) as Stamped<{ items: unknown[] }>;
      if (o.poolFault === null || o.poolFault === undefined) return got;
      const holder = real.value.find((r) => r.team.team_id === 4)?.entries[0]?.player;
      if (holder === undefined) throw new Error("fixture");
      // the pool lists a rostered player as a free agent: X1 (cleared by a forced pool read)
      const fault = opts.force_refresh !== true;
      const at = o.poolFault === "older" ? "2026-10-07T00:30:00.000Z" : "2026-10-07T00:59:50.000Z";
      return {
        value: {
          ...got.value,
          items: fault
            ? [{ ...holder, status: "FREEAGENT", on_team_id: null }, ...got.value.items]
            : got.value.items,
        },
        stamp: { ...got.stamp, fetched_at: fault ? at : NEW, as_of: fault ? at : NEW },
      };
    },
  });
  /** What a forced roster read answers (or throws). */
  async function forcedAnswer(): Promise<Stamped<readonly Roster[]>> {
    switch (o.forced ?? "clean") {
      case "clean":
        return stamped(real, real.value, NEW);
      case "slow_clean":
        await new Promise((r) => setTimeout(r, 50));
        return stamped(real, real.value, NEW);
      case "bad":
        return stamped(real, corrupt(real.value), NEW);
      case "same_fetched":
        return stamped(real, body, OLD, NEW);
      case "same_as_of":
        return stamped(real, body, NEW, OLD);
      case "degraded":
        return stamped(real, body, NEW, NEW, true);
      case "budget":
        throw new UpstreamBudgetExhausted("mRoster", "budget");
      case "outage":
        throw coded("ESPN_UPSTREAM_UNAVAILABLE", { view: "mRoster" });
      case "session":
        throw coded("ESPN_AUTH_REJECTED");
      default:
        throw new TypeError("a bug");
    }
  }
  return Object.assign(f, { services });
}

/** A tool context over the fake's services, as runTool builds one. */
function ctxOf(f: Fake, mode: Mode): ToolContext {
  return toolContext({ requestId: "c7-test" }, f.services, { ...f.world.options, integrity: mode });
}

let open: World[] = [];
beforeEach(() => {
  open = [];
});
afterEach(() => {
  for (const w of open) w.cleanup();
  clearIntegrityMemo();
});
async function mk(mode: Mode, o: Parameters<typeof fake>[1] = {}): Promise<Fake> {
  const f = await fake(mode, o);
  open.push(f.world);
  return f;
}

async function served(
  f: Fake,
  mode: Mode,
  tool: string,
  args: Record<string, unknown> = {},
  toolset: "core" | "full" = "full",
) {
  const c = await connect(f.world, {
    services: f.services,
    options: { toolset, integrity: mode, cpuDeadlineMs: null },
  });
  try {
    return await call(c.client, tool, args);
  } finally {
    await c.close();
  }
}

const integrityLines = (b: Record<string, unknown>): string[] =>
  ((b.warnings as string[] | undefined) ?? []).filter((w) => w.includes("failed integrity"));

describe("checkedRosters: the re-read and its outcomes (direct)", () => {
  async function direct(f: Fake, mode: Mode, reserve: number | null, args = {}) {
    const ctx = ctxOf(f, mode);
    const inputs: InputStamp[] = [];
    const got = await ctx.services.platform.getRosters(ctx.services.league, WEEK, {
      budget: ctx.budget,
      ...args,
    });
    const value = await checkedRosters(
      ctx,
      WEEK,
      got,
      inputs,
      reserve === null ? null : { reserve: () => reserve },
      args,
    );
    return { ctx, inputs, value, lines: ctx.integrity?.unsaid() ?? [] };
  }

  it("(a) consistent: no request, the body and its one stamp kept", async () => {
    const f = await mk("warn");
    const r = await direct(f, "warn", 0);
    expect(f.forced).toBe(0);
    expect(r.lines).toEqual([]);
    expect(r.inputs.filter((i) => i.source === "espn:mRoster").map((i) => i.fetched_at)).toEqual([
      OLD,
    ]);
  });
  it("(b) bad then good: one forced read, no line, the newer body and only its stamp", async () => {
    const f = await mk("warn", { bad: true, forced: "clean" });
    const r = await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
    expect(r.lines).toEqual([]);
    expect(r.inputs.filter((i) => i.source === "espn:mRoster").map((i) => i.fetched_at)).toEqual([
      NEW,
    ]);
    const ids = r.value.flatMap((x) => x.entries.map((e) => e.player.ref.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(f.world.logLines.some((l) => l.includes("espn.integrity.cleared"))).toBe(true);
  });
  it("(c) bad twice: one forced read, one persisted line", async () => {
    const f = await mk("warn", { bad: true, forced: "bad" });
    const r = await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(
      /^partial: espn:mRoster week 5 failed integrity after one uncached re-read: player_on_two_rosters x1 \(player \d+\); /,
    );
    expect(r.inputs.filter((i) => i.source === "espn:mRoster")).toHaveLength(1);
  });
  it("(d) the reserve does not fit, or no site: no request, said as the budget", async () => {
    for (const reserve of [3, null]) {
      const f = await mk("warn", { bad: true });
      const r = await direct(f, "warn", reserve);
      expect(f.forced, String(reserve)).toBe(0);
      expect(r.lines[0]).toContain("not re-read (this call's 3-request budget)");
    }
  });
  it("(e) the gate: the same fetched_at is the gate's refusal (no request), said as such", async () => {
    const f = await mk("warn", { bad: true, forced: "same_fetched" });
    const r = await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
    expect(r.lines[0]).toContain("not re-read (a forced refresh of it ran within the last 60 s)");
  });
  it("(e) a new fetched_at with the same as_of was a request: the newer read is kept, said as re-read", async () => {
    const f = await mk("warn", { bad: true, forced: "same_as_of" });
    const r = await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("failed integrity after one uncached re-read");
    expect(r.lines[0]).not.toContain("forced refresh of it ran");
    expect(r.inputs.filter((i) => i.source === "espn:mRoster").map((i) => i.fetched_at)).toEqual([
      NEW,
    ]);
    // remembered: the same read again sends nothing
    await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
  });
  it("(f) the memo: the same read again sends nothing", async () => {
    const f = await mk("warn", { bad: true, forced: "bad" });
    await direct(f, "warn", 0);
    // the original body's key and the re-read body's
    expect(integrityMemoSizes().memo).toBe(2);
    const again = await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
    expect(again.lines).toHaveLength(1);
  });
  it("(f) the memo also holds the newer body the cache then serves: no forced read per 60 s", async () => {
    const f = await mk("warn", { bad: true, forced: "bad", cacheServesReread: true });
    const first = await direct(f, "warn", 0);
    expect(f.forced).toBe(1);
    expect(first.lines).toHaveLength(1);
    // the next calls read the re-read body from the cache (a new fetched_at): a memo hit, no request
    for (let i = 0; i < 3; i++) {
      const again = await direct(f, "warn", 0);
      expect(again.lines).toHaveLength(1);
      expect(
        again.inputs.filter((x) => x.source === "espn:mRoster").map((x) => x.fetched_at),
      ).toEqual([NEW]);
    }
    expect(f.forced).toBe(1);
    expect(integrityMemoSizes().memo).toBe(2);
  });
  it("(g) outage, degraded stale answer and session: the original body, said; a bug rethrows", async () => {
    for (const [forced, text] of [
      ["outage", "not re-read (ESPN unavailable)"],
      ["degraded", "not re-read (ESPN unavailable)"],
      ["budget", "not re-read (this call's 3-request budget)"],
      ["session", "not re-read (session)"],
    ] as const) {
      const f = await mk("warn", { bad: true, forced });
      const r = await direct(f, "warn", 0);
      expect(r.lines[0], forced).toContain(text);
      expect(r.inputs.filter((i) => i.source === "espn:mRoster").map((i) => i.fetched_at)).toEqual([
        OLD,
      ]);
    }
    const f = await mk("warn", { bad: true, forced: "bug" });
    await expect(direct(f, "warn", 0)).rejects.toThrow(TypeError);
  });
  it("(i) concurrency: two calls share one forced read through the in-flight map", async () => {
    const f = await mk("warn", { bad: true, forced: "slow_clean" });
    const [a, b] = await Promise.all([direct(f, "warn", 0), direct(f, "warn", 0)]);
    expect(f.forced).toBe(1);
    expect(a.inputs.find((i) => i.source === "espn:mRoster")?.fetched_at).toBe(NEW);
    expect(b.inputs.find((i) => i.source === "espn:mRoster")?.fetched_at).toBe(NEW);
    expect(integrityMemoSizes().inflight).toBe(0);
  });
  it("(l) the user's own force_refresh used the gate: no second forced read", async () => {
    const f = await mk("warn", { bad: true, forced: "bad" });
    const r = await direct(f, "warn", 0, { force_refresh: true });
    // the one forced read is the call's own
    expect(f.forced).toBe(1);
    expect(r.lines[0]).toContain("not re-read (a forced refresh of it ran within the last 60 s)");
  });
  it("(k) log: no request, the body kept, codes and counts logged (no id, no name)", async () => {
    const f = await mk("log", { bad: true });
    const r = await direct(f, "log", 0);
    expect(f.forced).toBe(0);
    expect(r.lines).toEqual([]);
    const ev = f.world.logLines.filter((l) => l.includes("espn.integrity.checked"));
    expect(ev.length).toBeGreaterThan(0);
    const last = JSON.parse(ev[ev.length - 1] ?? "{}") as {
      counts?: Record<string, number>;
      would_reread?: boolean;
    };
    expect(last.counts?.player_on_two_rosters).toBe(1);
    expect(last.would_reread).toBe(true);
    const moved = corrupt(r.value).length;
    expect(moved).toBeGreaterThan(0);
    for (const l of ev) expect(l).not.toMatch(/Team \d|"examples"/);
  });
});

describe("served results", () => {
  it("off and log are byte-identical to each other on a faulty body; warn adds partial and one line", async () => {
    const texts: Record<string, string> = {};
    for (const mode of ["off", "log", "warn"] as const) {
      const f = await mk(mode, { bad: true, forced: "bad" });
      const r = await served(f, mode, "espn_get_roster", { team_id: 3, week: WEEK });
      expect(r.isError, mode).toBe(false);
      texts[mode] = maskVolatile(JSON.stringify(r.body));
      if (mode === "warn") {
        expect(r.body.partial).toBe(true);
        expect(integrityLines(r.body)).toHaveLength(1);
        expect(f.forced).toBe(1);
      } else expect(f.forced, mode).toBe(0);
    }
    expect(texts.log).toBe(texts.off);
    expect(texts.warn).not.toBe(texts.off);
  }, 120_000);
  it("(g) a session refusal on the re-read: one session line plus the integrity line; a bug is INTERNAL", async () => {
    const f = await mk("warn", { bad: true, forced: "session" });
    const r = await served(f, "warn", "espn_get_roster", { team_id: 3, week: WEEK });
    expect(r.isError).toBe(false);
    expect(r.body.partial).toBe(true);
    const w = r.body.warnings as string[];
    expect(integrityLines(r.body)).toEqual([expect.stringContaining("not re-read (session)")]);
    expect(
      w.filter((x) => /session|eff setup/.test(x) && !x.includes("failed integrity")),
    ).toHaveLength(1);
    const g = await mk("warn", { bad: true, forced: "bug" });
    const bug = await served(g, "warn", "espn_get_roster", { team_id: 3, week: WEEK });
    expect(bug.isError).toBe(true);
    expect((bug.body.error as { code: string }).code).toBe("INTERNAL");
  }, 120_000);
  it("(d) waivers on a cold cache: no re-read, and the required pool read still succeeds", async () => {
    // league and settings cost 2 requests: a re-read would take the 3rd, the pool's (required)
    const f = await mk("warn", { bad: true, forced: "clean", warm: false, spend: true });
    const r = await served(f, "warn", "espn_analyze_waivers", {});
    expect(r.isError).toBe(false);
    expect(f.forced).toBe(0);
    expect(integrityLines(r.body)).toEqual([
      expect.stringContaining("not re-read (this call's 3-request budget)"),
    ]);
  }, 120_000);
  it("(m) a past-week roster call never checks H3, even with WAIVERS entries", async () => {
    const f = await mk("warn", { pastWeekWaivers: true });
    const r = await served(f, "warn", "espn_get_roster", { team_id: 2, week: 3 });
    expect(r.isError).toBe(false);
    expect(integrityLines(r.body)).toEqual([]);
    const ev = f.world.logLines.filter((l) => l.includes("espn.integrity.checked"));
    const last = JSON.parse(ev[ev.length - 1] ?? "{}") as {
      counts: Record<string, number>;
      unchecked: string[];
    };
    expect(last.counts.holder_mismatch).toBeUndefined();
    expect(last.counts.past_week_pool_state).toBeGreaterThan(0);
    expect(last.unchecked).toContain("holder_mismatch");
  }, 120_000);
  it("(h) the snapshot fallback: soft checks only, logged, no line", async () => {
    const f = await mk("warn");
    const ref = f.world.services.league;
    const mine = await f.world.services.platform.getRoster({ league: ref, team_id: 2 }, WEEK);
    f.world.store.repos.rosterSnapshots.put({
      team_id: 2,
      week: WEEK,
      taken_at: OLD,
      roster: mine.value,
    });
    const s = faulty(f.world.services, {
      getRosters: coded("ESPN_UPSTREAM_UNAVAILABLE", { view: "mRoster" }),
    });
    const c = await connect(f.world, {
      services: s,
      options: { toolset: "full", integrity: "warn" },
    });
    try {
      const r = await call(c.client, "espn_get_roster", { week: WEEK });
      expect(r.isError).toBe(false);
      expect(integrityLines(r.body)).toEqual([]);
    } finally {
      await c.close();
    }
    expect(
      f.world.logLines.some(
        (l) => l.includes("espn.integrity.checked") && l.includes('"fallback":true'),
      ),
    ).toBe(true);
  }, 120_000);
});

describe("(j) X1: the pool against the rosters (waivers)", () => {
  // core: under full the waivers' reserve after the pool also holds the P(alive) mMatchup read, so a
  // re-read fits only on a call that has not yet spent a request (the measured audit's point)
  it("full: the older pool's re-read does not fit beside the mMatchup the call may still read", async () => {
    const f = await mk("warn", { poolFault: "older" });
    const r = await served(f, "warn", "espn_analyze_waivers", { positions: ["RB"] });
    expect(r.isError).toBe(false);
    expect(f.poolForced).toBe(0);
    expect(integrityLines(r.body)).toEqual([
      expect.stringContaining("not re-read (this call's 3-request budget)"),
    ]);
  }, 120_000);
  it("the older pool is re-read within the reserve and the fault clears", async () => {
    const f = await mk("warn", { poolFault: "older" });
    const r = await served(f, "warn", "espn_analyze_waivers", { positions: ["RB"] }, "core");
    expect(r.isError).toBe(false);
    expect(f.poolForced).toBe(1);
    expect(integrityLines(r.body)).toEqual([]);
  }, 120_000);
  it("the older rosters are re-read instead (one request); a fault the pool still shows persists", async () => {
    const f = await mk("warn", { poolFault: "newer", forced: "clean" });
    const r = await served(f, "warn", "espn_analyze_waivers", { positions: ["RB"] }, "core");
    expect(r.isError).toBe(false);
    expect(f.forced).toBe(1);
    expect(f.poolForced).toBe(0);
    expect(integrityLines(r.body)).toEqual([
      expect.stringMatching(
        /^partial: espn:kona_player_info against espn:mRoster week 5 failed integrity after one uncached re-read: pool_vs_roster x1/,
      ),
    ]);
  }, 120_000);
  it("three pool pages do not fit the reserve: no re-read, said", async () => {
    const f = await mk("warn", { poolFault: "older" });
    const r = await served(f, "warn", "espn_analyze_waivers", { positions: ["RB", "WR", "TE"] });
    expect(r.isError).toBe(false);
    expect(f.poolForced).toBe(0);
    expect(integrityLines(r.body)).toEqual([
      expect.stringMatching(
        /^partial: espn:kona_player_info against espn:mRoster week 5 failed integrity not re-read \(this call's 3-request budget\): pool_vs_roster x1/,
      ),
    ]);
  }, 120_000);
  it("the older rosters re-read brings a body fault: the body line is said beside the X1 line", async () => {
    const f = await mk("warn", { poolFault: "newer", forced: "bad" });
    const r = await served(f, "warn", "espn_analyze_waivers", { positions: ["RB"] }, "core");
    expect(r.isError).toBe(false);
    expect(f.forced).toBe(1);
    const lines = integrityLines(r.body);
    expect(lines).toHaveLength(2);
    expect(
      lines.some((l) => l.startsWith("partial: espn:mRoster week 5 failed integrity after")),
    ).toBe(true);
    expect(
      lines.some((l) => l.startsWith("partial: espn:kona_player_info against espn:mRoster")),
    ).toBe(true);
  }, 120_000);
  it("a budget-stopped pool page: the pool is not re-read (its pages were never costed)", async () => {
    for (const pages of [1, 2]) {
      clearIntegrityMemo();
      const f = await mk("warn");
      const ctx = ctxOf(f, "warn");
      const inputs: InputStamp[] = [];
      const got = await ctx.services.platform.getRosters(ctx.services.league, WEEK, {
        budget: ctx.budget,
      });
      const rosters = await checkedRosters(ctx, WEEK, got, inputs, { reserve: () => 0 });
      const holder = rosters.find((x) => x.team.team_id === 4)?.entries[0]?.player;
      if (holder === undefined) throw new Error("fixture");
      // one page read, older than the rosters, listing a rostered player as a free agent
      const from = inputs.length;
      inputs.push({
        ...inputs[0],
        source: "espn:kona_player_info",
        fetched_at: "2026-10-07T00:30:00.000Z",
      } as InputStamp);
      let rereads = 0;
      const out = await crossChecked(
        ctx,
        WEEK,
        rosters,
        {
          players: [{ ...holder, status: "FREEAGENT", on_team_id: null }],
          from,
          to: inputs.length,
          pages,
          reread: () => {
            rereads++;
            return Promise.resolve([]);
          },
        },
        inputs,
        { reserve: () => 0 },
      );
      const lines = ctx.integrity?.unsaid() ?? [];
      if (pages === 1) {
        expect(rereads).toBe(1);
        expect(out.pool).toEqual([]);
        expect(lines).toEqual([]);
      } else {
        expect(rereads).toBe(0);
        expect(lines[0]).toContain("not re-read (this call's 3-request budget)");
      }
    }
  });
  it("log: X1 is logged, nothing re-read, the result as under off", async () => {
    const out: Record<string, string> = {};
    for (const mode of ["off", "log"] as const) {
      const f = await mk(mode, { poolFault: "older" });
      const r = await served(f, mode, "espn_analyze_waivers", { positions: ["RB"] });
      out[mode] = maskVolatile(JSON.stringify(r.body));
      expect(f.poolForced).toBe(0);
      if (mode === "log")
        expect(
          f.world.logLines.some(
            (l) => l.includes("espn.integrity.cross_checked") && l.includes("pool_vs_roster"),
          ),
        ).toBe(true);
    }
    expect(out.log).toBe(out.off);
  }, 120_000);
});

describe("(j) X1 at the trade: its free adds come from the pool", () => {
  async function tradeArgs(f: Fake): Promise<Record<string, unknown>> {
    const ref = f.world.services.league;
    const rows = async (team: number) =>
      (await f.world.services.platform.getRoster({ league: ref, team_id: team }, WEEK)).value
        .entries;
    const give = (await rows(2)).find((e) => e.player.position === "WR")?.player.ref.id;
    const get = (await rows(3)).find((e) => e.player.position === "RB")?.player.ref.id;
    if (give === undefined || get === undefined) throw new Error("fixture: no WR or RB");
    return { offer: { partner_team_id: 3, give: [give], get: [get] }, seed: 9 };
  }
  it("an older pool listing a rostered player as a free agent is re-read and the fault clears", async () => {
    const f = await mk("warn", { poolFault: "older" });
    const r = await served(f, "warn", "espn_analyze_trade", await tradeArgs(f));
    expect(r.isError, JSON.stringify(r.body).slice(0, 300)).toBe(false);
    expect(f.poolForced).toBe(1);
    expect(integrityLines(r.body)).toEqual([]);
  }, 300_000);
  it("older rosters, already used by the trade: not re-read, said", async () => {
    const f = await mk("warn", { poolFault: "newer", forced: "clean" });
    const r = await served(f, "warn", "espn_analyze_trade", await tradeArgs(f));
    expect(r.isError).toBe(false);
    expect(f.forced).toBe(0);
    expect(f.poolForced).toBe(0);
    expect(integrityLines(r.body)).toEqual([
      expect.stringMatching(
        /^partial: espn:kona_player_info against espn:mRoster week 5 failed integrity not re-read \(the older view was already used by this call\): pool_vs_roster x1/,
      ),
    ]);
  }, 300_000);
  it("off and log: the trade's result is byte-identical with the faulty pool, nothing re-read", async () => {
    const out: Record<string, string> = {};
    for (const mode of ["off", "log"] as const) {
      const f = await mk(mode, { poolFault: "older" });
      const r = await served(f, mode, "espn_analyze_trade", await tradeArgs(f));
      expect(r.isError).toBe(false);
      expect(f.poolForced).toBe(0);
      out[mode] = maskVolatile(JSON.stringify(r.body));
      if (mode === "log")
        expect(
          f.world.logLines.some(
            (l) => l.includes("espn.integrity.cross_checked") && l.includes("pool_vs_roster"),
          ),
        ).toBe(true);
    }
    expect(out.log).toBe(out.off);
  }, 300_000);
});

describe("the log and the site declarations", () => {
  it("sayIntegrity returns the output itself when nothing was recorded", () => {
    const out = { data: 1, warnings: ["x"], partial: false };
    expect(sayIntegrity(out, createIntegrityLog())).toBe(out);
    expect(sayIntegrity(out, undefined)).toBe(out);
  });
  it("settingsOlderThanBody: older than the settings TTL only", () => {
    expect(settingsOlderThanBody(null, OLD)).toBe(false);
    expect(settingsOlderThanBody("2026-10-01T00:00:00.000Z", OLD)).toBe(true);
    expect(settingsOlderThanBody("2026-10-06T12:00:00.000Z", OLD)).toBe(false);
  });
  it("every site's reserve is its audited base, its full-only reads under full, the extra, and the schedule read the dataset does not cover", async () => {
    const f = await mk("warn");
    for (const toolset of ["core", "full"] as const) {
      const ctx = toolContext({ requestId: "c7-test" }, f.services, {
        ...f.world.options,
        toolset,
        integrity: "warn",
      });
      for (const [id, a] of Object.entries(INTEGRITY_RESERVE_AUDIT)) {
        const site = id as keyof typeof INTEGRITY_RESERVE_AUDIT;
        const full = toolset === "full" ? a.full : 0;
        // makeWorld publishes the pro schedule: no schedule request is reserved
        expect(integritySite(ctx, site, 1).reserve(), `${toolset} ${id}`).toBe(a.base + 1 + full);
        expect(integritySite(ctx, site, () => 2).reserve(), `${toolset} ${id}`).toBe(
          a.base + 2 + full,
        );
      }
    }
    expect(INTEGRITY_RESERVE_AUDIT.analyze_waivers.full).toBe(1);
  });
  it("a lazy extra is evaluated only with the reserve (only under warn)", async () => {
    const f = await mk("warn");
    let n = 0;
    const site = integritySite(ctxOf(f, "warn"), "analyze_waivers", () => {
      n++;
      return 0;
    });
    expect(n).toBe(0);
    site.reserve();
    expect(n).toBe(1);
  });
});

describe("review fixes: the pool view's gate and outage, and the live scoreboard's direct read", () => {
  /** Week 5's rosters through checkedRosters, then one older pool page listing a rostered player free. */
  async function poolCase(
    f: Fake,
    reread: (into: InputStamp[], tpl: InputStamp) => Promise<readonly PlatformPlayer[]>,
    args: { force_refresh?: boolean } = {},
  ) {
    const ctx = ctxOf(f, "warn");
    const inputs: InputStamp[] = [];
    const got = await ctx.services.platform.getRosters(ctx.services.league, WEEK, {
      budget: ctx.budget,
    });
    const rosters = await checkedRosters(ctx, WEEK, got, inputs, { reserve: () => 0 });
    const holder = rosters.find((x) => x.team.team_id === 4)?.entries[0]?.player;
    if (holder === undefined) throw new Error("fixture");
    const from = inputs.length;
    const pageAt = "2026-10-07T00:30:00.000Z";
    inputs.push({
      ...inputs[0],
      source: "espn:kona_player_info",
      fetched_at: pageAt,
    } as InputStamp);
    let rereads = 0;
    const out = await crossChecked(
      ctx,
      WEEK,
      rosters,
      {
        players: [{ ...holder, status: "FREEAGENT", on_team_id: null }],
        from,
        to: inputs.length,
        pages: 1,
        reread: (into) => {
          rereads++;
          const tpl = inputs[0];
          if (tpl === undefined) throw new Error("no input");
          return reread(into, tpl);
        },
      },
      inputs,
      { reserve: () => 0 },
      args,
    );
    return { out, rereads, inputs, pageAt, lines: ctx.integrity?.unsaid() ?? [] };
  }

  it("the user's force_refresh forced the rosters only: an older pool is still re-read", async () => {
    const f = await mk("warn");
    const r = await poolCase(
      f,
      (into, tpl) => {
        into.push({ ...tpl, source: "espn:kona_player_info", fetched_at: NEW, degraded: null });
        return Promise.resolve([]);
      },
      { force_refresh: true },
    );
    expect(r.rereads).toBe(1);
    expect(r.out.pool).toEqual([]);
    expect(r.lines).toEqual([]);
  });

  it("a forced pool page ESPN failed (stale cache, same fetched_at) is said as the outage, not the gate", async () => {
    const f = await mk("warn");
    const r = await poolCase(f, (into, tpl) => {
      into.push({
        ...tpl,
        source: "espn:kona_player_info",
        fetched_at: "2026-10-07T00:30:00.000Z",
        degraded: {
          code: "ESPN_UPSTREAM_UNAVAILABLE",
          served: "stale_cache",
          hard_limit_suspended: false,
        },
      });
      return Promise.resolve([]);
    });
    expect(r.rereads).toBe(1);
    // the stale page is not swapped in: the original pool and its input stay
    expect(r.out.pool).toHaveLength(1);
    expect(r.inputs[r.inputs.length - 1]?.fetched_at).toBe(r.pageAt);
    expect(r.lines).toEqual([expect.stringContaining("not re-read (ESPN unavailable)")]);
    expect(r.lines[0]).not.toContain("forced refresh");
  });

  it("a forced pool page the gate refused (same fetched_at, not degraded) is still said as the gate", async () => {
    const f = await mk("warn");
    const r = await poolCase(f, (into, tpl) => {
      into.push({
        ...tpl,
        source: "espn:kona_player_info",
        fetched_at: "2026-10-07T00:30:00.000Z",
        degraded: null,
      });
      return Promise.resolve([]);
    });
    expect(r.lines).toEqual([
      expect.stringContaining("not re-read (a forced refresh of it ran within the last 60 s)"),
    ]);
  });

  it("checkedDirect (the live scoreboard): log only logs; warn says a hard fault as not re-read (budget), no request", async () => {
    for (const mode of ["log", "warn"] as const) {
      const f = await mk(mode, { bad: true, forced: "clean" });
      const ctx = ctxOf(f, mode);
      const got = await ctx.services.platform.getRosters(ctx.services.league, WEEK, {
        budget: ctx.budget,
      });
      await checkedDirect(ctx, WEEK, got);
      const lines = ctx.integrity?.unsaid() ?? [];
      expect(f.forced, mode).toBe(0);
      if (mode === "log") expect(lines).toEqual([]);
      else
        expect(lines).toEqual([
          expect.stringMatching(
            /^partial: espn:mRoster week 5 failed integrity not re-read \(this call's 3-request budget\)/,
          ),
        ]);
    }
    // a clean body says nothing under warn
    const g = await mk("warn");
    const ctx = ctxOf(g, "warn");
    const got = await ctx.services.platform.getRosters(ctx.services.league, WEEK, {
      budget: ctx.budget,
    });
    await checkedDirect(ctx, WEEK, got);
    expect(ctx.integrity?.unsaid() ?? []).toEqual([]);
  });

  it("the live scoreboard served under warn on a faulty body: partial and the one line; off and log identical", async () => {
    const texts: Record<string, string> = {};
    for (const mode of ["off", "log", "warn"] as const) {
      const f = await mk(mode, { bad: true, forced: "clean" });
      const r = await served(f, mode, "espn_get_live_scoreboard", {});
      expect(r.isError, `${mode} ${JSON.stringify(r.body).slice(0, 300)}`).toBe(false);
      expect(f.forced, mode).toBe(0);
      texts[mode] = maskVolatile(JSON.stringify(r.body));
      if (mode === "warn") {
        expect(r.body.partial).toBe(true);
        expect(integrityLines(r.body)).toEqual([
          expect.stringContaining("not re-read (this call's 3-request budget)"),
        ]);
      } else expect(integrityLines(r.body), mode).toEqual([]);
    }
    expect(texts.log).toBe(texts.off);
  }, 120_000);
});
