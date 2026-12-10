// integrity.ts — roadmap C7 Stage B (docs/evals/c7-integrity.md §2 `checkedRosters`, §3 algorithms,
// §7 request budget; changelog §R21, R21-1): the roster integrity hook behind EFF_INTEGRITY.
//
// - `off` (the default): rostersOf never calls in here; every result is byte-identical.
// - `log`: each roster body is checked (domain/league/integrity.ts) against the call's cached league,
//   slots, standings and schedule (zero-request reads, never registered with the call's refusals) and
//   the codes and counts are logged — the H3 base rate and the would-re-read count included. No
//   request, no output change.
// - `warn`: a body with an actionable hard finding (H3 is held at log) is re-read ONCE, uncached,
//   only when the call site's declared reserve still fits: `budget.used() + 1 + reserve ≤ 3`. The
//   re-read goes straight to getRosters (never withinBudget, whose generic partial line would sit
//   beside this one); a budget stop, an outage, a session refusal and a gate refusal are each said;
//   anything else is rethrown (INTERNAL). The newer body is kept and its stamp taken once. A fault
//   that persists, or one that could not be re-read, is said by one `partial` line (integrity-log.ts).
//   A process-wide memo and in-flight map, keyed by the read and its `fetched_at`, keep concurrent and
//   repeated calls to one forced request. This path changes served output: it stays off by default and
//   is unit-tested only until the batched Lane 2 round (R21-3; stage C).
//
// No repair: a check never guesses which roster owns a player. Logs carry codes and counts only.
import { freshnessClass } from "../config/freshness.js";
import type { IntegrityMode } from "../config/schema.js";
import {
  actionableOf,
  checkCrossView,
  checkRosterSnapshot,
  integrityCounts,
  scheduleTeamUnion,
  type IntegrityOutcome,
  type IntegrityReport,
} from "../domain/league/integrity.js";
import type {
  League,
  PlatformPlayer,
  Roster,
  RosterSlots,
  Stamped,
  Standings,
} from "../domain/league/types.js";
import { MAX_UPSTREAM_PER_CALL, isUpstreamBudgetExhausted } from "../providers/platform.js";
import type { InputStamp } from "./envelope.js";
import type { ToolContext } from "./define.js";
import {
  cachedOnly,
  isOptionalReadFailure,
  leagueRef,
  platformInput,
  readOpts,
  sessionRefusalOf,
  take,
  type FreshnessArgs,
} from "./tools/common.js";

/** The process maps' cap (C7 §2: 64 entries each). */
export const INTEGRITY_MEMO_MAX = 64;
/** "Waivers were processing": the body's as_of within this of the league's last waiver run. */
export const WAIVER_WINDOW_MS = 15 * 60 * 1000;

/** The call's integrity mode (`off` when the options carry none). */
export function integrityModeOf(ctx: Pick<ToolContext, "options">): IntegrityMode {
  return ctx.options.integrity ?? "off";
}

/** What a call site declares (C7 change 2): the upstream reads it may still make after the rosters. */
export interface IntegritySite {
  /** Evaluated only under `warn` (the reads it counts may cost a dataset lookup). */
  readonly reserve: () => number;
}

/** The comparison facts a check reads, all from cache (zero requests). */
interface Basis {
  readonly league: League | null;
  readonly slots: Stamped<RosterSlots> | null;
  readonly standings: readonly number[] | null;
  readonly schedule: readonly number[] | null;
}

/** The basis, read once per call from cache (a miss is null: that comparison is skipped). */
function basisOf(ctx: ToolContext): Promise<Basis> {
  const hit = ctx.memo.get("integrity:basis") as Promise<Basis> | undefined;
  if (hit !== undefined) return hit;
  const p = (async (): Promise<Basis> => {
    const ref = leagueRef(ctx);
    const p = ctx.services.platform;
    const league = await cachedOnly(ctx, (budget) => p.getLeague(ref, { budget }));
    const slots = await cachedOnly(ctx, (budget) => p.getRosterSlots(ref, { budget }));
    const standings: Stamped<Standings> | null = await cachedOnly(ctx, (budget) =>
      p.getStandings(ref, { budget }),
    );
    const matchups = await cachedOnly(ctx, (budget) => p.getMatchups(ref, { budget }));
    return {
      league: league?.value ?? null,
      slots,
      standings: standings === null ? null : standings.value.teams.map((t) => t.team_id),
      schedule: matchups === null ? null : scheduleTeamUnion(matchups.value),
    };
  })();
  ctx.memo.set("integrity:basis", p);
  return p;
}

