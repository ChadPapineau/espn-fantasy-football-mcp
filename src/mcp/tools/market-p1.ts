// market-p1.ts — the market engines as P1 tools (plan 07 §3.E, registered under EFF_TOOLSET=full;
// plan 10 B4–B6, B8): E6 espn_analyze_trade (roster-contextual Δ for both sides converted to ΔU under
// the configured seeding reading — both readings only when `seeding_mode: "both"` is passed — the
// deadline from tradeSettings, veto as risk, ESPN's auction value as a comparator only; every uneven
// trade names its implied drop; a partner search names every player its proposals list, each name
// the bare, path-listed espn.player.name every player name is — changelog §R18, R18-9), E7
// espn_analyze_injury_cascade (vacated opportunity by role affinity, an honest evidence grade,
// `hypothesis_only`, the IR consequence from the STRUCTURED status only, and a claim / pass per
// available beneficiary from E5), E10
// espn_analyze_evidence (structured fields win; outlooks, RSS items and the user's pasted claim enter
// only wrapped — plan 02 §6.4; the result is invariant to the text) and E11
// espn_analyze_league_activity (what rivals did, priority spent, who needs what, who is IR-blocked).
// Also the E5 P1 inputs (usage signals, rival rosters, Sleeper's secondary trend, learned mechanics,
// the FAAB context) the waivers tool adds under `full`.
import { z } from "zod/v4";
import { SCORING_PERIOD_MAX } from "../../config/weeks.js";
import {
  analyzeEvidence,
  analyzeInjuryCascade,
  analyzeLeagueActivity,
  analyzeTrade,
  analyzeWaiversP1,
  claimRuns,
  isEvidenceSource,
  learnWaiverMechanics,
  usageWeekOf,
  type CascadeClaimInput,
  type CascadeTeammate,
  type EvidenceText,
  type FaabContextInput,
  type RivalRoster,
  type SignalInput,
  type TradePlayer,
  type TradeTeam,
  type WaiverP1Request,
} from "../../domain/analytics/phase2.js";
import type { ActivityRequest, ActivityTeam } from "../../domain/analytics/leagueActivity.js";
import type {
  LeagueActivityData,
  NewsItem,
  SeasonReading,
  TradeData,
  UsageGameRow,
  WaiverVerdict,
} from "../../domain/analytics/types.js";
import type {
  WaiverCandidateInput,
  WaiverPlayer,
  WaiverRequest,
} from "../../domain/analytics/waivers.js";
import { CASCADE_PRIORS } from "../../domain/analytics/cascade-priors/index.js";
import {
  drainSteps,
  inTurns,
  runCooperativeSteps,
  turnIfSpent,
} from "../../domain/analytics/cooperative.js";
import {
  CALIBRATION,
  buildCalibrationTable,
  clauseClaims,
  extractClaim,
  nameKeysOf,
  namedIn,
  practiceHistoryClaims,
  warmRulesSteps,
  type CalibrationSource,
  type CalibrationTable,
  type ClaimSignal,
  type NameKeys,
  type RulesV1Claim,
  type ScoredClaim,
  type ScoredClaimType,
} from "../../domain/evidence/index.js";
import { seededRng } from "../../domain/clock.js";
import { auditIr, seatsOf } from "../../domain/league/roster.js";
import { remainingWeeks } from "../../domain/league/rules.js";
import { lockPlan } from "../../domain/league/schedule.js";
import type {
  InjuryStatus,
  PlatformPlayer,
  ProSchedule,
  Roster,
  Standings,
  Transaction,
  UntrustedText,
  Week,
} from "../../domain/league/types.js";
import {
  BOUNDS,
  analyticsFreshnessShape,
  boundedTextSchema,
  detailShape,
  isoInstantSchema,
  playerIdsSchema,
  positionSchema,
  seedSchema,
  singlePlayerSelectorSchema,
  teamIdSchema,
} from "../bounds.js";
import { toDataInputs, wrapUntrusted, type InputStamp } from "../envelope.js";
import { EffError } from "../errors.js";
import { beforeSideEffect, defineTool, type ToolContext, type ToolOutput } from "../define.js";
import {
  REC_INPUTS_TRIM,
  carryOutcome,
  cpuDeadlineOf,
  seedOf,
  waiverPlayerOf,
  type Subject,
} from "./analytics.js";
import {
  canonicalPosition,
  crosswalkOf,
  espnIdOfGsis,
  espnIdOfGsisSelector,
  espnIdsPairedWith,
  isDegradable,
  leagueRef,
  isTeamUnitIdentity,
  newsMatching,
  newsRefsOf,
  newsSelectionOf,
  optionalDataset,
  readOpts,
  rosReadingOf,
  seasonTransactions,
  sessionRefusalOf,
  SESSION_READ_WARNINGS,
  activityLeagueReadsWarning,
  feedCutWarning,
  ACTIVITY_READ_LABEL,
  isOptionalReadFailure,
  unavailableUnlessRefused,
  fallbackWarning,
  type ActivityLeagueRead,
  take,
  teamOf,
  turn,
  withinBudget,
  type FreshnessArgs,
  type RosReading,
} from "./common.js";
import {
  basicsOf,
  meanFinite,
  nflverseTeam,
  receptionPoints,
  required,
  runSeason,
  rzShareOf,
  usageOf,
  usageSteps,
  USAGE_SOURCES,
  valueWeeks,
  type LeagueBasics,
} from "./p1-common.js";
import { crossChecked, integrityModeOf, integritySite } from "../integrity.js";
import { rostersOf } from "./roster.js";
import { universeOf, type UniverseRow } from "./select.js";
import {
  count,
  dist,
  gsisOrNull,
  injuryStatus,
  inputs as inputsSchema,
  iso,
  isoNull,
  playerId,
  playerName,
  position,
  prob,
  probNull,
  rec,
  serverText,
  slotName,
  teamId,
  ut,
  week,
} from "./schemas.js";

// --- shared pieces ----------------------------------------------------------------------------------

const marginalSchema = z.strictObject({ d_p_playoffs: z.number(), d_p_bye: z.number() });
const seedingSchema = z.strictObject({
  mode_used: z.enum(["espn_rule", "points_only", "both"]),
  confirmed: z.boolean(),
});

/** One TradePlayer from a platform record at E1 v1's point estimate over `weeks` (`ros`: valueWeeks). */
export function tradePlayerOf(
  ctx: ToolContext,
  p: PlatformPlayer,
  slotId: number,
  weeks: readonly Week[],
  ros: RosReading | null,
  /** The week ESPN's numbers describe (valueWeeks' `asOf`), whatever weeks are valued. */
  asOf: Week,
): TradePlayer {
  return {
    player_id: p.ref.id,
    gsis_id: crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id,
    name: p.name,
    position: p.position,
    eligible_slot_ids: p.eligible_slot_ids,
    injury_status: p.injury_status,
    slot_id: slotId,
    droppable: p.droppable,
    weekly: valueWeeks(p, weeks, ros, asOf),
    bye_week: p.bye_week,
    auction_value_average: p.ownership?.auction_value_average ?? null,
  };
}

/**
 * Whether an optional read's caller says a session refusal in its own fixed line (E11: `propagate`,
 * its `orRefused`), or leaves it to the call's session line (`absorb`; changelog §R11, R11-4).
 */
type RefusalSaid = "absorb" | "propagate";

/**
 * The standings when this call can read them, or null with what the read failed on (null: the
 * budget, its partial line said by withinBudget): an outage, or a session refusal unless the caller
 * says refusals itself (`propagate`); a bug is INTERNAL (changelog §R11, R11-4). Each caller says
 * what its answer goes without (changelog §R13, R13-2).
 */
async function standingsRead(
  ctx: ToolContext,
  inputs: InputStamp[],
  warnings: string[],
  refusal: RefusalSaid = "absorb",
): Promise<{ readonly standings: Standings | null; readonly failure: unknown }> {
  let failure: unknown = null;
  const got = await withinBudget(
    () => ctx.services.platform.getStandings(leagueRef(ctx), readOpts(ctx)),
    warnings,
  ).catch((e: unknown) => {
    if (refusal === "propagate" && sessionRefusalOf(e) !== null) throw e;
    if (!isOptionalReadFailure(e)) throw e;
    failure = e;
    return null;
  });
  return { standings: got === null ? null : take(ctx, got, inputs), failure };
}

/** The pool page's one request (available players by ESPN's rest-of-season projection). */
function poolPage(ctx: ToolContext, w: Week, limit: number, fresh: FreshnessArgs = {}) {
  return ctx.services.platform.listPlayers(
    leagueRef(ctx),
    { status: "AVAILABLE", position: null, sort: "projection_ros", week: w, injured: null },
    { limit, offset: 0 },
    readOpts(ctx, fresh),
  );
}

/** The pool page (available players by ESPN's rest-of-season projection), or none. */
async function poolOf(
  ctx: ToolContext,
  w: Week,
  inputs: InputStamp[],
  warnings: string[],
  limit = 50,
  refusal: RefusalSaid = "absorb",
): Promise<readonly PlatformPlayer[]> {
  const got = await withinBudget(() => poolPage(ctx, w, limit), warnings).catch((e: unknown) => {
    if (refusal === "propagate" && sessionRefusalOf(e) !== null) throw e;
    if (!isOptionalReadFailure(e)) throw e;
    // never silent: the answer goes without the free-agent pool, so it is partial (plan 07 §2)
    unavailableUnlessRefused(
      e,
      warnings,
      "partial: espn:kona_player_info unavailable: no free-agent pool",
    );
    return null;
  });
  return got === null ? [] : take(ctx, got, inputs).items.filter((p) => p.status !== "ONTEAM");
}

// --- E6 espn_analyze_trade -----------------------------------------------------------------------

const deltaUSchema = z.strictObject({
  me: marginalSchema,
  partner: marginalSchema,
  reading: z.enum(["espn_rule", "points_only", "both"]),
  basis: z.enum(["season_sim", "cold_start"]),
  by_reading: z
    .array(
      z.strictObject({
        seeding_mode: z.enum(["espn_rule", "points_only"]),
        me: marginalSchema,
        partner: marginalSchema,
      }),
    )
    .max(2),
});

/** E6 data (plan 07 E6; TradeData), discriminated on `kind`. */
export const tradeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("evaluation"),
    delta_me: dist,
    delta_partner: dist,
    delta_u: deltaUSchema,
    seeding: seedingSchema,
    weekly_impact: z
      .array(z.strictObject({ week, me: z.number(), partner: z.number() }))
      .max(SCORING_PERIOD_MAX),
    playoff_weeks_impact: z.strictObject({ me: z.number(), partner: z.number() }),
    implied_drop: z
      .strictObject({
        side: z.enum(["me", "partner"]),
        player_id: playerId,
        name: playerName,
        value: z.number(),
        forced: z.boolean(),
      })
      .nullable(),
    health_adjustment: z.strictObject({ me: z.number(), partner: z.number() }),
    bye_conflicts: z
      .array(z.strictObject({ week, player_ids: z.array(playerId).max(20) }))
      .max(SCORING_PERIOD_MAX),
    why_they_accept: z.array(serverText).max(10),
    veto: z
      .strictObject({
        votes_required: count,
        risk: z.enum(["low", "medium", "high"]),
      })
      .nullable(),
    crowd_value_espn: z
      .strictObject({
        auction_value_average: z.strictObject({ give: z.number(), get: z.number() }),
      })
      .nullable(),
    consolidation: z.strictObject({
      is_2_for_1: z.boolean(),
      implied_drop: playerId.nullable(),
    }),
    counters: z
      .array(
        z.strictObject({
          give: z.array(playerId).max(6),
          get: z.array(playerId).max(6),
          delta_me: dist,
          delta_partner: dist,
        }),
      )
      .max(5),
    verdict: z.enum(["accept", "counter", "decline", "fair"]),
    deadline: isoNull,
    rec,
    inputs: inputsSchema,
  }),
  z.strictObject({
    kind: z.literal("partners"),
    partners: z
      .array(
        z.strictObject({
          team_id: teamId,
          name: ut,
          weakest_slot: slotName,
          proposal: z.strictObject({
            give: z.array(playerId).max(BOUNDS.tradeSide.max),
            get: z.array(playerId).max(BOUNDS.tradeSide.max),
          }),
          // the proposal's players named, one per id of give then get, in that order, from the
          // rosters the call read: each name the row's own bare espn.player.name, path-listed by
          // this schema as every player name is (changelog §R18, R18-9; plan 01 §4.4 after A7a)
          players: z
            .array(z.strictObject({ player_id: playerId, name: playerName }))
            .max(2 * BOUNDS.tradeSide.max),
          delta_me: dist,
          delta_partner: dist,
        }),
      )
      .max(BOUNDS.maxPartners.max),
    deadline: isoNull,
    rec: rec.nullable(),
    inputs: inputsSchema,
  }),
]);

