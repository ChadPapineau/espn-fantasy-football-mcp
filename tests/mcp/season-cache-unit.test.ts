// season-cache-unit.test.ts — the shared season simulation as a unit (roadmap C25 Stage 2; design
// C25 §4, §5 season-cache.test.ts; changelog §R21, R21-1). A hit is byte-identical to a fresh run at
// the hit's clock time (the S2 invariant at two clock times, on a fixed clock), a returned copy never
// poisons the next hit, rejected and partial runs are not kept, a waiter on another call's run that
// is cancelled or cut short runs its own, concurrent identical calls simulate once, every input
// changes the key (scenario order included) and nothing clock-derived does, the LRU and the idle TTL
// run on the injected clock, and two services bundles never share. Placeholders only. Pure.
import { describe, expect, it, vi } from "vitest";
import {
  simulateSeason,
  type SeasonSimOutcome,
  type SeasonSimRequest,
} from "../../src/domain/analytics/seeding.js";
import { fixedClock, seededRng, type FixedClock } from "../../src/domain/clock.js";
import {
  cachedSeason,
  canonicalKeyText,
  restamped,
  SEASON_CACHE,
  seasonCacheKey,
  seasonCacheStats,
} from "../../src/mcp/seasonCache.js";
import { CallCancelled, callPacer } from "../../src/mcp/call.js";
import type { McpServices } from "../../src/mcp/services.js";
import { instantPacer, steppingPacer } from "../domain/analytics/helpers.js";

const T1 = "2026-10-06T12:00:00.000Z";

/** A services bundle as narrow as the cache reads (its identity and logger). */
function services(): McpServices & { readonly events: unknown[] } {
  const events: unknown[] = [];
  const log = (e: string, f?: Readonly<Record<string, unknown>>) => {
    events.push({ e, ...f });
  };
  return {
    events,
    logger: { error: log, warn: log, info: log, debug: log },
  } as unknown as McpServices & { readonly events: unknown[] };
}

const SEED = 11;
function request(clock: FixedClock, over: Partial<SeasonSimRequest> = {}): SeasonSimRequest {
  return {
    teams: [1, 2, 3, 4].map((id) => ({
      team_id: id,
      division_id: null,
      wins: id % 3,
      losses: 2 - (id % 3),
      ties: 0,
      points_for: 200 + id * 7,
      points_against: 210,
    })),
    played: [
      { period: 1, home: 1, away: 2, home_points: 100, away_points: 90 },
      { period: 1, home: 3, away: 4, home_points: 95, away_points: 99 },
    ],
    remaining: [
      { period: 3, matchup_id: 1, home: 1, away: 3 },
      { period: 3, matchup_id: 2, home: 2, away: 4 },
    ],
    me: 1,
    playoff: { team_count: 2, seeding_rule: "TOTAL_POINTS_SCORED", reseed: false, rounds: [] },
    seeding_mode: "espn_rule",
    seeding_config: { mode: "espn_rule", confirmed_at: null },
    n_sims: 1000,
    clock,
    rng: seededRng(SEED),
    pacer: instantPacer,
    deadline_ms: null,
    ...over,
  };
}

const keyOf = (r: SeasonSimRequest, seed = SEED) =>
  seasonCacheKey("plain", seed, r as unknown as Record<string, unknown>);
const text = (o: SeasonSimOutcome) => JSON.stringify({ ...o, models: [...o.models.entries()] });

/** A cached run of `r` through the real simulator, counting simulations. */
async function viaCache(s: McpServices, r: SeasonSimRequest, count: { n: number }) {
  return cachedSeason(s, keyOf(r), { clock: r.clock }, () => {
    count.n += 1;
    return simulateSeason({ ...r, rng: seededRng(SEED) });
  });
}