/**
 * Whether the settings are older than the body by more than their TTL (H5/H6 then soft). C7 §3 says
 * "older than the roster body"; read literally that would soften H5/H6 on almost every call, since
 * the settings are read first, so the margin is the settings TTL (a recorded interpretation:
 * CHANGELOG, HANDOFF).
 */
export function settingsOlderThanBody(
  settingsFetchedAt: string | null,
  bodyFetchedAt: string,
): boolean {
  if (settingsFetchedAt === null) return false;
  const ttl = (freshnessClass("espn_settings").ttlSeconds ?? 0) * 1000;
  const s = Date.parse(settingsFetchedAt);
  const b = Date.parse(bodyFetchedAt);
  return Number.isFinite(s) && Number.isFinite(b) && b - s > ttl;
}

/** The checks of one body against the basis (current week from the cached league clock). */
export function checkBody(
  basis: Basis,
  got: Stamped<readonly Roster[]>,
  w: number,
  fallback = false,
): IntegrityReport {
  const r = checkRosterSnapshot({
    rosters: got.value,
    week: w,
    current_week: basis.league?.clock.current_scoring_period ?? null,
    // the snapshot fallback holds one team: the team set is not compared (C7 §1 H4)
    league_size: fallback ? null : (basis.league?.size ?? null),
    slots: basis.slots?.value ?? null,
    settings_older_than_body: settingsOlderThanBody(
      basis.slots?.stamp.fetched_at ?? null,
      got.stamp.fetched_at,
    ),
    other_team_sets: fallback ? {} : { standings: basis.standings, schedule: basis.schedule },
  });
  if (!fallback) return r;
  // the fallback's soft checks only (C7 §2): hard findings are not claimed of a stand-in
  return {
    findings: r.findings.filter((f) => f.severity === "soft"),
    checked: r.checked,
    unchecked: r.unchecked,
  };
}

function waiverWindow(league: League | null, asOf: string): boolean {
  const last = league?.waiver_last_execution ?? null;
  if (last === null) return false;
  const a = Date.parse(last);
  const b = Date.parse(asOf);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= WAIVER_WINDOW_MS;
}

/** One re-read's result, shared by the memo and the in-flight map. */
interface Reread {
  /** The newer body; null when none was read (the original is kept). */
  readonly got: Stamped<readonly Roster[]> | null;
  readonly report: IntegrityReport;
  readonly outcome: IntegrityOutcome;
}

const MEMO = new Map<string, Reread>();
const INFLIGHT = new Map<string, Promise<Reread>>();

function remember(key: string, r: Reread): void {
  MEMO.delete(key);
  MEMO.set(key, r);
  while (MEMO.size > INTEGRITY_MEMO_MAX) {
    const oldest = MEMO.keys().next().value;
    if (oldest === undefined) break;
    MEMO.delete(oldest);
  }
}

/** Empties the process maps (tests; a new server process starts empty). */
export function clearIntegrityMemo(): void {
  MEMO.clear();
  INFLIGHT.clear();
}

/** The process maps' sizes (tests). */
export function integrityMemoSizes(): { readonly memo: number; readonly inflight: number } {
  return { memo: MEMO.size, inflight: INFLIGHT.size };
}

/** The key of one read of week `w` (built here: the provider's cache key is not exposed). */
function rosterKey(ctx: ToolContext, w: number, fetchedAt: string): string {
  const ref = leagueRef(ctx);
  return `${ref.league_id}:${String(ref.season)}:mRoster:${String(w)}@${fetchedAt}`;
}

/** Whether the call can still afford one more request plus the site's reserve. */
function affords(ctx: ToolContext, cost: number, reserve: number): boolean {
  return (
    ctx.budget.used() + cost + reserve <= MAX_UPSTREAM_PER_CALL &&
    ctx.budget.canStart(ctx.services.clock.nowMs())
  );
}

