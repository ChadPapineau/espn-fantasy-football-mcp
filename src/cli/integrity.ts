// integrity.ts — roadmap C7 Stage A (docs/evals/c7-integrity.md §2 "CLI (stage A)", §3 S4/S5, §7:
// the CLI sends no request by default): `eff integrity [--week N] [--json]` checks the store's
// newest roster-snapshot set (every team stored by one `eff snapshot roster` run, the same
// `taken_at`) with domain/league/integrity.ts and the soft S4/S5 comparison against the official
// injury report (domain/analytics/integrity-status.ts) from the stored datasets and crosswalk. Zero
// ESPN requests: the store only. Output: codes, counts and ESPN player and team ids — never a team,
// member or player name, never a league id. Exit 1 on an actionable hard finding (H3 is held at log while
// [U]) or when the store holds no snapshot to check; 0 otherwise. The same set check feeds the
// snapshot job's `espn.integrity.summary` log line and `eff doctor`'s row 26.
import type { LenientConfig } from "../config/schema.js";
import {
  eligibleStatusPair,
  latestPractice,
  nflTeamDisagrees,
  officialReport,
  statusDisagreement,
  statusFindings,
  teamFindings,
  type RateSummary,
  type StatusPair,
  type StatusSummary,
} from "../domain/analytics/integrity-status.js";
import type { DatasetReaders } from "../domain/analytics/types.js";
import { SNAPSHOT_TEAM_PROBE_MAX } from "../domain/crosswalk/rostered.js";
import type { CrosswalkRepository } from "../domain/crosswalk/types.js";
import {
  INTEGRITY_CODES,
  INTEGRITY_HELD_AT_LOG,
  actionableOf,
  checkRosterSnapshot,
  integrityCounts,
  mergeIntegrityReports,
  type IntegrityFinding,
  type IntegrityReport,
  type NormalizeDrops,
  type OtherTeamSets,
} from "../domain/league/integrity.js";
import type {
  Roster,
  RosterSlots,
  RosterSnapshot,
  RosterSnapshotRepository,
} from "../domain/league/types.js";
import type { StoreFactory } from "../store/types.js";
import { freshnessClass } from "../config/freshness.js";
import { EXIT, UsageError } from "./exit.js";
import { writeLine, type CliIo } from "./io.js";
import type { Logger } from "./log.js";
import { errorText, openExistingStore } from "./store-access.js";

/** One run of `eff snapshot roster`: every team's roster stored at one instant. */
export interface SnapshotSet {
  readonly week: number;
  readonly taken_at: string;
  readonly rosters: readonly Roster[];
}

/**
 * The newest snapshot set in the store (`week`: the newest of that week among each team's two
 * newest — the repository keeps no deeper index): the snapshots taken at the newest instant. Null
 * when none is stored.
 */
export function newestSnapshotSet(
  repo: Pick<RosterSnapshotRepository, "latestTwo">,
  week?: number,
): SnapshotSet | null {
  const all: RosterSnapshot[] = [];
  for (let t = 1; t <= SNAPSHOT_TEAM_PROBE_MAX; t++)
    for (const s of repo.latestTwo(t)) if (week === undefined || s.week === week) all.push(s);
  if (all.length === 0) return null;
  const at = (s: RosterSnapshot): number => {
    const t = Date.parse(s.taken_at);
    return Number.isFinite(t) ? t : -Infinity;
  };
  const newest = Math.max(...all.map(at));
  const set = all.filter((s) => at(s) === newest);
  // one per team (a team's two newest never share an instant; kept defensive)
  const byTeam = new Map<number, RosterSnapshot>();
  for (const s of set) if (!byTeam.has(s.team_id)) byTeam.set(s.team_id, s);
  const first = set[0];
  if (first === undefined) return null;
  return {
    week: first.week,
    taken_at: first.taken_at,
    rosters: [...byTeam.values()].sort((a, b) => a.team_id - b.team_id).map((s) => s.roster),
  };
}

/**
 * The team ids of the snapshot run before `set` (the newest earlier instant among each team's two
 * newest), when it is of the same season: its week is `set.week` or the one before. A missing team
 * in the newest set then shows as H4 (team_set) without a request. Null when there is no such run.
 */