/**
 * The best free agents the trade engine may fill a freed seat from (the pool page is sorted by ESPN's
 * rest-of-season projection; a seat is filled from the top, so a short list is the same answer at a
 * fraction of the cost of the whole page).
 */
export const TRADE_WIRE_MAX = 12;

const tradeSideSchema = playerIdsSchema.refine((a) => a.length <= BOUNDS.tradeSide.max, {
  error: "too_big",
});

/** The positions a league starts (its starter and flex slots' eligible positions): E6's needs. */
export function startingPositions(slots: {
  readonly slots: readonly { class: string; eligible_positions: readonly string[] }[];
}): Set<string> {
  const out = new Set<string>();
  for (const s of slots.slots)
    if (s.class === "starter" || s.class === "flex")
      for (const p of s.eligible_positions) out.add(p);
  return out;
}

/** The assumption naming the wire a freed seat is filled from (said whenever one was given). */
export const TRADE_WIRE_ASSUMPTION = Object.freeze({
  text: "a seat the trade frees is filled with the best free agent (FREEAGENT: an instant add) by ESPN's rest-of-season projection; a WAIVERS player needs a claim and is never counted",
  revisit_trigger: "the free-agent pool changes (a waiver run, a drop)",
});

/**
 * The trade data with the wire's assumption on its rec when the engine was given a wire: Δ counts a
 * free-agent fill of every seat the trade frees, and the reader must see which pool that was (the
 * engine states the opposite case itself — "valued at 0 (no free agent to fill it)"). Stage C finding
 * trade-wire-fill-free-waivers.
 */
export function withWireAssumption(data: TradeData, wire: readonly unknown[]): TradeData {
  const rec = data.rec;
  if (wire.length === 0 || rec === null) return data;
  if (rec.assumptions.some((a) => a.text === TRADE_WIRE_ASSUMPTION.text)) return data;
  const withA = { ...rec, assumptions: [...rec.assumptions, TRADE_WIRE_ASSUMPTION] };
  return data.kind === "evaluation" ? { ...data, rec: withA } : { ...data, rec: withA };
}

/** How far a trade accepted now reaches into the current week (tradeReachesWeek). */
export interface TradeWeekReach {
  /** Every player the trade moves can still play the week for his new team. */
  readonly reaches: boolean;
  /** The earliest instant the trade can process: now plus the league's review period. */
  readonly process_at_ms: number;
  /** The review period read (tradeSettings.revisionHours; unknown read as 0). */
  readonly review_hours: number;
  /** The moved players who are locked now or lock before it can process (ids, ascending). */
  readonly blocked: readonly number[];
}

/**
 * Whether a trade accepted now can still change week `week`'s lineups — TradeRequest.weeks starts at
 * "the first week the traded players can play". The trade processes no sooner than the league's
 * review period after now (rules.trade.revision_hours, tradeSettings.revisionHours; unknown read as
 * 0, the earliest it could); a player it moves who is locked (ESPN's lineupLocked, or his lock has
 * passed — lockPlan under the league's lineup lock rule) or locks before it can process plays the
 * week for his old team. An offer (`moved`: the ids it moves) reaches the week only when none of its
 * players is blocked; a partner search (`moved` null: any player may move) only when the trade can
 * process before the week's first lock. Lock instants come from the pro schedule; without it only
 * ESPN's lineupLocked decides. Mid-week, E6 counted the current week's lineup change of players
 * who were locked, and so in the delta, the weekly impact and ΔU's regular-season scaling (Stage C
 * finding trade-locked-week-counted).
 */
export function tradeReachesWeek(o: {
  readonly rosters: readonly Pick<Roster, "entries">[];
  readonly moved: readonly number[] | null;
  readonly schedule: Pick<ProSchedule, "games">;
  readonly week: Week;
  readonly lineupLockType: string | null;
  readonly nowMs: number;
  readonly revisionHours: number | null;
}): TradeWeekReach {
  const hours =
    o.revisionHours !== null && Number.isFinite(o.revisionHours) && o.revisionHours > 0
      ? o.revisionHours
      : 0;
  const processAt = o.nowMs + hours * 3_600_000;
  const moved = o.moved === null ? null : new Set(o.moved);
  const entries = o.rosters
    .flatMap((r) => r.entries)
    .filter((e) => moved === null || moved.has(e.player.ref.id));
  const plan = lockPlan(
    entries.map((e) => ({
      player_id: e.player.ref.id,
      pro_team_id: e.player.pro_team_id,
      lineup_locked: e.lineup_locked,
    })),
    o.schedule,
    o.week,
    o.lineupLockType,
    o.nowMs,
  );
  const lockMs = (x: { readonly lock_at: string | null }): number | null =>
    x.lock_at === null ? null : Date.parse(x.lock_at);
  let blocked: number[];
  if (moved !== null)
    blocked = plan.players
      .filter((x) => {
        const at = lockMs(x);
        return x.locked || (at !== null && at <= processAt);
      })
      .map((x) => x.player_id);
  else {
    // a search: the whole week must still be ahead of the trade's processing
    const first = plan.schedule[0];
    const firstMs = first === undefined ? null : Date.parse(first.lock_at);
    const started = plan.players.filter((x) => x.locked).map((x) => x.player_id);
    blocked =
      started.length > 0
        ? started
        : firstMs !== null && firstMs <= processAt
          ? [...(first?.player_ids ?? [])]
          : [];
  }
  return {
    reaches: blocked.length === 0,
    process_at_ms: processAt,
    review_hours: hours,
    blocked: [...new Set(blocked)].sort((a, b) => a - b),
  };
}

/** The assumption naming a current week the trade cannot reach (said whenever one is left out). */
export function tradeWeekAssumption(
  week: Week,
  reach: TradeWeekReach,
  offer: boolean,
): { readonly text: string; readonly revisit_trigger: string } {
  return {
    text: offer
      ? `week ${String(week)} not counted: ${String(reach.blocked.length)} of the traded players are locked or lock before the trade can process (review period ${String(reach.review_hours)} h) and play it for their current team; the value weeks start at week ${String(week + 1)}`
      : `week ${String(week)} not counted: its games lock before a trade accepted now can process (review period ${String(reach.review_hours)} h); the value weeks start at week ${String(week + 1)}`,
    revisit_trigger: "a new scoring period starts",
  };
}

/** The trade data with one more assumption on its rec (never twice). */
export function withTradeAssumption(
  data: TradeData,
  a: { readonly text: string; readonly revisit_trigger: string },
): TradeData {
  const rec = data.rec;
  if (rec === null || rec.assumptions.some((x) => x.text === a.text)) return data;
  const withA = { ...rec, assumptions: [...rec.assumptions, a] };
  return data.kind === "evaluation" ? { ...data, rec: withA } : { ...data, rec: withA };
}

// PHASE W SEAM — NOT IMPLEMENTED (plan 10 §3.W; owner decision D11): a write module would let the
// user act on an accepted evaluation through its trade prepare/commit pair (plan 07 §3.F F5–F6, the
// later gate). Nothing here prepares, proposes or sends a trade: the evaluation is read-only and the
// user makes any offer in the ESPN app.

