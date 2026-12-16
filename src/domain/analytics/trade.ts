// trade.ts — E6 `espn_analyze_trade` (plan 07 E6; plan 10 B5 hard parts; research 05 §5 Trades, §2.2;
// sib research 05 §5.1–§5.7, §14.4, §14.6): Δ for each side is the change in expected LINEUP points
// over the horizon, Σ_w weight(w) × [L(after, w) − L(before, w)] with L the E2 assignment on the
// actual roster (sib §5.1), weight = P(side alive at w) on playoff weeks; roster spots are priced —
// an uneven trade always names the implied drop of the side that receives more (sib §5.2: computed
// from the actual drop, never a chart haircut), and a seat it frees is filled from the wire when
// the wire is given (research 05 §5: the 10-team wire is rich); injury risk as a multiplier on each
// week, reported separately (sib §5.4); Δ simulated on common random numbers for its [p10, p90]
// interval; `verdict: fair` iff that interval spans 0 (sib §14.4); Δ → ΔU through the seeding
// simulator's marginal values under the configured reading, and under both when `both` is passed
// explicitly (ADV OBJ-13; research 05 §2.4); the deadline from `tradeSettings.deadlineDate`; veto as
// a risk, never a value (sib §14.6); ESPN's auction value as a labelled comparator, never Δ. The
// partner's `tradeBlock` is untrusted text and is not an input at all (research 05 §6 case 4).
// Partner search: the partner's weakest starting position and the proposal maximising Δ_me subject
// to Δ_partner ≥ ε (sib §5.7), each proposal's players named from the rosters read — `give` from the
// user's, `get` from the partner's, in that order, each name the row's own bare string, as every
// player name ships (changelog §R18, R18-9; plan 01 §4.4 after A7a; proposalPlayers). The rec's
// action keeps its ids. Cooperative over Monte-Carlo paths. Pure. New here.
import { SCORING_PERIOD_MAX } from "../../config/weeks.js";
import type { Clock, Rng } from "../clock.js";
import type { SeedingMode } from "../../config/schema.js";
import { regularSeasonWeeks, tradeDeadlineStatus } from "../league/rules.js";
import { slotClassOf } from "../league/slots.js";
import type { BareText, LeagueRules, RosterSlots, UntrustedText, Week } from "../league/types.js";
import { isIrEligible, unresolvedPlayerName } from "../league/types.js";
import { P_ACTIVE_BY_STATUS } from "./constants.js";
import {
  drainSteps,
  loopPacer,
  RunBudget,
  runCooperative,
  runCooperativeSteps,
  type Pacer,
} from "./cooperative.js";
import { AnalyticsError, ensure, ensurePlayers } from "./errors.js";
import { newestAsOf } from "./inputs.js";
import { fastLineupValue, seatPlan, type FastPlayer } from "./lineup.js";
import { TRADE } from "./marketConstants.js";
import { distFromSamples, gammaMultiplier, normalDist, round, sigmaOf } from "./math.js";
import {
  PF_PER_WIN_COLD_START,
  seedingStatus,
  type Assumption,
  type DeltaU,
  type Dist,
  type InputFreshness,
  type MarginalValue,
  type Rec,
  type RecSubject,
  type SeasonReading,
  type TradeData,
  type TradeEvaluationData,
  type TradePartnersData,
  type TradeProposalPlayer,
} from "./types.js";

/** One player as the trade engine sees him (either roster, or the wire). */
export interface TradePlayer {
  readonly player_id: number;
  readonly gsis_id: string | null;
  readonly name: BareText;
  readonly position: string;
  readonly eligible_slot_ids: readonly number[];
  readonly injury_status: string | null;
  /** Current slot id (a wire player: the bench, 20). */
  readonly slot_id: number;
  readonly droppable: boolean | null;
  /** Projected points per value week, aligned with the request's `weeks` (null → 0; bye → 0). */
  readonly weekly: readonly (number | null)[];
  readonly bye_week: Week | null;
  /** ESPN `ownership.auctionValueAverage` — a crowd comparator, never Δ. */
  readonly auction_value_average: number | null;
}

/** One team: its roster and the seeding simulator's view of it. */
export interface TradeTeam {
  readonly team_id: number;
  readonly name: UntrustedText;
  readonly players: readonly TradePlayer[];
  /** E3 `season` readings with this team as `me` (marginal values on); null → cold start. */
  readonly readings?: readonly SeasonReading[] | null;
  /** P(this team alive) by playoff week (string keys); a playoff week without one is weighted 1. */
  readonly alive_by_week?: Readonly<Record<string, number>>;
  /**
   * The scoring periods `readings`' +3-points-per-week marginal spans (the season simulator's
   * `marginal_weeks`: this team's undecided regular-season matchups, the week in progress among
   * them). ΔU scales that marginal by the trade's points over exactly these weeks. Absent: the
   * regular season's weeks from `as_of_week` on (the simulator's horizon while the as-of week is
   * undecided).
   */
  readonly marginal_weeks?: number;
}

/** An E6 request (validated by the tool's zod schema; re-checked here). */
export interface TradeRequest {
  readonly roster: RosterSlots;
  readonly rules: LeagueRules;
  /** The value weeks, ascending — the first week the traded players can play first. */
  readonly weeks: readonly Week[];
  /**
   * The week the players were read for — the week their ESPN injury statuses describe (the call's
   * week, ≤ the first value week). Value week `w` is judged `w − as_of_week` weeks out by the health
   * multiplier (`availability`): when E6 leaves out a current week the trade cannot reach, the first
   * value week is NEXT week, and judging it as the week the status describes valued it under this
   * week's rule — a doubtful player's whole status probability and no weekly miss (Stage C finding
   * trade-locked-week-counted).
   */
  readonly as_of_week: Week;
  readonly me: TradeTeam;
  /** Every other team (the partner is found by id). */
  readonly teams: readonly TradeTeam[];
  readonly offer?: {
    readonly partner_team_id: number;
    readonly give: readonly number[];
    readonly get: readonly number[];
  } | null;
  readonly find_partners?: {
    readonly need_position: string;
    readonly max_partners?: number;
  } | null;
  readonly horizon?: "ros" | "playoffs";
  readonly seeding_mode?: "config" | "both";
  readonly seeding_config: { readonly mode: SeedingMode; readonly confirmed_at: string | null };
  /** The best available players (the wire) — a seat a trade frees is filled from here. */
  readonly free_agents?: readonly TradePlayer[];
  readonly n_sims?: number;
  readonly clock: Clock;
  readonly rng: Rng;
  readonly pacer?: Pacer;
  readonly inputs?: readonly InputFreshness[];
  /**
   * The CPU (ms) the call has left for this engine (plan 07 E1 [A-7]: one 8 s deadline per call;
   * Stage C finding analytics-cpu-deadline-per-run): the Monte Carlo, the counter-offers and the
   * partner search share it (RunBudget); past it the answer is built from what was evaluated,
   * said in a `partial:` warning. null = off (the test-only switch); absent = COOPERATIVE.deadlineMs.
   */
  readonly deadline_ms?: number | null;
}

/** E6's outcome. */
export interface TradeOutcome {
  readonly data: TradeData;
  readonly warnings: readonly string[];
  /** The CPU deadline stopped a run: the answer is built from what was evaluated (said). */
  readonly partial?: boolean;
}

const A = (text: string, revisit_trigger: string): Assumption => ({ text, revisit_trigger });
const BENCH = 20;
const IR = 21;
/** A projected value as the lineup kernel may read it: finite and ≥ 0 (NaN / ±∞ / null → 0). */
const nonNeg = (x: number | null | undefined): number =>
  typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0;