/** A failed re-read's outcome; a bug is rethrown (INTERNAL). */
function failedOutcome(e: unknown): IntegrityOutcome {
  if (isUpstreamBudgetExhausted(e)) return "not_reread_budget";
  if (sessionRefusalOf(e) !== null) return "not_reread_session";
  if (isOptionalReadFailure(e)) return "not_reread_outage";
  throw e;
}

/** The forced re-read of week `w` (one request), checked. */
async function rereadRosters(
  ctx: ToolContext,
  w: number,
  got: Stamped<readonly Roster[]>,
  basis: Basis,
  report0: IntegrityReport,
  args: FreshnessArgs,
): Promise<Reread> {
  let fresh: Stamped<readonly Roster[]>;
  try {
    fresh = await ctx.services.platform.getRosters(leagueRef(ctx), w, {
      ...readOpts(ctx, args),
      force_refresh: true,
    });
  } catch (e) {
    return { got: null, report: report0, outcome: failedOutcome(e) };
  }
  // ESPN failed and stale cache answered: nothing new was read
  if (fresh.stamp.degraded !== null)
    return { got: null, report: report0, outcome: "not_reread_outage" };
  // the gate refused (once per 60 s per key): the cached body came back, no request was sent
  if (fresh.stamp.fetched_at === got.stamp.fetched_at)
    return { got: null, report: report0, outcome: "not_reread_gate" };
  // a request was sent: the newer read is kept and checked, even when ESPN answered the same
  // version (the same as_of) — its fault then persists, said as after a re-read, which it was
  const report = checkBody(basis, fresh, w);
  return {
    got: fresh,
    report,
    outcome: actionableOf(report).length === 0 ? "cleared" : "persisted",
  };
}

/**
 * The re-read of week `w`'s body `got` (whose check is `report0`), shared through the process maps:
 * a read already re-read answers from the memo (no request), one being re-read awaits that flight,
 * else one forced request when the call's own read was not forced and the site's reserve fits. The
 * result is remembered under the original body's key AND the newer body's: the cache serves the
 * newer body to later calls for its TTL, and a fault it still carries must not force another
 * request per 60 s gate window (C7 §7: at most one forced request per TTL window per week key).
 */
async function sharedReread(
  ctx: ToolContext,
  w: number,
  got: Stamped<readonly Roster[]>,
  basis: Basis,
  report0: IntegrityReport,
  site: IntegritySite | null,
  args: FreshnessArgs,
): Promise<Reread> {
  const key = rosterKey(ctx, w, got.stamp.fetched_at);
  const hit = MEMO.get(key);
  if (hit !== undefined) return hit;
  const flight = INFLIGHT.get(key);
  if (flight !== undefined) return flight;
  // the call's own forced read already used the gate: a second one would be refused
  if (args.force_refresh === true)
    return { got: null, report: report0, outcome: "not_reread_gate" };
  if (site === null || !affords(ctx, 1, site.reserve()))
    return { got: null, report: report0, outcome: "not_reread_budget" };
  const p = rereadRosters(ctx, w, got, basis, report0, args);
  INFLIGHT.set(key, p);
  let res: Reread;
  try {
    res = await p;
  } finally {
    INFLIGHT.delete(key);
  }
  if (res.got !== null || res.outcome === "not_reread_gate") remember(key, res);
  if (res.got !== null) remember(rosterKey(ctx, w, res.got.stamp.fetched_at), res);
  return res;
}

/** What checkedRosters leaves for a later cross-view check in the same call. */
interface RosterRecord {
  readonly got: Stamped<readonly Roster[]>;
  /** The index of the body's input in the call's `inputs`. */
  readonly inputIndex: number;
}

function logReport(
  ctx: ToolContext,
  event: string,
  mode: IntegrityMode,
  w: number,
  report: IntegrityReport,
  extra: Readonly<Record<string, unknown>> = {},
): void {
  ctx.log.info(event, {
    request_id: ctx.requestId,
    mode,
    week: w,
    counts: integrityCounts(report),
    unchecked: report.unchecked,
    ...extra,
  });
}

