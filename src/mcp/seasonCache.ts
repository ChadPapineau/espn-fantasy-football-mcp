// seasonCache.ts — the shared season simulation (roadmap C25 Stage 2; design C25 §4; changelog §R21,
// R21-1): a pure memo around the seeding simulator's dispatch (runSeason's fitted or cold-start
// call, seasonContext's call). The key is a sha256 of the whole request minus its functions — the
// teams, games, playoff field, reading, scenarios in their own order, paths, marginal flag, median
// flag, the resolved seed and, for the fitted path, the projections — so a hit is the same run,
// never a stale one: the TTL only bounds memory. The key holds no clock value; a hit re-stamps the
// clock-derived fields (`data.inputs`, `rec.confidence.inputs`, `rec.as_of`) exactly as the
// simulator stamps them, so a hit is byte-identical to a fresh run at the hit's time. Each caller
// keeps its own seed (S2: hits come from repeat calls of the same question). A rejected or partial
// run is never kept, and a caller waiting on another call's run that comes back rejected or partial
// runs the simulation itself: one call's cancellation or CPU deadline is never another call's
// result; a waiter whose own call is cancelled stops waiting at once (its pacer's signal).
// Deadline and budget (plan 01 §1.1, plan 07 E1; an R21-1 reading): `deadline_ms` is left out of the
// key on purpose. The per-call deadline counts the call's own CPU, and neither a hit nor a wait spends
// any, so (1) a complete run kept under a generous budget is served to a later identical call whose
// own run would have stopped early: that call gets the full answer, not a `partial:` line, even when
// its deadline has already passed; (2) a hit leaves the call more CPU for its later deadline-bounded
// steps than an uncached run would. Both change output only under CPU pressure, where the uncached
// output already depended on timing; with no deadline pressure (the golden and fixture tests, and
// every call that finishes inside its budget) cache on and cache off serve the same bytes. Per
// services bundle (as configured: rawServices), LRU of SEASON_CACHE.max entries, idle TTL on the
// services clock. New here.
import { createHash } from "node:crypto";
import type { Clock } from "../domain/clock.js";
import {
  collectInputs,
  mergeInputs,
  newestAsOf,
  type AnyStamp,
} from "../domain/analytics/inputs.js";
import type { SeasonSimOutcome } from "../domain/analytics/seeding.js";
import type { InputFreshness } from "../domain/analytics/types.js";
import { rawServices } from "./refusals.js";
import type { McpServices } from "./services.js";

/** The simulator's version in the key: bump with any change to what a request simulates. */
export const SEASON_SIM_VERSION = "seeding-c25-1";

/** Entries kept per services bundle and their idle lifetime. */
export const SEASON_CACHE = Object.freeze({ max: 8, ttlMs: 15 * 60 * 1000 });

interface Entry {
  at: number;
  readonly value: Promise<SeasonSimOutcome>;
}

interface CacheState {
  readonly entries: Map<string, Entry>;
  hits: number;
  misses: number;
  evictions: number;
}

const STATES = new WeakMap<McpServices, CacheState>();

function stateOf(services: McpServices): CacheState {
  const key = rawServices(services);
  let st = STATES.get(key);
  if (st === undefined) {
    st = { entries: new Map(), hits: 0, misses: 0, evictions: 0 };
    STATES.set(key, st);
  }
  return st;
}

/** Counters and size of one bundle's cache (tests and the debug log). */
export function seasonCacheStats(services: McpServices): {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
} {
  const st = STATES.get(rawServices(services));
  return st === undefined
    ? { size: 0, hits: 0, misses: 0, evictions: 0 }
    : { size: st.entries.size, hits: st.hits, misses: st.misses, evictions: st.evictions };
}

/**
 * A canonical text of a request part: object keys sorted, a Map as its entries in insertion order
 * (a projection map's order is the caller's), arrays in order, -0 and non-finite numbers spelled
 * out (JSON would merge them with 0 and null), functions and undefined left out.
 */