const own = (p: TradePlayer): number => p.weekly.reduce<number>((s, v) => s + nonNeg(v), 0);
const asc = (xs: readonly number[]): number[] => [...xs].sort((a, b) => a - b);

/**
 * Health-adjusted availability of a player `wi` weeks after the week his ESPN status describes (sib
 * §5.4; the roleHolds rule): that week (0) by his status alone, a later one by the status's recovery
 * and the position's weekly miss rate.
 */
export function availability(
  p: Pick<TradePlayer, "position" | "injury_status">,
  wi: number,
): number {
  const miss = Object.hasOwn(TRADE.weeklyMiss, p.position)
    ? (TRADE.weeklyMiss[p.position] ?? TRADE.defaultWeeklyMiss)
    : TRADE.defaultWeeklyMiss;
  const status = p.injury_status;
  const pa =
    status !== null && Object.hasOwn(P_ACTIVE_BY_STATUS, status)
      ? (P_ACTIVE_BY_STATUS[status] ?? 1)
      : 1;
  const injury = 1 - (1 - pa) * TRADE.injuryRecovery ** wi;
  return injury * (wi === 0 ? 1 : 1 - miss);
}

const rosCv = (position: string): number =>
  Object.hasOwn(TRADE.rosCv, position)
    ? (TRADE.rosCv[position] ?? TRADE.defaultRosCv)
    : TRADE.defaultRosCv;

/** How a lineup is valued in a pass: health on/off, and per-player multipliers (a MC path). */
interface Pass {
  readonly health: boolean;
  readonly mult: ReadonlyMap<number, number> | null;
}

interface Ctx {
  readonly seats: readonly number[];
  readonly weeks: readonly Week[];
  /** The week the players' statuses describe (TradeRequest.as_of_week). */
  readonly asOf: Week;
  readonly capacity: number;
  readonly irSeats: number;
  readonly eligible: Map<TradePlayer, ReadonlySet<number>>;
  /**
   * L(players) per (player ids, week values), for the whole request: the partner search and the
   * counters re-solve the same rosters week after week, and each step must stay a short macrotask
   * (plan 10 A16a's 50 ms stall bound). Bounded by LINEUP_MEMO_MAX.
   */
  readonly lineups: Map<string, number>;
}

/** Most memoised lineup values one trade request keeps. */
const LINEUP_MEMO_MAX = 100_000;

function fastOf(ctx: Ctx, p: TradePlayer, wi: number, pass: Pass): FastPlayer {
  let eligible = ctx.eligible.get(p);
  if (eligible === undefined) {
    eligible = new Set(p.eligible_slot_ids);
    ctx.eligible.set(p, eligible);
  }
  const base = nonNeg(p.weekly[wi]);
  // value week wi is (week − as-of week) weeks after the week his status describes, never wi
  const h = pass.health ? availability(p, (ctx.weeks[wi] ?? ctx.asOf) - ctx.asOf) : 1;
  const m = pass.mult?.get(p.player_id) ?? 1;
  return { eligible, value: base * h * m };
}

/** The active (non-IR) players of a roster. */
const activeOf = (players: readonly TradePlayer[]): TradePlayer[] =>
  players.filter((p) => slotClassOf(p.slot_id) !== "ir");

/**
 * Resumable work: it yields after each lineup solve it makes (a memoised value is no solve), so a
 * cooperative step is at most one solve however large the unit of work — one trade package's
 * evaluation solves many (its drops, the wire's ranking, both sides' weeks): more than 50 in one step
 * before, counted by trade-slices.test.ts (plan 03 §1.2's ≤ 20 ms batch; changelog §R10 timing items;
 * on fx-10h the longest CPU turn read 12–19 ms before and after, round 3's review on the owner's Mac).
 * Drained, it is the same computation in the same order: the same answer (drainSteps).
 */
type Steps<T> = Generator<void, T, undefined>;

/**
 * L(players, w) for every value week. Weeks whose player values are identical (a rest-of-season total
 * shared evenly, a healthy roster) are solved once: the assignment depends only on the values.
 */
function* lineupWeeksSteps(ctx: Ctx, players: readonly TradePlayer[], pass: Pass): Steps<number[]> {
  const act = activeOf(players);
  const ids = act.map((p) => p.player_id).join(",");
  const out: number[] = [];
  for (let wi = 0; wi < ctx.weeks.length; wi++) {
    const fast = act.map((p) => fastOf(ctx, p, wi, pass));
    // the players (their eligibility) and their values decide the assignment, nothing else
    const key = `${ids}|${fast.map((f) => f.value).join(",")}`;
    const hit = ctx.lineups.get(key);
    if (hit !== undefined) {
      out.push(hit);
      continue;
    }
    const v = fastLineupValue(ctx.seats, fast);
    if (ctx.lineups.size < LINEUP_MEMO_MAX) ctx.lineups.set(key, v);
    out.push(v);
    yield;
  }
  return out;
}

/** lineupWeeksSteps in one go (a Monte Carlo path: one path is one step, at most 4 × weeks solves). */
function lineupWeeks(ctx: Ctx, players: readonly TradePlayer[], pass: Pass): number[] {
  return drainSteps(lineupWeeksSteps(ctx, players, pass));
}

/** One side's roster change: the roster after, the drops, the wire fills. */
interface SideAfter {
  readonly after: TradePlayer[];
  readonly drops: readonly { readonly player: TradePlayer; readonly value: number }[];
  /** Uneven trade with an open seat: the player cut on the next add (not inside Δ). */
  readonly next_cut: { readonly player: TradePlayer; readonly value: number } | null;
  readonly fills: readonly TradePlayer[];
}

const weighted = (values: readonly number[], weight: readonly number[]): number =>
  values.reduce((s, v, i) => s + v * (weight[i] ?? 1), 0);

/**
 * The cheapest player to cut from `players` (least weighted lineup loss; ties by own total, then
 * id), never one of `keep`; undroppable players only when nothing else is left.
 */
function* cheapestCutSteps(
  ctx: Ctx,
  players: readonly TradePlayer[],
  keep: ReadonlySet<number>,
  weight: readonly number[],
): Steps<{ player: TradePlayer; value: number } | null> {
  const act = activeOf(players);
  const base = yield* lineupWeeksSteps(ctx, act, { health: true, mult: null });
  const baseV = weighted(base, weight);
  const pool = act.filter((p) => !keep.has(p.player_id));
  const droppable = pool.filter((p) => p.droppable !== false);
  const cands = droppable.length > 0 ? droppable : pool;
  let best: { player: TradePlayer; value: number; own: number } | null = null;
  for (const p of cands) {
    const rest = act.filter((x) => x !== p);
    const without = yield* lineupWeeksSteps(ctx, rest, { health: true, mult: null });
    const loss = baseV - weighted(without, weight);
    const o = own(p);
    if (
      best === null ||
      loss < best.value - 1e-9 ||
      (Math.abs(loss - best.value) <= 1e-9 &&
        (o < best.own || (o === best.own && p.player_id < best.player.player_id)))
    )
      best = { player: p, value: loss, own: o };
  }
  return best === null ? null : { player: best.player, value: round(best.value, 3) };
}

/** One side's roster change before any wire fill, and the seats the trade frees. */
interface SideCore {
  readonly after: TradePlayer[];
  readonly drops: readonly { readonly player: TradePlayer; readonly value: number }[];
  readonly next_cut: { readonly player: TradePlayer; readonly value: number } | null;
  /** Active seats the trade frees (fewer active players than before, below capacity). */
  readonly freed: number;
}

