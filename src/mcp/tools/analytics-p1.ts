// analytics-p1.ts — the season and roster engines as P1 tools (plan 07 §3.E, registered under
// EFF_TOOLSET=full; plan 10 B7, B9): E3 espn_analyze_matchup (`pre`/`live` H2H P(win) — live
// conditioning from the PRO SCHEDULE's game state, never the box score's period-level one, the box
// score read first; without either live fact nothing is conditioned and the result is `partial`,
// plan 01 §5.6–§5.7; no locked seat is ever actionable — and `season`, the seeding simulator under
// the configured reading or `both` when passed explicitly, fitted from E1 team weeks when the
// rosters are readable, else the cold start — ADV OBJ-13), E4 espn_analyze_replacement (replacement
// level by allocation under this format), E8 espn_analyze_schedule (the week-by-week stress test
// weighted by E3's P(alive)) and E9 espn_analyze_roster (bench construction and the IR section —
// first when the roster is invalid). League-wide players are valued at E1 v1's own point estimate
// (ESPN's weekly means, weight_espn = 1.0 — ADV OBJ-02) without sampling; E1 sampling runs only for
// the players a result is about, so a call stays inside the 8 s CPU deadline. Results are capped at
// 10 000 chars (C8), `meta.estimate`.
import { z } from "zod/v4";
import { SCORING_PERIOD_MAX } from "../../config/weeks.js";
import {
  analyzeMatchupWin,
  analyzeReplacement,
  analyzeRoster,
  analyzeSchedule,
  matchupPlayerOf,
  streamCandidates,
  teamWeekOf,
  type AuditPlayer,
  type HandcuffCase,
  type MatchupPlayer,
  type ReplacementPlayer,
  type TeamWeekProjection,
} from "../../domain/analytics/seasonRoster.js";
import { turnIfSpent } from "../../domain/analytics/cooperative.js";
import { CASCADE } from "../../domain/analytics/phase2.js";
import { lineupPlayerOf, type LineupPlayer } from "../../domain/analytics/lineup.js";
import type { ProjectedPlayer } from "../../domain/analytics/projection.js";
import {
  seedingStatus,
  type MatchupWinData,
  type ProjectionWeek,
  type SeasonSimData,
} from "../../domain/analytics/types.js";
import { seededRng } from "../../domain/clock.js";
import { teamOfProTeamId } from "../../domain/crosswalk/teams.js";
import { remainingWeeks, tradeDeadlineWeeks } from "../../domain/league/rules.js";
import { gamesOfWeek, lockPlan, opponentOf, teamGame } from "../../domain/league/schedule.js";
import type {
  LeagueRules,
  LiveMatchup,
  Matchup,
  PlatformPlayer,
  ProSchedule,
  Roster,
  Standings,
  Week,
} from "../../domain/league/types.js";
import {
  BOUNDS,
  N_SIMS_MAX,
  analyticsFreshnessShape,
  detailShape,
  matchupModeSchema,
  pfDeltaSchema,
  positionsSchema,
  seasonHorizonSchema,
  seedSchema,
  seedingModeArgSchema,
  teamIdSchema,
  weekSchema,
  winProbMethodSchema,
} from "../bounds.js";
import { toDataInputs, type InputStamp } from "../envelope.js";
import { EffError } from "../errors.js";
import { defineTool, type ToolContext, type ToolOutput } from "../define.js";
import {
  carryOutcome,
  cpuDeadlineOf,
  opponentIn,
  periodOf,
  project,
  seedOf,
  type Subject,
} from "./analytics.js";
import {
  bankedPoints,
  crosswalkOf,
  leagueRef,
  readOpts,
  rosReadingFrom,
  rosReadingOf,
  optionalScheduleOf,
  scheduleWarning,
  take,
  teamOf,
  turn,
  weekGames,
  withinBudget,
  isOptionalReadFailure,
  unavailableUnlessRefused,
  sessionRefusalOf,
  fallbackWarning,
  type RosReading,
} from "./common.js";
import {
  basicsOf,
  projectMany,
  required,
  bracketState,
  runSeason,
  valueWeeks,
  type LeagueBasics,
} from "./p1-common.js";
import {
  DEFENSE_POSITIONS,
  afpaOf,
  defenseAllowedOf,
  defenseWindow,
  matchupMultiplier,
  type DefensePosition,
} from "./datasets-p1.js";
import { integritySite } from "../integrity.js";
import { rostersOf } from "./roster.js";
import {
  code,
  count,
  dist,
  inputs as inputsSchema,
  isoNull,
  playerId,
  playerName,
  position,
  prob,
  probNull,
  rec,
  serverText,
  slotName,
  week,
} from "./schemas.js";

// --- shared schema pieces ---------------------------------------------------------------------------

const assumptionSchema = z.strictObject({ text: serverText, revisit_trigger: serverText });
const seedingSchema = z.strictObject({
  mode_used: z.enum(["espn_rule", "points_only", "both"]),
  confirmed: z.boolean(),
});
const weekP = z.strictObject({ week, p: prob });
const marginalSchema = z.strictObject({ d_p_playoffs: z.number(), d_p_bye: z.number() });

/** The empty pro schedule a degraded call runs on (lock times unknown, said so). */
function emptySchedule(season: number): ProSchedule {
  return { season, games: [], teams: [] };
}

/**
 * The pro schedule, or the empty one with a warning when this call cannot read it — an optional
 * read (changelog §R12, R12-4 and R12-5): a dataset past its hard limit is absorbed as an outage,
 * and the line says "not read" on a session refusal; a bug is INTERNAL.
 */
async function scheduleOrEmpty(
  ctx: ToolContext,
  season: number,
  inputs: InputStamp[],
  warnings: string[],
  allowStale: boolean,
): Promise<ProSchedule> {
  return (await scheduleReadOrEmpty(ctx, season, inputs, warnings, allowStale)).schedule;
}

/**
 * scheduleOrEmpty, and whether the session refused the read — E3 live keeps a refused schedule's
 * game states unread (nothing conditioned) without calling them unavailable (the round-5
 * verifier's F2).
 */
async function scheduleReadOrEmpty(
  ctx: ToolContext,
  season: number,
  inputs: InputStamp[],
  warnings: string[],
  allowStale: boolean,
): Promise<{ readonly schedule: ProSchedule; readonly refused: boolean }> {
  const s = await optionalScheduleOf(ctx, season, inputs, warnings, allowStale);
  if (s.read === null) warnings.push(scheduleWarning(s.failure, "lock times and byes unknown"));
  return {
    schedule: s.read?.schedule ?? emptySchedule(season),
    refused: s.read === null && sessionRefusalOf(s.failure) !== null,
  };
}

/** Subjects (platform player + crosswalk gsis id) of roster entries. */
/**
 * The E1 subjects of `players` (each one's crosswalk read), a player a step, the turn given up
 * between two once the slice has spent its share (turnIfSpent): E3's season mode reads every
 * rostered player (145 on fx-10h), and that map in one synchronous stretch, with the projection's
 * first chunk after it, set matchup's 20.7–24.0 ms run on the CPU on the Linux CI runner (280 store
 * statements in the gap), past plan 03 §1.2's 20 ms batch (the round-4b review's F1). Same subjects,
 * same order.
 */
async function subjectsOf(
  ctx: ToolContext,
  players: readonly PlatformPlayer[],
): Promise<Subject[]> {
  const out: Subject[] = [];
  for (const p of players) {
    out.push({ p, gsis: crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id });
    await turnIfSpent();
  }
  return out;
}