/** E6 `espn_analyze_trade`. */
export const analyzeTradeTool = defineTool({
  name: "espn_analyze_trade",
  description:
    "Evaluate a trade offer for both sides (lineup-point change, change in playoff odds under the seeding reading, implied drop, veto, deadline) or find partners.",
  input: z
    .strictObject({
      team_id: teamIdSchema.optional(),
      offer: z
        .strictObject({
          partner_team_id: teamIdSchema,
          give: tradeSideSchema,
          get: tradeSideSchema,
        })
        .optional(),
      find_partners: z
        .strictObject({
          need_position: positionSchema,
          max_partners: z
            .number()
            .int()
            .min(BOUNDS.maxPartners.min)
            .max(BOUNDS.maxPartners.max)
            .default(BOUNDS.maxPartners.default),
        })
        .optional(),
      horizon: z.enum(["ros", "playoffs"]).default("ros"),
      risk: z.enum(["auto", "variance", "floor"]).default("auto"),
      seeding_mode: z.enum(["config", "both"]).default("config"),
      seed: seedSchema.optional(),
      ...analyticsFreshnessShape,
      ...detailShape,
    })
    .refine((a) => (a.offer === undefined) !== (a.find_partners === undefined), {
      error: "offer_xor_find_partners",
      path: ["offer"],
    }),
  data: tradeSchema,
  budget: "analytics",
  opaqueInput: {
    offer: "{partner_team_id, give:[<=6 player_ids], get:[<=6 player_ids]}",
    find_partners: "{need_position, max_partners 1-4}",
  },
  run: async (args, ctx): Promise<ToolOutput<TradeData>> => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const b = await basicsOf(ctx, inputs, args);
    const me = teamOf(b.league, args.team_id);
    // the engine matches need_position to a player's position exactly: the argument in the league's
    // spelling of a position it starts, else VALIDATION — never partners [] with a "no partner
    // gains" verdict for `rb` or `FLEX` (Stage C finding players-position-filter-unvalidated)
    const findPartners =
      args.find_partners === undefined
        ? null
        : {
            ...args.find_partners,
            need_position: canonicalPosition(
              args.find_partners.need_position,
              startingPositions(b.slots),
              "find_partners.need_position",
            ),
          };
    const allWeeks = remainingWeeks(b.rules.playoffs, b.w);
    if (allWeeks.length === 0)
      throw new EffError("VALIDATION", { field: "offer", reason: "season_over" });
    const rosters = await required(() =>
      rostersOf(ctx, b.w, inputs, warnings, args, me, integritySite(ctx, "analyze_trade")),
    );
    const mine = rosters.find((r) => r.team.team_id === me);
    if (mine === undefined) throw new EffError("NOT_FOUND");
    // ESPN's ROS total read as E1 reads it (Stage C finding projection-ros-includes-week18)
    const ros = await rosReadingOf(
      ctx,
      b.league.ref.season,
      inputs,
      warnings,
      args.allow_stale === true,
    );
    if (args.offer !== undefined) {
      const partner = rosters.find((r) => r.team.team_id === args.offer?.partner_team_id);
      if (partner === undefined || args.offer.partner_team_id === me)
        throw new EffError("NOT_FOUND", { field: "offer.partner_team_id", reason: "not_found" });
      const mineIds = new Set(mine.entries.map((e) => e.player.ref.id));
      const theirIds = new Set(partner.entries.map((e) => e.player.ref.id));
      if (!args.offer.give.every((id) => mineIds.has(id)))
        throw new EffError("VALIDATION", { field: "offer.give", reason: "not_on_my_roster" });
      if (!args.offer.get.every((id) => theirIds.has(id)))
        throw new EffError("VALIDATION", { field: "offer.get", reason: "not_on_partner_roster" });
    }
    // the value weeks start at the first week the trade can still change: this week only when a
    // trade accepted now processes before the moved players lock (tradeReachesWeek)
    const reach = tradeReachesWeek({
      rosters,
      moved: args.offer === undefined ? null : [...args.offer.give, ...args.offer.get],
      schedule: ros?.schedule ?? { games: [] },
      week: b.w,
      lineupLockType: b.slots.lineup_lock_type,
      nowMs: ctx.nowMs,
      revisionHours: b.rules.trade.revision_hours,
    });
    const weeks = reach.reaches ? allWeeks : allWeeks.filter((w) => w > b.w);
    if (weeks.length === 0)
      throw new EffError("VALIDATION", { field: "offer", reason: "season_over" });
    const weekNote = reach.reaches
      ? null
      : tradeWeekAssumption(b.w, reach, args.offer !== undefined);
    if (weekNote !== null)
      warnings.push(
        `week ${String(b.w)} not counted: a trade accepted now cannot reach its lineups (locks, review period)`,
      );
    const seed = seedOf(
      ctx,
      args.seed,
      ["e6", b.league.ref.season, b.w, me, b.settings.settings_hash].join("|"),
    );
    // each side's season readings (marginal values on) for ΔU: me and the partner only
    let mFailure: unknown = null;
    const mGot = await withinBudget(
      () => ctx.services.platform.getMatchups(leagueRef(ctx), readOpts(ctx, args)),
      warnings,
    ).catch((e: unknown) => {
      if (!isOptionalReadFailure(e)) throw e;
      mFailure = e;
      return null;
    });
    const { standings, failure: stFailure } = await standingsRead(ctx, inputs, warnings);
    // a deadline-stopped season run gives ΔU from fewer paths: its warning and flag reach the envelope
    const sims = { partial: false };
    // the readings with the weeks their +3 ppw marginal spans (the simulator's horizon: the as-of
    // week's undecided matchup counts there even when the trade cannot reach it — ΔU divides by it)
    const readingsFor = async (team: number) => {
      if (mGot === null) return null;
      const out = await runSeason(ctx, {
        league: b.league,
        rules: b.rules,
        matchups: take(ctx, mGot, inputs),
        standings,
        me: team,
        w: b.w,
        seed: seed + team,
        seeding_mode: args.seeding_mode === "both" ? "both" : ctx.services.seedingMode,
        n_sims: BOUNDS.nSims.default,
        marginal: true,
        through_playoffs: true,
      });
      if (carryOutcome(out, warnings)) sims.partial = true;
      return out === null ? null : { readings: out.data.readings, weeks: out.marginal_weeks };
    };
    const aliveOf = (readings: readonly SeasonReading[] | null): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const x of readings?.[0]?.p_alive_by_week ?? [])
        if (b.rules.playoffs.playoff_weeks.includes(x.week)) out[String(x.week)] = x.p;
      return out;
    };
    const partnerId = args.offer?.partner_team_id ?? null;
    // every rostered player's record (a crosswalk read, his value weeks) a player a step, the turn
    // given up between two once the slice has spent its share (turnIfSpent): all teams' players
    // mapped in one synchronous stretch (145 on fx-10h, ~3 store statements each) set trade's
    // 22–24 ms run on the CPU on the Linux CI runner, past plan 03 §1.2's 20 ms batch (the round-4b
    // review's F1; the latency suite's per-tool notice). The records are the same, in the same order
    const playersOf = async (
      entries: readonly { readonly player: PlatformPlayer; readonly slot_id: number }[],
    ): Promise<TradePlayer[]> => {
      const out: TradePlayer[] = [];
      for (const e of entries) {
        out.push(tradePlayerOf(ctx, e.player, e.slot_id, weeks, ros, b.w));
        await turnIfSpent();
      }
      return out;
    };
    const teamOfRoster = async (r: Roster, withReadings: boolean): Promise<TradeTeam> => {
      const sim = withReadings ? await readingsFor(r.team.team_id) : null;
      const readings = sim?.readings ?? null;
      return {
        team_id: r.team.team_id,
        name: r.team_name,
        players: await playersOf(r.entries),
        readings,
        alive_by_week: aliveOf(readings),
        ...(sim === null ? {} : { marginal_weeks: sim.weeks }),
      };
    };
    const meTeam = await teamOfRoster(mine, args.offer !== undefined);
    const others: TradeTeam[] = [];
    for (const r of rosters)
      if (r.team.team_id !== me) others.push(await teamOfRoster(r, r.team.team_id === partnerId));
    // by cause (changelog §R12, R12-4): "not read" when the session refused the matchups, which
    // the call's session line says
    if (args.offer !== undefined && mGot === null)
      warnings.push(
        fallbackWarning(mFailure, "season simulation", "ΔU from the cold-start PF-per-win rate"),
      );
    // the offer's season simulation without the standings reads the season from the results (no
    // divisions), said by cause (changelog §R13, R13-2)
    if (args.offer !== undefined && mGot !== null && standings === null)
      warnings.push(fallbackWarning(stFailure, "standings", "the season read from the results"));
    if (args.risk !== "auto")
      warnings.push(
        "risk preference is not modelled: Δ and its [p10, p90] interval are reported for you to weigh",
      );
    const poolFrom = inputs.length;
    const poolRead = await poolOf(ctx, b.w, inputs, warnings);
    // roadmap C7 Stage B: X1, the pool against the rosters — a rostered player the pool lists as a
    // FREEAGENT would be counted below as a free add. EFF_INTEGRITY log/warn only: under `off` nothing
    // runs and the page is used as read. The rosters were already used above (`used`: never re-read
    // here); a stale pool is re-read under the reserve rule, and nothing upstream follows it (0)
    const pool =
      integrityModeOf(ctx) === "off"
        ? poolRead
        : (
            await crossChecked(
              ctx,
              b.w,
              rosters,
              {
                players: poolRead,
                from: poolFrom,
                to: inputs.length,
                pages: 1,
                reread: async (into) =>
                  take(
                    ctx,
                    await poolPage(ctx, b.w, 50, { force_refresh: true }),
                    into,
                  ).items.filter((p) => p.status !== "ONTEAM"),
              },
              inputs,
              { reserve: () => 0 },
              args,
              { rosters: "used" },
            )
          ).pool;
    // a seat the trade frees is filled as an instant, certain, free add: only a FREEAGENT is one.
    // A WAIVERS player needs a claim (a priority cost, a rival's competing claim, a run that may
    // not reach this week) — counted as a free add before, he made "give both my QBs for an RB" look
    // fair when the pool held no free-agent QB at all (Stage C finding trade-wire-fill-free-waivers)
    const wire = pool.filter((p) => p.status === "FREEAGENT").slice(0, TRADE_WIRE_MAX);
    const freeAgents = await playersOf(wire.map((p) => ({ player: p, slot_id: 20 })));
    // the loop runs before the engine
    await turn();
    const out = await analyzeTrade({
      roster: b.slots,
      rules: b.rules,
      weeks,
      // the week every player was read for: his ESPN status describes it, not the first value week
      as_of_week: b.w,
      me: meTeam,
      teams: others,
      offer: args.offer ?? null,
      find_partners: findPartners,
      horizon: args.horizon,
      seeding_mode: args.seeding_mode,
      seeding_config: {
        mode: ctx.services.seedingMode,
        confirmed_at: ctx.services.seedingConfirmedAt,
      },
      free_agents: freeAgents,
      clock: ctx.services.clock,
      pacer: ctx.pacer,
      rng: seededRng(seed),
      // one 8 s CPU budget per call: the season runs above already spent theirs (Stage C)
      deadline_ms: cpuDeadlineOf(ctx),
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    if (out.data.kind === "evaluation" && !out.data.seeding.confirmed)
      warnings.push("seeding reading not confirmed: run the onboard Skill (eff setup --seeding)");
    const wired: TradeData = withWireAssumption(
      { ...out.data, inputs: toDataInputs(inputs, ctx.nowMs) },
      wire,
    );
    const data = weekNote === null ? wired : withTradeAssumption(wired, weekNote);
    return {
      data,
      inputs,
      warnings: [...warnings, ...out.warnings],
      estimate: true,
      partial:
        sims.partial || out.partial === true || warnings.some((x) => x.startsWith("partial:")),
      listKey: data.kind === "evaluation" ? "counters" : "partners",
      // the partner search's budget step before its partners are halved (changelog §R18, R18-9):
      // the rec's confidence inputs go first, as in every analytics answer (data.inputs carries
      // them), so four partners whose every player is named fit whole at the search's reach
      ...(data.kind === "partners" ? { trims: [REC_INPUTS_TRIM] } : {}),
      week: b.w,
    };
  },
});

// --- E7 espn_analyze_injury_cascade --------------------------------------------------------------

const poolStatus = z.enum(["FREEAGENT", "WAIVERS", "ONTEAM"]);

/** E7 data (plan 07 E7; InjuryCascadeData). */
export const cascadeSchema = z.strictObject({
  injured: z.strictObject({
    player_id: playerId.nullable(),
    gsis_id: gsisOrNull,
    name: playerName,
    nfl_team: z
      .string()
      .regex(/^[A-Z]{2,4}$/)
      .nullable(),
    position,
    injury_status: injuryStatus,
  }),
  expected_weeks: z.strictObject({
    p25: z.number(),
    p50: z.number(),
    p75: z.number(),
    basis: z.enum(["report", "prior"]),
  }),
  beneficiaries: z
    .array(
      z.strictObject({
        player_id: playerId.nullable(),
        gsis_id: gsisOrNull,
        name: playerName,
        delta_opportunity: z.strictObject({
          targets: z.number(),
          carries: z.number(),
          rz: z.number(),
        }),
        delta_proj_by_week: z
          .array(z.strictObject({ week, delta: z.number() }))
          .max(SCORING_PERIOD_MAX),
        p_role_holds: prob,
        evidence: z.strictObject({
          team_games: count,
          usage_confirmed: z.boolean(),
          market_move: z.number().nullable(),
        }),
        availability: z.strictObject({
          status: poolStatus.nullable(),
          waiver_process_date: isoNull,
        }),
        verdict: z.enum(["claim", "pass", "marginal", "fa_add_now", "fa_add_after_run"]).nullable(),
      }),
    )
    .max(20),
  team_volume_change: z.strictObject({ implied_total_delta: z.number().nullable() }),
  vacated: z.strictObject({ targets: z.number(), carries: z.number(), rz: z.number() }),
  returning_ramp: z.strictObject({ weeks: z.number(), factor: z.number() }),
  ir_consequence: z
    .strictObject({
      on_my_roster: z.boolean(),
      ir_eligible: z.boolean(),
      move: z.strictObject({ from_slot: slotName, to: z.literal("IR") }).nullable(),
      frees_bench_slot: z.boolean(),
    })
    .nullable(),
  pass_down_back_note: serverText.nullable(),
  hypothesis_only: z.boolean(),
  rec,
  inputs: inputsSchema,
});

/** The NFL team's players in the player index, by ownership, the injured player first. */
function teamPlayerIds(rows: readonly UniverseRow[], proTeamId: number, injured: number): number[] {
  const ids = rows
    .filter((r) => r.pro_team_id === proTeamId && r.espn_id > 0 && r.espn_id !== injured)
    .filter((r) => [1, 2, 3, 4].includes(r.position_id))
    .sort((a, b) => (b.percent_owned ?? 0) - (a.percent_owned ?? 0) || a.espn_id - b.espn_id)
    .slice(0, 24)
    .map((r) => r.espn_id);
  return [injured, ...ids];
}

/** Shares of a set of games (target share from nflverse; carry share against the listed carriers). */
function sharesOf(
  games: readonly UsageGameRow[],
  teamCarries: ReadonlyMap<number, number>,
): {
  target_share: number | null;
  carry_share: number | null;
  rz_share: number | null;
  snap_pct: number | null;
} {
  return {
    target_share: meanFinite(games.map((g) => g.target_share)),
    carry_share: meanFinite(
      games.map((g) => {
        const t = teamCarries.get(g.week) ?? 0;
        return g.carries === null || !(t > 0) ? null : g.carries / t;
      }),
    ),
    rz_share: rzShareOf(games),
    snap_pct: meanFinite(games.map((g) => g.snap_pct)),
  };
}

/** E5 verdicts for the available beneficiaries (the cascade's injected evaluator). */
async function waiverVerdicts(
  ctx: ToolContext,
  b: LeagueBasics,
  mine: Roster,
  rosters: readonly Roster[],
  standings: Standings | null,
  weeks: readonly Week[],
  teammates: ReadonlyMap<number, PlatformPlayer>,
  list: readonly CascadeClaimInput[],
  ros: RosReading | null,
  warnings: string[],
): Promise<ReadonlyMap<number, WaiverVerdict>> {
  const out = new Map<number, WaiverVerdict>();
  const gsis = (p: PlatformPlayer): string | null =>
    crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id;
  // E5's players are built a candidate, my roster and a rival's roster at a time, and the turn ends
  // between two once the slice has spent its share (turnIfSpent): the cascade's claim evaluation ran
  // them all and E5's first slice in one turn, 13–15 ms of CPU by round 3's turn profiler
  // (changelog §R10 timing items); the request is the one the synchronous build gave
  const candidates: WaiverCandidateInput[] = [];
  for (const c of list) {
    const p = teammates.get(c.player_id);
    if (p === undefined || c.status === "ONTEAM") continue;
    await turnIfSpent();
    const base = waiverPlayerOf(p, 20, false, weeks, gsis(p), ros, b.w);
    const delta = new Map(c.delta_proj_by_week.map((x) => [x.week, x.delta]));
    candidates.push({
      ...base,
      weekly: weeks.map((w, i) => Math.max(0, (base.weekly[i] ?? 0) + (delta.get(w) ?? 0))),
      status: c.status === "WAIVERS" ? "WAIVERS" : "FREEAGENT",
      waiver_process_date: p.waiver_process_date,
      percent_change: p.ownership?.percent_change ?? null,
    });
  }
  if (candidates.length === 0) return out;
  const me = mine.team.team_id;
  await turnIfSpent();
  const base = waiverBase(ctx, b, mine, rosters, standings, weeks, ros);
  const rivals: RivalRoster[] = [];
  for (const r of rivalsOf(rosters, me)) {
    await turnIfSpent();
    rivals.push(rivalRosterOf(ctx, r, weeks, ros, b.w));
  }
  await turnIfSpent();
  const req: WaiverP1Request = {
    ...base,
    candidates: candidates.slice(0, BOUNDS.waiverCandidates.max),
    value_basis: "ensemble",
    rival_rosters: rivals,
    deadline_ms: cpuDeadlineOf(ctx),
  };
  const res = await analyzeWaiversP1(req);
  // a deadline-stopped claim evaluation reaches the cascade's envelope (its flag and its line)
  for (const w of res.warnings)
    if (w.startsWith("partial:") && !warnings.includes(w)) warnings.push(w);
  for (const c of res.data.candidates) out.set(c.player_id, c.verdict);
  return out;
}