/** The roster after giving `out` and receiving `inc`: received IR-eligible players use open IR seats. */
function* sideCoreSteps(
  ctx: Ctx,
  before: readonly TradePlayer[],
  out: ReadonlySet<number>,
  inc: readonly TradePlayer[],
  weight: readonly number[],
): Steps<SideCore> {
  const kept = before.filter((p) => !out.has(p.player_id));
  let irUsed = kept.filter((p) => slotClassOf(p.slot_id) === "ir").length;
  const received = inc.map((p) => {
    if (isIrEligible(p.injury_status) && p.eligible_slot_ids.includes(IR) && irUsed < ctx.irSeats) {
      irUsed += 1;
      return { ...p, slot_id: IR };
    }
    return { ...p, slot_id: BENCH };
  });
  let after = [...kept, ...received];
  const keep = new Set(received.map((p) => p.player_id));
  const drops: { player: TradePlayer; value: number }[] = [];
  while (activeOf(after).length > ctx.capacity) {
    const cut = yield* cheapestCutSteps(ctx, after, keep, weight);
    if (cut === null) break;
    drops.push(cut);
    after = after.filter((p) => p !== cut.player);
  }
  const uneven = inc.length > out.size;
  const nextCut =
    uneven && drops.length === 0 ? yield* cheapestCutSteps(ctx, after, keep, weight) : null;
  const freed = Math.max(
    0,
    Math.min(
      ctx.capacity - activeOf(after).length,
      activeOf(before).length - activeOf(after).length,
    ),
  );
  return { after, drops, next_cut: nextCut, freed };
}

/** A side for the joint wire fill: its roster change and its value weights. */
interface FillSide {
  readonly core: SideCore;
  readonly weight: readonly number[];
}

/**
 * Fills the seats a trade frees on BOTH sides from ONE wire: a free agent one side takes is gone for
 * the other (Stage C finding trade-wire-fill-free-waivers — each side filled from the same list on
 * its own, so one free agent counted for both teams). Greedy over the two sides' remaining seats:
 * each step adds the wire player with the larger weighted lineup gain to his side (only a positive
 * gain fills a seat); a tie goes to the later side — the partner, conservative for me. One side
 * alone fills exactly as before (the best gain, ties by wire order). Each side's ranking is computed
 * once per roster it holds and only re-ranked after it takes a player (the cost of the per-side fill).
 */
function* fillJointlySteps(
  ctx: Ctx,
  sides: readonly FillSide[],
  wire: readonly TradePlayer[],
): Steps<TradePlayer[][]> {
  const pass: Pass = { health: true, mult: null };
  const fills: TradePlayer[][] = sides.map(() => []);
  const afters = sides.map((x) => [...x.core.after]);
  const left = sides.map((x) => x.core.freed);
  const used = new Set<number>();
  /** Side i's candidates under its current roster: positive gains, best first (stable by wire order). */
  function* rankOf(i: number): Steps<{ p: TradePlayer; gain: number }[]> {
    const after = afters[i] ?? [];
    const weight = sides[i]?.weight ?? [];
    const cur = weighted(yield* lineupWeeksSteps(ctx, after, pass), weight);
    const ranked: { p: TradePlayer; gain: number; at: number }[] = [];
    for (let at = 0; at < wire.length; at++) {
      const w = wire[at];
      if (w === undefined) continue;
      if (used.has(w.player_id) || after.some((x) => x.player_id === w.player_id)) continue;
      const withHim = yield* lineupWeeksSteps(ctx, [...after, { ...w, slot_id: BENCH }], pass);
      const gain = weighted(withHim, weight) - cur;
      if (gain > 1e-9) ranked.push({ p: w, gain, at });
    }
    // best gain first; within 1e-12 the wire's own order decides (as the per-side fill did)
    ranked.sort((a, b) => (Math.abs(a.gain - b.gain) <= 1e-12 ? a.at - b.at : b.gain - a.gain));
    return ranked;
  }
  const ranks: { p: TradePlayer; gain: number }[][] = [];
  for (let i = 0; i < sides.length; i++)
    ranks.push((left[i] ?? 0) > 0 && wire.length > 0 ? yield* rankOf(i) : []);
  for (;;) {
    let best: { side: number; p: TradePlayer; gain: number } | null = null;
    for (let i = 0; i < sides.length; i++) {
      if ((left[i] ?? 0) <= 0) continue;
      const top = (ranks[i] ?? []).find((c) => !used.has(c.p.player_id));
      if (top === undefined) continue;
      if (best === null || top.gain > best.gain + 1e-12 || Math.abs(top.gain - best.gain) <= 1e-12)
        best = { side: i, p: top.p, gain: top.gain };
    }
    if (best === null) break;
    used.add(best.p.player_id);
    const filled = { ...best.p, slot_id: BENCH };
    fills[best.side]?.push(filled);
    afters[best.side]?.push(filled);
    left[best.side] = (left[best.side] ?? 0) - 1;
    // the side that took him holds a new roster: its gains change; the other's only lose him
    ranks[best.side] = (left[best.side] ?? 0) > 0 ? yield* rankOf(best.side) : [];
  }
  return fills;
}

/** A side's SideAfter: its roster change with the fills the joint allocation gave it. */
function withFills(core: SideCore, fills: readonly TradePlayer[]): SideAfter {
  return {
    after: [...core.after, ...fills],
    drops: core.drops,
    next_cut: core.next_cut,
    fills,
  };
}

/** The value weights of a team: playoff weeks by P(alive) (1 when not given); `playoffs` horizon → only those. */
function weightsOf(
  weeks: readonly Week[],
  rules: LeagueRules,
  team: TradeTeam,
  horizon: "ros" | "playoffs",
): number[] {
  const playoff = new Set(rules.playoffs.playoff_weeks);
  return weeks.map((w) => {
    if (!playoff.has(w)) return horizon === "playoffs" ? 0 : 1;
    const v = team.alive_by_week?.[String(w)];
    return v !== undefined && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
  });
}

interface SideEval {
  readonly delta: number;
  readonly raw: number;
  readonly weekly: number[];
  readonly after: SideAfter;
  readonly beforeVals: number[];
  readonly afterVals: number[];
}

/** One side's Δ over a roster change already decided (its fills included). */
function* evalAfterSteps(
  ctx: Ctx,
  before: readonly TradePlayer[],
  after: SideAfter,
  weight: readonly number[],
): Steps<SideEval> {
  const healthy: Pass = { health: true, mult: null };
  const rawPass: Pass = { health: false, mult: null };
  const b = yield* lineupWeeksSteps(ctx, before, healthy);
  const a = yield* lineupWeeksSteps(ctx, after.after, healthy);
  const weekly = a.map((v, i) => (v - (b[i] ?? 0)) * (weight[i] ?? 1));
  const delta = weekly.reduce((s, v) => s + v, 0);
  const rawAfter = yield* lineupWeeksSteps(ctx, after.after, rawPass);
  const rawBefore = yield* lineupWeeksSteps(ctx, before, rawPass);
  const raw = weighted(rawAfter, weight) - weighted(rawBefore, weight);
  return { delta, raw, weekly, after, beforeVals: b, afterVals: a };
}

/** One side of a trade: its roster before, what it gives (ids), what it gets, its weights. */
interface PairSide {
  readonly before: readonly TradePlayer[];
  readonly out: ReadonlySet<number>;
  readonly inc: readonly TradePlayer[];
  readonly weight: readonly number[];
}

/**
 * Both sides of one trade: each roster change, the seats it frees filled JOINTLY from the one wire
 * (fillJointly — never the same free agent on both sides), then each side's Δ. [me, partner].
 */