/** LineupPlayers of one roster for week `w` from E1 and the lock plan at the call's instant. */
function lineupOf(
  ctx: ToolContext,
  roster: Roster,
  projected: ReadonlyMap<number, ProjectedPlayer>,
  schedule: ProSchedule,
  b: LeagueBasics,
  w: Week,
  /** Each player's crosswalk gsis id when the caller already read it (E3 season: its subjects). */
  gsisById?: ReadonlyMap<number, string | null>,
): { players: LineupPlayer[]; plan: ReturnType<typeof lockPlan> } {
  const plan = lockPlan(
    roster.entries.map((e) => ({
      player_id: e.player.ref.id,
      pro_team_id: e.player.pro_team_id,
      lineup_locked: e.lineup_locked,
    })),
    schedule,
    w,
    b.slots.lineup_lock_type,
    ctx.nowMs,
  );
  const players = roster.entries.map((e) => {
    const pw = projected.get(e.player.ref.id)?.weeks.find((x) => x.week === w);
    const lock = plan.players.find((x) => x.player_id === e.player.ref.id) ?? null;
    const d = pw?.dist ?? {
      mean: 0,
      p10: 0,
      p25: 0,
      p50: 0,
      p75: 0,
      p90: 0,
      p_zero: 1,
      basis: "position_cv" as const,
    };
    return lineupPlayerOf(
      e,
      {
        dist: d,
        p_active: pw?.p_active ?? null,
        role_games: projected.get(e.player.ref.id)?.projection.role_confidence_games ?? 0,
        ...((): { e1?: ProjectionWeek } => {
          // E1's own row of the week (changelog §R10, R10-29)
          const row = projected.get(e.player.ref.id)?.projection.weeks.find((x) => x.week === w);
          return row === undefined ? {} : { e1: row };
        })(),
      },
      lock,
      gsisById?.has(e.player.ref.id) === true
        ? (gsisById.get(e.player.ref.id) ?? null)
        : crosswalkOf(ctx, e.player.ref.id, e.player.position_id).gsis_id,
    );
  });
  return { players, plan };
}

/**
 * The weeks E3 `season` fits each team's weekly model over: the regular-season weeks from `w` on —
 * the games the simulation plays — and the playoff weeks too when it runs through the playoffs; this
 * week alone when none is left (a playoff week under the regular horizon).
 */
export function seasonFitWeeks(rules: LeagueRules, w: Week, throughPlayoffs: boolean): Week[] {
  const weeks = remainingWeeks(rules.playoffs, w, { playoffs: throughPlayoffs });
  return weeks.length > 0 ? weeks : [w];
}

/**
 * A roster as it stands in week `fw`: ESPN's `lineupLocked` is this scoring period's (`w`) — a later
 * week's lineup is still open, so no seat is held where it sits now.
 */
function rosterAt(r: Roster, fw: Week, w: Week): Roster {
  if (fw === w) return r;
  return { ...r, entries: r.entries.map((e) => ({ ...e, lineup_locked: false })) };
}

/** The reading a `seeding_mode` argument resolves to for one simulator call. */
function readingOf(ctx: ToolContext, arg: "config" | "espn_rule" | "points_only" | "both") {
  return arg === "config" ? ctx.services.seedingMode : arg;
}

// --- E3 espn_analyze_matchup ---------------------------------------------------------------------

const winBase = {
  p_win: prob,
  interval: z.tuple([prob, prob]),
  mu_m: z.number(),
  sigma_m: z.number(),
  mu_o: z.number(),
  sigma_o: z.number(),
  cov: z.number(),
  method: z.enum(["normal", "mc"]),
  basis: z.enum(["position_cv", "player_sim"]),
  live: z
    .strictObject({
      players_final: z.array(playerId).max(60),
      players_live: z
        .array(
          z.strictObject({
            player_id: playerId,
            points_so_far: z.number(),
            fraction_remaining: prob,
          }),
        )
        .max(60),
      players_pending: z.array(playerId).max(60),
      points_so_far: z.strictObject({ me: z.number(), opp: z.number() }),
    })
    .nullable(),
  espn_cross_check: z
    .strictObject({
      win_probability_espn: probNull,
      projected_live_espn: z.strictObject({
        me: z.number().nullable(),
        opp: z.number().nullable(),
      }),
    })
    .nullable(),
  actionable_slots: z.array(z.strictObject({ slot: slotName, lock_at: isoNull })).max(30),
  rec,
  inputs: inputsSchema,
};

export const readingSchema = z.strictObject({
  seeding_mode: z.enum(["espn_rule", "points_only"]),
  p_playoffs: prob,
  p_bye: prob,
  p_champion: probNull,
  seed_distribution: z.array(z.strictObject({ seed: count, p: prob })).max(20),
  p_alive_by_week: z.array(weekP).max(SCORING_PERIOD_MAX),
  tiebreak_chain: z.array(code).max(10),
  cutoff: z.strictObject({
    seed_line: z.number(),
    wins_gap: z.number(),
    pf_gap: z.number(),
    pf_rank_needed: z.number().nullable(),
  }),
  marginal_values: z.strictObject({
    plus_1_win: marginalSchema,
    plus_pf_20: marginalSchema,
    plus_pf_40: marginalSchema,
    plus_pf_80: marginalSchema,
    plus_3_ppw: marginalSchema,
    sigma_x0_7: marginalSchema,
    sigma_x1_4: marginalSchema,
  }),
  pf_per_win: z.number().nullable(),
  clinch: z.strictObject({
    clinched: z.boolean(),
    eliminated: z.boolean(),
    magic_number: z.number().int().nullable(),
  }),
  scenarios_applied: z.array(serverText).max(10),
});

/** E3's tool data: `pre`/`live`, or `season` with the weekly model it ran on (plan 10 B9). */
export type MatchupToolData =
  | MatchupWinData
  | (SeasonSimData & { readonly weekly_model: "e1_fitted" | "cold_start" | "mixed" });

/** E3 data (plan 07 E3; MatchupAnalysisData), discriminated on `mode`. */
export const matchupSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("pre"), ...winBase }),
  z.strictObject({ mode: z.literal("live"), ...winBase }),
  z.strictObject({
    mode: z.literal("season"),
    seeding: seedingSchema,
    readings: z.array(readingSchema).max(2),
    divergence: z.strictObject({ p_playoffs_delta_between_readings: z.number() }).nullable(),
    playoff_pct_espn: probNull,
    division_aware: z.boolean(),
    division_rule: z
      .strictObject({
        divisions: z.number().int().min(2).max(20),
        p_playoffs_record_only: prob,
        p_bye_record_only: prob,
      })
      .nullable(),
    n_sims: count,
    weekly_model: z.enum(["e1_fitted", "cold_start", "mixed"]),
    rec,
    inputs: inputsSchema,
  }),
]);

const scenarioSchema = z.union([
  z.strictObject({
    week: weekSchema,
    matchup_id: z.number().int().min(0).max(10_000),
    winner: z.union([teamIdSchema, z.literal("me")]),
  }),
  z.strictObject({ team_id: teamIdSchema, pf_delta: pfDeltaSchema }),
]);

/** The season sim's own matchups, or a RATE_LIMITED retry when this call's budget is gone. */
async function matchupsOf(
  ctx: ToolContext,
  inputs: InputStamp[],
  args: { readonly allow_stale?: boolean | undefined },
): Promise<readonly Matchup[]> {
  const got = await required(() =>
    ctx.services.platform.getMatchups(leagueRef(ctx), readOpts(ctx, args)),
  );
  return take(ctx, got, inputs);
}

/**
 * The standings when this call can read them, or null with what the read failed on (null: the
 * budget, its partial line said by withinBudget) — an outage or a session refusal; a bug is
 * INTERNAL (changelog §R11, R11-4).
 */
async function standingsRead(
  ctx: ToolContext,
  inputs: InputStamp[],
  warnings: string[],
): Promise<{ readonly standings: Standings | null; readonly failure: unknown }> {
  let failure: unknown = null;
  const got = await withinBudget(
    () => ctx.services.platform.getStandings(leagueRef(ctx), readOpts(ctx)),
    warnings,
  ).catch((e: unknown) => {
    if (!isOptionalReadFailure(e)) throw e;
    failure = e;
    return null;
  });
  return { standings: got === null ? null : take(ctx, got, inputs), failure };
}

/** The standings when this call can read them (the simulator falls back to the results). */
async function standingsOrNull(
  ctx: ToolContext,
  inputs: InputStamp[],
  warnings: string[],
  unavailable: string | null = null,
): Promise<Standings | null> {
  const { standings, failure } = await standingsRead(ctx, inputs, warnings);
  // a refusal is said by the call's session line, never as unavailable (changelog §R11, R11-4)
  if (standings === null && unavailable !== null && sessionRefusalOf(failure) === null)
    warnings.push(unavailable);
  return standings;
}