export function previousSnapshotTeams(
  repo: Pick<RosterSnapshotRepository, "latestTwo">,
  set: SnapshotSet,
): number[] | null {
  const at = (iso: string): number => {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : -Infinity;
  };
  const now = at(set.taken_at);
  const earlier: RosterSnapshot[] = [];
  for (let t = 1; t <= SNAPSHOT_TEAM_PROBE_MAX; t++)
    for (const s of repo.latestTwo(t))
      if (at(s.taken_at) < now && (s.week === set.week || s.week === set.week - 1)) earlier.push(s);
  if (earlier.length === 0) return null;
  const newest = Math.max(...earlier.map((s) => at(s.taken_at)));
  return [...new Set(earlier.filter((s) => at(s.taken_at) === newest).map((s) => s.team_id))].sort(
    (a, b) => a - b,
  );
}

/** The official comparison's inputs (zero requests: the store's datasets and crosswalk). */
export interface OfficialSources {
  readonly datasets: Pick<DatasetReaders, "injuries" | "proSchedule">;
  readonly crosswalk: Pick<CrosswalkRepository, "get">;
  readonly season: number;
}

/** S4 and S5 of a set: their findings and k/n summaries; null when nothing could be compared. */
export interface OfficialComparison {
  readonly report: IntegrityReport;
  readonly status: StatusSummary | null;
  readonly team: RateSummary | null;
}

/** S4/S5 over a snapshot set (C7 §3: eligible pairs only). Never throws (a bad read: unchecked). */
export function compareOfficial(set: SnapshotSet, src: OfficialSources): OfficialComparison {
  const none: OfficialComparison = {
    report: officialReport(null, null),
    status: null,
    team: null,
  };
  try {
    const atMs = Date.parse(set.taken_at);
    const entries = set.rosters.flatMap((r) => r.entries).filter((e) => e.player.ref.id > 0);
    const pairOf = new Map<number, { gsis: string; method: StatusPair["method"] }>();
    for (const e of entries) {
      const p = src.crosswalk.get(e.player.ref.id);
      if (p !== null && p.confidence === 1)
        pairOf.set(e.player.ref.id, { gsis: p.gsis_id, method: p.method });
    }
    const gsis = [...new Set([...pairOf.values()].map((x) => x.gsis))];
    if (gsis.length === 0) return none;
    const reports = src.datasets.injuries.reports(src.season, set.week, gsis);
    if (reports.stamp === null) return none;
    const reportOf = new Map(reports.rows.map((r) => [r.gsis_id, r]));
    const games = src.datasets.proSchedule.games(src.season, [set.week]).rows;
    const kickoffOf = (proTeam: number): number | null => {
      const g = games.find((x) => x.home_pro_team_id === proTeam || x.away_pro_team_id === proTeam);
      if (g === undefined || g.kickoff === null || g.start_time_tbd) return null;
      const k = Date.parse(g.kickoff);
      return Number.isFinite(k) ? k : null;
    };
    const s4: StatusPair[] = [];
    const s5: { player_id: number; disagrees: boolean }[] = [];
    const seen = new Set<number>();
    for (const e of entries) {
      const id = e.player.ref.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const pair = pairOf.get(id);
      const rep = pair === undefined ? undefined : reportOf.get(pair.gsis);
      if (pair === undefined || rep === undefined) continue;
      if (
        !eligibleStatusPair({
          confidence: 1,
          report_week: rep.week,
          week: set.week,
          report_as_of_ms: Date.parse(rep.as_of),
          at_ms: atMs,
          kickoff_ms: kickoffOf(e.player.pro_team_id),
        })
      )
        continue;
      const agreement = statusDisagreement({
        espn: e.player.injury_status,
        official: rep.report_status,
        practice_latest: latestPractice(rep.practice),
      });
      if (agreement !== null) s4.push({ player_id: id, method: pair.method, agreement });
      const team = nflTeamDisagrees(e.player.pro_team, rep.nfl_team);
      if (team !== null) s5.push({ player_id: id, disagrees: team });
    }
    const st = statusFindings(s4);
    const tm = teamFindings(s5);
    return {
      report: officialReport(st.finding, tm.finding),
      status: st.summary,
      team: tm.summary,
    };
  } catch {
    return none;
  }
}

