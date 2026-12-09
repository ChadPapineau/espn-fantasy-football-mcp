// opponent-lineup-rate.ts — roadmap C35 Stage 1b (design §7, "offline evidence"): how often a
// manager plays his best lineup, measured offline on the committed held-out seasons of the public
// probe league `league-b` (fixtures/espn/recorded/history, read through the replay's own door,
// tests/domain/analytics/calibration/helpers/history.ts). Every complete team-week whose starters sum
// to its total counts once (every team is somebody's opponent). Per team-week: his lineup as played
// against his best legal lineup by ESPN's weekly projection (the solve E3 `pre` assumes, through
// src/domain/analytics/opponent-lineup.ts, the same reading C35 serves later) — whether the two are
// the same players, the projected gap (mu_best − mu_set, the replay rows' `auto.mu_o − played.mu_o`
// under the position_cv basis, whose mean is ESPN's projection) and the realised gap (his best
// lineup's actual points against his played lineup's), and the set lineup's seat issues. The q a
// later P(expected) mixture needs (design §4, Stage 3) is the rate here. A dev tool outside MCP: no
// tool output, no network, no ESPN request, ids only.
//
// Usage: scripts/dev/with-node.sh npx tsx scripts/research/opponent-lineup-rate.ts [--json]
// Exit 0 printed, 2 usage. New here.
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { LineupPlayer } from "../../src/domain/analytics/lineup.js";
import type { MatchupPlayer } from "../../src/domain/analytics/matchup.js";
import { readOpponentLineup } from "../../src/domain/analytics/opponent-lineup.js";
import type { OpponentSeatIssueKind } from "../../src/domain/analytics/types.js";
import type { BareText, ProSchedule, RosterSlots } from "../../src/domain/league/types.js";
import type { Dist } from "../../src/domain/scoring/types.js";
import {
  heldOutSeasons,
  historySeason,
  type HistorySeason,
} from "../../tests/domain/analytics/calibration/helpers/history.js";

/** One rostered player-week as the measurement reads it. */
export interface RateEntry {
  readonly player_id: number;
  readonly position: string;
  readonly eligible_slot_ids: readonly number[];
  readonly pro_team_id: number;
  /** The slot he was played in. */
  readonly slot_id: number;
  /** ESPN's weekly projection; null reads as 0. */
  readonly projected: number | null;
  /** ESPN's actual; null (did not play) reads as 0. */
  readonly actual: number | null;
}

/** One team-week to measure. */
export interface RateTeamWeek {
  readonly season: number;
  readonly week: number;
  readonly team_id: number;
  readonly roster: RosterSlots;
  readonly entries: readonly RateEntry[];
  /** NFL team ids with a game this week, or null when the week's pro games are unknown. */
  readonly teams_playing: ReadonlySet<number> | null;
}

/** One team-week's measurement. */
export interface RateRow {
  readonly season: number;
  readonly week: number;
  readonly team_id: number;
  readonly set_is_best: boolean;
  /** The set lineup's projection equals the best's to 0.005 (an equal-value alternate). */
  readonly ties_best: boolean;
  readonly mu_set: number;
  readonly mu_best: number;
  readonly mu_gap: number;
  readonly real_set: number;
  readonly real_best: number;
  readonly real_gap: number;
  readonly issues: Readonly<Partial<Record<OpponentSeatIssueKind, number>>>;
}

/** The summary the script prints. */
export interface RateSummary {
  readonly team_weeks: number;
  readonly set_is_best: {
    readonly count: number;
    readonly rate: number;
    readonly wilson95: readonly [number, number];
  };
  readonly ties_best: { readonly count: number; readonly rate: number };
  readonly mu_gap: {
    readonly mean: number;
    readonly median: number;
    readonly p90: number;
    readonly share_over_1: number;
    readonly share_over_5: number;
  };
  readonly real_gap: {
    readonly mean: number;
    readonly median: number;
    /** Share of team-weeks his best lineup out-scored the played one. */
    readonly share_positive: number;
    /** …and fell short of it. */
    readonly share_negative: number;
  };
  readonly issues: Readonly<Partial<Record<OpponentSeatIssueKind, number>>>;
  readonly by_season: readonly {
    readonly season: number;
    readonly team_weeks: number;
    readonly set_is_best_rate: number;
  }[];
}