/**
 * A successful roster read through the integrity hook (mode `log` or `warn`; rostersOf never calls
 * it under `off`). Takes the stamp of the body it keeps exactly once and returns that body.
 * `site === null`: the call site declared no reserve, so no re-read (C7 §2, "Unlisted sites get no
 * re-read"; the live scoreboard's read, already its third).
 */
export async function checkedRosters(
  ctx: ToolContext,
  w: number,
  got: Stamped<readonly Roster[]>,
  inputs: InputStamp[],
  site: IntegritySite | null,
  args: FreshnessArgs = {},
): Promise<readonly Roster[]> {
  const mode = integrityModeOf(ctx);
  const basis = await basisOf(ctx);
  const report0 = checkBody(basis, got, w);
  const act = actionableOf(report0);
  const keep = (body: Stamped<readonly Roster[]>): readonly Roster[] => {
    const value = take(ctx, body, inputs);
    ctx.memo.set(`integrity:rosters:${String(w)}`, {
      got: body,
      inputIndex: inputs.length - 1,
    } satisfies RosterRecord);
    return value;
  };
  if (mode !== "warn" || act.length === 0) {
    const reserve = act.length === 0 || site === null ? null : site.reserve();
    logReport(ctx, "espn.integrity.checked", mode, w, report0, {
      would_reread: reserve !== null && affords(ctx, 1, reserve),
    });
    return keep(got);
  }
  const res = await sharedReread(ctx, w, got, basis, report0, site, args);
  const body = res.got ?? got;
  logReport(
    ctx,
    `espn.integrity.${res.outcome === "cleared" ? "cleared" : "persisted"}`,
    mode,
    w,
    res.report,
    {
      outcome: res.outcome,
    },
  );
  ctx.integrity?.record({
    week: w,
    report: res.report,
    outcome: res.outcome,
    waiver_window: waiverWindow(basis.league, body.stamp.as_of),
  });
  return keep(body);
}

/**
 * The snapshot fallback's checks (C7 §2: soft checks only — a stand-in is never re-read). Logged;
 * never recorded as a line.
 */
export async function checkedFallback(
  ctx: ToolContext,
  w: number,
  roster: Roster,
  takenAt: string,
): Promise<void> {
  const mode = integrityModeOf(ctx);
  if (mode === "off") return;
  const basis = await basisOf(ctx);
  const stand: Stamped<readonly Roster[]> = {
    value: [roster],
    stamp: {
      source: "store:roster_snapshot",
      as_of: takenAt,
      fetched_at: takenAt,
      freshness: "espn_roster",
      provisional: false,
      cache: "hit",
      drift: null,
      degraded: null,
    },
  };
  logReport(ctx, "espn.integrity.checked", mode, w, checkBody(basis, stand, w, true), {
    fallback: true,
  });
}

/**
 * Checks a direct roster read whose caller takes the stamp itself (the live scoreboard, league.ts:
 * the read is already its third, so never a re-read; C7 §2 "checks run, reserve: null"). Under `log`
 * it logs. Under `warn` an actionable hard finding is said as §3 step 4 says a null reserve: one
 * `partial` line, `not_reread_budget`, as checkedRosters with no site says it.
 */
export async function checkedDirect(
  ctx: ToolContext,
  w: number,
  got: Stamped<readonly Roster[]>,
): Promise<void> {
  const mode = integrityModeOf(ctx);
  if (mode === "off") return;
  const basis = await basisOf(ctx);
  const report = checkBody(basis, got, w);
  if (mode !== "warn" || actionableOf(report).length === 0) {
    logReport(ctx, "espn.integrity.checked", mode, w, report, { would_reread: false });
    return;
  }
  logReport(ctx, "espn.integrity.persisted", mode, w, report, { outcome: "not_reread_budget" });
  ctx.integrity?.record({
    week: w,
    report,
    outcome: "not_reread_budget",
    waiver_window: waiverWindow(basis.league, got.stamp.as_of),
  });
}