/** A set check's full result. */
export interface SetIntegrity {
  readonly week: number;
  readonly taken_at: string;
  readonly teams: number;
  readonly players: number;
  readonly report: IntegrityReport;
  readonly status: StatusSummary | null;
  readonly team: RateSummary | null;
}

/**
 * The checks of one snapshot set. The set is of the period current when it was taken (the job reads
 * `current_scoring_period`), so H3 applies. `settingsFetchedAt`: the stored settings' instant (H5/H6
 * are soft when the settings are older than the set by more than their TTL).
 */
export function checkSnapshotSet(
  set: SnapshotSet,
  o: {
    readonly slots: RosterSlots | null;
    readonly settingsFetchedAt: string | null;
    readonly leagueSize?: number | null;
    readonly otherTeamSets?: OtherTeamSets;
    readonly normalize?: NormalizeDrops | null;
    readonly official?: OfficialSources | null;
  },
): SetIntegrity {
  const ttl = (freshnessClass("espn_settings").ttlSeconds ?? 0) * 1000;
  const s = o.settingsFetchedAt === null ? Number.NaN : Date.parse(o.settingsFetchedAt);
  const b = Date.parse(set.taken_at);
  const base = checkRosterSnapshot({
    rosters: set.rosters,
    week: set.week,
    current_week: set.week,
    league_size: o.leagueSize ?? null,
    slots: o.slots,
    settings_older_than_body: Number.isFinite(s) && Number.isFinite(b) && b - s > ttl,
    other_team_sets: o.otherTeamSets ?? {},
    normalize: o.normalize ?? null,
  });
  const off =
    o.official === null || o.official === undefined ? null : compareOfficial(set, o.official);
  return {
    week: set.week,
    taken_at: set.taken_at,
    teams: set.rosters.length,
    players: set.rosters.reduce((n, r) => n + r.entries.length, 0),
    report: off === null ? base : mergeIntegrityReports(base, off.report),
    status: off?.status ?? null,
    team: off?.team ?? null,
  };
}