const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const pointDist = (x: number): Dist => ({
  mean: x,
  p10: x,
  p25: x,
  p50: x,
  p75: x,
  p90: x,
  p_zero: x === 0 ? 1 : 0,
  basis: "position_cv",
});

/** Measures one team-week (pure). */
export function measureTeamWeek(tw: RateTeamWeek): RateRow {
  const players: MatchupPlayer[] = tw.entries.map((e) => {
    const lp: LineupPlayer = {
      player_id: e.player_id,
      gsis_id: null,
      name: `Player ${String(e.player_id)}` as BareText,
      position: e.position,
      eligible_slot_ids: e.eligible_slot_ids,
      injury_status: null,
      pro_team_id: e.pro_team_id,
      slot_id: e.slot_id,
      locked: false,
      lock_at: null,
      points: pointDist(e.projected !== null && Number.isFinite(e.projected) ? e.projected : 0),
      p_active: null,
      espn_projection: e.projected,
      percent_started: null,
      role_games: 0,
    };
    const bye = tw.teams_playing !== null && !tw.teams_playing.has(e.pro_team_id);
    return { player: lp, game_state: bye ? "bye" : "pre", points_so_far: null, kickoff_ms: null };
  });
  const read = readOpponentLineup({
    roster: tw.roster,
    opponent: players,
    held: () => false,
    schedule_known: tw.teams_playing !== null,
  });
  const actual = new Map(tw.entries.map((e) => [e.player_id, e.actual ?? 0] as const));
  const mu = (ps: readonly MatchupPlayer[]): number =>
    ps.reduce((s, p) => s + p.player.points.mean, 0);
  const real = (ps: readonly MatchupPlayer[]): number =>
    ps.reduce((s, p) => s + (actual.get(p.player.player_id) ?? 0), 0);
  const issues: Partial<Record<OpponentSeatIssueKind, number>> = {};
  for (const i of read.issues) issues[i.kind] = (issues[i.kind] ?? 0) + 1;
  const muSet = mu(read.set);
  const muBest = mu(read.best);
  const realSet = real(read.set);
  const realBest = real(read.best);
  return {
    season: tw.season,
    week: tw.week,
    team_id: tw.team_id,
    set_is_best: read.set_is_best,
    ties_best: Math.abs(muBest - muSet) <= 0.005,
    mu_set: r4(muSet),
    mu_best: r4(muBest),
    mu_gap: r4(muBest - muSet),
    real_set: r4(realSet),
    real_best: r4(realBest),
    real_gap: r4(realBest - realSet),
    issues,
  };
}

/** The Wilson 95% interval of k successes in n (n ≥ 1). */
export function wilson95(k: number, n: number): [number, number] {
  if (n <= 0) return [0, 1];
  const z = 1.959963984540054;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [r4(Math.max(0, c - h)), r4(Math.min(1, c + h))];
}

/** The q-th quantile (nearest rank) of a non-empty list; 0 when empty. */
function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] ?? 0;
}

const share = (rows: readonly RateRow[], f: (r: RateRow) => boolean): number =>
  rows.length === 0 ? 0 : r4(rows.filter(f).length / rows.length);
const mean = (xs: readonly number[]): number =>
  xs.length === 0 ? 0 : r4(xs.reduce((s, x) => s + x, 0) / xs.length);