/**
 * The P0 waiver request's shared part (my roster, rivals, k, rules) for a set of weeks; `ros` reads
 * ESPN's ROS total as E1 does and carries the pro schedule the claim timing reads (Stage C).
 */
export function waiverBase(
  ctx: ToolContext,
  b: LeagueBasics,
  mine: Roster,
  rosters: readonly Roster[],
  standings: Standings | null,
  weeks: readonly Week[],
  ros: RosReading | null,
): Omit<WaiverRequest, "candidates"> {
  const me = mine.team.team_id;
  const gsis = (p: PlatformPlayer): string | null =>
    crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id;
  return {
    roster: b.slots,
    rules: b.rules,
    league_size: b.league.size,
    week: b.w,
    weeks,
    mine: mine.entries.map((e) =>
      waiverPlayerOf(e.player, e.slot_id, e.lineup_locked, weeks, gsis(e.player), ros, b.w),
    ),
    k: standings?.teams.find((t) => t.team_id === me)?.waiver_rank ?? null,
    rivals: (standings?.teams ?? [])
      .filter((t) => t.team_id !== me)
      .map((t) => {
        const r = rosters.find((x) => x.team.team_id === t.team_id);
        return {
          team_id: t.team_id,
          waiver_rank: t.waiver_rank,
          ir_blocked: r === undefined ? false : auditIr(seatsOf(r), b.slots).invalid,
        };
      }),
    settings: b.settings,
    schedule: ros?.schedule ?? null,
    clock: ctx.services.clock,
    pacer: ctx.pacer,
    // roadmap C17 Stage B: the cascade's claim verdicts spread at the same tuned position_cv as
    // espn_analyze_waivers (none applied: the shipped CVs, so the served output is unchanged)
    cv_overrides: ctx.options.tuned?.values ?? null,
  };
}

/** Every rival's roster as E5 players (each rival's own lineup gain — research 05 §1.3). */
export function rivalRosters(
  ctx: ToolContext,
  rosters: readonly Roster[],
  me: number,
  weeks: readonly Week[],
  ros: RosReading | null,
  /** The week ESPN's numbers describe (waiverPlayerOf's `asOf`). */
  asOf: Week,
): RivalRoster[] {
  return rivalsOf(rosters, me).map((r) => rivalRosterOf(ctx, r, weeks, ros, asOf));
}

/** The rosters of every team but mine, in their order. */
const rivalsOf = (rosters: readonly Roster[], me: number): Roster[] =>
  rosters.filter((r) => r.team.team_id !== me);

/** One rival's roster as E5 players (rivalRosters, a roster at a time). */
function rivalRosterOf(
  ctx: ToolContext,
  r: Roster,
  weeks: readonly Week[],
  ros: RosReading | null,
  asOf: Week,
): RivalRoster {
  return {
    team_id: r.team.team_id,
    players: r.entries.map((e) =>
      waiverPlayerOf(
        e.player,
        e.slot_id,
        e.lineup_locked,
        weeks,
        crosswalkOf(ctx, e.player.ref.id, e.player.position_id).gsis_id,
        ros,
        asOf,
      ),
    ),
  };
}

/** The single player a selector names (one cached filterIds read). */
async function singlePlayer(
  ctx: ToolContext,
  sel: z.output<typeof singlePlayerSelectorSchema>,
  w: Week,
  inputs: InputStamp[],
  warnings: string[],
  extra: readonly number[] = [],
): Promise<{ readonly player: PlatformPlayer; readonly others: readonly PlatformPlayer[] }> {
  let id: number | undefined;
  if ("player_ids" in sel) id = sel.player_ids[0];
  else {
    // the gsis id's ONE current pair (a tie is VALIDATION gsis_ambiguous: name him by player_ids)
    const g = sel.gsis_ids[0];
    id = g === undefined ? undefined : espnIdOfGsisSelector(ctx, g, warnings);
  }
  if (id === undefined) throw new EffError("NOT_FOUND");
  const ids = [id, ...extra.filter((x) => x !== id)].slice(0, 50);
  const got = await required(() =>
    ctx.services.platform.getPlayers(
      leagueRef(ctx),
      ids.map((x) => ({ platform: "espn" as const, id: x })),
      w,
      readOpts(ctx),
    ),
  );
  const list = take(ctx, got, inputs);
  const player = list.find((p) => p.ref.id === id);
  if (player === undefined) throw new EffError("NOT_FOUND");
  return { player, others: list.filter((p) => p.ref.id !== id) };
}