/** E3 `espn_analyze_matchup`. */
export const analyzeMatchupTool = defineTool({
  name: "espn_analyze_matchup",
  description:
    "Head-to-head P(win) pre-week or live (final/live/pending, actionable slots), or the season race: P(playoffs), seeds, marginal values per reading.",
  input: z.strictObject({
    team_id: teamIdSchema.optional(),
    week: weekSchema.optional(),
    mode: matchupModeSchema.default("pre"),
    method: winProbMethodSchema.default("mc"),
    n_sims: z.number().int().min(BOUNDS.nSims.min).max(N_SIMS_MAX).optional(),
    seeding_mode: seedingModeArgSchema.default("config"),
    scenarios: z.array(scenarioSchema).max(BOUNDS.scenarios.max).optional(),
    horizon: seasonHorizonSchema.default("regular"),
    seed: seedSchema.optional(),
    ...analyticsFreshnessShape,
  }),
  data: matchupSchema,
  budget: "analytics",
  opaqueInput: {
    scenarios: "<=10 of {week, matchup_id, winner: team_id|'me'} or {team_id, pf_delta}",
  },
  run: async (args, ctx): Promise<ToolOutput<MatchupToolData>> => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const allowStale = args.allow_stale === true;
    const b = await basicsOf(ctx, inputs, args);
    const team = teamOf(b.league, args.team_id);
    const seed = seedOf(
      ctx,
      args.seed,
      ["e3", b.league.ref.season, b.w, team, args.mode, b.settings.settings_hash].join("|"),
    );
    if (args.mode === "season") {
      const matchups = await matchupsOf(ctx, inputs, args);
      const standings = await standingsOrNull(
        ctx,
        inputs,
        warnings,
        "standings unavailable: the season read from the results",
      );
      // E1-fitted team weeks when every roster is readable this call (plan 10 B9), else cold start
      let projections: Map<number, TeamWeekProjection[]> | null = null;
      const rostersRead = { refused: false };
      const rosters = await withinBudget(
        () =>
          rostersOf(
            ctx,
            b.w,
            inputs,
            warnings,
            args,
            null,
            integritySite(ctx, "analyze_matchup_season"),
          ),
        warnings,
      ).catch((e: unknown) => {
        if (!isOptionalReadFailure(e)) throw e;
        // a refusal is said by the call's session line, never as unavailable (R11-4)
        rostersRead.refused = sessionRefusalOf(e) !== null;
        return null;
      });
      const schedule = await scheduleOrEmpty(
        ctx,
        b.league.ref.season,
        inputs,
        warnings,
        allowStale,
      );
      if (rosters !== null && rosters.length >= 2) {
        await turn();
        // each team's prior is its E1 lineup projection over EVERY week the simulation plays —
        // byes and short absences in the weeks they happen (seasonFit.ts projectionModel: "its E1
        // lineup projection for the remaining weeks"; plan 07 E3) — never this week's alone: one
        // bye-heavy week set a team's strength for the whole season (Stage C finding
        // season-fit-prior-one-week)
        const fitWeeks = seasonFitWeeks(b.rules, b.w, args.horizon === "through_playoffs");
        const subjects = await subjectsOf(
          ctx,
          rosters.flatMap((r) => r.entries.map((e) => e.player)),
        );
        // each player's crosswalk read once, for his subject: the team-week lineups below read it
        // from here — read again per team-week, one team's ~10 weeks were ~150 store statements in
        // one turn (the round-4b review's F1)
        const gsisById = new Map(subjects.map((x) => [x.p.ref.id, x.gsis]));
        const proj = await projectMany(
          ctx,
          subjects,
          {
            league: b.league,
            settings: b.settings,
            schedule,
            horizon: fitWeeks.some((x) => x > b.w) ? "ros" : "week",
            week: b.w,
            // the fitted weeks only: a regular-horizon run samples no playoff week
            last_week: Math.max(...fitWeeks),
            seed,
            allowStale,
          },
          inputs,
          warnings,
        );
        projections = new Map();
        await turn();
        for (const r of rosters) {
          const weeks: TeamWeekProjection[] = [];
          for (const fw of fitWeeks) {
            const lp = lineupOf(
              ctx,
              rosterAt(r, fw, b.w),
              proj.byId,
              schedule,
              b,
              fw,
              gsisById,
            ).players;
            weeks.push(teamWeekOf(b.slots, lp, fw));
            await turnIfSpent();
          }
          projections.set(r.team.team_id, weeks);
          await turn();
        }
      } else if (!rostersRead.refused)
        warnings.push("rosters unavailable: the season uses the cold-start weekly model");
      await turn();
      const playoffPct = standings?.teams.find((t) => t.team_id === team)?.playoff_pct_espn ?? null;
      const out = await runSeason(ctx, {
        league: b.league,
        rules: b.rules,
        matchups,
        standings,
        me: team,
        w: b.w,
        seed,
        seeding_mode: args.seeding_mode,
        n_sims: args.n_sims ?? BOUNDS.nSimsSeason.default,
        marginal: true,
        ...(args.scenarios === undefined ? {} : { scenarios: args.scenarios }),
        through_playoffs: args.horizon === "through_playoffs",
        playoff_pct_espn: playoffPct,
        projections,
      });
      if (out === null)
        throw new EffError("VALIDATION", { field: "mode", reason: "no_playoff_field" });
      const weeklyModel = "weekly_model" in out ? out.weekly_model : "cold_start";
      if (!out.data.seeding.confirmed)
        warnings.push("seeding reading not confirmed: run the onboard Skill (eff setup --seeding)");
      const data: MatchupToolData = {
        ...out.data,
        weekly_model: weeklyModel,
        inputs: toDataInputs(inputs, ctx.nowMs),
      };
      return {
        data,
        inputs,
        warnings: [...warnings, ...out.warnings],
        estimate: true,
        partial: out.partial || warnings.some((x) => x.startsWith("partial:")),
        listKey: "readings",
        week: b.w,
      };
    }

    // pre / live: my lineup as set against the opponent's. Live reads what its conditioning needs
    // first (plan 01 §5.6: a cold call's 3 requests): the box score — the points so far AND this
    // period's pairing, so the opponent needs no season-schedule read — then the pro schedule (the
    // game states; the dataset, 0 requests once refreshed); mMatchup only when the box score cannot
    // name the opponent or the week is a later week of a multi-week period (the period's earlier
    // points); ESPN's live numbers, a cross-check, last.
    const rosters = await rostersOf(
      ctx,
      b.w,
      inputs,
      warnings,
      args,
      team,
      integritySite(ctx, "analyze_matchup", args.mode === "live" ? 1 : 0),
    );
    const mine = rosters.find((r) => r.team.team_id === team);
    if (mine === undefined) throw new EffError("NOT_FOUND");
    const actual = new Map<number, number | null>();
    // the live facts not read: by an outage (said as unavailable) or by a session refusal (said by
    // the session line); either way nothing is conditioned on them (the round-5 verifier's F2)
    const liveUnread: string[] = [];
    const liveRefused: string[] = [];
    let oppId: number | null | undefined;
    if (args.mode === "live") {
      const boxRead = { refused: false };
      const box = await withinBudget(
        () => ctx.services.platform.getBoxScores(leagueRef(ctx), b.w, readOpts(ctx, args)),
        warnings,
      ).catch((e: unknown) => {
        if (!isOptionalReadFailure(e)) throw e;
        boxRead.refused = sessionRefusalOf(e) !== null;
        unavailableUnlessRefused(
          e,
          warnings,
          "espn:mBoxscore unavailable: points so far unknown (nothing conditioned)",
        );
        return null;
      });
      const boxRows = box === null ? [] : take(ctx, box, inputs);
      for (const m of boxRows)
        for (const side of [m.home, m.away])
          for (const e of side?.entries ?? [])
            actual.set(e.player.ref.id, e.actual?.applied_total ?? null);
      // a refused read is said by the call's session line, never as unavailable (R11-4), and still
      // conditions nothing: its points so far are unknown, never 0 (the round-5 verifier's F2)
      if (box === null)
        (boxRead.refused ? liveRefused : liveUnread).push(
          "the box score's points so far (espn:mBoxscore)",
        );
      const pair = boxRows.find((m) => m.home.team_id === team || m.away?.team_id === team);
      if (pair !== undefined)
        oppId =
          pair.away === null
            ? null
            : pair.home.team_id === team
              ? pair.away.team_id
              : pair.home.team_id;
    }
    const pairedIn = async (): Promise<number | null> =>
      opponentIn(await matchupsOf(ctx, inputs, args), periodOf(b.rules, b.w), team);
    // pre: the season schedule before the pro schedule, as before (a cold call without the
    // dataset still answers, lock times unknown)
    if (args.mode === "pre") oppId = await pairedIn();
    const sched = await scheduleReadOrEmpty(ctx, b.league.ref.season, inputs, warnings, allowStale);
    const schedule = sched.schedule;
    if (args.mode === "live" && weekGames(schedule, b.w).length === 0)
      (sched.refused ? liveRefused : liveUnread).push(
        `the pro schedule's week-${String(b.w)} game states`,
      );
    if (oppId === undefined) oppId = await pairedIn();
    const opp = oppId === null ? undefined : rosters.find((r) => r.team.team_id === oppId);
    if (opp === undefined)
      throw new EffError("NOT_FOUND", { field: "week", reason: "no_opponent" });
    // a later week of a multi-week period: its earlier weeks' points are carried into P(win) — the
    // period's, never a 0–0 start (Stage C finding matchup-multiweek-prior-points-ignored; the
    // engine says the carried score). The season schedule is read for it only then (pre read it
    // above; a cache hit); when it cannot be read the answer scores the week alone and is partial.
    const period = periodOf(b.rules, b.w);
    const span = period === null ? [] : (b.rules.playoffs.matchup_periods[String(period)] ?? []);
    let banked: { readonly me: number; readonly opponent: number } | null = null;
    if (span.some((x) => x < b.w)) {
      const ms = await withinBudget(
        () => ctx.services.platform.getMatchups(leagueRef(ctx), readOpts(ctx, args)),
        warnings,
      ).catch((e: unknown) => {
        if (!isOptionalReadFailure(e)) throw e;
        return null;
      });
      const held = ms === null ? null : bankedPoints(take(ctx, ms, inputs), b.rules, b.w, team);
      if (held !== null) banked = { me: held.me, opponent: held.opp };
      else
        warnings.push(
          `partial: matchup period ${String(period)} spans weeks ${span.map(String).join(", ")}: its earlier weeks' points were not read — the win probability scores week ${String(b.w)} alone, not the period`,
        );
    }
    await turn();
    const proj = await project(
      ctx,
      await subjectsOf(
        ctx,
        [...mine.entries, ...opp.entries].map((e) => e.player),
      ),
      {
        league: b.league,
        settings: b.settings,
        schedule,
        horizon: "week",
        week: b.w,
        seed,
        allowStale,
      },
      inputs,
      warnings,
    );
    const projBy = new Map<number, ProjectedPlayer>(
      proj.players.map((x) => [x.target.player_id ?? 0, x]),
    );
    // live: ESPN's actual so far per player (the box score, read above), the game state from the
    // PRO schedule
    const sideOf = (r: Roster): MatchupPlayer[] => {
      const { players, plan } = lineupOf(ctx, r, projBy, schedule, b, b.w);
      return players.map((p) =>
        matchupPlayerOf(
          p,
          plan.players.find((x) => x.player_id === p.player_id) ?? null,
          actual.get(p.player_id) ?? null,
        ),
      );
    };
    const liveRead = { refused: false };
    const liveGot = await withinBudget(
      () => ctx.services.platform.getLiveMatchups(leagueRef(ctx), b.w, readOpts(ctx, args)),
      warnings,
    ).catch((e: unknown) => {
      if (!isOptionalReadFailure(e)) throw e;
      // a refusal is said by the call's session line, never as unavailable (changelog §R11, R11-4)
      liveRead.refused = sessionRefusalOf(e) !== null;
      return null;
    });
    const liveRows: readonly LiveMatchup[] = liveGot === null ? [] : take(ctx, liveGot, inputs);
    const lm = liveRows.find((m) => m.home.team_id === team || m.away?.team_id === team);
    const meSide = lm === undefined ? null : lm.home.team_id === team ? lm.home : lm.away;
    const oppSide = lm === undefined ? null : lm.home.team_id === team ? lm.away : lm.home;
    const cross: MatchupWinData["espn_cross_check"] =
      meSide === null
        ? null
        : {
            win_probability_espn: meSide.win_probability_espn,
            projected_live_espn: {
              me: meSide.projected_live_espn,
              opp: oppSide?.projected_live_espn ?? null,
            },
          };
    if (cross === null && !liveRead.refused)
      warnings.push("espn:mMatchupScore unavailable: espn_cross_check is null");
    await turn();
    const out = await analyzeMatchupWin({
      mode: args.mode,
      roster: b.slots,
      me: sideOf(mine),
      opponent: sideOf(opp),
      method: args.method,
      n_sims: args.n_sims ?? BOUNDS.nSims.default,
      espn_cross_check: cross,
      clock: ctx.services.clock,
      pacer: ctx.pacer,
      rng: seededRng(seed),
      deadline_ms: cpuDeadlineOf(ctx),
      inputs: toDataInputs(inputs, ctx.nowMs),
      live_unread: liveUnread,
      live_refused: liveRefused,
      banked,
    });
    const data: MatchupToolData = { ...out.data, inputs: toDataInputs(inputs, ctx.nowMs) };
    return {
      data,
      inputs,
      warnings: [...warnings, ...proj.warnings, ...out.warnings],
      estimate: true,
      provisional: args.mode === "live",
      partial: out.partial || proj.partial || warnings.some((x) => x.startsWith("partial:")),
      listKey: "actionable_slots",
      week: b.w,
    };
  },
});

