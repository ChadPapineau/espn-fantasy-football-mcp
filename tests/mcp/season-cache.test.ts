// season-cache.test.ts — the shared season simulation through the served tools (roadmap C25 Stage 2;
// design C25 §4 "S2 (pure memo)", §5 "S2 invariant"; changelog §R21, R21-1). Two fx-10h worlds run
// the same calls in the same order at two clock times five minutes apart: one with the season cache
// on (the default), one with it off. At the later time the cached world answers the season-reading
// tools from its first run (the server log shows the hits) and serves what the uncached world
// computes afresh: every result is equal with the clock stamps, the request id and the running
// clock's `age_s` masked, and the season answer's `rec.as_of` is the later time in both (re-stamped,
// never the first run's). The exact bytes at two clock times are held on a fixed clock by
// season-cache-unit.test.ts; the frozen golden (tests/golden/output-neutral.test.ts) holds the cache
// on against the code before C25. Fixture mode, temp HOME, no network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseIso } from "../../src/domain/clock.js";
import { AGE_KEYS, maskVolatile } from "../golden/output-neutral.js";
import { ESPN_FIXTURES, call, connect, makeWorld } from "./helpers/world.js";

const FX = path.join(ESPN_FIXTURES, "fx-10h");
const manifest = JSON.parse(readFileSync(path.join(FX, "manifest.json"), "utf8")) as {
  clock: string;
  my_team_id: number;
};

type J = Record<string, unknown>;
const CALLS: readonly (readonly [string, J])[] = [
  ["espn_analyze_matchup", { mode: "season", n_sims: 2000, seed: 2026 }],
  ["espn_analyze_matchup", { mode: "season", horizon: "through_playoffs", n_sims: 2000, seed: 4 }],
  ["espn_analyze_lineup", { seed: 5 }],
  ["espn_analyze_schedule", { seed: 11 }],
  ["espn_analyze_roster", { seed: 10 }],
  ["espn_analyze_waivers", {}],
  ["espn_analyze_trade", { find_partners: { need_position: "RB", max_partners: 2 }, seed: 9 }],
];
const LATER_MS = 5 * 60 * 1000;

interface Run {
  readonly first: string[];
  readonly later: string[];
  readonly laterAsOf: string;
  readonly laterStartMs: number;
  /** The season cache's log events during the first pass and the later one. */
  readonly events: string[];
  readonly laterEvents: string[];
}

async function runWorld(seasonCache: boolean): Promise<Run> {
  const world = await makeWorld({
    env: { EFF_FIXTURE_DIR: FX, EFF_TOOLSET: "full" },
    teamId: manifest.my_team_id,
    clock: manifest.clock,
  });
  try {
    const c = await connect(world, {
      options: { toolset: "full", cpuDeadlineMs: null, seasonCache },
    });
    try {
      const pass = async () => {
        const out: { text: string; body: J }[] = [];
        for (const [name, args] of CALLS) {
          const r = await call(c.client, name, args);
          expect(r.isError, `${name} ${JSON.stringify(r.body).slice(0, 300)}`).toBe(false);
          out.push({ text: maskVolatile(JSON.stringify(r.body), AGE_KEYS), body: r.body });
        }
        return out;
      };
      const first = await pass();
      const firstLines = world.logLines.length;
      world.clock.advance(LATER_MS);
      const laterStartMs = world.clock.nowMs();
      const later = await pass();
      const rec = (later[0]?.body.data as { rec: { as_of: string } }).rec;
      const cacheEvents = (lines: readonly string[]) =>
        lines
          .map((l) => (JSON.parse(l) as { event: string }).event)
          .filter((e) => e.startsWith("season.cache."))
          .map((e) => e.slice("season.cache.".length));
      const events = cacheEvents(world.logLines.slice(0, firstLines));
      const laterEvents = cacheEvents(world.logLines.slice(firstLines));
      return {
        first: first.map((x) => x.text),
        later: later.map((x) => x.text),
        laterAsOf: rec.as_of,
        laterStartMs,
        events,
        laterEvents,
      };
    } finally {
      await c.close();
    }
  } finally {
    world.cleanup();
  }
}

describe("the season cache through the served tools, at two clock times", () => {
  it("cache on serves what cache off computes, the second pass from hits, as_of re-stamped", async () => {
    const [on, off] = await Promise.all([runWorld(true), runWorld(false)]);
    expect(on.first).toEqual(off.first);
    expect(on.later).toEqual(off.later);
    // the season answers re-stamped at the later time in both worlds (never the first pass's)
    for (const r of [on, off]) expect(parseIso(r.laterAsOf)).toBeGreaterThanOrEqual(r.laterStartMs);
    // the cached world really answered from hits: the first pass's simulations were misses (no two
    // calls ask the same question) and the later pass took at least five of them from the cache (a
    // call whose inputs moved with the first pass's reads — the first call starts on a cold
    // provider cache — runs again, as it must)
    expect(on.events.every((e) => e === "miss")).toBe(true);
    expect(on.events.length).toBeGreaterThanOrEqual(5);
    expect(on.laterEvents.filter((e) => e === "hit").length).toBeGreaterThanOrEqual(5);
    expect(on.laterEvents.length).toBe(on.events.length);
    expect([...off.events, ...off.laterEvents]).toEqual([]);
  }, 600_000);
});