function* evalPairSteps(
  ctx: Ctx,
  me: PairSide,
  partner: PairSide,
  wire: readonly TradePlayer[],
): Steps<readonly [SideEval, SideEval]> {
  const cm = yield* sideCoreSteps(ctx, me.before, me.out, me.inc, me.weight);
  const cp = yield* sideCoreSteps(ctx, partner.before, partner.out, partner.inc, partner.weight);
  const [fm, fp] = yield* fillJointlySteps(
    ctx,
    [
      { core: cm, weight: me.weight },
      { core: cp, weight: partner.weight },
    ],
    wire,
  );
  const em = yield* evalAfterSteps(ctx, me.before, withFills(cm, fm ?? []), me.weight);
  const ep = yield* evalAfterSteps(ctx, partner.before, withFills(cp, fp ?? []), partner.weight);
  return [em, ep];
}

/**
 * ΔU of one side under one reading: the +3 points-per-week marginal scaled linearly (research 05
 * §2.4). That marginal is the change from 3 more points in EACH week of the simulator's horizon
 * (`horizonWeeks`: the team's undecided regular-season matchups, the week in progress among them),
 * so the trade's regular-season points are spread over the same horizon: Δ / horizon / 3. Divided by
 * the value weeks instead, a trade that cannot reach the as-of week (E6 leaves it out mid-week)
 * scaled ΔU by 11/10 with identical weekly impacts (Stage C finding trade-locked-week-counted).
 */
function deltaUOf(
  reading: SeasonReading | undefined,
  regDelta: number,
  regWeeks: number,
  horizonWeeks: number,
): MarginalValue {
  if (regWeeks <= 0) return { d_p_playoffs: 0, d_p_bye: 0 };
  if (reading === undefined) {
    const wins = regDelta / PF_PER_WIN_COLD_START;
    return {
      d_p_playoffs: round(wins * TRADE.coldDpPlayoffsPerWin, 4),
      d_p_bye: round(wins * TRADE.coldDpByePerWin, 4),
    };
  }
  if (!(horizonWeeks > 0)) return { d_p_playoffs: 0, d_p_bye: 0 };
  const scale = regDelta / horizonWeeks / 3;
  const mv = reading.marginal_values.plus_3_ppw;
  const clampTo = (d: number, p: number): number => round(Math.min(1 - p, Math.max(-p, d)), 4);
  return {
    d_p_playoffs: clampTo(scale * mv.d_p_playoffs, reading.p_playoffs),
    d_p_bye: clampTo(scale * mv.d_p_bye, reading.p_bye),
  };
}

function readingsToRun(req: TradeRequest): SeedingMode[] {
  return req.seeding_mode === "both" ? ["espn_rule", "points_only"] : [req.seeding_config.mode];
}

/**
 * The weeks a team's readings' +3 ppw marginal spans: the simulator's own count when the caller
 * passed it, else the regular season's weeks from the as-of week on (the simulator's horizon while
 * that week is undecided), else the regular-season value weeks.
 */
function horizonOf(req: TradeRequest, t: TradeTeam, regWeeks: number): number {
  const given = t.marginal_weeks;
  if (typeof given === "number" && Number.isFinite(given) && given >= 0) return given;
  const fromAsOf = regularSeasonWeeks(req.rules.playoffs).filter((w) => w >= req.as_of_week);
  return fromAsOf.length > 0 ? fromAsOf.length : regWeeks;
}

function deltaU(req: TradeRequest, partner: TradeTeam, me: SideEval, pe: SideEval): DeltaU {
  const regular = req.weeks.map((w) => !req.rules.playoffs.playoff_weeks.includes(w));
  const regWeeks = regular.filter(Boolean).length;
  const reg = (e: SideEval): number =>
    e.weekly.reduce((s, v, i) => s + (regular[i] === true ? v : 0), 0);
  const modes = readingsToRun(req);
  const rows = modes.map((mode) => ({
    seeding_mode: mode,
    me: deltaUOf(
      req.me.readings?.find((r) => r.seeding_mode === mode),
      reg(me),
      regWeeks,
      horizonOf(req, req.me, regWeeks),
    ),
    partner: deltaUOf(
      partner.readings?.find((r) => r.seeding_mode === mode),
      reg(pe),
      regWeeks,
      horizonOf(req, partner, regWeeks),
    ),
  }));
  const cfg = rows.find((r) => r.seeding_mode === req.seeding_config.mode) ?? rows[0];
  const sim = modes.every(
    (m) =>
      req.me.readings?.some((r) => r.seeding_mode === m) === true &&
      partner.readings?.some((r) => r.seeding_mode === m) === true,
  );
  return {
    me: cfg?.me ?? { d_p_playoffs: 0, d_p_bye: 0 },
    partner: cfg?.partner ?? { d_p_playoffs: 0, d_p_bye: 0 },
    reading: req.seeding_mode === "both" ? "both" : req.seeding_config.mode,
    basis: sim ? "season_sim" : "cold_start",
    by_reading: rows,
  };
}

/** The fields a depth comparison reads (a trade player, an activity rival's player). */
export type DepthPlayer = Pick<TradePlayer, "position" | "slot_id" | "weekly">;

/**
 * Each starting position's gap to the league median at the same depth (the mean of a team's top-n
 * active players at the position, n = its starting seats), largest gap first (ties by name).
 */
export function positionGaps(
  team: readonly DepthPlayer[],
  league: readonly (readonly DepthPlayer[])[],
  roster: RosterSlots,
): { readonly position: string; readonly gap: number }[] {
  const counts = new Map<string, number>();
  for (const s of roster.slots) {
    if (s.class !== "starter") continue;
    const pos = startPosition(s.slot_id);
    if (pos !== null) counts.set(pos, (counts.get(pos) ?? 0) + s.count);
  }
  const total = (p: DepthPlayer): number => p.weekly.reduce<number>((s, v) => s + nonNeg(v), 0);
  const out: { position: string; gap: number }[] = [];
  for (const [pos, n] of counts) {
    const depth = (players: readonly DepthPlayer[]): number => {
      const vals = players
        .filter((p) => slotClassOf(p.slot_id) !== "ir" && p.position === pos)
        .map(total)
        .sort((a, b) => b - a);
      return vals.slice(0, n).reduce((s, v) => s + v, 0) / n;
    };
    const mine = depth(team);
    const all = league.map(depth).sort((a, b) => a - b);
    const median = all.length === 0 ? mine : (all[Math.floor((all.length - 1) / 2)] ?? mine);
    out.push({ position: pos, gap: round(median - mine, 3) });
  }
  return out.sort((a, b) => b.gap - a.gap || (a.position < b.position ? -1 : 1));
}

/** A team's weakest starting position: the largest gap to the league median at the same depth. */
export function weakestPosition(
  team: readonly DepthPlayer[],
  league: readonly (readonly DepthPlayer[])[],
  roster: RosterSlots,
): string | null {
  return positionGaps(team, league, roster)[0]?.position ?? null;
}

const START_POSITIONS: Readonly<Record<number, string>> = Object.freeze({
  0: "QB",
  2: "RB",
  4: "WR",
  6: "TE",
  16: "D/ST",
  17: "K",
});
const startPosition = (slotId: number): string | null => START_POSITIONS[slotId] ?? null;

function findPlayers(players: readonly TradePlayer[], ids: readonly number[]): TradePlayer[] {
  return ids.map((id) => {
    const p = players.find((x) => x.player_id === id);
    if (p === undefined)
      throw new AnalyticsError("invalid_request", "a traded player is not on that roster", "offer");
    return p;
  });
}