/** The exit code of a set check: 1 on an actionable hard or cross finding, else 0. */
export function integrityExit(r: SetIntegrity): number {
  return actionableOf(r.report).length > 0 ? EXIT.error : EXIT.ok;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

function rateText(r: RateSummary): string {
  return r.wilson === null
    ? `${String(r.k)}/${String(r.n)}`
    : `${String(r.k)}/${String(r.n)} (95% CI ${pct(r.wilson[0])}-${pct(r.wilson[1])})`;
}

function examplesText(f: IntegrityFinding): string {
  if (f.examples.length === 0) return "";
  const more = f.count - f.examples.length;
  return ` (${f.example_kind === "team" ? "team" : "player"} ids ${f.examples.map(String).join(", ")}${more > 0 ? ` +${String(more)} more` : ""})`;
}

/** The terminal rendering: one line per code, codes, counts and ids only. */
export function renderIntegrity(r: SetIntegrity): string[] {
  const out = [
    `eff integrity: week ${String(r.week)} snapshot taken ${r.taken_at}: ${String(r.teams)} team(s), ${String(r.players)} roster entries`,
  ];
  const by = new Map(r.report.findings.map((f) => [f.code, f]));
  const unchecked = new Set(r.report.unchecked);
  for (const code of INTEGRITY_CODES) {
    const f = by.get(code);
    let kind: string;
    if (f !== undefined) kind = INTEGRITY_HELD_AT_LOG.has(code) ? "held" : f.severity;
    else kind = INTEGRITY_HELD_AT_LOG.has(code) ? "held" : "";
    let value: string;
    if (code === "status_disagrees_official" && r.status !== null) {
      const methods = Object.entries(r.status.by_method)
        .map(([m, x]) => `${m} ${String(x.k)}/${String(x.n)}`)
        .join(", ");
      value = `${rateText(r.status)}${methods === "" ? "" : `; by crosswalk method: ${methods}`}; no flag until p0 is calibrated`;
    } else if (code === "nfl_team_disagrees_official" && r.team !== null) value = rateText(r.team);
    else if (f !== undefined) value = `${String(f.count)}${examplesText(f)}`;
    else value = unchecked.has(code) ? "not checked" : "0";
    out.push(`  ${kind.padEnd(5)} ${code.padEnd(28)} ${value}`);
  }
  const act = actionableOf(r.report);
  out.push(
    act.length > 0
      ? `exit 1: ${String(act.length)} hard finding(s) in the newest snapshot (held: ${[...INTEGRITY_HELD_AT_LOG].join(", ")}, counted only)`
      : `exit 0: no hard finding (held: ${[...INTEGRITY_HELD_AT_LOG].join(", ")}, counted only)`,
  );
  return out;
}

/** The `--json` shape (stable): codes, counts, ids. */
export function integrityJson(r: SetIntegrity): Record<string, unknown> {
  return {
    week: r.week,
    taken_at: r.taken_at,
    teams: r.teams,
    roster_entries: r.players,
    findings: r.report.findings,
    counts: integrityCounts(r.report),
    checked: r.report.checked,
    unchecked: r.report.unchecked,
    held_at_log: [...INTEGRITY_HELD_AT_LOG],
    official: { status: r.status, team: r.team, flag: null },
    exit_code: integrityExit(r),
  };
}

/** Parses `--week`: an integer 1..25, else a usage error. */
export function parseIntegrityWeek(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (!/^\d{1,2}$/.test(v)) throw new UsageError("integrity: --week takes a week number (1-25)");
  const n = Number(v);
  if (n < 1 || n > 25) throw new UsageError("integrity: --week takes a week number (1-25)");
  return n;
}

/** `eff integrity [--week N] [--json]`: the store's newest snapshot set, zero requests. */
export async function integrity(
  io: CliIo,
  config: LenientConfig,
  log: Logger,
  opts: {
    readonly week: number | undefined;
    readonly json: boolean;
    readonly factory?: StoreFactory;
  },
): Promise<number> {
  const ex = openExistingStore(config, io.clock, log, opts.factory);
  if (ex.kind !== "open") {
    await writeLine(
      io.stderr,
      ex.kind === "missing"
        ? "eff integrity: no store yet: run `eff refresh all` and `eff snapshot roster` first"
        : `eff integrity: the store could not be opened (${ex.kind === "error" ? ex.message : ex.kind})`,
    );
    return EXIT.error;
  }
  const store = ex.store;
  try {
    const set = newestSnapshotSet(store.repos.rosterSnapshots, opts.week);
    if (set === null) {
      await writeLine(
        io.stderr,
        opts.week === undefined
          ? "eff integrity: the store holds no roster snapshot: run `eff snapshot roster` first"
          : `eff integrity: no roster snapshot of week ${String(opts.week)} among each team's two newest`,
      );
      return EXIT.error;
    }
    const settings =
      config.leagueId === null
        ? null
        : store.repos.leagueSettings.latest(config.leagueId, config.season);
    // no league size: the stored settings do not hold it; the previous run's team set stands in
    const r = checkSnapshotSet(set, {
      slots: settings?.slots ?? null,
      settingsFetchedAt: settings?.fetched_at ?? null,
      otherTeamSets: {
        previous_snapshot: previousSnapshotTeams(store.repos.rosterSnapshots, set),
      },
      official: {
        datasets: store.datasets,
        crosswalk: store.repos.crosswalk,
        season: config.season,
      },
    });
    log.info("espn.integrity.cli", {
      week: r.week,
      counts: integrityCounts(r.report),
      unchecked: r.report.unchecked,
    });
    if (opts.json) await writeLine(io.stdout, JSON.stringify(integrityJson(r), null, 2));
    else for (const l of renderIntegrity(r)) await writeLine(io.stdout, l);
    return integrityExit(r);
  } catch (e) {
    await writeLine(io.stderr, `eff integrity: ${errorText(e)}`);
    return EXIT.error;
  } finally {
    store.close();
  }
}