/** A pool read as the cross-view check sees it, with a way to read it again uncached. */
export interface PoolView {
  readonly players: readonly PlatformPlayer[];
  /** `inputs[from, to)` are the pool's inputs. */
  readonly from: number;
  readonly to: number;
  /**
   * The pages the read meant to make. Fewer inputs than this means a page was budget-stopped (its
   * `was not requested` line already said): the pool is then not re-read, since a re-read would
   * fetch pages the call never costed.
   */
  readonly pages: number;
  /** Re-reads the pool uncached into scratch arrays (every page: `pages` requests). */
  readonly reread: (inputs: InputStamp[], warnings: string[]) => Promise<readonly PlatformPlayer[]>;
}

/**
 * X1 (C7 §1, §3): this call's pool against week `w`'s rosters read through checkedRosters, current
 * week only. Under `warn`, an actionable finding re-reads the OLDER view (by `fetched_at`) under the
 * same reserve rule — usually the pool (1 h TTL against the rosters' 5 min) — and swaps it in place:
 * its inputs are replaced, never added to. A rosters re-read goes through the same memo and in-flight
 * map as checkedRosters, and its own hard findings are said as a body line. `rosters: "used"`: the
 * call already built its answer's rosters (the trade, which reads its pool last), so when they are
 * the older view they are not re-read (`not_reread_used`). `site`: the reads the call may still make
 * after the pool. Returns the rosters and pool the call should use.
 */
export async function crossChecked(
  ctx: ToolContext,
  w: number,
  rosters: readonly Roster[],
  pool: PoolView,
  inputs: InputStamp[],
  site: IntegritySite,
  args: FreshnessArgs = {},
  o: { readonly rosters: "rereadable" | "used" } = { rosters: "rereadable" },
): Promise<{ readonly rosters: readonly Roster[]; readonly pool: readonly PlatformPlayer[] }> {
  const mode = integrityModeOf(ctx);
  const unchanged = { rosters, pool: pool.players };
  if (mode === "off") return unchanged;
  const basis = await basisOf(ctx);
  const at = { week: w, current_week: basis.league?.clock.current_scoring_period ?? null };
  const report0 = checkCrossView(rosters, pool.players, at);
  const act = actionableOf(report0);
  const record = ctx.memo.get(`integrity:rosters:${String(w)}`) as RosterRecord | undefined;
  // no pool input (the read failed or was budget-stopped): nothing was read to compare or re-read
  if (mode !== "warn" || act.length === 0 || record === undefined || pool.to <= pool.from) {
    logReport(ctx, "espn.integrity.cross_checked", mode, w, report0);
    return unchanged;
  }
  const rosterAt = Date.parse(record.got.stamp.fetched_at);
  const poolAt = Math.min(...inputs.slice(pool.from, pool.to).map((i) => Date.parse(i.fetched_at)));
  const poolOlder = !(Number.isFinite(rosterAt) && Number.isFinite(poolAt) && rosterAt < poolAt);
  const pages = Math.max(1, pool.pages);
  let outcome: IntegrityOutcome;
  let report = report0;
  let out = unchanged;
  // the user's force_refresh forced the rosters read only (no pool read passes it): the gate
  // shortcut holds for the rosters view, never for the pool's
  if (!poolOlder && args.force_refresh === true) outcome = "not_reread_gate";
  else if (!poolOlder && o.rosters === "used") outcome = "not_reread_used";
  else if (poolOlder && pool.to - pool.from < pages) outcome = "not_reread_budget";
  else if (poolOlder && !affords(ctx, pages, site.reserve())) outcome = "not_reread_budget";
  else if (poolOlder) {
    const scratch: InputStamp[] = [];
    let players: readonly PlatformPlayer[] | null = null;
    try {
      players = await pool.reread(scratch, []);
      outcome = "persisted";
    } catch (e) {
      outcome = failedOutcome(e);
    }
    const old = inputs.slice(pool.from, pool.to);
    if (players !== null) {
      // ESPN failed and stale cache answered a page (as rereadRosters' degraded check): nothing
      // new was read, said as the outage rather than as the gate
      if (scratch.some((s) => s.degraded !== undefined && s.degraded !== null))
        outcome = "not_reread_outage";
      else if (scratch.some((s, i) => s.fetched_at === old[i]?.fetched_at))
        outcome = "not_reread_gate";
      else {
        inputs.splice(pool.from, pool.to - pool.from, ...scratch);
        report = checkCrossView(rosters, players, at);
        outcome = actionableOf(report).length === 0 ? "cleared" : "persisted";
        out = { rosters, pool: players };
      }
    }
  } else {
    const res = await sharedReread(
      ctx,
      w,
      record.got,
      basis,
      checkBody(basis, record.got, w),
      site,
      args,
    );
    outcome = res.outcome;
    if (res.got !== null) {
      inputs[record.inputIndex] = platformInput(ctx, res.got.stamp);
      ctx.memo.set(`integrity:rosters:${String(w)}`, {
        got: res.got,
        inputIndex: record.inputIndex,
      } satisfies RosterRecord);
      // the newer body's own hard findings (a body line, as checkedRosters says them)
      logReport(ctx, "espn.integrity.checked", mode, w, res.report, { outcome: res.outcome });
      if (res.outcome === "persisted")
        ctx.integrity?.record({
          week: w,
          report: res.report,
          outcome: res.outcome,
          waiver_window: waiverWindow(basis.league, res.got.stamp.as_of),
        });
      report = checkCrossView(res.got.value, pool.players, at);
      outcome = actionableOf(report).length === 0 ? "cleared" : "persisted";
      out = { rosters: res.got.value, pool: pool.players };
    }
  }
  logReport(
    ctx,
    `espn.integrity.${outcome === "cleared" ? "cleared" : "persisted"}`,
    mode,
    w,
    report,
    {
      outcome,
      view: poolOlder ? "pool" : "rosters",
    },
  );
  ctx.integrity?.record({
    week: w,
    report,
    outcome,
    waiver_window: waiverWindow(basis.league, record.got.stamp.as_of),
    views: "espn:kona_player_info against espn:mRoster",
  });
  return out;
}