/**
 * The players a partner's proposal lists, named (changelog §R18, R18-9; plan 07 E6
 * `partners[].players[]`): one entry per id of `give`, then of `get`, in that order — `mine` (the
 * user's roster the call read) names `give`, `theirs` (the partner's) names `get`. Each name is
 * third-party text in the form every player name ships (plan 01 §4.4 after A7a; plan 07's legend
 * reads R18-9's `name: UT` so, as for R16-6's `truncated_names[].name`): the row's own bare
 * `espn.player.name` string, capped and stripped by the normaliser, never re-wrapped — the tool's
 * schema lists its path. An id its side's roster does not hold is named as every analytics answer
 * names a player it cannot (`Player <id>`, unresolvedPlayerName) — never from the other side's
 * roster.
 */
export function proposalPlayers(
  proposal: { readonly give: readonly number[]; readonly get: readonly number[] },
  mine: readonly TradePlayer[],
  theirs: readonly TradePlayer[],
): TradeProposalPlayer[] {
  const side = (ids: readonly number[], roster: readonly TradePlayer[]): TradeProposalPlayer[] =>
    ids.map((id) => ({
      player_id: id,
      name: roster.find((p) => p.player_id === id)?.name ?? unresolvedPlayerName(id),
    }));
  return [...side(proposal.give, mine), ...side(proposal.get, theirs)];
}

function validate(req: TradeRequest): void {
  ensure(
    req.weeks.length >= 1 && req.weeks.length <= SCORING_PERIOD_MAX,
    "value weeks out of range",
    "weeks",
  );
  ensure(
    req.weeks.every((w, i) => i === 0 || w > (req.weeks[i - 1] ?? 0)),
    "value weeks must ascend",
    "weeks",
  );
  ensure(
    Number.isInteger(req.as_of_week) &&
      req.as_of_week >= 1 &&
      req.as_of_week <= (req.weeks[0] ?? 0),
    "the as-of week must be a week no later than the first value week",
    "weeks",
  );
  for (const t of [req.me, ...req.teams])
    for (const p of t.players)
      ensure(
        p.weekly.length === req.weeks.length,
        "weekly values must align with the weeks",
        "weeks",
      );
  for (const p of req.free_agents ?? [])
    ensure(
      p.weekly.length === req.weeks.length,
      "weekly values must align with the weeks",
      "weeks",
    );
  const hasOffer = req.offer !== undefined && req.offer !== null;
  const hasSearch = req.find_partners !== undefined && req.find_partners !== null;
  ensure(hasOffer !== hasSearch, "exactly one of offer and find_partners", "offer");
  // an empty roster is a league state (before the draft), not an argument error (Stage C round 2)
  ensurePlayers(req.me.players.length, "team_id");
  ensure(req.me.players.length <= 60, "roster size out of range", "team_id");
}

/**
 * E6. Throws AnalyticsError `invalid_request` on a malformed offer or search, `roster_empty` when my
 * roster is empty.
 */
export async function analyzeTrade(req: TradeRequest): Promise<TradeOutcome> {
  validate(req);
  const ctx: Ctx = {
    seats: seatPlan(req.roster),
    weeks: req.weeks,
    asOf: req.as_of_week,
    capacity: req.roster.starters + req.roster.bench,
    irSeats: req.roster.ir,
    eligible: new Map(),
    lineups: new Map(),
  };
  const horizon = req.horizon ?? "ros";
  const nowMs = req.clock.nowMs();
  const dl = tradeDeadlineStatus(req.rules.trade, nowMs);
  const assumptions: Assumption[] = [];
  const warnings: string[] = [];
  if (dl.deadline === null)
    assumptions.push(A("the league states no trade deadline", "tradeSettings.deadlineDate is set"));
  else if (dl.passed === true)
    assumptions.push(A("the trade deadline has passed: no trade can be made", "never (read-only)"));
  if (horizon === "playoffs") assumptions.push(A("only playoff weeks are valued", "horizon: ros"));
  assumptions.push(
    A(
      "injury risk is a per-week availability multiplier by position and ESPN status (reported as health_adjustment)",
      "a per-player injury model ships",
    ),
  );
  if ((req.free_agents ?? []).length === 0)
    assumptions.push(
      A(
        "a seat the trade frees is valued at 0 (no free agent to fill it)",
        "the wire is passed as free_agents",
      ),
    );
  const pacer = req.pacer ?? loopPacer(req.clock);
  const budget = new RunBudget(req.deadline_ms);
  const out = await (req.offer !== undefined && req.offer !== null
    ? evaluateOffer(
        req,
        req.offer,
        ctx,
        horizon,
        dl.deadline,
        dl.passed === true,
        assumptions,
        warnings,
        pacer,
        budget,
      )
    : searchPartners(
        req,
        ctx,
        horizon,
        dl.deadline,
        dl.passed === true,
        assumptions,
        warnings,
        pacer,
        budget,
      ));
  return { ...out, partial: out.warnings.some((w) => w.startsWith("partial:")) };
}