// --- E4 espn_analyze_replacement -----------------------------------------------------------------

const weekPoints = z.strictObject({ week, points: z.number() });

/** E4 data (plan 07 E4; ReplacementData) plus the valuation's assumptions (its `rec` is null). */
export const replacementSchema = z.strictObject({
  positions: z
    .array(
      z.strictObject({
        position,
        starter_baseline_weekly: z.array(weekPoints).max(SCORING_PERIOD_MAX),
        starter_baseline_ros: z.number(),
        stream_baseline_weekly: z.array(weekPoints).max(SCORING_PERIOD_MAX),
        curve: z.array(z.strictObject({ rank: count, vor: z.number() })).max(40),
        tiers: z
          .array(z.strictObject({ tier: count, player_ids: z.array(playerId).max(60) }))
          .max(20),
        streamability: z.number(),
        effective_starters: z.number(),
        flex_allocation_trace: z
          .array(z.strictObject({ slot: slotName, position_filled: position }))
          .max(60)
          .optional(),
      }),
    )
    .max(10),
  players: z
    .array(
      z.strictObject({
        player_id: playerId,
        name: playerName,
        position,
        vor_weekly: z.number().nullable(),
        vor_ros: dist,
        xvbd: z.number(),
        tier: count.nullable(),
      }),
    )
    .max(60),
  format_notes: z.strictObject({
    flex_split: z.strictObject({ rb: z.number(), wr: z.number(), te: z.number() }),
    qb_last_starter_vs_replacement_ppg: z.number().nullable(),
    streamable_positions: z.array(position).max(10),
  }),
  assumptions: z.array(assumptionSchema).max(20),
  rec: rec.nullable(),
  inputs: inputsSchema,
});

/** The pool page every league-wide engine reads (available players by ESPN's ROS, one request). */
async function poolOf(
  ctx: ToolContext,
  w: Week,
  inputs: InputStamp[],
  warnings: string[],
  position: string | null = null,
): Promise<readonly PlatformPlayer[]> {
  const got = await withinBudget(
    () =>
      ctx.services.platform.listPlayers(
        leagueRef(ctx),
        { status: "AVAILABLE", position, sort: "projection_ros", week: w, injured: null },
        { limit: 100, offset: 0 },
        readOpts(ctx),
      ),
    warnings,
  ).catch((e: unknown) => {
    if (!isOptionalReadFailure(e)) throw e;
    // an analytics tool that loses an input answers `partial: true` (plan 07 §2 Degradation; Stage C
    // finding `envelope-partial-missing-view-e4-e12`): the "partial:" line, which every caller's flag reads
    unavailableUnlessRefused(
      e,
      warnings,
      "partial: espn:kona_player_info unavailable: no free-agent pool (stream baselines proxied)",
    );
    return null;
  });
  return got === null ? [] : take(ctx, got, inputs).items;
}