export function canonicalKeyText(v: unknown): string {
  if (v === undefined || typeof v === "function") return "u";
  if (v === null) return "null";
  if (typeof v === "number") return Object.is(v, -0) ? "n:-0" : `n:${String(v)}`;
  if (typeof v === "string") return `s:${JSON.stringify(v)}`;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "bigint") return `b:${String(v)}`;
  if (v instanceof Map)
    return `M[${[...v.entries()].map(([k, x]) => `${canonicalKeyText(k)}=>${canonicalKeyText(x)}`).join(",")}]`;
  if (ArrayBuffer.isView(v))
    return `T[${Array.from(v as unknown as ArrayLike<number>, (x) => canonicalKeyText(x)).join(",")}]`;
  if (Array.isArray(v)) return `[${v.map((x) => canonicalKeyText(x)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined && typeof o[k] !== "function")
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalKeyText(o[k])}`)
      .join(",")}}`;
  }
  return "?";
}

/** The request fields a run's result does not depend on (the injected sources and the deadline). */
const NOT_KEYED = new Set(["clock", "rng", "pacer", "deadline_ms", "probe"]);

/** The cache key of one simulation: `kind` (plain | fitted), the resolved seed and the request. */
export function seasonCacheKey(
  kind: "plain" | "fitted",
  seed: number,
  request: Readonly<Record<string, unknown>>,
): string {
  const kept = Object.fromEntries(Object.entries(request).filter(([k]) => !NOT_KEYED.has(k)));
  return createHash("sha256")
    .update(canonicalKeyText({ v: SEASON_SIM_VERSION, kind, seed, request: kept }), "utf8")
    .digest("hex");
}

/** How a hit re-stamps the clock-derived fields (the simulator's own stamping inputs). */
export interface SeasonStamping {
  readonly clock: Clock;
  readonly stamps?: readonly AnyStamp[];
  readonly inputs?: readonly InputFreshness[];
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * A deep copy of `v` with `data.inputs`, `rec.confidence.inputs` and `rec.as_of` stamped at the
 * clock's now, as simulateSeason stamps them (collectInputs → mergeInputs → newestAsOf).
 */
export function restamped<T extends SeasonSimOutcome>(v: T, s: SeasonStamping): T {
  const out = structuredClone(v);
  const inputs = mergeInputs(collectInputs(s.stamps ?? [], s.clock), s.inputs ?? []);
  const data = out.data as Mutable<SeasonSimOutcome["data"]>;
  const rec = data.rec as Mutable<SeasonSimOutcome["data"]["rec"]>;
  data.inputs = inputs;
  rec.confidence = { ...rec.confidence, inputs };
  rec.as_of = newestAsOf(inputs, s.clock.nowIso());
  return out;
}

function evictIdle(st: CacheState, nowMs: number): void {
  for (const [k, e] of st.entries)
    if (nowMs - e.at > SEASON_CACHE.ttlMs) {
      st.entries.delete(k);
      st.evictions += 1;
    }
}

/** The calling call's cancellation, as a waiter reads it (a CallPacer is one). */
export interface SeasonWaitGuard {
  readonly signal?: AbortSignal;
  throwIfCancelled(): void;
}

const CANCELLED: unique symbol = Symbol("cancelled");

/**
 * Another call's in-flight (or settled) run, as this call waits on it: the run's complete value, or
 * null when it was rejected or partial, or CANCELLED as soon as this call's own signal aborts (the
 * other run keeps going for its own caller).
 */
async function waitOn<T extends SeasonSimOutcome>(
  value: Promise<T>,
  guard: SeasonWaitGuard | undefined,
): Promise<T | null | typeof CANCELLED> {
  const settled = value.then(
    (x) => (x.partial ? null : x),
    () => null,
  );
  const signal = guard?.signal;
  if (signal === undefined) return settled;
  if (signal.aborted) return CANCELLED;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<typeof CANCELLED>((resolve) => {
    onAbort = () => {
      resolve(CANCELLED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([settled, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The simulation `run` performs, memoised per services bundle under `key`. `enabled` false runs it
 * uncached. A hit (a complete run of the same key, finished or in flight) is a deep copy re-stamped
 * at `stamping.clock`'s now; a miss runs `run` and keeps its promise until it settles: rejected or
 * partial, it is dropped and returned (or thrown) as is to its own caller only. `guard` (the call's
 * pacer): a waiter whose call is cancelled stops waiting and throws the call's cancellation.
 */
export async function cachedSeason<T extends SeasonSimOutcome>(
  services: McpServices,
  key: string,
  stamping: SeasonStamping,
  run: () => Promise<T>,
  enabled = true,
  guard?: SeasonWaitGuard,
): Promise<T> {
  if (!enabled) return run();
  const st = stateOf(services);
  const nowMs = stamping.clock.nowMs();
  evictIdle(st, nowMs);
  const found = st.entries.get(key);
  if (found !== undefined) {
    // most recently used last
    st.entries.delete(key);
    found.at = nowMs;
    st.entries.set(key, found);
    const v = await waitOn(found.value, guard);
    // this call was cancelled while it waited: it stops here (the other run is not touched)
    if (v === CANCELLED) guard?.throwIfCancelled();
    if (v !== null && v !== CANCELLED) {
      st.hits += 1;
      services.logger.debug("season.cache.hit", { key: key.slice(0, 8) });
      return restamped(v as T, stamping);
    }
    // another call's run was cancelled or cut short: this call runs its own
  }
  st.misses += 1;
  services.logger.debug("season.cache.miss", { key: key.slice(0, 8) });
  const value = run();
  const entry: Entry = { at: nowMs, value };
  st.entries.set(key, entry);
  while (st.entries.size > SEASON_CACHE.max) {
    const oldest = st.entries.keys().next();
    if (oldest.done === true) break;
    st.entries.delete(oldest.value);
    st.evictions += 1;
    services.logger.debug("season.cache.evict", { key: oldest.value.slice(0, 8) });
  }
  const drop = (): void => {
    if (st.entries.get(key) === entry) st.entries.delete(key);
  };
  let out: T;
  try {
    out = await value;
  } catch (e) {
    drop();
    throw e;
  }
  if (out.partial) {
    drop();
    return out;
  }
  // the kept value stays pristine: the caller gets its own copy (structuredClone keeps every byte)
  return structuredClone(out);
}