/**
 * The pro-schedule read a site may still make (common.ts scheduleOf): none when this call already
 * read it or the dataset holds the season, else one ESPN request.
 */
export function scheduleReserve(ctx: ToolContext, season: number): number {
  if (ctx.memo.has(`schedule:${String(season)}`)) return 0;
  try {
    const games = ctx.services.datasets.proSchedule.games(season, null);
    return games.stamp !== null && games.rows.length > 0 ? 0 : 1;
  } catch {
    return 1;
  }
}

/**
 * The reserve audit of every rostersOf call site (C7 change 2; the prerequisite for stage B): the
 * upstream reads each call may still make after its rosters, required or optional, counted at their
 * worst (every one uncached). A re-read never takes a request one of these could need, so no
 * required read fails and no optional one is starved for it. `schedule`: the pro schedule, one ESPN
 * request only when neither the call nor the dataset holds it (scheduleReserve). `full`: reads made
 * only under EFF_TOOLSET=full. `extra`: reads that depend on the arguments, added by the site (named
 * in `reads`). Measured, not only counted: tests/mcp/integrity-reserve-measured.test.ts runs every
 * site's tool on a cold cache under core and full, with and without the datasets, and asserts the
 * requests after the rosters never exceed the reserve.
 *
 * X1 (the pool against the rosters, crossChecked) is wired where a tool reads both views and acts on
 * the pool's statuses: waivers (its candidates) and trade (FREEAGENT rows as the free adds for the
 * seats a trade frees). The design's third site, "players" (selectPlayers), reads no pool. The other
 * pool readers — replacement, schedule, analyze_roster and league activity with include_rival_needs —
 * are outside the design's X site list (C7 §1 "Cross-view"): their X1 check is a later stage's.
 */