/** A ReplacementPlayer at E1 v1's point estimate (ESPN's weekly means) for `weeks` (`ros`: valueWeeks). */
export function replacementPlayerOf(
  p: PlatformPlayer,
  weeks: readonly Week[],
  rostered: boolean,
  ros: RosReading | null,
  /** The week ESPN's numbers describe (valueWeeks' `asOf`), whatever weeks are valued. */
  asOf: Week,
): ReplacementPlayer {
  const v = valueWeeks(p, weeks, ros, asOf);
  return {
    player_id: p.ref.id,
    name: p.name,
    position: p.position,
    rostered,
    weeks: weeks.map((w, i) => {
      const m = v[i];
      return m === null || m === undefined ? null : { mean: m, bye: w === p.bye_week };
    }),
  };
}

/**
 * Every rostered player plus the pool page as E4 players (rostered first, duplicates dropped). One
 * player a step (turnIfSpent between two): valuing the league's ~300 players over the window ran in
 * one turn, the longest of a cold espn_analyze_replacement call in the local turn profile (the
 * round-4c verifier's R4C-VS-1; plan 03 §1.2). The answer is the same.
 */
export async function leaguePlayers(
  rosters: readonly Roster[],
  pool: readonly PlatformPlayer[],
  weeks: readonly Week[],
  ros: RosReading | null,
  asOf: Week,
): Promise<ReplacementPlayer[]> {
  const seen = new Set<number>();
  const out: ReplacementPlayer[] = [];
  for (const r of rosters)
    for (const e of r.entries)
      if (!seen.has(e.player.ref.id)) {
        seen.add(e.player.ref.id);
        await turnIfSpent();
        out.push(replacementPlayerOf(e.player, weeks, true, ros, asOf));
      }
  for (const p of pool)
    if (!seen.has(p.ref.id) && p.status !== "ONTEAM") {
      seen.add(p.ref.id);
      await turnIfSpent();
      out.push(replacementPlayerOf(p, weeks, false, ros, asOf));
    }
  return out;
}

type Obj = Record<string, unknown>;

/**
 * E4's budget steps before `players` is halved (plan 07 C8, §5.2): the flex trace goes, then the
 * weekly baselines keep their first three weeks (compact's own cut), then each curve keeps its top
 * ten ranks — each with a warning, never silently.
 */
export const REPLACEMENT_TRIMS: readonly ((
  d: unknown,
) => { data: unknown; warning: string; key: string } | null)[] = [
  (d) => {
    const ps = ((d as Obj).positions ?? []) as Obj[];
    if (!ps.some((p) => "flex_allocation_trace" in p)) return null;
    return {
      data: {
        ...(d as Obj),
        positions: ps.map((p) => {
          const { flex_allocation_trace: _drop, ...rest } = p;
          return rest;
        }),
      },
      warning: "positions[].flex_allocation_trace omitted to fit the budget",
      key: "flex_trace",
    };
  },
  (d) => {
    const ps = ((d as Obj).positions ?? []) as Obj[];
    const long = (k: string) => ps.some((p) => ((p[k] as unknown[] | undefined) ?? []).length > 3);
    if (!long("starter_baseline_weekly") && !long("stream_baseline_weekly")) return null;
    return {
      data: {
        ...(d as Obj),
        positions: ps.map((p) => ({
          ...p,
          starter_baseline_weekly: (
            (p.starter_baseline_weekly as unknown[] | undefined) ?? []
          ).slice(0, 3),
          stream_baseline_weekly: ((p.stream_baseline_weekly as unknown[] | undefined) ?? []).slice(
            0,
            3,
          ),
        })),
      },
      warning: "weekly baselines cut to the first three weeks to fit the budget",
      key: "weekly",
    };
  },
  (d) => {
    const ps = ((d as Obj).positions ?? []) as Obj[];
    if (!ps.some((p) => ((p.curve as unknown[] | undefined) ?? []).length > 10)) return null;
    return {
      data: {
        ...(d as Obj),
        positions: ps.map((p) => ({
          ...p,
          curve: ((p.curve as unknown[] | undefined) ?? []).slice(0, 10),
        })),
      },
      warning: "VOR curves cut to the top ten ranks to fit the budget",
      key: "curve",
    };
  },
];