async function evaluateOffer(
  req: TradeRequest,
  offer: NonNullable<TradeRequest["offer"]>,
  ctx: Ctx,
  horizon: "ros" | "playoffs",
  deadline: string | null,
  passed: boolean,
  assumptions: Assumption[],
  warnings: string[],
  pacer: Pacer,
  budget: RunBudget,
): Promise<TradeOutcome> {
  const partner = req.teams.find((t) => t.team_id === offer.partner_team_id);
  if (partner === undefined || partner.team_id === req.me.team_id)
    throw new AnalyticsError("invalid_request", "the partner team is not in the league", "offer");
  for (const side of [offer.give, offer.get]) {
    ensure(
      side.length >= 1 && side.length <= TRADE.maxPlayersPerSide,
      "a trade side holds 1..6 players",
      "offer",
    );
    ensure(new Set(side).size === side.length, "a player is listed twice", "offer");
  }
  const give = findPlayers(req.me.players, offer.give);
  const get = findPlayers(partner.players, offer.get);
  const wire = req.free_agents ?? [];
  const wMe = weightsOf(req.weeks, req.rules, req.me, horizon);
  const wP = weightsOf(req.weeks, req.rules, partner, horizon);
  const giveIds = new Set(offer.give);
  const getIds = new Set(offer.get);
  // the offer's own pair, cooperatively (one lineup solve a step) and always whole: before, it ran
  // in the call's turn, and outside the deadline (no budget charge), as it still does
  const base = await runCooperativeSteps(
    evalPairSteps(
      ctx,
      { before: req.me.players, out: giveIds, inc: get, weight: wMe },
      { before: partner.players, out: getIds, inc: give, weight: wP },
      wire,
    ),
    { pacer, deadlineMs: null },
  );
  if (base.value === undefined) throw new Error("trade: the offer's evaluation did not finish");
  const [me, pe] = base.value;

  // Monte Carlo on common random numbers (the drops and fills held at their deterministic choice)
  const nSims = Math.max(20, Math.min(2000, req.n_sims ?? TRADE.nSims));
  const everyone = [
    ...new Map(
      [...req.me.players, ...partner.players, ...me.after.fills, ...pe.after.fills].map((p) => [
        p.player_id,
        p,
      ]),
    ).values(),
  ].sort((a, b) => a.player_id - b.player_id);
  const rng = req.rng.fork("trade");
  const sMe: number[] = [];
  const sP: number[] = [];
  const mc = await runCooperative(
    nSims,
    () => {
      const mult = new Map<number, number>();
      for (const p of everyone) mult.set(p.player_id, gammaMultiplier(rng, rosCv(p.position)));
      const pass: Pass = { health: true, mult };
      const dm =
        weighted(lineupWeeks(ctx, me.after.after, pass), wMe) -
        weighted(lineupWeeks(ctx, req.me.players, pass), wMe);
      const dp =
        weighted(lineupWeeks(ctx, pe.after.after, pass), wP) -
        weighted(lineupWeeks(ctx, partner.players, pass), wP);
      sMe.push(dm);
      sP.push(dp);
    },
    { pacer, deadlineMs: budget.left() },
  );
  budget.spend(mc);
  if (mc.partial)
    warnings.push(
      `partial: ${String(mc.completed)} of ${String(nSims)} trade samples before the CPU deadline`,
    );
  const deltaMe = distFromSamples(sMe, "position_cv", me.delta);
  const deltaPartner = distFromSamples(sP, "position_cv", pe.delta);

  // verdict: fair iff [p10, p90] spans 0 (sib §14.4; plan 10 B5)
  const spans = deltaMe.p10 <= 0 && deltaMe.p90 >= 0;
  const counters =
    spans || deltaMe.p90 < 0
      ? await counterOffers(
          req,
          ctx,
          partner,
          offer,
          wMe,
          wP,
          deltaMe,
          deltaPartner,
          pacer,
          budget,
          warnings,
        )
      : [];
  const verdict: TradeEvaluationData["verdict"] = spans
    ? "fair"
    : deltaMe.p10 > 0
      ? "accept"
      : counters.length > 0
        ? "counter"
        : "decline";

  const uneven = offer.give.length !== offer.get.length;
  const receiving = offer.get.length > offer.give.length ? "me" : "partner";
  const side = receiving === "me" ? me : pe;
  const forced = side.after.drops[0] ?? null;
  const cut = forced ?? side.after.next_cut;
  const impliedDrop: TradeEvaluationData["implied_drop"] =
    uneven && cut !== null
      ? {
          side: receiving,
          player_id: cut.player.player_id,
          name: cut.player.name,
          value: cut.value,
          forced: forced !== null,
        }
      : null;
  if (uneven && impliedDrop === null)
    warnings.push("an uneven trade with no player left to cut: the implied drop is unknown");
  if (me.after.drops.length + pe.after.drops.length > 1)
    assumptions.push(
      A(
        "more than one forced drop: each side's cheapest players beyond the first are cut too",
        "an even trade is proposed",
      ),
    );

  // every fill counted in Δ is named (ids only), and no free agent is on both sides (fillJointly)
  if (me.after.fills.length + pe.after.fills.length > 0) {
    const ids = (f: readonly TradePlayer[]): string =>
      f.length === 0 ? "none" : f.map((x) => String(x.player_id)).join(", ");
    assumptions.push(
      A(
        `the seats the trade frees are filled from the wire, each free agent on one side only: you add ${ids(me.after.fills)}; the partner adds ${ids(pe.after.fills)}`,
        "the free-agent pool changes (a waiver run, a drop)",
      ),
    );
  }

  const du = deltaU(req, partner, me, pe);
  if (du.basis === "cold_start")
    assumptions.push(
      A(
        `ΔU at cold start: ${String(PF_PER_WIN_COLD_START)} points per win and a bubble slope (the seeding simulator was not run for both teams)`,
        "the seeding simulator runs for both teams",
      ),
    );
  else
    assumptions.push(
      A(
        "ΔU scales the seeding simulator's +3 points-per-week marginal value linearly",
        "a re-run of the simulator on the traded rosters",
      ),
    );

  const playoff = new Set(req.rules.playoffs.playoff_weeks);
  const weekly_impact = req.weeks.map((w, i) => ({
    week: w,
    me: round(me.weekly[i] ?? 0, 3),
    partner: round(pe.weekly[i] ?? 0, 3),
  }));
  const playoffImpact = {
    me: round(
      weekly_impact.filter((x) => playoff.has(x.week)).reduce((s, x) => s + x.me, 0),
      3,
    ),
    partner: round(
      weekly_impact.filter((x) => playoff.has(x.week)).reduce((s, x) => s + x.partner, 0),
      3,
    ),
  };

  // byes: an acquired player sharing a bye week with a same-position player I keep
  const conflicts = new Map<number, Set<number>>();
  const horizonWeeks = new Set(req.weeks);
  for (const a of get) {
    if (a.bye_week === null || !horizonWeeks.has(a.bye_week)) continue;
    const others = me.after.after.filter(
      (p) => p.player_id !== a.player_id && p.position === a.position && p.bye_week === a.bye_week,
    );
    if (others.length === 0) continue;
    const set = conflicts.get(a.bye_week) ?? new Set<number>();
    set.add(a.player_id);
    for (const o of others) set.add(o.player_id);
    conflicts.set(a.bye_week, set);
  }
  const bye_conflicts = [...conflicts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([week, ids]) => ({ week, player_ids: asc([...ids]) }));

  const veto =
    req.rules.trade.veto_votes_required === null
      ? null
      : {
          votes_required: req.rules.trade.veto_votes_required,
          risk: vetoRisk(req.rules.trade.veto_votes_required, me.delta, pe.delta),
        };
  const auction = (ps: readonly TradePlayer[]): number | null =>
    ps.every((p) => p.auction_value_average !== null && Number.isFinite(p.auction_value_average))
      ? round(
          ps.reduce((s, p) => s + (p.auction_value_average ?? 0), 0),
          2,
        )
      : null;
  const aGive = auction(give);
  const aGet = auction(get);
  const crowd =
    aGive === null || aGet === null ? null : { auction_value_average: { give: aGive, get: aGet } };

  const why = whyTheyAccept(req, partner, pe, du, get, give);
  const seeding = seedingStatus(du.reading, req.seeding_config.confirmed_at);

  // the recommendation
  const subjects: RecSubject[] = [
    ...asc(offer.get).map((id) => ({
      player_id: id,
      gsis_id: null,
      role: "trade_in" as const,
      slot: null,
    })),
    ...asc(offer.give).map((id) => ({
      player_id: id,
      gsis_id: null,
      role: "trade_out" as const,
      slot: null,
    })),
  ];
  if (impliedDrop !== null && impliedDrop.side === "me" && impliedDrop.forced)
    subjects.push({ player_id: impliedDrop.player_id, gsis_id: null, role: "drop", slot: null });
  const actionOf = (): string => {
    if (passed) return "the trade deadline has passed: no trade can be made";
    switch (verdict) {
      case "accept":
        return `accept: Δ ${fmt(deltaMe.mean)} points (p10 ${fmt(deltaMe.p10)}, p90 ${fmt(deltaMe.p90)})`;
      case "fair":
        return "a fair trade: the Δ interval spans 0 — your call";
      case "counter":
        return `counter: the offer as made loses points (Δ ${fmt(deltaMe.mean)}); ${String(counters.length)} counter${counters.length === 1 ? "" : "s"} gain for both sides`;
      default:
        return `decline: Δ ${fmt(deltaMe.mean)} points (p90 ${fmt(deltaMe.p90)})`;
    }
  };
  const noMove = passed || verdict === "decline" || verdict === "fair";
  const inputs = [...(req.inputs ?? [])];
  const rec: Rec = {
    action: actionOf(),
    subjects,
    lineup: null,
    point_estimate: round(deltaMe.mean, 3),
    distribution: deltaMe,
    delta_vs_next: { value: round(deltaMe.mean, 3), p10: deltaMe.p10, p90: deltaMe.p90 },
    decision_metric: "delta_u",
    drivers: [
      { name: "delta_points_me", contribution: round(me.delta, 3) },
      { name: "health_adjustment", contribution: round(me.delta - me.raw, 3) },
      ...(impliedDrop !== null && impliedDrop.side === "me" && impliedDrop.forced
        ? [
            {
              name: `implied_drop:${String(impliedDrop.player_id)}`,
              contribution: -impliedDrop.value,
            },
          ]
        : []),
      { name: "d_p_playoffs_me", contribution: du.me.d_p_playoffs },
    ],
    assumptions,
    confidence: { role_games: 0, inputs },
    as_of: newestAsOf(inputs, req.clock.nowIso()),
    latest_execution_time: passed || noMove ? null : deadline,
    no_move: noMove,
    log_id: null,
  };
  const data: TradeEvaluationData = {
    kind: "evaluation",
    delta_me: deltaMe,
    delta_partner: deltaPartner,
    delta_u: du,
    seeding,
    weekly_impact,
    playoff_weeks_impact: playoffImpact,
    implied_drop: impliedDrop,
    health_adjustment: { me: round(me.delta - me.raw, 3), partner: round(pe.delta - pe.raw, 3) },
    bye_conflicts,
    why_they_accept: why,
    veto,
    crowd_value_espn: crowd,
    consolidation: { is_2_for_1: uneven, implied_drop: impliedDrop?.player_id ?? null },
    counters,
    verdict,
    deadline,
    rec,
    inputs,
  };
  return { data, warnings };
}