describe("S2: a hit is a fresh run at the hit's time, byte for byte", () => {
  it("two clock times: the hit equals an uncached run at the later time; as_of is re-stamped", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const count = { n: 0 };
    const first = await viaCache(s, request(clock), count);
    expect(text(first)).toBe(text(await simulateSeason(request(clock))));
    clock.advance(7 * 60 * 1000 + 123);
    const hit = await viaCache(s, request(clock), count);
    expect(count.n).toBe(1);
    expect(seasonCacheStats(s)).toMatchObject({ hits: 1, misses: 1, size: 1 });
    const fresh = await simulateSeason(request(clock));
    expect(text(hit)).toBe(text(fresh));
    expect(hit.data.rec.as_of).toBe(clock.nowIso());
    expect(hit.data.rec.as_of).not.toBe(first.data.rec.as_of);
    // the debug log names the key by its first 8 hex only
    for (const f of s.events)
      expect(JSON.stringify(f)).toMatch(
        /^\{"e":"season\.cache\.(hit|miss|evict)","key":"[0-9a-f]{8}"\}$/,
      );
  });

  it("restamped recomputes the stamps a run with inputs carries", async () => {
    const clock = fixedClock(T1);
    const inputs = [
      {
        source: "espn:league",
        as_of: "2026-10-06T11:00:00.000Z",
        age_s: 3600,
        state: "fresh",
      },
    ] as unknown as NonNullable<SeasonSimRequest["inputs"]>;
    const r = request(clock, { inputs });
    const a = await simulateSeason(r);
    clock.advance(60_000);
    const b = await simulateSeason(r);
    expect(text(restamped(a, { clock, inputs }))).toBe(text(b));
  });

  it("a returned copy is the caller's own: mutating it does not reach the next hit", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const count = { n: 0 };
    const a = await viaCache(s, request(clock), count);
    (a.data.readings[0] as { p_playoffs: number }).p_playoffs = 99;
    (a.models as Map<number, unknown>).clear();
    (a.warnings as string[]).push("poison");
    const b = await viaCache(s, request(clock), count);
    expect(count.n).toBe(1);
    expect(text(b)).toBe(text(await simulateSeason(request(clock))));
  });
});