/** E7 `espn_analyze_injury_cascade`. */
export const analyzeInjuryCascadeTool = defineTool({
  name: "espn_analyze_injury_cascade",
  description:
    "Who gains when a player is out: beneficiaries by role affinity with timing and an evidence grade, the IR consequence for my roster, a claim/pass each.",
  input: z.strictObject({
    player: singlePlayerSelectorSchema,
    assume_weeks_out: z
      .number()
      .int()
      .min(BOUNDS.assumeWeeksOut.min)
      .max(BOUNDS.assumeWeeksOut.max)
      .nullable()
      .optional(),
    ...analyticsFreshnessShape,
    ...detailShape,
  }),
  data: cascadeSchema,
  budget: "analytics",
  opaqueInput: { player: "exactly one of {player_ids:[id]} or {gsis_ids:[id]}" },
  run: async (args, ctx) => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const allowStale = args.allow_stale === true;
    const b = await basicsOf(ctx, inputs, args);
    const season = b.league.ref.season;
    // the injured player's NFL team from the local index first, so ONE filterIds read covers the room
    let first: number | undefined;
    if ("player_ids" in args.player) first = args.player.player_ids[0];
    else {
      const g = args.player.gsis_ids[0];
      first = g === undefined ? undefined : (espnIdOfGsis(ctx, g, warnings) ?? undefined);
    }
    const index = await universeOf(ctx, season, inputs, warnings);
    await turn();
    const teamId0 = index.find((r) => r.espn_id === first)?.pro_team_id ?? 0;
    const room = first === undefined || teamId0 <= 0 ? [] : teamPlayerIds(index, teamId0, first);
    const { player: inj, others } = await singlePlayer(
      ctx,
      args.player,
      b.w,
      inputs,
      warnings,
      room,
    );
    if (inj.pro_team_id <= 0)
      throw new EffError("VALIDATION", { field: "player", reason: "no_nfl_team" });
    const teammates = others.filter(
      (p) => p.pro_team_id === inj.pro_team_id && ["QB", "RB", "WR", "TE"].includes(p.position),
    );
    if (teammates.length === 0)
      warnings.push("no teammates in the local player index: run eff refresh espn:players");
    const weeks = remainingWeeks(b.rules.playoffs, b.w).slice(0, SCORING_PERIOD_MAX);
    if (weeks.length === 0)
      throw new EffError("VALIDATION", { field: "player", reason: "season_over" });
    // ESPN's ROS total read as E1 reads it (Stage C finding projection-ros-includes-week18)
    const ros = await rosReadingOf(ctx, season, inputs, warnings, allowStale);
    const subjects: Subject[] = [inj, ...teammates].map((p) => ({
      p,
      gsis: crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id,
    }));
    await turn();
    const now = usageOf(
      ctx,
      subjects,
      season,
      Array.from({ length: b.w }, (_, i) => i + 1),
      b.settings,
      allowStale,
      inputs,
    );
    await turn();
    const prior = usageOf(
      ctx,
      subjects,
      season - 1,
      Array.from({ length: BOUNDS.week.max }, (_, i) => i + 1),
      b.settings,
      allowStale,
      [],
    );
    const games = (id: number, prev: boolean): readonly UsageGameRow[] =>
      (prev ? prior : now).byId.get(id)?.games ?? [];
    // the team's carries per week (the listed carriers) — the carry share's denominator
    const carriesBy = (prev: boolean): Map<number, number> => {
      const m = new Map<number, number>();
      for (const s of subjects)
        for (const g of games(s.p.ref.id, prev))
          m.set(g.week, (m.get(g.week) ?? 0) + (g.carries ?? 0));
      return m;
    };
    const tcNow = carriesBy(false);
    const tcPrior = carriesBy(true);
    const injWeeks = new Set(games(inj.ref.id, false).map((g) => g.week));
    const injWeeksPrior = new Set(games(inj.ref.id, true).map((g) => g.week));
    const injShares = sharesOf(games(inj.ref.id, false).slice(-4), tcNow);
    // team games without the starter: weeks a teammate played and he did not (this and last season)
    const teamWeeks = new Set(
      subjects.slice(1).flatMap((s) => games(s.p.ref.id, false).map((g) => g.week)),
    );
    const teamWeeksPrior = new Set(
      subjects.slice(1).flatMap((s) => games(s.p.ref.id, true).map((g) => g.week)),
    );
    const without = [...teamWeeks].filter((x) => !injWeeks.has(x) && injWeeks.size > 0);
    const withoutPrior = [...teamWeeksPrior].filter(
      (x) => !injWeeksPrior.has(x) && injWeeksPrior.size > 0,
    );
    // per-game team volume: targets from nflverse target shares, carries from the listed carriers
    const targetsBy = new Map<number, number[]>();
    for (const s of subjects)
      for (const g of games(s.p.ref.id, false))
        if (g.targets !== null && g.target_share !== null && g.target_share >= 0.05)
          targetsBy.set(g.week, [...(targetsBy.get(g.week) ?? []), g.targets / g.target_share]);
    const median = (xs: number[]): number => {
      const s = [...xs].sort((a, c) => a - c);
      return s[Math.floor(s.length / 2)] ?? 0;
    };
    const teamTargets = meanFinite([...targetsBy.values()].map(median)) ?? 0;
    const teamCarries = meanFinite([...tcNow.values()]) ?? 0;
    // the team's red-zone opportunities per game (nflverse pbp, the weeks it covers)
    const rzByWeek = new Map<number, number>();
    for (const s of subjects)
      for (const g of games(s.p.ref.id, false))
        if (g.rz_team !== null && g.rz_team !== undefined) rzByWeek.set(g.week, g.rz_team);
    const teamRz = meanFinite([...rzByWeek.values()]) ?? 0;
    // the depth chart's rank of each teammate at his own position (the cascade's receiver role rule
    // reads it — plan 10 C6; cascade-priors/predict.ts): the newest snapshot of his team's chart
    const injTeam = nflverseTeam(inj.pro_team);
    const depthRankOf = new Map<number, number>();
    const mateById = new Map(teammates.map((p) => [p.ref.id, p]));
    if (injTeam !== null) {
      await turn();
      const dc = ctx.services.datasets.depthCharts.chart(season, [injTeam]);
      const di = optionalDataset(dc, ctx, allowStale);
      if (di !== null) {
        inputs.push(di);
        const byGsis = new Map(subjects.map((s) => [s.gsis, s.p]));
        for (const row of dc.rows) {
          const pl =
            (row.espn_id === null ? undefined : mateById.get(row.espn_id)) ??
            (row.gsis_id === null ? undefined : byGsis.get(row.gsis_id));
          if (pl === undefined) continue;
          if (row.pos_abb !== pl.position) continue;
          const cur = depthRankOf.get(pl.ref.id);
          if (cur === undefined || row.rank < cur) depthRankOf.set(pl.ref.id, row.rank);
        }
      } else warnings.push("nflverse:depth_charts not loaded: the receiver role rule reads usage");
    }
    const cascadeMates: CascadeTeammate[] = teammates.map((p) => {
      const g = games(p.ref.id, false);
      const gp = games(p.ref.id, true);
      const withStarter = g.filter((x) => injWeeks.has(x.week)).slice(-4);
      const w0 = [
        ...g.filter((x) => without.includes(x.week)),
        ...gp.filter((x) => withoutPrior.includes(x.week)),
      ];
      const latest = g[g.length - 1];
      const usage = sharesOf(withStarter.length > 0 ? withStarter : g.slice(-4), tcNow);
      return {
        player_id: p.ref.id,
        gsis_id: crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id,
        name: p.name,
        position: p.position,
        injury_status: p.injury_status,
        usage,
        recent: latest === undefined ? null : sharesOf([latest], tcNow),
        without_starter:
          w0.length === 0
            ? null
            : (() => {
                const s = sharesOf(w0, new Map([...tcNow, ...tcPrior]));
                return {
                  target_share: s.target_share,
                  carry_share: s.carry_share,
                  rz_share: s.rz_share,
                };
              })(),
        percent_change: p.ownership?.percent_change ?? null,
        availability: { status: p.status, waiver_process_date: p.waiver_process_date },
        weekly: valueWeeks(p, weeks, ros, b.w),
        depth_rank: depthRankOf.get(p.ref.id) ?? null,
      };
    });
    const myTeam = b.league.my_team?.team_id ?? null;
    const rostersRead = { refused: false };
    const rosters = await withinBudget(
      () =>
        rostersOf(
          ctx,
          b.w,
          inputs,
          warnings,
          args,
          myTeam,
          integritySite(ctx, "analyze_injury_cascade"),
        ),
      warnings,
    ).catch((e: unknown) => {
      if (!isOptionalReadFailure(e)) throw e;
      // a refusal is said by the call's session line, never as unavailable (changelog §R11, R11-4)
      rostersRead.refused = sessionRefusalOf(e) !== null;
      return null;
    });
    const mine = rosters?.find((r) => r.team.team_id === myTeam) ?? null;
    const myEntry = mine?.entries.find((e) => e.player.ref.id === inj.ref.id) ?? null;
    const { standings, failure: stFailure } = await standingsRead(ctx, inputs, warnings);
    const nfl = ctx.services.datasets.nflGames.games(season, [b.w]);
    const nflIn = optionalDataset(nfl, ctx, allowStale);
    if (nflIn !== null) inputs.push(nflIn);
    const team = nflverseTeam(inj.pro_team);
    const game = nfl.rows.find((g) => g.home === team || g.away === team);
    const impliedNow =
      game?.lines === null || game === undefined
        ? null
        : game.home === team
          ? game.lines.implied.home
          : game.lines.implied.away;
    const tmById = new Map(teammates.map((p) => [p.ref.id, p]));
    // whether E5 priced a claim verdict: the standings reach the answer only through it
    const claims = { priced: false };
    await turn();
    const out = await analyzeInjuryCascade({
      injured: {
        player_id: inj.ref.id,
        gsis_id: subjects[0]?.gsis ?? null,
        name: inj.name,
        nfl_team: inj.pro_team,
        position: inj.position,
        injury_status: inj.injury_status,
        usage: {
          target_share: injShares.target_share,
          carry_share: injShares.carry_share,
          rz_share: injShares.rz_share,
        },
        weekly: valueWeeks(inj, weeks, ros, b.w),
        mine:
          myEntry === null
            ? null
            : { slot_id: myEntry.slot_id, eligible_slot_ids: inj.eligible_slot_ids },
      },
      teammates: cascadeMates.slice(0, 40),
      // cascade v2 (plan 10 §3.3, C6): the redistribution prior table from pbp history
      priors: CASCADE_PRIORS,
      team_volume: { targets: teamTargets, carries: teamCarries, rz: teamRz },
      team_games_without: without.length + withoutPrior.length,
      weeks,
      ...(args.assume_weeks_out === undefined ? {} : { assume_weeks_out: args.assume_weeks_out }),
      reception_points: receptionPoints(b.settings, 2),
      implied_total: { before: null, now: impliedNow },
      my_roster:
        mine === null || myEntry === null ? null : { roster: b.slots, seats: seatsOf(mine) },
      ...(mine === null
        ? {}
        : {
            evaluate_claims: async (list: readonly CascadeClaimInput[]) => {
              const verdicts = await waiverVerdicts(
                ctx,
                b,
                mine,
                rosters ?? [],
                standings,
                weeks,
                tmById,
                list,
                ros,
                warnings,
              );
              if (verdicts.size > 0) claims.priced = true;
              return verdicts;
            },
          }),
      clock: ctx.services.clock,
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    if (mine === null && !rostersRead.refused)
      warnings.push("my roster unavailable: claim/pass verdicts are null");
    // the claim/pass verdicts are E5's, priced at my waiver rank: without the standings at the
    // cold-start rank, said by cause (changelog §R13, R13-2) — only where a verdict was priced (no
    // free-agent or waivers beneficiary: the standings changed nothing; the R13 verifier's F4)
    if (claims.priced && standings === null)
      warnings.push(
        fallbackWarning(
          stFailure,
          "standings",
          "waiver rank unknown (cold-start premium at k = N/2)",
        ),
      );
    if (rzByWeek.size === 0)
      warnings.push("nflverse:pbp does not cover these weeks: the red-zone components are 0");
    return {
      data: { ...out.data, inputs: toDataInputs(inputs, ctx.nowMs) },
      inputs,
      warnings: [...warnings, ...out.warnings],
      estimate: true,
      partial: warnings.some((x) => x.startsWith("partial:")),
      listKey: "beneficiaries",
      week: b.w,
    };
  },
});

// --- E10 espn_analyze_evidence -------------------------------------------------------------------

/** The official practice report's seed (constant; built once per process). */
let practiceSeed: readonly ScoredClaim[] | null = null;

/** The calibration table E10 reads: the history seed plus this league's scored claims (plan 10 C8). */
export function calibrationTableOf(ctx: ToolContext): CalibrationTable {
  practiceSeed ??= Object.freeze(practiceHistoryClaims());
  let stored: readonly ScoredClaim[] = [];
  try {
    stored =
      ctx.services.scoredClaims?.scored(leagueRef(ctx).league_id, CALIBRATION.maxClaims) ?? [];
  } catch {
    stored = []; // a busy or unreadable store reads as no scored claim (the note stays)
  }
  return buildCalibrationTable([...practiceSeed, ...stored]);
}

/**
 * Logs E10's scorable claims (value-free: source, type, signal, the structured prior) for the
 * retrospective to score once the week is final (plan 10 C8; best-effort — a busy store skips them).
 */
export function logClaims(
  ctx: ToolContext,
  season: number,
  week: number,
  playerId: number,
  status: InjuryStatus | null,
  priorP: number | null,
  claims: readonly {
    readonly source: CalibrationSource;
    readonly type: ScoredClaimType;
    readonly signal: ClaimSignal;
  }[],
): void {
  const repo = ctx.services.scoredClaims;
  if (repo === undefined || claims.length === 0) return;
  beforeSideEffect(ctx);
  const league = leagueRef(ctx).league_id;
  for (const c of claims)
    try {
      repo.log(
        league,
        {
          season,
          week,
          player_id: playerId,
          claim: {
            source: c.source,
            type: c.type,
            signal: c.signal,
            prior_status: status === "ACTIVE" ? null : status,
            prior_p: priorP,
          },
        },
        ctx.services.clock.nowIso(),
      );
    } catch {
      // a claim the store refuses is skipped, never fatal to the answer
    }
}

/**
 * The NameKeys of the players around the subject: his NFL teammates and the players of the team he
 * faces in week `w`, from the local player index and from nflverse's weekly roster of those teams
 * (every position: a lineman or a defender is a player too) — not him, not a team unit, not sharing
 * his surname (a shared surname cannot tell them apart in text). The matcher refs a player named by
 * his surname only when the item also names his team, and an ESPN outlook carries no refs at all, so
 * "with Quist (ankle) ruled out" about a teammate — or an opponent the outlook discusses — may carry
 * nothing to say whom it is about: one of these names in the text makes it a multi-player text for
 * E10. Empty when neither is loaded (refs alone decide); the opponent is skipped when the week's pro
 * schedule cannot say who it is. Resumable work: it yields after each of its dataset reads (the
 * week's pro schedule, ESPN's player index, the pro teams with nflverse's weekly roster), so E10
 * reads them in turns of their own (`inTurns`; plan 03 §1.2, changelog §R10 timing items).
 */
export function* neighbourKeysSteps(
  ctx: ToolContext,
  season: number,
  w: Week,
  subject: { readonly espn_id: number; readonly pro_team_id: number; readonly keys: NameKeys },
): Generator<void, readonly NameKeys[], undefined> {
  if (subject.pro_team_id <= 0) return [];
  const teams = new Set<number>([subject.pro_team_id]);
  try {
    for (const g of ctx.services.datasets.proSchedule.games(season, [w]).rows) {
      if (g.week !== w) continue;
      if (g.home_pro_team_id === subject.pro_team_id) teams.add(g.away_pro_team_id);
      else if (g.away_pro_team_id === subject.pro_team_id) teams.add(g.home_pro_team_id);
    }
  } catch {
    // the opponent stays unknown: teammates only
  }
  yield;
  const out: NameKeys[] = [];
  const add = (name: string): void => {
    const k = nameKeysOf(name);
    if (k !== null && k.surname !== subject.keys.surname && !out.some((x) => x.whole === k.whole))
      out.push(k);
  };
  try {
    for (const r of ctx.services.playerUniverse.all(season).rows)
      if (teams.has(r.pro_team_id) && r.espn_id > 0 && r.espn_id !== subject.espn_id)
        add(r.full_name);
  } catch {
    // the index is not loaded: refs alone decide, and the roster below
  }
  yield;
  // every other player of those NFL teams on nflverse's weekly roster: the linemen and defenders
  // ESPN's player index leaves out ("Left tackle X (knee) was ruled out, so <him> may see stacked
  // boxes" names another player too — Stage C finding evidence-item-claims-misattributed)
  try {
    const abbrevs = new Map(
      ctx.services.datasets.proSchedule.teams(season).rows.map((t) => [t.id, t.abbrev]),
    );
    const nfl = new Set<string>();
    for (const id of teams) {
      const t = nflverseTeam(abbrevs.get(id) ?? null);
      if (t !== null) nfl.add(t);
    }
    yield;
    if (nfl.size > 0)
      for (const r of ctx.services.rosterWeekly.latest(season).rows)
        if (nfl.has(r.team) && r.espn_id !== subject.espn_id) add(r.full_name);
  } catch {
    // the roster or the teams are not loaded: ESPN's index alone names the players around him
  }
  return out;
}

/**
 * How E10 read a text that also names other players (its warning line; Stage C ruling R7-4 —
 * src/domain/evidence/attribution.ts).
 */
export const MULTI_PLAYER_RULE =
  "a claim in them is read as this player's only where its clause opens with his name and names no one else; the rest are listed under ambiguous_multi_player and never weighed";

/** Who a news item names besides the subject, as E10 reads it. */
export type ItemOthers =
  /** Nobody else: the item is his alone (read whole). */
  | { readonly kind: "own" }
  /**
   * These others, named by their keys: a claim of the item is his only where its clause opens with
   * his name and names none of them (clauseClaims, ruling R7-4); every other claim is
   * `ambiguous_multi_player`.
   */
  | { readonly kind: "others"; readonly keys: readonly NameKeys[] }
  /**
   * Others that cannot be named, or his own name does not fold: no claim of the item can be tied to
   * him — every one is `ambiguous_multi_player`.
   */
  | { readonly kind: "unreadable" };

/**
 * The other players a news item names — its refs that are not the subject, by ESPN id or by gsis id
 * through the crosswalk — with their NameKeys from the local player index. `unreadable` when one of
 * them cannot be named (no ESPN id, not in the index, a name that does not fold), shares the
 * subject's surname, or the subject's own name does not fold: no claim of such an item can be tied
 * to him.
 */
export function othersOf(
  ctx: ToolContext,
  item: NewsItem,
  subject: { readonly espn_id: number; readonly gsis_id: string | null; readonly name: string },
): ItemOthers {
  const ids: number[] = [];
  for (const r of newsRefsOf(item)) {
    if (r.espn_id === subject.espn_id) continue;
    if (r.gsis_id !== null && r.gsis_id === subject.gsis_id) continue;
    const id = r.espn_id ?? (r.gsis_id === null ? null : espnIdOfGsis(ctx, r.gsis_id));
    if (id === null || id <= 0) return { kind: "unreadable" };
    if (id !== subject.espn_id && !ids.includes(id)) ids.push(id);
  }
  if (ids.length === 0) return { kind: "own" };
  const mine = nameKeysOf(subject.name);
  if (mine === null) return { kind: "unreadable" };
  let rows: readonly { readonly espn_id: number; readonly full_name: string }[];
  try {
    rows = ctx.services.playerUniverse.byIds(ids).rows;
  } catch {
    return { kind: "unreadable" };
  }
  const keys: NameKeys[] = [];
  for (const id of ids) {
    const row = rows.find((x) => x.espn_id === id);
    const k = row === undefined ? null : nameKeysOf(row.full_name);
    if (k === null || k.surname === mine.surname) return { kind: "unreadable" };
    keys.push(k);
  }
  return { kind: "others", keys };
}

/** Said when E10's subject has no crosswalk pair (the nflverse joins cannot be made for him). */
export const NO_PAIR_EVIDENCE_WARNING =
  "no crosswalk pair for this player: the official injury report and nflverse usage were not read for him (no nflverse row to join)";

/** Said when the RSS news was read for an unpaired subject: by the ESPN id its items' refs carry. */
export const NO_PAIR_NEWS_NOTE =
  "his RSS news items are matched by the ESPN id in their refs (no crosswalk pair)";

/**
 * Said when one of E10's joins could not be made because its dataset is not loaded or not usable (a
 * file past its hard limit, refused): the answer otherwise read as if the source had been checked
 * and said nothing (Stage C finding crosswalk-unpaired-joins-silent, attempt 3: with no news feed
 * loaded, an unpaired player's evidence carried only ESPN's texts, meta.source named ESPN alone, and
 * the no-pair line claimed his news was matched).
 */
export const EVIDENCE_UNREAD = Object.freeze({
  news: "news (news:rotowire, news:espn, news:cbs) not loaded or not usable: no RSS item was read for him (eff refresh news)",
  report:
    "nflverse:injuries not loaded or not usable: the official injury report was not read for him (eff refresh nflverse:daily)",
  usage:
    "nflverse:stats_player_week not loaded or not usable: his usage was not read (eff refresh nflverse:stats)",
});

/** The one confirmation E10 can name for a player with no crosswalk pair in place of the official report's. */
export const NO_PAIR_CONFIRM_ESPN =
  "ESPN's injury status for him changes (the official injury report cannot be joined for him: no crosswalk pair)";
/** How an unpaired player's official report and usage become readable. */
export const NO_PAIR_CONFIRM_PAIR =
  "a crosswalk pair for him (nflverse lists him at a refresh, or an override; `eff crosswalk rebuild` lists the unmatched): only then can his official report and usage be read";

/**
 * E10's what_would_confirm for a subject with no crosswalk pair: an entry naming the official report or
 * game status is a source E10 can never join for him (it reads the report by gsis id), so it is
 * replaced by ESPN's own status and the pair that would make the report readable. The engine named
 * "the next official injury report" for him — a confirmation that could never arrive (Stage C finding
 * crosswalk-unpaired-joins-silent, attempt 2).
 */
export function confirmWithoutPair(confirm: readonly string[]): string[] {
  const ours = new Set([NO_PAIR_CONFIRM_ESPN, NO_PAIR_CONFIRM_PAIR]);
  const kept = confirm.filter((c) => ours.has(c) || !/\bofficial\b/i.test(c));
  const out = kept.length === confirm.length ? kept : [NO_PAIR_CONFIRM_ESPN, ...kept];
  return [...new Set([...out, NO_PAIR_CONFIRM_PAIR])].slice(0, 10);
}

/** E10 data (plan 07 E10; EvidenceData). */
export const evidenceSchema = z.strictObject({
  flag: z.enum([
    "unconfirmed_narrative",
    "quiet_role_change",
    "availability_conflict",
    "consistent",
    "no_claim",
  ]),
  structured_disagrees: z
    .strictObject({
      field: z.enum([
        "injury_status",
        "lineup_slot",
        "stats",
        "waiver_process_date",
        "lineup_locked",
      ]),
      structured_value: z.union([z.string().max(64), z.number(), z.boolean()]).nullable(),
      claim_value: z.union([z.string().max(64), z.number(), z.boolean()]).nullable(),
    })
    .nullable(),
  injection_flags: z
    .array(z.enum(["imperative", "second_person", "json_like", "role_marker"]))
    .max(4),
  prior: z
    .strictObject({
      p_active: probNull,
      role_shares: z.record(z.string().regex(/^[a-z_]{1,24}$/), z.number()).nullable(),
    })
    .nullable(),
  evidence: z
    .array(
      z.strictObject({
        source: z.string().regex(/^[a-z0-9_.]{1,64}$/),
        claim: ut,
        type: z.enum(["availability", "role", "health", "coaching_intent", "transaction", "other"]),
        direction: z.enum(["up", "down", "neutral"]),
        reliability: prob,
        time: isoNull,
        official: z.boolean(),
        decayed: z.boolean(),
      }),
    )
    .max(20),
  // a claim of a text naming other players that cannot be tied to this player (Stage C ruling R7-4):
  // shown wrapped under this label, never weighed, logged or scored as his
  ambiguous_multi_player: z
    .array(
      z.strictObject({
        source: z.string().regex(/^[a-z0-9_.]{1,64}$/),
        claim: ut,
        type: z.enum(["availability", "role", "health", "coaching_intent", "transaction", "other"]),
        direction: z.enum(["up", "down", "neutral"]),
        time: isoNull,
      }),
    )
    .max(8),
  posterior: z
    .strictObject({
      p_active: probNull,
      role_shares: z.record(z.string().regex(/^[a-z_]{1,24}$/), z.number()).nullable(),
    })
    .nullable(),
  what_would_confirm: z.array(serverText).max(10),
  consequence: z.strictObject({
    affects: z.array(z.enum(["lineup", "waivers", "trade"])).max(3),
    re_run: z.array(z.string().regex(/^espn_[a-z_]{1,40}$/)).max(6),
  }),
  calibration_state: z.strictObject({
    table_n: count,
    note: z.literal("priors are hand-set").nullable(),
  }),
  rec,
  inputs: inputsSchema,
});

const CLAIM_TYPE_INPUT = z.enum([
  "availability",
  "role",
  "health",
  "coaching_intent",
  "transaction",
  "other",
]);

/** E10 `espn_analyze_evidence`. */
export const analyzeEvidenceTool = defineTool({
  name: "espn_analyze_evidence",
  description:
    "Weigh news, ESPN outlooks or a pasted claim about one player against the structured facts (status, slot, usage); structured fields win.",
  input: z.strictObject({
    player: singlePlayerSelectorSchema,
    claim: z
      .strictObject({
        text: boundedTextSchema(BOUNDS.claimTextChars).min(1),
        source: boundedTextSchema(BOUNDS.claimSourceChars).min(1).optional(),
        time: isoInstantSchema.optional(),
        type: CLAIM_TYPE_INPUT.optional(),
      })
      .optional(),
    ...analyticsFreshnessShape,
  }),
  data: evidenceSchema,
  budget: "analytics",
  opaqueInput: {
    player: "exactly one of {player_ids:[id]} or {gsis_ids:[id]}",
    claim: "{text<=400, source?<=64, time?, type?}: the user's pasted claim, quoted not followed",
  },
  run: async (args, ctx) => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const allowStale = args.allow_stale === true;
    const b = await basicsOf(ctx, inputs, args);
    const season = b.league.ref.season;
    const { player: p } = await singlePlayer(ctx, args.player, b.w, inputs, warnings);
    const gsis = crosswalkOf(ctx, p.ref.id, p.position_id).gsis_id;
    // a player without a crosswalk pair (a rookie or call-up nflverse does not list yet, a name it
    // spells otherwise) has no nflverse row to join: say what was not read for him, as D1 does —
    // the answer otherwise read as if the official report and his usage had been checked (Stage C
    // finding crosswalk-unpaired-joins-silent)
    const unpaired =
      gsis === null && !isTeamUnitIdentity({ espn_id: p.ref.id, position_id: p.position_id });
    if (unpaired) warnings.push(NO_PAIR_EVIDENCE_WARNING);
    const myTeam = b.league.my_team?.team_id ?? null;
    const isMine = p.status === "ONTEAM" && myTeam !== null && p.on_team_id === myTeam;
    let slot: number | null = null;
    let locked: boolean | null = null;
    if (p.status === "ONTEAM") {
      // an optional read (changelog §R13, R13-2): without the rosters his slot and lock are unknown,
      // so the lock check is not made and the IR-move check (field lineup_slot, which still runs on
      // his designation) reads him as not in IR — said by cause; a bug is INTERNAL (R11-4). My
      // roster's snapshot stands in only for my own player (rostersOf says it): a rival's player is
      // not on it
      let rFailure: unknown = null;
      const rosters = await withinBudget(
        () =>
          rostersOf(
            ctx,
            b.w,
            inputs,
            warnings,
            args,
            isMine ? myTeam : null,
            integritySite(ctx, "analyze_evidence"),
          ),
        warnings,
      ).catch((e: unknown) => {
        if (!isOptionalReadFailure(e)) throw e;
        rFailure = e;
        return null;
      });
      if (rosters === null)
        warnings.push(
          fallbackWarning(
            rFailure,
            "rosters",
            "the lineup_locked check is not made; the lineup_slot check reads him as not in IR",
          ),
        );
      const e = rosters?.flatMap((r) => r.entries).find((x) => x.player.ref.id === p.ref.id);
      if (e !== undefined) {
        slot = e.slot_id;
        locked = e.lineup_locked;
      }
    }
    // structured: the official report (nflverse injuries) beside ESPN's status. The turn is given up
    // between the dataset reads below once the slice has spent its share of CPU (turnIfSpent: a cold
    // read, which opens its file, ends its turn; a warm one costs no pass through the gate), and the
    // texts' work runs in one cooperative run, a text a step (plan 03 §1.2's ≤ 20 ms batch, plan 10
    // A16a; changelog §R10 timing items and round 3's review of them) — the answer is the same
    await turnIfSpent();
    let official: {
      report_status: string | null;
      practice: { day: string; status: string }[];
      as_of: string;
    } | null = null;
    if (gsis !== null) {
      const rep = ctx.services.datasets.injuries.reports(season, b.w, [gsis]);
      const ri = optionalDataset(rep, ctx, allowStale);
      if (ri !== null) {
        inputs.push(ri);
        const r = rep.rows.find((x) => x.gsis_id === gsis);
        if (r !== undefined)
          official = {
            report_status: r.report_status,
            practice: r.practice.map((x) => ({ day: x.day, status: x.status })),
            as_of: r.as_of,
          };
      } else warnings.push(EVIDENCE_UNREAD.report);
    }
    // usage (D1's rows) as the detector reads them
    await turnIfSpent();
    const u = await inTurns(
      usageSteps(
        ctx,
        [{ p, gsis }],
        season,
        Array.from({ length: b.w }, (_, i) => i + 1),
        b.settings,
        allowStale,
        inputs,
      ),
    );
    const usage = (u.byId.get(p.ref.id)?.games ?? []).map((g) => usageWeekOf(g, g.rz_team ?? null));
    // his usage could be joined (a pair) but its dataset could not be read: said, never silent
    if (gsis !== null && u.gaps.some((g) => g.startsWith(`${USAGE_SOURCES.stats} not loaded`)))
      warnings.push(EVIDENCE_UNREAD.usage);
    // texts: ESPN's outlooks and the RSS items about him — wrapped at the source, never followed
    const texts: EvidenceText[] = [];
    const ol = await withinBudget(
      () => ctx.services.platform.getPlayerOutlooks(leagueRef(ctx), [p.ref], [b.w], readOpts(ctx)),
      warnings,
    ).catch((e: unknown) => {
      if (!isOptionalReadFailure(e)) throw e;
      unavailableUnlessRefused(
        e,
        warnings,
        "partial: espn:kona_player_info unavailable: no ESPN outlook in the evidence",
      );
      return null;
    });
    // the subject's name keys and the players around him (teammates, the week's opponent): in a
    // third-party text that names one of them too, a claim is his only where it can be tied to him
    // with certainty — its clause opens with his name and names nobody else; every other claim of
    // the text is shown under `ambiguous_multi_player` and never read as his (Stage C finding
    // evidence-item-claims-misattributed, ruling R7-4: "with <teammate> sidelined, <him> …" in his
    // own ESPN outlook was an 'out' claim about him)
    const keys = nameKeysOf(p.name);
    await turnIfSpent();
    const around =
      keys === null
        ? []
        : await inTurns(
            neighbourKeysSteps(ctx, season, b.w, {
              espn_id: p.ref.id,
              pro_team_id: p.pro_team_id,
              keys,
            }),
          );
    // the claims that cannot be tied to him, kept apart so they never crowd out his own
    const ambiguous: EvidenceText[] = [];
    /** A multi-player text's claim-bearing clauses, each under the text's own source tag. */
    const claimsOf = (
      t: UntrustedText,
      others: readonly NameKeys[] | null,
      time: string | null,
    ): void => {
      for (const c of clauseClaims(t.untrusted_text.value, keys, others)) {
        const text = wrapUntrusted(c.clause, t.untrusted_text.source);
        if (c.attribution === "subject") texts.push({ text, time });
        else ambiguous.push({ text, time, attribution: "ambiguous_multi_player" });
      }
    };
    let outlooksScoped = 0;
    const outlookText = (t: UntrustedText, time: string | null): void => {
      const named = namedIn(t.untrusted_text.value, around);
      if (named.length === 0) {
        texts.push({ text: t, time });
        return;
      }
      outlooksScoped += 1;
      claimsOf(t, named, time);
    };
    const outlooks: { readonly t: UntrustedText; readonly time: string | null }[] = [];
    for (const o of ol === null ? [] : take(ctx, ol, inputs)) {
      const wk = o.weekly[String(b.w)];
      if (wk !== undefined) outlooks.push({ t: wk, time: p.last_news_at });
      if (o.season !== null) outlooks.push({ t: o.season, time: null });
    }
    // his items: by his gsis id or, unpaired, by the ESPN id in the items' refs (Stage C finding
    // crosswalk-unpaired-joins-silent — the news was skipped for a player without a pair). Read
    // before the texts' run, so one run takes every text; its warnings and its stamp keep their place
    const since = new Date(ctx.nowMs - 7 * 24 * 3600 * 1000).toISOString();
    await turnIfSpent();
    const read = await newsMatching(ctx, {
      sinceIso: since,
      limit: 8,
      players: newsSelectionOf(ctx, [p]),
      sources: null,
    });
    const ni = optionalDataset(read.result, ctx, allowStale);
    // an item that names other players too (any of its refs — an ESPN id with no gsis pair counts —
    // or a player around him written as a name) is read clause by clause, a claim his only with
    // certainty: the matcher attaches one item to every player it names, and "<starter> (ankle)
    // ruled out, <him> to start" is no 'out' claim about him; an item whose other players cannot be
    // named ties no claim to him at all
    let multi = 0;
    const itemText = (it: NewsItem): void => {
      const byRefs = othersOf(ctx, it, { espn_id: p.ref.id, gsis_id: gsis, name: p.name });
      // a player around him the matcher did not ref (his surname alone, no team named) counts too
      const unreffed = namedIn(
        `${it.title.untrusted_text.value}\n${it.blurb.untrusted_text.value}`,
        around,
      );
      const who: ItemOthers =
        byRefs.kind === "unreadable" || unreffed.length === 0
          ? byRefs
          : {
              kind: "others",
              keys: [...(byRefs.kind === "others" ? byRefs.keys : []), ...unreffed],
            };
      const fields = [it.title, it.blurb].filter((t) => t.untrusted_text.value.length > 0);
      if (who.kind === "own") {
        for (const t of fields) texts.push({ text: t, time: it.published_at });
        return;
      }
      multi += 1;
      for (const t of fields) claimsOf(t, who.kind === "others" ? who.keys : null, it.published_at);
    };
    const userClaim =
      args.claim === undefined ? null : wrapUntrusted(args.claim.text, "user.claim.text");
    let evidenceTexts: EvidenceText[] = [];
    const extracted = new Map<string, RulesV1Claim | null>();
    /**
     * The texts' work, a step each: every outlook text (its clauses' claims), every news item (its
     * other players, its clauses' claims), then every claim the engine reads (rules_v1 is pure: the
     * engine reads these answers instead of extracting them again — the same claims). One
     * cooperative run, always whole (no deadline, as before); three runs took six passes through the
     * gate where one takes two (round 3's review of changelog §R10's timing items).
     */
    function* textSteps(): Generator<void, void, undefined> {
      for (const x of outlooks) {
        outlookText(x.t, x.time);
        yield;
      }
      if (outlooksScoped > 0)
        warnings.push(
          `${String(outlooksScoped)} ESPN outlook text(s) also name other players: ${MULTI_PLAYER_RULE}`,
        );
      if (ni === null) warnings.push(EVIDENCE_UNREAD.news);
      else if (unpaired) warnings.push(NO_PAIR_NEWS_NOTE);
      if (ni !== null) {
        inputs.push(ni);
        for (const it of read.items) {
          itemText(it);
          yield;
        }
        if (multi > 0)
          warnings.push(
            `${String(multi)} news item(s) also name other players: ${MULTI_PLAYER_RULE}`,
          );
      }
      // his texts first (at most 20), then the ambiguous claims (the engine lists 8: R7-4)
      evidenceTexts = [...texts.slice(0, 20), ...ambiguous.slice(0, 20)];
      const toRead = new Set([
        ...evidenceTexts
          .filter((t) => isEvidenceSource(t.text.untrusted_text.source))
          .map((t) => t.text.untrusted_text.value),
        ...(userClaim === null ? [] : [userClaim.untrusted_text.value]),
      ]);
      for (const v of toRead) {
        extracted.set(v, extractClaim(v));
        yield;
      }
    }
    // the texts' first claims in a process compiled every rules_v1 pattern in one step (cold
    // cpu_max 10.9–14.8 ms on the owner's Mac when E10 was the process's first extractor; round 3b's
    // timing account): the table is compiled first, a rule a step, in turns that end once the slice
    // has spent its share (plan 03 §1.2; plan 10 A16a), as espn_get_news does — once per process, so a
    // warm call takes no step and no pass through the gate, and the claims read are the same
    await inTurns(warmRulesSteps());
    await runCooperativeSteps(textSteps(), { pacer: ctx.pacer, deadlineMs: null });
    // the per-source calibration table (Phase 3, plan 10 C8): the official practice report's
    // labelled history plus every claim the retrospective scored for this league; table_n counts
    // the news claims only, so the posterior stays null until 200 of them are scored
    await turnIfSpent();
    const calibrationTable = calibrationTableOf(ctx);
    await turnIfSpent();
    const out = analyzeEvidence({
      player: {
        player_id: p.ref.id,
        gsis_id: gsis,
        name: p.name,
        position: p.position,
        injury_status: p.injury_status,
        roster: p.status === "ONTEAM" ? (isMine ? "mine" : "rival") : "none",
        slot_id: slot,
        lineup_locked: locked,
        waiver_process_date: p.waiver_process_date,
        last_news_at: p.last_news_at,
      },
      official,
      usage,
      texts: evidenceTexts,
      extracted,
      ...(args.claim === undefined
        ? {}
        : {
            claim: {
              text: args.claim.text,
              ...(args.claim.source === undefined ? {} : { source: args.claim.source }),
              ...(args.claim.time === undefined ? {} : { time: args.claim.time }),
              ...(args.claim.type === undefined ? {} : { type: args.claim.type }),
            },
          }),
      calibration_table: calibrationTable,
      week: b.w,
      clock: ctx.services.clock,
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    // this call's scorable news claims, logged value-free for the retrospective to score (C8)
    await turnIfSpent();
    logClaims(
      ctx,
      season,
      b.w,
      p.ref.id,
      p.injury_status,
      out.data.prior?.p_active ?? null,
      out.claims,
    );
    return {
      data: {
        ...out.data,
        ...(unpaired
          ? { what_would_confirm: confirmWithoutPair(out.data.what_would_confirm) }
          : {}),
        inputs: toDataInputs(inputs, ctx.nowMs),
      },
      inputs,
      warnings: [...warnings, ...out.warnings],
      estimate: true,
      partial: warnings.some((x) => x.startsWith("partial:")),
      listKey: "evidence",
      week: b.w,
    };
  },
});

// --- E11 espn_analyze_league_activity --------------------------------------------------------------

const named = z.strictObject({ player_id: playerId, name: playerName, count });

/** E11 data (plan 07 E11; LeagueActivityData). */
export const activitySchema = z.strictObject({
  window: z.strictObject({ from: iso, to: iso }),
  transactions: z.strictObject({
    adds: count,
    drops: count,
    claims: count,
    losing_claims: count,
    trades: count,
    by_team: z
      .array(
        z.strictObject({
          team_id: teamId,
          name: ut,
          adds: count,
          drops: count,
          claims_won: count,
          claims_lost: count,
          notable: z
            .array(
              z.strictObject({
                player_id: playerId,
                name: playerName,
                action: z.string().regex(/^[a-z_]{1,24}$/),
              }),
            )
            .max(10),
        }),
      )
      .max(20),
  }),
  waiver_order_movement: z
    .array(
      z.strictObject({
        team_id: teamId,
        rank_before: count.nullable(),
        rank_after: count.nullable(),
        cause: z.enum(["successful_claim", "reset"]).nullable(),
      }),
    )
    .max(20),
  claims_by_rank: z.array(z.strictObject({ rank: count, won: count, lost: count })).max(20),
  standings_movement: z
    .array(
      z.strictObject({
        team_id: teamId,
        rank_before: count.nullable(),
        rank_after: count.nullable(),
      }),
    )
    .max(20),
  top_added: z.array(named).max(10),
  top_dropped: z.array(named).max(10),
  rival_needs: z
    .array(
      z.strictObject({
        team_id: teamId,
        weakest_slots: z.array(slotName).max(10),
        likely_targets: z.array(playerId).max(10),
        ir_blocked: z.boolean(),
      }),
    )
    .max(20),
  learned: z.strictObject({
    second_claim_at_new_position: z.boolean().nullable(),
    waiver_rank_moves_on_success: z.boolean().nullable(),
  }),
  rec: rec.nullable(),
  inputs: inputsSchema,
});

/** The most per-week transaction reads one E11 call makes (ESPN's feed is per scoring period). */
export const ACTIVITY_MAX_WEEKS = 3;

/**
 * The scoring periods a `since_days` window spans, newest first: the current one plus one per seven
 * days, at most ACTIVITY_MAX_WEEKS (older weeks come from the persisted history only, said so).
 */
export function activityWeeks(w: Week, sinceDays: number): Week[] {
  const want = Math.ceil(sinceDays / 7) + 1;
  const out: Week[] = [];
  for (let x = w; x >= 1 && out.length < Math.min(want, ACTIVITY_MAX_WEEKS); x--) out.push(x);
  return out;
}

/**
 * The league's transactions: the window's weekly ESPN feeds merged with the persisted history (A6),
 * and the weeks whose feed was read (none when the first was refused, unavailable or over budget).
 */
async function transactionsOf(
  ctx: ToolContext,
  w: Week,
  sinceDays: number,
  since: string,
  inputs: InputStamp[],
  warnings: string[],
): Promise<{ readonly transactions: Transaction[]; readonly feedWeeks: readonly Week[] }> {
  const byId = new Map<string, Transaction>();
  const weeks = activityWeeks(w, sinceDays);
  const state: { unavailable: boolean; refusal: "no_session" | "rejected" | null } = {
    unavailable: false,
    refusal: null,
  };
  const feedWeeks: Week[] = [];
  for (const week of weeks) {
    const got = await withinBudget(
      () =>
        ctx.services.platform.listTransactions(
          leagueRef(ctx),
          {
            types: ["FREEAGENT", "WAIVER", "WAIVER_ERROR", "TRADE_ACCEPT"],
            week,
            since,
            count: BOUNDS.txnCount.max,
            team_id: null,
          },
          readOpts(ctx),
        ),
      warnings,
    ).catch((e: unknown) => {
      // the session cannot read the feed (a league not known to be public, with nothing stored or a
      // rejected session — the feed is read keyless on a public one, changelog §R10, R10-10): the
      // persisted history, partial, said with the reason and `eff setup`. ESPN_AUTH_REJECTED
      // degrades exactly as ESPN_REQUIRES_COOKIES does (R10-11): the history the server holds stays
      // valid whatever the session's state
      const refusal = sessionRefusalOf(e);
      if (refusal !== null) {
        state.refusal = refusal;
        return null;
      }
      if (!isDegradable(e)) throw e;
      state.unavailable = true;
      return null;
    });
    if (got === null) break;
    feedWeeks.push(week);
    for (const t of take(ctx, got, inputs).items) byId.set(t.transaction_id, t);
  }
  // the feed's refusal is said by its own line (the call's session line names it no more). When the
  // newest weeks were read before it failed, the line says only the weeks before them come from the
  // persisted history (feedCutWarning; the round-4d verifier's F3): the whole window is the persisted
  // history only when no feed week was read
  const oldestRead = feedWeeks.length === 0 ? null : Math.min(...feedWeeks);
  if (state.refusal !== null) ctx.refusals.said("transaction feed");
  if (state.refusal !== null)
    warnings.push(
      oldestRead !== null
        ? feedCutWarning(state.refusal, oldestRead)
        : state.refusal === "rejected"
          ? SESSION_READ_WARNINGS.feed_rejected
          : SESSION_READ_WARNINGS.feed_no_session,
    );
  if (state.unavailable)
    warnings.push(
      oldestRead !== null
        ? feedCutWarning("unavailable", oldestRead)
        : "espn:mTransactions2 unavailable: the server's persisted history only",
    );
  const covered = weeks[weeks.length - 1] ?? w;
  if (Math.ceil(sinceDays / 7) + 1 > weeks.length && covered > 1)
    warnings.push(
      `weeks before ${String(covered)} come from the server's persisted history only (one feed read per week)`,
    );
  // the configured season's stored rows in the window (never a previous season's — Stage C finding
  // transactions-store-not-season-scoped)
  await turn();
  for (const t of seasonTransactions(ctx.services.transactionsSeen, leagueRef(ctx).season, since)
    .rows)
    if (!byId.has(t.transaction_id)) byId.set(t.transaction_id, t);
  return { transactions: [...byId.values()], feedWeeks };
}

/** Pool players E11 values in one step (a roster's worth: the step's work stays one roster's). */
export const ACTIVITY_POOL_STEP = 25;

/** E11 `espn_analyze_league_activity`. */
export const analyzeLeagueActivityTool = defineTool({
  name: "espn_analyze_league_activity",
  description:
    "The league activity digest: adds, drops, claims won and lost, trades, waiver-order movement, rival needs and IR-blocked rivals over a window.",
  input: z.strictObject({
    since_days: z
      .number()
      .int()
      .min(BOUNDS.sinceDays.min)
      .max(BOUNDS.sinceDays.max)
      .default(BOUNDS.sinceDays.default),
    include_rival_needs: z.boolean().default(true),
    ...analyticsFreshnessShape,
    ...detailShape,
  }),
  data: activitySchema,
  budget: "analytics",
  run: async (args, ctx) => {
    const inputs: InputStamp[] = [];
    const warnings: string[] = [];
    const b = await basicsOf(ctx, inputs, args);
    const since = new Date(ctx.nowMs - args.since_days * 24 * 3600 * 1000).toISOString();
    // the standings that name the league's teams are read before the weekly feeds: on a cold cache
    // the feeds could spend the call's 3 requests, and the tool then had no team to report on and
    // answered NOT_FOUND — an empty current week that answered drift used to stop the feeds first
    // (verifier finding F2 on ec68d08); a feed week past the budget comes from the persisted
    // history, said (`partial:`)
    //
    // On a league not known to be public the standings, rosters and pool need the session as the
    // feed does: a refusal of any of them (ESPN_AUTH_REJECTED, ESPN_REQUIRES_COOKIES) degrades the
    // digest like the feed's (changelog §R10, R10-11) — the persisted history's totals, partial, one
    // fixed line naming the reason and `eff setup`. Before, the feed's degradation was reached only
    // while those reads were still cached: a stale one rethrew the refusal and the call failed
    // (the round-3 review's R3B-CS-1). E11 alone: the shared helpers keep their callers' rules
    const refused = new Map<ActivityLeagueRead, "no_session" | "rejected">();
    const orRefused =
      (what: ActivityLeagueRead) =>
      (e: unknown): null => {
        const refusal = sessionRefusalOf(e);
        if (refusal === null) throw e;
        refused.set(what, refusal);
        return null;
      };
    // E11 says its reads' refusals in its own lines (orRefused): they propagate to it
    const standings = await standingsRead(ctx, inputs, warnings, "propagate").then(
      (r) => r.standings,
      orRefused("standings"),
    );
    const { transactions: txns, feedWeeks } = await transactionsOf(
      ctx,
      b.w,
      args.since_days,
      since,
      inputs,
      warnings,
    );
    const myTeam = b.league.my_team?.team_id ?? null;
    const rosters = await withinBudget(
      () =>
        rostersOf(
          ctx,
          b.w,
          inputs,
          warnings,
          args,
          myTeam,
          integritySite(ctx, "analyze_league_activity", args.include_rival_needs ? 1 : 0),
        ),
      warnings,
    ).catch((e: unknown) => {
      if (sessionRefusalOf(e) !== null) return orRefused("rosters")(e);
      if (!isDegradable(e)) throw e;
      return null;
    });
    const weeks = remainingWeeks(b.rules.playoffs, b.w).slice(0, 4);
    // ESPN's ROS total read as E1 reads it (Stage C finding projection-ros-includes-week18)
    const ros = await rosReadingOf(
      ctx,
      b.league.ref.season,
      inputs,
      warnings,
      args.allow_stale === true,
    );
    const pool = args.include_rival_needs
      ? ((await poolOf(ctx, b.w, inputs, warnings, 25, "propagate").catch(
          orRefused("free-agent pool"),
        )) ?? [])
      : [];
    if (refused.size > 0) {
      // one line for the call, with the stronger reason (a rejection outranks nothing stored); it
      // says these reads' refusals, so the call's session line does not repeat them (refusals.ts)
      const reason = [...refused.values()].includes("rejected") ? "rejected" : "no_session";
      warnings.push(activityLeagueReadsWarning(reason, [...refused.keys()]));
      ctx.refusals.said(...[...refused.keys()].map((r) => ACTIVITY_READ_LABEL[r]));
    }
    const names = new Map<number, UntrustedText>();
    for (const r of rosters ?? []) names.set(r.team.team_id, r.team_name);
    for (const t of standings?.teams ?? []) if (!names.has(t.team_id)) names.set(t.team_id, t.name);
    const ids = [
      ...new Set([
        ...(standings?.teams ?? []).map((t) => t.team_id),
        ...(rosters ?? []).map((r) => r.team.team_id),
      ]),
    ];
    // each team's players are valued in a step of their own, and the pool's a page at a time: the
    // turn ends between two once the slice has spent its share (turnIfSpent) — every roster and the
    // pool valued in one turn took 13 ms of CPU by round 3's turn profiler, most of it the first
    // reading of each pro team's ROS weeks (changelog §R10 timing items); the values are the same
    const teams: ActivityTeam[] = [];
    for (const id of ids) {
      const name = names.get(id);
      if (name === undefined) continue;
      await turnIfSpent();
      const st = standings?.teams.find((t) => t.team_id === id) ?? null;
      const r = rosters?.find((x) => x.team.team_id === id) ?? null;
      teams.push({
        team_id: id,
        name,
        rank_before: null,
        rank_now: st?.rank ?? null,
        waiver_rank_before: null,
        waiver_rank_now: st?.waiver_rank ?? null,
        ir_blocked: r === null ? false : auditIr(seatsOf(r), b.slots).invalid,
        ...(r === null
          ? {}
          : {
              players: r.entries.map((e) => ({
                player_id: e.player.ref.id,
                position: e.player.position,
                slot_id: e.slot_id,
                weekly: valueWeeks(e.player, weeks, ros, b.w),
              })),
            }),
      });
    }
    const poolPlayers: NonNullable<ActivityRequest["pool"]>[number][] = [];
    for (const [i, p] of pool.entries()) {
      if (i % ACTIVITY_POOL_STEP === 0) await turnIfSpent();
      poolPlayers.push({
        player_id: p.ref.id,
        position: p.position,
        slot_id: 20,
        weekly: valueWeeks(p, weeks, ros, b.w),
      });
    }
    await turnIfSpent();
    // no read named the league's teams (standings and rosters both unavailable — the call's budget
    // spent, ESPN failing): the window's totals still stand, said; a NOT_FOUND here read as "no such
    // league" (verifier finding F2 on ec68d08). One line per fact (the round-4c product account): a
    // read the session refused is said by the reads line above with what the digest goes without,
    // so this line names only the reads that failed otherwise, and none when both were refused
    const teamReadsUnsaid = (["standings", "rosters"] as const).filter((r) => !refused.has(r));
    if (teams.length === 0 && teamReadsUnsaid.length > 0)
      warnings.push(
        `partial: the league's teams were not read (${teamReadsUnsaid.join(" and ")} unavailable): by-team activity, waiver-order movement and rival needs are omitted`,
      );
    // the rosters named the teams, but the standings failed otherwise than by a refusal (said above
    // with what it costs): the waiver ranks are unknown, said (changelog §R13, R13-2). A rosters read
    // that failed so is said by the domain ("N rosters unreadable: no needs for them")
    else if (teams.length > 0 && standings === null && !refused.has("standings"))
      warnings.push("standings unavailable: waiver-order movement goes without them");
    const out = analyzeLeagueActivity({
      since_days: args.since_days,
      transactions: txns,
      teams,
      // a refused rosters read is said by the reads line, with the rival needs it costs: the domain
      // does not say it again as "N rosters unreadable" (the round-4d verifier's F2)
      rosters_said: refused.has("rosters"),
      my_team_id: myTeam,
      roster: b.slots,
      pool: poolPlayers,
      include_rival_needs: args.include_rival_needs,
      clock: ctx.services.clock,
      inputs: toDataInputs(inputs, ctx.nowMs),
    });
    // only what is true (the round-4c product account): with no persisted history the window is the
    // feed read this call, and with no feed read either it holds no transaction at all
    if (ctx.services.transactionsSeen.oldestSeen() === null)
      warnings.push(
        feedWeeks.length === 0
          ? "no persisted transaction history yet, and ESPN's feed was not read: the window holds no transactions"
          : feedWeeks.length === 1
            ? "no persisted transaction history yet: the window shows this week's feed only"
            : `no persisted transaction history yet: the window shows ESPN's feed of weeks ${String(Math.min(...feedWeeks))}–${String(Math.max(...feedWeeks))} only`,
      );
    const data: LeagueActivityData = { ...out.data, inputs: toDataInputs(inputs, ctx.nowMs) };
    return {
      data,
      inputs,
      warnings: [...warnings, ...out.warnings],
      estimate: true,
      partial: warnings.some((x) => x.startsWith("partial:")),
      listKey: "rival_needs",
      week: b.w,
    };
  },
});

// --- E5 at P1: the extra inputs `espn_analyze_waivers` adds under EFF_TOOLSET=full -----------------

/** What E5 at P1 adds to the P0 request (plan 07 E5 P1; plan 10 B3, B4). */
export interface WaiverP1Extras {
  readonly usage: ReadonlyMap<number, SignalInput>;
  readonly rival_rosters: readonly RivalRoster[];
  readonly sleeper_trend: ReadonlyMap<number, number>;
  readonly mechanics: ReturnType<typeof learnWaiverMechanics> | null;
  readonly faab: FaabContextInput | null;
}

/**
 * E5's P1 inputs: usage signals per candidate (D1's rows through E5's detector), every rival's
 * roster (each rival's own lineup gain), Sleeper's trending adds (secondary), the mechanics learned
 * from the persisted claim history, and — in a FAAB league — budgets and the league's winning bids.
 */
export function waiverP1Extras(...args: Parameters<typeof waiverP1ExtrasSteps>): WaiverP1Extras {
  return drainSteps(waiverP1ExtrasSteps(...args));
}

/**
 * waiverP1Extras as resumable work (F1, round 4d): the candidates' usage reads (a few players a read)
 * and each candidate's games scored are cut points, and so are the trending and history reads, so
 * espn_analyze_waivers reads them in turns of their own (`inTurns`). Drained, it is waiverP1Extras.
 */
export function* waiverP1ExtrasSteps(
  ctx: ToolContext,
  b: LeagueBasics,
  candidates: readonly WaiverPlayer[],
  rosters: readonly Roster[],
  me: number,
  standings: Standings | null,
  weeks: readonly Week[],
  inputs: InputStamp[],
  warnings: string[],
  allowStale: boolean,
  ros: RosReading | null,
): Generator<void, WaiverP1Extras, undefined> {
  const season = b.league.ref.season;
  const byId = new Map<number, WaiverPlayer>();
  for (const c of candidates) byId.set(c.player_id, c);
  // usage: the candidates' D1 rows (the PlatformPlayer is not needed beyond the ids and positions)
  const u = yield* usageSteps(
    ctx,
    candidates.map((c) => ({
      p: { ref: { platform: "espn" as const, id: c.player_id }, position_id: c.position_id },
      gsis: c.gsis_id,
    })),
    season,
    Array.from({ length: b.w }, (_, i) => i + 1),
    b.settings,
    allowStale,
    inputs,
  );
  const usage = new Map<number, SignalInput>();
  for (const c of candidates) {
    const games = u.byId.get(c.player_id)?.games ?? [];
    usage.set(c.player_id, {
      position: c.position,
      games: games.map((g) => usageWeekOf(g, g.rz_team ?? null)),
    });
  }
  if (u.gaps.length > 0) warnings.push(`usage signals limited: ${u.gaps[0] ?? ""}`.slice(0, 200));
  // Sleeper trending adds (secondary; ESPN's percentChange is primary)
  const sleeper = new Map<number, number>();
  yield;
  const tr = ctx.services.datasets.trending.latest();
  const ti = optionalDataset(tr, ctx, allowStale);
  if (ti !== null) {
    inputs.push(ti);
    for (const r of tr.rows) {
      if (r.kind !== "add" || r.gsis_id === null) continue;
      // the gsis id's ONE current pair, and only when it is a candidate: a gsis id paired with two
      // ESPN players (a re-key, a removed override) gave its trend to both — a different player's
      // among them (Stage C finding crosswalk-reverse-lookup-lowest-id); resolved only for a row
      // that touches a candidate at all
      if (!espnIdsPairedWith(ctx, r.gsis_id).some((id) => byId.has(id))) continue;
      const id = espnIdOfGsis(ctx, r.gsis_id, warnings);
      if (id !== null && byId.has(id)) sleeper.set(id, r.count);
    }
  }
  // the mechanics the league's own persisted feed has shown (null until a same-run pair exists)
  yield;
  const history = ctx.services.transactionsSeen.list(null, 1000);
  const runs = claimRuns(history);
  const mechanics = runs.length === 0 ? null : learnWaiverMechanics({ runs });
  // FAAB: budgets from the standings' counters, winning bids from the history
  let faab: FaabContextInput | null = null;
  if (b.rules.waiver.uses_budget && b.rules.waiver.budget !== null) {
    const budget = b.rules.waiver.budget;
    const left = (team: number): number | null => {
      const spent = standings?.teams.find((t) => t.team_id === team)?.transaction_counter
        .budget_spent;
      return spent === null || spent === undefined ? null : Math.max(0, budget - spent);
    };
    const rivalBudgets = new Map<number, number | null>();
    for (const r of rosters)
      if (r.team.team_id !== me) rivalBudgets.set(r.team.team_id, left(r.team.team_id));
    faab = {
      my_budget: left(me),
      rival_budgets: rivalBudgets,
      history: [],
      reserve: "none",
    };
  }
  return {
    usage,
    rival_rosters: rivalRosters(ctx, rosters, me, weeks, ros, b.w),
    sleeper_trend: sleeper,
    mechanics,
    faab,
  };
}