const fmt = (x: number): string => `${x >= 0 ? "+" : ""}${String(round(x, 1))}`;

function vetoRisk(votes: number, dMe: number, dPartner: number): "low" | "medium" | "high" {
  if (votes <= 0) return "low";
  const gap = Math.abs(dMe - dPartner);
  const lopsided = (dMe > 0 && dPartner < 0) || (dPartner > 0 && dMe < 0);
  if (lopsided && gap >= TRADE.vetoHigh) return "high";
  if (gap >= TRADE.vetoMedium) return "medium";
  return "low";
}

/** P(playoffs) at or above which the partner reads as a contender, and as on the bubble. */
const STANDING_CONTENDER_P = 0.6;
const STANDING_BUBBLE_P = 0.2;

function whyTheyAccept(
  req: TradeRequest,
  partner: TradeTeam,
  pe: SideEval,
  du: DeltaU,
  get: readonly TradePlayer[],
  give: readonly TradePlayer[],
): string[] {
  const out: string[] = [];
  out.push(
    pe.delta > 0
      ? `their lineup gains ${String(round(pe.delta, 1))} points over the horizon`
      : `their lineup loses ${String(round(-pe.delta, 1))} points: unlikely to accept as offered`,
  );
  const weak = weakestPosition(
    partner.players,
    req.teams
      .filter((t) => t.team_id !== partner.team_id)
      .map((t) => t.players)
      .concat([req.me.players]),
    req.roster,
  );
  if (weak !== null && give.some((p) => p.position === weak))
    out.push(`it fills their weakest starting position (${weak})`);
  if (get.length > give.length)
    out.push("they consolidate: two of theirs become one starter and a free roster seat");
  if (req.seeding_mode === "both") {
    // changelog §R10, R10-2: under `both`, the partner's standing once per reading, each line
    // naming its reading, from that reading's own P(playoffs) and ΔP(playoffs) (delta_u.by_reading)
    // — the configured reading alone never stands for the other (TR-5-E: a contender seeded
    // record-first can be on the bubble when points alone seed)
    for (const row of du.by_reading) {
      const reading = partner.readings?.find((r) => r.seeding_mode === row.seeding_mode);
      if (reading !== undefined)
        out.push(standingUnder(row.seeding_mode, reading.p_playoffs, row.partner.d_p_playoffs));
    }
    return out;
  }
  // one reading (the configured one): the lines as before R10-2, unchanged
  const mode = req.seeding_config.mode;
  const reading = partner.readings?.find((r) => r.seeding_mode === mode);
  if (reading !== undefined) {
    const p = reading.p_playoffs;
    const d = du.partner.d_p_playoffs;
    if (mode === "points_only")
      out.push(
        `under the points-only reading their seed follows points-for: ΔP(playoffs) ${fmt(d * 100)} pts`,
      );
    else if (p >= STANDING_CONTENDER_P)
      out.push("a contender under the record-first reading: buying now");
    else if (p >= STANDING_BUBBLE_P)
      out.push(
        `on the bubble under the record-first reading: ΔP(playoffs) ${fmt(d * 100)} pts matters to them`,
      );
    else out.push("a long shot under the record-first reading: future value matters more to them");
  }
  return out;
}

/**
 * The partner's standing under one named reading (changelog §R10, R10-2), on the same thresholds as
 * the single-reading lines: "under the record-first reading: …" / "under the points-only reading: …".
 */
function standingUnder(mode: SeedingMode, p: number, d: number): string {
  const standing =
    p >= STANDING_CONTENDER_P
      ? "a contender, buying now"
      : p >= STANDING_BUBBLE_P
        ? `on the bubble, ΔP(playoffs) ${fmt(d * 100)} pts matters to them`
        : "a long shot, future value matters more to them";
  return mode === "points_only"
    ? `under the points-only reading: ${standing} (their seed follows points-for)`
    : `under the record-first reading: ${standing}`;
}

/** Counters: drop one of my given players, or add one of the partner's bench players to the get side. */
async function counterOffers(
  req: TradeRequest,
  ctx: Ctx,
  partner: TradeTeam,
  offer: NonNullable<TradeRequest["offer"]>,
  wMe: readonly number[],
  wP: readonly number[],
  dMe: Dist,
  dP: Dist,
  pacer: Pacer,
  budget: RunBudget,
  warnings: string[],
): Promise<TradeEvaluationData["counters"]> {
  const variants: { give: number[]; get: number[] }[] = [];
  if (offer.give.length >= 2)
    for (const id of offer.give)
      variants.push({ give: offer.give.filter((x) => x !== id), get: [...offer.get] });
  if (offer.get.length < TRADE.maxPlayersPerSide) {
    const extra = partner.players
      .filter((p) => !offer.get.includes(p.player_id) && slotClassOf(p.slot_id) === "bench")
      .sort((a, b) => own(b) - own(a) || a.player_id - b.player_id)
      .slice(0, 3);
    for (const p of extra)
      variants.push({ give: [...offer.give], get: [...offer.get, p.player_id] });
  }
  const wire = req.free_agents ?? [];
  const sdMe = sigmaOf(dMe);
  const sdP = sigmaOf(dP);
  const out: { give: number[]; get: number[]; me: number; partner: number }[] = [];
  // one variant's pair is many lineup solves: the run is resumable inside it (one solve a step), and
  // a deadline between two steps leaves that variant unevaluated (`evaluated` counts whole ones)
  let evaluated = 0;
  function* variantSteps(): Steps<void> {
    for (const v of variants) {
      const g = findPlayers(req.me.players, v.give);
      const t = findPlayers(partner.players, v.get);
      const [em, ep] = yield* evalPairSteps(
        ctx,
        { before: req.me.players, out: new Set(v.give), inc: t, weight: wMe },
        { before: partner.players, out: new Set(v.get), inc: g, weight: wP },
        wire,
      );
      evaluated += 1;
      const m = em.delta;
      const p = ep.delta;
      if (m > 0 && p >= TRADE.partnerEpsilon) out.push({ ...v, me: m, partner: p });
    }
  }
  const run = await runCooperativeSteps(variantSteps(), { pacer, deadlineMs: budget.left() });
  budget.spend(run);
  if (!run.done)
    warnings.push(
      `partial: ${String(evaluated)} of ${String(variants.length)} counter-offers evaluated before the CPU deadline`,
    );
  return out
    .sort((a, b) => b.me - a.me || b.partner - a.partner)
    .slice(0, TRADE.maxCounters)
    .map((c) => ({
      give: asc(c.give),
      get: asc(c.get),
      delta_me: normalDist(c.me, sdMe, "position_cv"),
      delta_partner: normalDist(c.partner, sdP, "position_cv"),
    }));
}