export const INTEGRITY_RESERVE_AUDIT = Object.freeze({
  get_roster: {
    file: "src/mcp/tools/roster.ts",
    tool: "espn_get_roster",
    base: 0,
    schedule: true,
    full: 0,
    reads: "pro schedule; + mMatchup for all: true (the opponent's place)",
  },
  select_players: {
    file: "src/mcp/tools/select.ts",
    tool: "selectPlayers (espn_project_players, espn_get_injuries, espn_get_player_stats, espn_get_player_usage, espn_get_news)",
    base: 1,
    schedule: true,
    full: 0,
    reads: "pro schedule; the stats read of espn_get_player_stats (the most any caller makes)",
  },
  analyze_lineup: {
    file: "src/mcp/tools/analytics.ts",
    tool: "espn_analyze_lineup",
    base: 2,
    schedule: true,
    full: 0,
    reads: "mMatchup; pro schedule; standings (the playoff objective)",
  },
  analyze_waivers: {
    file: "src/mcp/tools/analytics.ts",
    tool: "espn_analyze_waivers",
    base: 1,
    schedule: true,
    full: 1,
    reads:
      "standings; pro schedule; + one pool page per position asked (candidatePool), the first required; full: + mMatchup (playoffAliveOf, P(alive))",
  },
  analyze_trade: {
    file: "src/mcp/tools/market-p1.ts",
    tool: "espn_analyze_trade",
    base: 3,
    schedule: true,
    full: 0,
    reads: "pro schedule; mMatchup; standings; pool page",
  },
  analyze_injury_cascade: {
    file: "src/mcp/tools/market-p1.ts",
    tool: "espn_analyze_injury_cascade",
    base: 1,
    schedule: false,
    full: 0,
    reads: "standings",
  },
  analyze_evidence: {
    file: "src/mcp/tools/market-p1.ts",
    tool: "espn_analyze_evidence",
    base: 1,
    schedule: false,
    full: 0,
    reads: "the player's outlook (kona_player_info)",
  },
  analyze_league_activity: {
    file: "src/mcp/tools/market-p1.ts",
    tool: "espn_analyze_league_activity",
    base: 0,
    schedule: true,
    full: 0,
    reads: "pro schedule; + a pool page with include_rival_needs",
  },
  analyze_matchup_season: {
    file: "src/mcp/tools/analytics-p1.ts",
    tool: "espn_analyze_matchup (mode season)",
    base: 0,
    schedule: true,
    full: 0,
    reads: "pro schedule",
  },
  analyze_matchup: {
    file: "src/mcp/tools/analytics-p1.ts",
    tool: "espn_analyze_matchup (modes pre and live)",
    base: 2,
    schedule: true,
    full: 0,
    reads: "pre: mMatchup, live totals; live: + the box score; pro schedule",
  },
  analyze_replacement: {
    file: "src/mcp/tools/analytics-p1.ts",
    tool: "espn_analyze_replacement",
    base: 1,
    schedule: true,
    full: 0,
    reads: "pool page; pro schedule",
  },
  analyze_schedule: {
    file: "src/mcp/tools/analytics-p1.ts",
    tool: "espn_analyze_schedule",
    base: 3,
    schedule: true,
    full: 0,
    reads: "pro schedule; pool page; mMatchup; standings",
  },
  analyze_roster: {
    file: "src/mcp/tools/analytics-p1.ts",
    tool: "espn_analyze_roster",
    base: 3,
    schedule: true,
    full: 0,
    reads: "pro schedule; pool page; standings; mMatchup",
  },
  get_player_outlook: {
    file: "src/mcp/tools/espn-p1.ts",
    tool: "espn_get_player_outlook",
    base: 1,
    schedule: false,
    full: 0,
    reads: "the outlooks (kona_player_info)",
  },
} as const);

export type IntegritySiteId = keyof typeof INTEGRITY_RESERVE_AUDIT;

/**
 * A call site's declaration: its audited reserve plus `extra` argument-dependent reads (a number, or
 * a function evaluated only with the reserve, i.e. only under `warn`).
 */
export function integritySite(
  ctx: ToolContext,
  id: IntegritySiteId,
  extra: number | (() => number) = 0,
): IntegritySite {
  const a = INTEGRITY_RESERVE_AUDIT[id];
  return {
    reserve: () =>
      a.base +
      (typeof extra === "number" ? extra : extra()) +
      (ctx.options.toolset === "full" ? a.full : 0) +
      (a.schedule ? scheduleReserve(ctx, ctx.services.league.season) : 0),
  };
}