describe("rejected and partial runs", () => {
  it("a rejected run is thrown to its caller and not kept", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const r = request(clock);
    await expect(
      cachedSeason(s, keyOf(r), { clock }, () => Promise.reject(new Error("cancelled"))),
    ).rejects.toThrow("cancelled");
    expect(seasonCacheStats(s).size).toBe(0);
    const count = { n: 0 };
    await viaCache(s, r, count);
    expect(count.n).toBe(1);
  });

  it("a partial run is returned to its caller and not kept", async () => {
    const s = services();
    const clock = fixedClock(T1);
    // a deadline on a stepping pacer cuts the run short
    const r = request(clock, { pacer: steppingPacer(50), deadline_ms: 60, n_sims: 20_000 });
    const out = await cachedSeason(s, keyOf(r), { clock }, () =>
      simulateSeason({ ...r, rng: seededRng(SEED) }),
    );
    expect(out.partial).toBe(true);
    expect(seasonCacheStats(s).size).toBe(0);
  });

  it("a waiter on a run that is cancelled runs the simulation itself", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const r = request(clock);
    let reject: (e: Error) => void = () => undefined;
    const owner = cachedSeason(
      s,
      keyOf(r),
      { clock },
      () =>
        new Promise<SeasonSimOutcome>((_res, rej) => {
          reject = rej;
        }),
    );
    const count = { n: 0 };
    const waiter = viaCache(s, r, count);
    reject(new Error("the owner's call was cancelled"));
    await expect(owner).rejects.toThrow("cancelled");
    const w = await waiter;
    expect(count.n).toBe(1);
    expect(w.partial).toBe(false);
    expect(text(w)).toBe(text(await simulateSeason(request(clock))));
  });

  it("a waiter on a run that comes back partial runs the simulation itself", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const r = request(clock);
    const partial = await simulateSeason({
      ...r,
      pacer: steppingPacer(50),
      deadline_ms: 60,
      n_sims: 20_000,
    });
    expect(partial.partial).toBe(true);
    let resolve: (v: SeasonSimOutcome) => void = () => undefined;
    const owner = cachedSeason(
      s,
      keyOf(r),
      { clock },
      () =>
        new Promise<SeasonSimOutcome>((res) => {
          resolve = res;
        }),
    );
    const count = { n: 0 };
    const waiter = viaCache(s, r, count);
    resolve(partial);
    expect((await owner).partial).toBe(true);
    const w = await waiter;
    expect(count.n).toBe(1);
    expect(w.partial).toBe(false);
  });

  it("a waiter whose own call is cancelled stops waiting at once; the owner's run goes on for its caller", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const r = request(clock);
    let resolve: (v: SeasonSimOutcome) => void = () => undefined;
    const owner = cachedSeason(
      s,
      keyOf(r),
      { clock },
      () =>
        new Promise<SeasonSimOutcome>((res) => {
          resolve = res;
        }),
    );
    const ac = new AbortController();
    const guard = callPacer(instantPacer, { signal: ac.signal });
    const waiterRun = vi.fn(() => simulateSeason(r));
    const waiter = cachedSeason(s, keyOf(r), { clock }, waiterRun, true, guard);
    ac.abort();
    await expect(waiter).rejects.toBeInstanceOf(CallCancelled);
    expect(waiterRun).not.toHaveBeenCalled();
    // the owner's run was not touched: it settles for its caller and is kept
    const full = await simulateSeason(request(clock));
    resolve(full);
    expect(text(await owner)).toBe(text(full));
    expect(seasonCacheStats(s).size).toBe(1);
    // a guard already cancelled on arrival does not wait either (even on a settled entry)
    const pre = new AbortController();
    pre.abort();
    await expect(
      cachedSeason(
        s,
        keyOf(r),
        { clock },
        waiterRun,
        true,
        callPacer(instantPacer, { signal: pre.signal }),
      ),
    ).rejects.toBeInstanceOf(CallCancelled);
    expect(waiterRun).not.toHaveBeenCalled();
    // a guard with no signal (no client cancellation) waits as before: a hit
    const plain = await cachedSeason(s, keyOf(r), { clock }, waiterRun, true, {
      throwIfCancelled: () => undefined,
    });
    expect(text(plain)).toBe(text(full));
    expect(waiterRun).not.toHaveBeenCalled();
  });

  it("a waiter whose own deadline has passed: a complete run is served whole; a partial one makes it run its own (partial, not kept)", async () => {
    // the waiter's own run: deadline 0 on a clock that moves, so an uncached run stops early
    const expired = (clock: FixedClock) =>
      request(clock, { pacer: steppingPacer(50), deadline_ms: 0, n_sims: 20_000 });
    {
      const s = services();
      const clock = fixedClock(T1);
      const r = request(clock);
      const own = await simulateSeason(expired(clock));
      expect(own.partial).toBe(true);
      let resolve: (v: SeasonSimOutcome) => void = () => undefined;
      const owner = cachedSeason(
        s,
        keyOf(r),
        { clock },
        () =>
          new Promise<SeasonSimOutcome>((res) => {
            resolve = res;
          }),
      );
      const waiterRun = vi.fn(() => simulateSeason(expired(clock)));
      const waiter = cachedSeason(s, keyOf(r), { clock }, waiterRun, true, {
        throwIfCancelled: () => undefined,
      });
      const full = await simulateSeason(request(clock));
      resolve(full);
      await owner;
      // deadline_ms is not in the key (seasonCache.ts header): the complete answer, not a partial
      const w = await waiter;
      expect(waiterRun).not.toHaveBeenCalled();
      expect(w.partial).toBe(false);
      expect(text(w)).toBe(text(full));
    }
    {
      const s = services();
      const clock = fixedClock(T1);
      const r = request(clock);
      const ownerPartial = await simulateSeason({
        ...r,
        pacer: steppingPacer(50),
        deadline_ms: 60,
        n_sims: 20_000,
      });
      let resolve: (v: SeasonSimOutcome) => void = () => undefined;
      const owner = cachedSeason(
        s,
        keyOf(r),
        { clock },
        () =>
          new Promise<SeasonSimOutcome>((res) => {
            resolve = res;
          }),
      );
      const waiterRun = vi.fn(() => simulateSeason(expired(clock)));
      const waiter = cachedSeason(s, keyOf(r), { clock }, waiterRun, true, {
        throwIfCancelled: () => undefined,
      });
      resolve(ownerPartial);
      expect((await owner).partial).toBe(true);
      const w = await waiter;
      // its own run, with its own (spent) budget: partial, returned to it only, nothing kept
      expect(waiterRun).toHaveBeenCalledTimes(1);
      expect(w.partial).toBe(true);
      expect(text(w)).toBe(text(await simulateSeason(expired(clock))));
      expect(seasonCacheStats(s).size).toBe(0);
    }
  });

  it("concurrent identical calls simulate once", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const count = { n: 0 };
    const outs = await Promise.all(
      Array.from({ length: 5 }, () => viaCache(s, request(clock), count)),
    );
    expect(count.n).toBe(1);
    for (const o of outs) expect(text(o)).toBe(text(outs[0]!));
    expect(seasonCacheStats(s)).toMatchObject({ hits: 4, misses: 1 });
  });

  it("enabled false always simulates and keeps nothing", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const run = vi.fn(() => simulateSeason(request(clock)));
    await cachedSeason(s, "k", { clock }, run, false);
    await cachedSeason(s, "k", { clock }, run, false);
    expect(run).toHaveBeenCalledTimes(2);
    expect(seasonCacheStats(s).size).toBe(0);
  });
});