/** Summarises measured rows (pure). */
export function summarise(rows: readonly RateRow[]): RateSummary {
  const best = rows.filter((r) => r.set_is_best).length;
  const ties = rows.filter((r) => r.ties_best).length;
  const issues: Partial<Record<OpponentSeatIssueKind, number>> = {};
  for (const r of rows)
    for (const [k, v] of Object.entries(r.issues) as [OpponentSeatIssueKind, number][])
      issues[k] = (issues[k] ?? 0) + v;
  const seasons = [...new Set(rows.map((r) => r.season))].sort((a, b) => a - b);
  const mg = rows.map((r) => r.mu_gap);
  const rg = rows.map((r) => r.real_gap);
  return {
    team_weeks: rows.length,
    set_is_best: {
      count: best,
      rate: share(rows, (r) => r.set_is_best),
      wilson95: wilson95(best, rows.length),
    },
    ties_best: { count: ties, rate: share(rows, (r) => r.ties_best) },
    mu_gap: {
      mean: mean(mg),
      median: r4(quantile(mg, 0.5)),
      p90: r4(quantile(mg, 0.9)),
      share_over_1: share(rows, (r) => r.mu_gap > 1),
      share_over_5: share(rows, (r) => r.mu_gap > 5),
    },
    real_gap: {
      mean: mean(rg),
      median: r4(quantile(rg, 0.5)),
      share_positive: share(rows, (r) => r.real_gap > 0.005),
      share_negative: share(rows, (r) => r.real_gap < -0.005),
    },
    issues,
    by_season: seasons.map((s) => {
      const rs = rows.filter((r) => r.season === s);
      return {
        season: s,
        team_weeks: rs.length,
        set_is_best_rate: share(rs, (r) => r.set_is_best),
      };
    }),
  };
}

/** The NFL teams with a game in `week`, or null when the schedule lists none that week. */
export function teamsPlaying(
  schedule: Pick<ProSchedule, "games">,
  week: number,
): Set<number> | null {
  const games = schedule.games.filter((g) => g.week === week);
  if (games.length === 0) return null;
  return new Set(games.flatMap((g) => [g.home_pro_team_id, g.away_pro_team_id]));
}

/** Every measurable team-week of one held-out season (complete, starters summing to the total). */
export function seasonTeamWeeks(s: HistorySeason): RateTeamWeek[] {
  return s.weeks.flatMap((wk) => {
    const playing = teamsPlaying(s.schedule, wk.week);
    return wk.teams
      .filter((t) => t.complete && t.starters_sum_total)
      .map((t) => ({
        season: s.season,
        week: wk.week,
        team_id: t.team_id,
        roster: s.roster,
        entries: t.entries,
        teams_playing: playing,
      }));
  });
}

/** The measurement over every committed held-out season. */
export function measureHistory(): { rows: RateRow[]; summary: RateSummary } {
  const rows = heldOutSeasons().flatMap((season) =>
    seasonTeamWeeks(historySeason(season)).map(measureTeamWeek),
  );
  return { rows, summary: summarise(rows) };
}

/** The plain-text report. */
export function formatSummary(s: RateSummary): string {
  const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
  const lines = [
    `held-out team-weeks: ${String(s.team_weeks)}`,
    `played his best lineup (same players): ${String(s.set_is_best.count)} (${pct(s.set_is_best.rate)}; Wilson 95% ${pct(s.set_is_best.wilson95[0])}-${pct(s.set_is_best.wilson95[1])})`,
    `played a lineup projected equal to his best: ${String(s.ties_best.count)} (${pct(s.ties_best.rate)})`,
    `projected points left (best - played): mean ${String(s.mu_gap.mean)}, median ${String(s.mu_gap.median)}, p90 ${String(s.mu_gap.p90)}; over 1 point ${pct(s.mu_gap.share_over_1)}, over 5 ${pct(s.mu_gap.share_over_5)}`,
    `realised points left (best - played): mean ${String(s.real_gap.mean)}, median ${String(s.real_gap.median)}; best scored more ${pct(s.real_gap.share_positive)}, less ${pct(s.real_gap.share_negative)}`,
    `seat issues: ${
      Object.entries(s.issues)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(", ") || "none"
    }`,
    ...s.by_season.map(
      (b) =>
        `season ${String(b.season)}: ${String(b.team_weeks)} team-weeks, best ${pct(b.set_is_best_rate)}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/** The CLI: 0 printed, 2 usage (on `err`, so `--json` output stays machine-readable). */
export function main(
  argv: readonly string[],
  out: (s: string) => void = (s) => process.stdout.write(s),
  err: (s: string) => void = (s) => process.stderr.write(s),
): number {
  const json = argv.includes("--json");
  if (argv.some((a) => a !== "--json")) {
    err("usage: opponent-lineup-rate.ts [--json]\n");
    return 2;
  }
  const { summary } = measureHistory();
  out(json ? `${JSON.stringify(summary, null, 2)}\n` : formatSummary(summary));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = main(process.argv.slice(2));