/** E4 `espn_analyze_replacement`. */
export const analyzeReplacementTool = defineTool({
  name: "espn_analyze_replacement",
  description:
    "Replacement level by allocation under this league's slots and size: starter and stream baselines, VOR/xVBD curves, tiers, streamability.",
  input: z.strictObject({
    positions: positionsSchema.optional(),
    horizon: z.enum(["week", "ros"]).default("ros"),
    week: weekSchema.optional(),
    baseline: z.enum(["starter", "stream", "both"]).default("both"),
    ...analyticsFreshnessShape,
    ...detailShape,
  }),
  data: replacementSchema,
  budget: "analytics",
  run: async (args, ctx) => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const b = await basicsOf(ctx, inputs, args);
    const weeks =
      args.horizon === "week"
        ? [b.w]
        : remainingWeeks(b.rules.playoffs, b.w).slice(0, SCORING_PERIOD_MAX);
    if (weeks.length === 0)
      throw new EffError("VALIDATION", { field: "week", reason: "season_over" });
    const rosters = await required(() =>
      rostersOf(ctx, b.w, inputs, warnings, args, null, integritySite(ctx, "analyze_replacement")),
    );
    const pool = await poolOf(ctx, b.w, inputs, warnings);
    // ESPN's ROS total read as E1 reads it (Stage C finding projection-ros-includes-week18)
    const ros = await rosReadingOf(
      ctx,
      b.league.ref.season,
      inputs,
      warnings,
      args.allow_stale === true,
    );
    const mine = rosters.find((r) => r.team.team_id === (b.league.my_team?.team_id ?? -1));
    const out = await analyzeReplacement({
      roster: b.slots,
      league_size: b.league.size,
      weeks,
      horizon: args.horizon,
      baseline: args.baseline,
      ...(args.positions === undefined ? {} : { positions: args.positions }),
      players: await leaguePlayers(rosters, pool, weeks, ros, b.w),
      ...(mine === undefined ? {} : { focus_player_ids: mine.entries.map((e) => e.player.ref.id) }),
      detail: args.detail,
      cv_overrides: ctx.options.tuned?.values ?? null,
      clock: ctx.services.clock,
      pacer: ctx.pacer,
      deadline_ms: cpuDeadlineOf(ctx),
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    return {
      data: {
        ...out.data,
        assumptions: [
          ...out.assumptions,
          {
            text: "every player at E1 v1's point estimate (ESPN's weekly means, weight_espn 1.0) with the engine's positional spread",
            revisit_trigger: "E1 moves weight_espn below 1 (plan 10 B14)",
          },
        ].slice(0, 20),
        inputs: toDataInputs(inputs, ctx.nowMs),
      },
      inputs,
      warnings: [...warnings, ...out.warnings],
      estimate: true,
      partial: out.partial || warnings.some((x) => x.startsWith("partial:")),
      listKey: "players",
      trims: REPLACEMENT_TRIMS,
      week: b.w,
    };
  },
});

// --- E8 espn_analyze_schedule --------------------------------------------------------------------

/** E8 data (plan 07 E8; ScheduleAnalysisData). */
export const scheduleAnalysisSchema = z.strictObject({
  seeding: seedingSchema,
  weeks: z
    .array(
      z.strictObject({
        week,
        lineup_pts: dist,
        holes: z
          .array(
            z.strictObject({
              slot: slotName,
              replacement_player_id: playerId.nullable(),
              cost: z.number(),
            }),
          )
          .max(20),
        bye_cluster_cost: z.number(),
        weight: z.strictObject({ p_alive: prob, importance: z.number().min(0).max(1) }),
      }),
    )
    .max(SCORING_PERIOD_MAX),
  worst_weeks: z.array(week).max(SCORING_PERIOD_MAX),
  fixes: z
    .array(
      z.strictObject({
        action: serverText,
        cost: z.number(),
        delta: z.number(),
        deadline: isoNull,
      }),
    )
    .max(20),
  playoff_weeks: z.strictObject({
    weeks: z.array(week).max(6),
    bye_seeds: count.nullable(),
    matchup_multipliers: z
      .array(z.strictObject({ player_id: playerId, multiplier: z.number(), shrink_w: prob }))
      .max(40),
    evidence_note: serverText,
    week17_rest_risk: z.strictObject({
      flagged_players: z.array(playerId).max(40),
      note: serverText,
    }),
  }),
  rec,
  inputs: inputsSchema,
});

/** The most players E8's playoff matchup term lists (its output schema's cap). */
const PLAYOFF_MULTIPLIERS_MAX = 40;

/** One player's playoff matchup term (plan 07 E8 `playoff_weeks.matchup_multipliers[]`). */
export interface PlayoffMultiplier {
  readonly player_id: number;
  readonly multiplier: number;
  readonly shrink_w: number;
}

/**
 * E8's playoff matchup term from D5's shrunk multipliers (plan 07 E8; research 05 §1 step 6, §7.2:
 * a tie-breaker between similar players, never a driver): D5's window of completed weeks before
 * this one, aFPA per position over it, and for each of my players the mean of his playoff-week
 * opponents' multipliers at his position and of their shrink weights (a week without his game, or
 * a defence without a game in the window, adds nothing). Null — said in a warning — when D5's inputs
 * cannot be read: E8 passed nothing before, so the field was always [] beside an evidence note that
 * read as if the term had been computed (Stage C finding schedule-matchup-multipliers-unwired).
 */
export async function playoffMultipliersOf(
  ctx: ToolContext,
  b: LeagueBasics,
  mine: Roster,
  schedule: ProSchedule,
  playoffWeeks: readonly Week[],
  allowStale: boolean,
  inputs: InputStamp[],
  warnings: string[],
): Promise<PlayoffMultiplier[] | null> {
  const isDefensePosition = (x: string): x is DefensePosition =>
    Object.hasOwn(DEFENSE_POSITIONS, x);
  const players = mine.entries
    .map((e) => e.player)
    .filter((p) => isDefensePosition(p.position) && p.pro_team_id > 0);
  if (playoffWeeks.length === 0 || players.length === 0) return [];
  const window = defenseWindow(b.w, BOUNDS.defenseWindowWeeks.default);
  if (window.length === 0) {
    warnings.push("no completed week yet: the playoff matchup multipliers are not computed");
    return null;
  }
  const positions = [...new Set(players.map((p) => p.position as DefensePosition))].sort();
  let got: Awaited<ReturnType<typeof defenseAllowedOf>>;
  try {
    got = await defenseAllowedOf(
      ctx,
      {
        season: b.league.ref.season,
        weeks: window,
        positions,
        settings: b.settings,
        allowStale,
      },
      inputs,
    );
  } catch (e) {
    if (!(e instanceof EffError) || e.code !== "STALE_ONLY") throw e;
    warnings.push(
      "nflverse:stats_player_week not loaded: the playoff matchup multipliers are not computed",
    );
    return null;
  }
  if (!got.universe) {
    warnings.push(
      "nflverse:roster_weekly not loaded: the playoff matchup multipliers are not computed",
    );
    return null;
  }
  const byPos = new Map<DefensePosition, ReturnType<typeof afpaOf>>();
  for (const pos of positions) {
    await turn();
    byPos.set(pos, afpaOf(got.allowed, pos));
  }
  const out: PlayoffMultiplier[] = [];
  for (const p of players) {
    const team = p.pro_team_id;
    const pos = p.position as DefensePosition;
    const ms: { multiplier: number; shrink_w: number }[] = [];
    for (const pw of playoffWeeks) {
      const g = teamGame(gamesOfWeek(schedule, pw), team);
      if (g === null) continue;
      const opp = teamOfProTeamId(opponentOf(g, team));
      const v = opp === null ? undefined : byPos.get(pos)?.get(opp);
      if (v === undefined) continue;
      ms.push(matchupMultiplier(v.adjusted, v.mean, pos, v.n));
    }
    if (ms.length === 0) continue;
    out.push({
      player_id: p.ref.id,
      multiplier: ms.reduce((a, m) => a + m.multiplier, 0) / ms.length,
      shrink_w: ms.reduce((a, m) => a + m.shrink_w, 0) / ms.length,
    });
  }
  return out.sort((x, y) => x.player_id - y.player_id).slice(0, PLAYOFF_MULTIPLIERS_MAX);
}

/** E8 `espn_analyze_schedule`. */
export const analyzeScheduleTool = defineTool({
  name: "espn_analyze_schedule",
  description:
    "Week-by-week roster stress test: lineup strength, holes and bye-cluster costs, fixes, weighted by P(alive); playoff weeks and the week-17 flag.",
  input: z.strictObject({
    team_id: teamIdSchema.optional(),
    weeks: z
      .array(weekSchema)
      .min(1)
      .max(BOUNDS.week.max)
      .refine((a) => new Set(a).size === a.length, { error: "duplicate_weeks" })
      .optional(),
    include_playoffs: z.boolean().default(true),
    seed: seedSchema.optional(),
    ...analyticsFreshnessShape,
    ...detailShape,
  }),
  data: scheduleAnalysisSchema,
  budget: "analytics",
  run: async (args, ctx) => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const allowStale = args.allow_stale === true;
    const b = await basicsOf(ctx, inputs, args);
    const team = teamOf(b.league, args.team_id);
    const all = remainingWeeks(b.rules.playoffs, b.w, { playoffs: args.include_playoffs });
    // an explicit week past the league's final scoring period has no fantasy game: dropped and said
    // (importance 0 after the championship week — plan 07 E8), never analysed at P(alive) = 1 as
    // week 18 of a 17-period league was (Stage C finding schedule-weeks-past-final-weighted)
    const finalWeek = b.league.clock.final_scoring_period;
    const asked = args.weeks === undefined ? all : [...args.weeks].sort((a, c) => a - c);
    const past = finalWeek >= 1 ? asked.filter((w) => w > finalWeek) : [];
    if (past.length > 0)
      warnings.push(
        `week(s) ${past.map(String).join(", ")} dropped: after the league's final scoring period (${String(finalWeek)})`,
      );
    // a week already behind the current one has no lineup left to set: dropped and said, as a week
    // past the final period is — every week is projected from the current one, so a week's row is
    // the same whatever other weeks are asked for (the round-4b review's F3)
    const before = asked.filter((w) => w < b.w);
    if (before.length > 0)
      warnings.push(
        `week(s) ${before.map(String).join(", ")} dropped: before the current week (${String(b.w)})`,
      );
    const weeks = asked.filter(
      (w) =>
        !past.includes(w) &&
        !before.includes(w) &&
        (args.include_playoffs || !b.rules.playoffs.playoff_weeks.includes(w)),
    );
    if (weeks.length === 0)
      throw new EffError("VALIDATION", {
        field: "weeks",
        reason: before.length > 0 && past.length === 0 ? "before_current_week" : "season_over",
      });
    const rosters = await required(() =>
      rostersOf(ctx, b.w, inputs, warnings, args, team, integritySite(ctx, "analyze_schedule")),
    );
    const mine = rosters.find((r) => r.team.team_id === team);
    if (mine === undefined) throw new EffError("NOT_FOUND");
    const schedule = await scheduleOrEmpty(ctx, b.league.ref.season, inputs, warnings, allowStale);
    const seed = seedOf(
      ctx,
      args.seed,
      ["e8", b.league.ref.season, b.w, team, b.settings.settings_hash].join("|"),
    );
    // every week from the current one (never the window's first week — F3): E1 applies an injury
    // status to its first week only, and each player's typical value is his whole rest-of-season
    // projection (scheduleStress.ts typicalValue), so a week's row never moves with the window
    const from = b.w;
    const proj = await projectMany(
      ctx,
      await subjectsOf(
        ctx,
        mine.entries.map((e) => e.player),
      ),
      {
        league: b.league,
        settings: b.settings,
        schedule,
        horizon: "ros",
        week: from,
        seed,
        allowStale,
      },
      inputs,
      warnings,
    );
    const pool = await poolOf(ctx, b.w, inputs, warnings);
    const ros = rosReadingFrom(schedule, b.league.ref.season, ctx.nowMs);
    const streamPlayers = pool
      .filter((p) => p.status !== "ONTEAM")
      .map((p) => replacementPlayerOf(p, weeks, false, ros, b.w));
    const positions = [...new Set(mine.entries.map((e) => e.player.position))];
    // P(alive) from E3 `season` under the reading in use (cold start; weight 1 when unreadable)
    const reading = readingOf(ctx, "config");
    let alive: { week: Week; p: number }[] | null = null;
    let simPartial = false;
    const mRead = { refused: false };
    const mGot = await withinBudget(
      () => ctx.services.platform.getMatchups(leagueRef(ctx), readOpts(ctx, args)),
      warnings,
    ).catch((e: unknown) => {
      if (!isOptionalReadFailure(e)) throw e;
      // a refusal is said by the call's session line, never as unavailable (changelog §R11, R11-4)
      mRead.refused = sessionRefusalOf(e) !== null;
      return null;
    });
    if (mGot !== null) {
      const matchups = take(ctx, mGot, inputs);
      // once the bracket has a result, its field is the standings' seeds: the simulator's playoff
      // weeks are then conditioned on ESPN's results (Stage C finding
      // season-sim-played-playoff-rounds-ignored) — read only then (the standings cost a request)
      const standings = bracketState(matchups, b.rules, null).started
        ? await standingsOrNull(ctx, inputs, warnings)
        : null;
      const sim = await runSeason(ctx, {
        league: b.league,
        rules: b.rules,
        matchups,
        standings,
        me: team,
        w: b.w,
        seed,
        seeding_mode: reading,
        n_sims: BOUNDS.nSims.default,
        marginal: false,
        through_playoffs: true,
      });
      // a deadline-stopped run's P(alive) comes from fewer paths: its warning and flag carry
      simPartial = carryOutcome(sim, warnings);
      alive = sim?.data.readings[0]?.p_alive_by_week.map((x) => ({ week: x.week, p: x.p })) ?? null;
    }
    if (alive === null && !mRead.refused)
      warnings.push("season simulation unavailable: every week weighted 1 (P(alive) unknown)");
    // the (weak) playoff matchup term: D5's shrunk multipliers for my players' games in the
    // league's playoff weeks still ahead (the block lists them whatever `weeks` analyses)
    const playoffWeeks = b.rules.playoffs.playoff_weeks.filter((x) => x >= b.w);
    const multipliers = args.include_playoffs
      ? await playoffMultipliersOf(
          ctx,
          b,
          mine,
          schedule,
          playoffWeeks,
          allowStale,
          inputs,
          warnings,
        )
      : [];
    const out = await analyzeSchedule({
      roster: b.slots,
      players: mine.entries.map((e) => ({
        player_id: e.player.ref.id,
        position: e.player.position,
        eligible_slot_ids: e.player.eligible_slot_ids,
        injury_status: e.player.injury_status,
        pro_team_id: e.player.pro_team_id,
        slot_id: e.slot_id,
        // the whole rest-of-season projection (the typical values' basis), the window analysed
        // below by `weeks`
        weeks: (proj.byId.get(e.player.ref.id)?.weeks ?? []).map((x) => ({
          week: x.week,
          dist: x.dist,
          bye: x.bye,
        })),
      })),
      weeks,
      current_week: b.w,
      playoff: { weeks: b.rules.playoffs.playoff_weeks, bye_seeds: b.rules.playoffs.bye_seeds },
      include_playoffs: args.include_playoffs,
      p_alive_by_week: alive,
      seeding: seedingStatus(reading, ctx.services.seedingConfirmedAt),
      stream: streamCandidates(streamPlayers, weeks, positions),
      ...(multipliers === null ? {} : { matchup_multipliers: multipliers }),
      schedule,
      cv_overrides: ctx.options.tuned?.values ?? null,
      clock: ctx.services.clock,
      pacer: ctx.pacer,
      deadline_ms: cpuDeadlineOf(ctx),
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    if (!out.data.seeding.confirmed)
      warnings.push("seeding reading not confirmed: run the onboard Skill (eff setup --seeding)");
    return {
      data: { ...out.data, inputs: toDataInputs(inputs, ctx.nowMs) },
      inputs,
      warnings: [...warnings, ...out.warnings],
      estimate: true,
      partial:
        out.partial || proj.partial || simPartial || warnings.some((x) => x.startsWith("partial:")),
      listKey: "weeks",
      week: b.w,
    };
  },
});

// --- E9 espn_analyze_roster ------------------------------------------------------------------------

/** E9 data (plan 07 E9; RosterAnalysisData). `ir` is emitted first when the roster is invalid. */
export const rosterAnalysisSchema = z.strictObject({
  phase: z.enum(["early", "mid", "late"]),
  competing: z.enum(["yes", "eliminated"]),
  bench_template: z.strictObject({
    derived: z.strictObject({
      k: count,
      dst: count,
      qb_bench: count,
      te_bench: count,
      rb_wr_depth: count,
    }),
    basis: serverText,
    streamability: z.record(position, z.number()),
  }),
  bench_plan: z
    .array(
      z.strictObject({
        slot: slotName,
        role: z.enum(["bye_cover", "injury_cover", "upside", "handcuff", "stash"]),
        player_id: playerId,
        marginal_value: z.number(),
      }),
    )
    .max(30),
  handcuff_values: z
    .array(
      z.strictObject({ handcuff: playerId, starter: playerId, value: dist, verdict: serverText }),
    )
    .max(10),
  stash_values: z
    .array(
      z.strictObject({
        player_id: playerId,
        p_return_by_week: z.array(weekP).max(SCORING_PERIOD_MAX),
        value: dist,
        verdict: serverText,
        playoff_horizon_note: serverText.nullable(),
      }),
    )
    .max(10),
  consolidation_candidates: z
    .array(z.strictObject({ give: z.array(playerId).max(6), target_profile: serverText }))
    .max(10),
  droppable: z
    .array(
      z.strictObject({
        player_id: playerId,
        value_ros: dist,
        re_add_risk: z.strictObject({
          percent_owned: z.number().min(0).max(100).nullable(),
          rivals_claiming: count.nullable(),
        }),
        undroppable: z.boolean(),
      }),
    )
    .max(10),
  ir: z.strictObject({
    slots: count,
    eligible_now: z
      .array(
        z.strictObject({
          player_id: playerId,
          tag: z
            .string()
            .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
            .nullable(),
        }),
      )
      .max(20),
    invalid: z.boolean(),
    invalid_players: z.array(playerId).max(20),
    forced_drop: playerId.nullable(),
    blocked_until: isoNull,
    hidden_bench_play: z
      .strictObject({
        available: z.boolean(),
        player_id: playerId.nullable(),
        risks: z.tuple([serverText, serverText, serverText]),
      })
      .nullable(),
    activation_timing_warning: serverText.nullable(),
    effective_bench: z.number(),
  }),
  adds_remaining: count.nullable(),
  rec,
  inputs: inputsSchema,
});

/** E9's handcuff cases (research 05 §4.2): my bench RB behind his NFL team's lead back. */
export function handcuffCases(
  mine: Roster,
  rosters: readonly Roster[],
  weeks: readonly Week[],
  ros: RosReading | null,
  /** The week ESPN's numbers describe (valueWeeks' `asOf`). */
  asOf: Week,
): HandcuffCase[] {
  const out: HandcuffCase[] = [];
  const rostered = rosters.flatMap((r) => r.entries.map((e) => e.player));
  for (const e of mine.entries) {
    const p = e.player;
    if (p.position !== "RB" || p.pro_team_id <= 0 || e.slot_id !== 20) continue;
    const lead = rostered
      .filter(
        (x) => x.position === "RB" && x.pro_team_id === p.pro_team_id && x.ref.id !== p.ref.id,
      )
      .sort((a, b) => (b.projection_ros_espn ?? 0) - (a.projection_ros_espn ?? 0))[0];
    if (lead === undefined || (lead.projection_ros_espn ?? 0) <= (p.projection_ros_espn ?? 0))
      continue;
    const v = valueWeeks(lead, weeks, ros, asOf);
    out.push({
      handcuff: p.ref.id,
      starter: lead.ref.id,
      // the backup inherits the vacated carries at the cascade's retention [U] (research 05 §6)
      promoted: weeks.map((w, i) => ({ week: w, mean: (v[i] ?? 0) * CASCADE.retention.carries })),
    });
    if (out.length >= 5) break;
  }
  return out;
}

/** E9 `espn_analyze_roster`. */
export const analyzeRosterTool = defineTool({
  name: "espn_analyze_roster",
  description:
    "Rest-of-season roster construction: derived bench template, bench roles, handcuffs and stashes per case, droppables, and the IR audit.",
  input: z.strictObject({
    team_id: teamIdSchema.optional(),
    competing: z.enum(["auto", "yes", "eliminated"]).default("auto"),
    seed: seedSchema.optional(),
    ...analyticsFreshnessShape,
    ...detailShape,
  }),
  data: rosterAnalysisSchema,
  budget: "analytics",
  run: async (args, ctx) => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const allowStale = args.allow_stale === true;
    const b = await basicsOf(ctx, inputs, args);
    const team = teamOf(b.league, args.team_id);
    const weeks = remainingWeeks(b.rules.playoffs, b.w);
    if (weeks.length === 0)
      throw new EffError("VALIDATION", { field: "week", reason: "season_over" });
    const rosters = await required(() =>
      rostersOf(ctx, b.w, inputs, warnings, args, team, integritySite(ctx, "analyze_roster")),
    );
    const mine = rosters.find((r) => r.team.team_id === team);
    if (mine === undefined) throw new EffError("NOT_FOUND");
    const schedule = await scheduleOrEmpty(ctx, b.league.ref.season, inputs, warnings, allowStale);
    const seed = seedOf(
      ctx,
      args.seed,
      ["e9", b.league.ref.season, b.w, team, b.settings.settings_hash].join("|"),
    );
    const proj = await projectMany(
      ctx,
      await subjectsOf(
        ctx,
        mine.entries.map((e) => e.player),
      ),
      {
        league: b.league,
        settings: b.settings,
        schedule,
        horizon: "ros",
        week: b.w,
        seed,
        allowStale,
      },
      inputs,
      warnings,
    );
    const pool = await poolOf(ctx, b.w, inputs, warnings);
    const ros = rosReadingFrom(schedule, b.league.ref.season, ctx.nowMs);
    // E4's streamability over the league (cheap: no sampling) and its stream candidates
    const repl = await analyzeReplacement({
      roster: b.slots,
      league_size: b.league.size,
      weeks,
      players: await leaguePlayers(rosters, pool, weeks, ros, b.w),
      cv_overrides: ctx.options.tuned?.values ?? null,
      clock: ctx.services.clock,
      pacer: ctx.pacer,
      deadline_ms: cpuDeadlineOf(ctx),
    });
    const streamability: Record<string, number> = {};
    for (const p of repl.data.positions) streamability[p.position] = p.streamability;
    const streamPlayers = pool
      .filter((p) => p.status !== "ONTEAM")
      .map((p) => replacementPlayerOf(p, weeks, false, ros, b.w));
    const positions = [...new Set(mine.entries.map((e) => e.player.position))];
    // the standings, an optional read said by cause (changelog §R13, R13-2): the acquisitions used
    // (adds_remaining) and the season simulation's table read from them
    const { standings, failure: stFailure } = await standingsRead(ctx, inputs, warnings);
    const mineStanding = standings?.teams.find((t) => t.team_id === team) ?? null;
    let season: {
      p_playoffs: number;
      eliminated: boolean;
      p_alive_by_week: { week: Week; p: number }[];
    } | null = null;
    let simPartial = false;
    const mRead = { refused: false };
    if (args.competing === "auto") {
      const mGot = await withinBudget(
        () => ctx.services.platform.getMatchups(leagueRef(ctx), readOpts(ctx, args)),
        warnings,
      ).catch((e: unknown) => {
        if (!isOptionalReadFailure(e)) throw e;
        // a refusal is said by the call's session line, never as unavailable (R11-4)
        mRead.refused = sessionRefusalOf(e) !== null;
        return null;
      });
      if (mGot !== null) {
        const sim = await runSeason(ctx, {
          league: b.league,
          rules: b.rules,
          matchups: take(ctx, mGot, inputs),
          standings,
          me: team,
          w: b.w,
          seed,
          seeding_mode: readingOf(ctx, "config"),
          n_sims: BOUNDS.nSims.default,
          marginal: false,
          through_playoffs: true,
        });
        // a deadline-stopped run's season read comes from fewer paths: its warning and flag carry
        simPartial = carryOutcome(sim, warnings);
        const r0 = sim?.data.readings[0];
        if (r0 !== undefined)
          season = {
            p_playoffs: r0.p_playoffs,
            eliminated: r0.clinch.eliminated,
            p_alive_by_week: r0.p_alive_by_week.map((x) => ({ week: x.week, p: x.p })),
          };
      }
      if (season === null && !mRead.refused)
        warnings.push("season simulation unavailable: competing read as yes");
    }
    if (standings === null) {
      const lost: string[] = [];
      if (b.rules.waiver.acquisition_limit !== null)
        lost.push("adds_remaining counts no acquisition as used");
      if (season !== null) lost.push("the season read from the results");
      if (lost.length > 0) warnings.push(fallbackWarning(stFailure, "standings", lost.join("; ")));
    }
    const deadline = tradeDeadlineWeeks(b.rules.trade, schedule).first_week_after;
    const players: AuditPlayer[] = mine.entries.map((e) => {
      const pp = proj.byId.get(e.player.ref.id);
      return {
        player_id: e.player.ref.id,
        gsis_id: crosswalkOf(ctx, e.player.ref.id, e.player.position_id).gsis_id,
        position: e.player.position,
        eligible_slot_ids: e.player.eligible_slot_ids,
        slot_id: e.slot_id,
        injury_status: e.player.injury_status,
        pro_team_id: e.player.pro_team_id,
        droppable: e.player.droppable,
        percent_owned: e.player.ownership?.percent_owned ?? null,
        weeks: (pp?.weeks ?? []).map((x) => ({ week: x.week, mean: x.dist.mean, bye: x.bye })),
        ros: pp?.projection.ros_total ?? null,
      };
    });
    const out = await analyzeRoster({
      roster: b.slots,
      players,
      weeks,
      current_week: b.w,
      playoff_weeks: b.rules.playoffs.playoff_weeks,
      trade_deadline_week: deadline,
      // the instant decides "past the deadline" (tradeDeadlineStatus, E6's rule); the week alone
      // said "past" from ESPN's Tuesday roll-over (Stage C roster-audit-deadline-by-week)
      trade_deadline: b.rules.trade.deadline,
      competing: args.competing,
      season,
      streamability,
      stream: streamCandidates(streamPlayers, weeks, positions),
      handcuffs: handcuffCases(mine, rosters, weeks, ros, b.w),
      rules: {
        acquisition_limit: b.rules.waiver.acquisition_limit,
        acquisitions_used: mineStanding?.transaction_counter.acquisitions ?? null,
        next_run_at: b.rules.waiver.next_execution,
      },
      cv_overrides: ctx.options.tuned?.values ?? null,
      clock: ctx.services.clock,
      pacer: ctx.pacer,
      deadline_ms: cpuDeadlineOf(ctx),
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    if (out.data.ir.invalid)
      warnings.push("the roster is invalid: a healthy player in IR blocks every add until fixed");
    return {
      // the engine puts `ir` first in key order when the roster is invalid: kept as built
      data: { ...out.data, inputs: toDataInputs(inputs, ctx.nowMs) },
      inputs,
      warnings: [...warnings, ...repl.warnings.slice(0, 2), ...out.warnings],
      estimate: true,
      // E4's streamability under the deadline counts too (its partial line leads its warnings)
      partial:
        out.partial ||
        proj.partial ||
        repl.partial ||
        simPartial ||
        warnings.some((x) => x.startsWith("partial:")),
      listKey: "bench_plan",
      week: b.w,
    };
  },
});