async function searchPartners(
  req: TradeRequest,
  ctx: Ctx,
  horizon: "ros" | "playoffs",
  deadline: string | null,
  passed: boolean,
  assumptions: Assumption[],
  warnings: string[],
  pacer: Pacer,
  budget: RunBudget,
): Promise<TradeOutcome> {
  const search = req.find_partners;
  if (search === undefined || search === null)
    throw new AnalyticsError("invalid_request", "find_partners is required", "find_partners");
  const max = search.max_partners ?? 3;
  ensure(
    Number.isInteger(max) && max >= 1 && max <= TRADE.maxPartners,
    "max_partners must be 1..4",
    "find_partners",
  );
  const need = search.need_position;
  const wire = req.free_agents ?? [];
  const wMe = weightsOf(req.weeks, req.rules, req.me, horizon);
  const league = [req.me, ...req.teams];
  // plan the work per team (cheap), then evaluate one (team, get, package) unit per cooperative step
  interface Plan {
    readonly team: TradeTeam;
    readonly weak: string | null;
    readonly wP: number[];
    best: {
      give: number[];
      get: number[];
      me: number;
      partner: number;
      moved: TradePlayer[];
    } | null;
  }
  const plans: Plan[] = [];
  const units: { plan: Plan; get: TradePlayer; give: number[] }[] = [];
  for (const t of [...req.teams].sort((a, b) => a.team_id - b.team_id)) {
    if (t.team_id === req.me.team_id) continue;
    const weak = weakestPosition(
      t.players,
      league.filter((x) => x.team_id !== t.team_id).map((x) => x.players),
      req.roster,
    );
    const gets = activeOf(t.players)
      .filter((p) => p.position === need)
      .sort((a, b) => own(b) - own(a) || a.player_id - b.player_id)
      .slice(0, TRADE.searchGets);
    const gives = activeOf(req.me.players)
      .filter((p) => p.position !== need && p.droppable !== false)
      .sort(
        (a, b) =>
          Number(b.position === weak) - Number(a.position === weak) ||
          own(b) - own(a) ||
          a.player_id - b.player_id,
      )
      .slice(0, TRADE.searchGives);
    const combos: number[][] = gives.map((g) => [g.player_id]);
    for (let i = 0; i < Math.min(3, gives.length); i++)
      for (let j = i + 1; j < Math.min(3, gives.length); j++)
        combos.push([gives[i]?.player_id ?? 0, gives[j]?.player_id ?? 0]);
    const plan: Plan = {
      team: t,
      weak,
      wP: weightsOf(req.weeks, req.rules, t, horizon),
      best: null,
    };
    plans.push(plan);
    for (const g of gets) for (const give of combos) units.push({ plan, get: g, give });
  }
  // one package's pair is many lineup solves: the run is resumable inside it (one solve a step), and
  // a deadline between two steps leaves that package unevaluated (`evaluated` counts whole ones)
  let evaluated = 0;
  function* packageSteps(): Steps<void> {
    for (const u of units) {
      const gp = findPlayers(req.me.players, u.give);
      const [em, ep] = yield* evalPairSteps(
        ctx,
        { before: req.me.players, out: new Set(u.give), inc: [u.get], weight: wMe },
        {
          before: u.plan.team.players,
          out: new Set([u.get.player_id]),
          inc: gp,
          weight: u.plan.wP,
        },
        wire,
      );
      evaluated += 1;
      const m = em.delta;
      const p = ep.delta;
      if (p < TRADE.partnerEpsilon || m <= 0) continue;
      const best = u.plan.best;
      if (
        best === null ||
        m > best.me + 1e-9 ||
        (Math.abs(m - best.me) <= 1e-9 && p > best.partner)
      )
        u.plan.best = {
          give: u.give,
          get: [u.get.player_id],
          me: m,
          partner: p,
          moved: [...gp, u.get],
        };
    }
  }
  const run = await runCooperativeSteps(packageSteps(), { pacer, deadlineMs: budget.left() });
  budget.spend(run);
  if (!run.done)
    warnings.push(
      `partial: ${String(evaluated)} of ${String(units.length)} packages evaluated before the CPU deadline`,
    );
  const partners: TradePartnersData["partners"][number][] = [];
  for (const plan of plans) {
    const best = plan.best;
    if (best === null) continue;
    const t = plan.team;
    const weak = plan.weak;
    const sd = Math.sqrt(best.moved.reduce((s, p) => s + (rosCv(p.position) * own(p)) ** 2, 0));
    const proposal = { give: asc(best.give), get: asc(best.get) };
    partners.push({
      team_id: t.team_id,
      name: t.name,
      weakest_slot: weak ?? "none",
      proposal,
      // every player the proposal lists, named from the rosters read (changelog §R18, R18-9)
      players: proposalPlayers(proposal, req.me.players, t.players),
      delta_me: normalDist(best.me, sd, "position_cv"),
      delta_partner: normalDist(best.partner, sd, "position_cv"),
    });
  }
  partners.sort((a, b) => b.delta_me.mean - a.delta_me.mean || a.team_id - b.team_id);
  const top = partners.slice(0, max);
  if (top.length === 0)
    warnings.push(
      `no partner gains from a trade for a ${need} with Δ_partner ≥ ${String(TRADE.partnerEpsilon)}`,
    );
  assumptions.push(
    A(
      "partner search: 1-for-1 and 2-for-1 packages, the partner's Δ at least ε, Δ intervals from the moved players' rest-of-season spread",
      "an offer is evaluated with analyze (offer)",
    ),
  );
  const inputs = [...(req.inputs ?? [])];
  const first = top[0];
  const rec: Rec | null =
    first === undefined
      ? null
      : {
          action: passed
            ? "the trade deadline has passed: no trade can be made"
            : `propose to team ${String(first.team_id)}: give ${first.proposal.give.join(", ")}, get ${first.proposal.get.join(", ")}`,
          subjects: [
            ...first.proposal.get.map((id) => ({
              player_id: id,
              gsis_id: null,
              role: "trade_in" as const,
              slot: null,
            })),
            ...first.proposal.give.map((id) => ({
              player_id: id,
              gsis_id: null,
              role: "trade_out" as const,
              slot: null,
            })),
          ],
          lineup: null,
          point_estimate: round(first.delta_me.mean, 3),
          distribution: first.delta_me,
          delta_vs_next: {
            value: round(first.delta_me.mean, 3),
            p10: first.delta_me.p10,
            p90: first.delta_me.p90,
          },
          decision_metric: "marginal_value",
          drivers: top.map((p) => ({
            name: `partner:${String(p.team_id)}`,
            contribution: round(p.delta_me.mean, 3),
          })),
          assumptions,
          confidence: { role_games: 0, inputs },
          as_of: newestAsOf(inputs, req.clock.nowIso()),
          latest_execution_time: passed ? null : deadline,
          no_move: passed,
          log_id: null,
        };
  return {
    data: { kind: "partners", partners: top, deadline, rec, inputs },
    warnings,
  };
}