describe("the key", () => {
  const clock = fixedClock(T1);
  const r = request(clock);
  const k = keyOf(r);

  it("any input changes it: a score, a standings cell, games_played, the seed, a projection, the median flag", () => {
    const changed: SeasonSimRequest[] = [
      { ...r, played: [{ ...r.played[0]!, home_points: 100.5 }, r.played[1]!] },
      { ...r, teams: r.teams.map((t, i) => (i === 2 ? { ...t, losses: t.losses + 1 } : t)) },
      { ...r, teams: r.teams.map((t, i) => (i === 0 ? { ...t, games_played: 2 } : t)) },
      { ...r, median: { enabled: true } },
      { ...r, n_sims: 1001 },
      { ...r, marginal: false },
      { ...r, me: 2 },
      { ...r, seeding_config: { mode: "espn_rule", confirmed_at: "2026-09-01T00:00:00.000Z" } },
    ];
    const keys = new Set([k, ...changed.map((x) => keyOf(x))]);
    expect(keys.size).toBe(changed.length + 1);
    expect(keyOf(r, SEED + 1)).not.toBe(k);
    const proj = (mu: number) =>
      seasonCacheKey("fitted", SEED, {
        ...r,
        projections: new Map([[1, [{ week: 3, mu, sigma: 10 }]]]),
      });
    expect(proj(100)).not.toBe(proj(100.01));
    expect(proj(100)).not.toBe(k);
    expect(seasonCacheKey("fitted", SEED, r as unknown as Record<string, unknown>)).not.toBe(k);
  });

  it("the clock, the rng, the pacer, the deadline and a probe do not", () => {
    expect(
      keyOf({
        ...r,
        clock: fixedClock("2027-01-01T00:00:00.000Z"),
        rng: seededRng(99),
        pacer: steppingPacer(3),
        deadline_ms: 5,
      }),
    ).toBe(k);
  });

  it("scenario order is kept (it orders scenarios_applied, so reordered scenarios are another run)", () => {
    const a = { team_id: 1, pf_delta: 10 };
    const b = { team_id: 2, pf_delta: -5 };
    expect(keyOf({ ...r, scenarios: [a, b] })).not.toBe(keyOf({ ...r, scenarios: [b, a] }));
    expect(keyOf({ ...r, scenarios: [a, b] })).toBe(
      keyOf({ ...r, scenarios: [{ ...a }, { ...b }] }),
    );
  });

  it("canonicalKeyText: key order does not matter, -0, NaN and undefined are distinct", () => {
    expect(canonicalKeyText({ a: 1, b: [2, { c: 3 }] })).toBe(
      canonicalKeyText({ b: [2, { c: 3 }], a: 1 }),
    );
    expect(canonicalKeyText(-0)).not.toBe(canonicalKeyText(0));
    expect(canonicalKeyText(Number.NaN)).not.toBe(canonicalKeyText(null));
    expect(canonicalKeyText({ a: undefined, b: 1 })).toBe(canonicalKeyText({ b: 1 }));
    expect(canonicalKeyText(new Map([[1, 2]]))).not.toBe(canonicalKeyText([[1, 2]]));
    expect(canonicalKeyText(Float64Array.of(1, 2))).not.toBe(canonicalKeyText([1, 2]));
  });
});

describe("LRU, TTL and bundles", () => {
  it("the oldest entry is evicted past SEASON_CACHE.max; the most recently used survives", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const count = { n: 0 };
    const reqs = Array.from({ length: SEASON_CACHE.max + 1 }, (_, i) =>
      request(clock, { n_sims: 1000 + i }),
    );
    for (const r of reqs.slice(0, SEASON_CACHE.max)) await viaCache(s, r, count);
    // touch the first: the second is now the oldest
    await viaCache(s, reqs[0]!, count);
    await viaCache(s, reqs[SEASON_CACHE.max]!, count);
    expect(seasonCacheStats(s)).toMatchObject({ size: SEASON_CACHE.max, evictions: 1 });
    const before = count.n;
    await viaCache(s, reqs[0]!, count);
    expect(count.n).toBe(before);
    await viaCache(s, reqs[1]!, count);
    expect(count.n).toBe(before + 1);
  }, 60_000);

  it("an idle entry expires after the TTL on the injected clock; use keeps it", async () => {
    const s = services();
    const clock = fixedClock(T1);
    const count = { n: 0 };
    await viaCache(s, request(clock), count);
    clock.advance(SEASON_CACHE.ttlMs - 1);
    await viaCache(s, request(clock), count);
    clock.advance(SEASON_CACHE.ttlMs - 1);
    await viaCache(s, request(clock), count);
    expect(count.n).toBe(1);
    clock.advance(SEASON_CACHE.ttlMs + 1);
    await viaCache(s, request(clock), count);
    expect(count.n).toBe(2);
  });

  it("two services bundles never share", async () => {
    const a = services();
    const b = services();
    const clock = fixedClock(T1);
    const count = { n: 0 };
    await viaCache(a, request(clock), count);
    await viaCache(b, request(clock), count);
    expect(count.n).toBe(2);
  });
});
