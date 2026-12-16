// matchup.ts — E3 `espn_analyze_matchup` modes `pre` and `live` (plan 07 E3 P1; plan 10 B9; sib
// research 05 §11.1–§11.2; research 04 §B.1.7): H2H P(win) of my lineup as set against the
// opponent's (pre-week: his best legal lineup by mean, locks respected; live: his lineup as set),
// by the normal approximation of the sums (same-team correlations from the research 05 §3.2 table,
// cross-roster covariance through shared NFL teams) or by Monte Carlo over the Gaussian copula of
// the unfinished players (ties count half, cooperative batches under the CPU deadline). Live
// conditioning: a FINAL game (ESPN `statsOfficial`, or a bye) is a point mass at the player's ESPN
// actual (`appliedTotal`, statSourceId 0); a game IN PROGRESS keeps the points so far and adds the
// remaining fraction of the pre-game distribution (mean × f, variance × f — independent increments;
// f from the kickoff and a nominal game length, research 04 §B.1.7: ESPN carries no per-player
// in-game clock); a PENDING game keeps the full distribution. A live call WITHOUT its live facts
// (the box score unread, the week's pro games unknown) conditions nothing — plan 01 §5.6–§5.7,
// never fabricate: the lineups as set at their pre-game distributions, `live: null`, `partial`,
// the omission an assumption (an unread actual is not 0 points, an unknown game not a bye).
// `actionable_slots` lists only my starting seats whose occupant can still move (never a locked,
// live or final player; an empty seat only when an unlocked eligible reserve can fill it). ESPN's
// own live win probability is the labelled cross-check, never an input. Pure: clock, rng and
// pacer injected.
// Roadmap C35 Stage 1 (design §4): `opponent_lineup: true` (default off; no tool asks yet) adds the
// opponent's lineup as set against his best (opponent-lineup.ts) — both P(win) numbers from the same
// Monte-Carlo paths as `p_win` (the other lineup's extra players appended to the copula on their own
// stream, so `p_win` and every existing field stay bit-identical when the same paths complete), the
// means, the signed points at risk and the seat issues. Off, nothing below changes. The extra draws
// add per-path work on the same CPU deadline: under a real-clock cut, fewer paths can complete than
// with the option off (Stage 2 must budget for that before it serves the field).
// Ported from sibling @e70c47b (src/domain/analytics/matchup.ts: distQuantile, cholesky, the copula
// sampler, the interval shift), adapted: ESPN slots and locks, live conditioning, cooperative MC.
import type { Clock, Rng } from "../clock.js";
import { canOccupySlot, slotClassOf, sortSlotIds } from "../league/slots.js";
import type { PlayerLock } from "../league/schedule.js";
import type { GameState, IsoInstant, RosterSlots } from "../league/types.js";
import type { Dist, DistBasis } from "../scoring/types.js";
import { LINEUP, SIMS, Z90 } from "./constants.js";
import { loopPacer, runCooperative, type Pacer } from "./cooperative.js";
import { AnalyticsError, ensure, ensurePlayers } from "./errors.js";
import { type AnyStamp, collectInputs, mergeInputs, newestAsOf } from "./inputs.js";
import { bestLineup, type LineupPlayer } from "./lineup.js";
import { readOpponentLineup, type OpponentLineupRead } from "./opponent-lineup.js";
import { clamp, normalCdf, normalDist, normalDraw, round, sigmaOf } from "./math.js";
import { rho, type TotalMember } from "./totals.js";
import type {
  Assumption,
  InputFreshness,
  MatchupWinData,
  OpponentLineupReading,
  Rec,
  RecSubject,
  WinProbMethod,
} from "./types.js";

/** E3 live constants (research 04 §B.1.7; sib research 05 §11.2) — [U] where marked. */
export const LIVE = Object.freeze({
  /** A nominal NFL game from kickoff to final whistle [U] (3 h 10 min; overtime runs past it). */
  gameMs: 190 * 60 * 1000,
  /** The smallest remaining fraction of a game still in progress (overtime, a late final) [U]. */
  minRemaining: 0.02,
  /** The remaining fraction assumed when a live game's kickoff is unknown [U]. */
  unknownRemaining: 0.5,
});

/** One rostered player as E3 sees him: the lineup view plus the live facts of his game. */
export interface MatchupPlayer {
  readonly player: LineupPlayer;
  /**
   * His own game's state this week from the PRO SCHEDULE (`lockPlan` → league/schedule
   * `gameStateOf`: `final` once that game's stats are official) — never the box score's
   * period-level state, which reads `in` for every player with an actual until the whole period is
   * official (src/providers/espn/normalize.ts). `matchupPlayerOf` builds it that way.
   */
  readonly game_state: GameState;
  /** ESPN's actual points this period (`appliedTotal`, statSourceId 0); null before kickoff. */
  readonly points_so_far: number | null;
  /** His game's kickoff (epoch ms), or null (bye, TBD, unknown). */
  readonly kickoff_ms: number | null;
}

/** An E3 `pre` / `live` request. */
export interface MatchupWinRequest {
  readonly mode: "pre" | "live";
  readonly roster: RosterSlots;
  /** My roster in its current slots. */
  readonly me: readonly MatchupPlayer[];
  /** The opponent's roster in its current slots; null or empty → refused (bye week / unreadable). */
  readonly opponent: readonly MatchupPlayer[] | null;
  readonly method?: WinProbMethod;
  readonly n_sims?: number;
  /** ESPN's own numbers (mMatchupScore) — the labelled cross-check. */
  readonly espn_cross_check?: MatchupWinData["espn_cross_check"];
  readonly clock: Clock;
  readonly rng: Rng;
  readonly pacer?: Pacer;
  readonly deadline_ms?: number | null;
  readonly stamps?: readonly AnyStamp[];
  readonly inputs?: readonly InputFreshness[];
  /**
   * `live` only: the live facts this call could not read, one fixed phrase each (the box score's
   * points so far, the pro schedule's game states), or empty / absent when both were read. Without
   * them nothing is conditioned (plan 01 §5.6–§5.7: return what it has, never fabricate — an unread
   * box score is not 0 points and an unknown game is not a bye): every started player keeps his whole
   * pre-game distribution on the lineups as set, `live` is null, the omission is an assumption and a
   * warning, and the outcome is `partial`.
   */
  readonly live_unread?: readonly string[];
  /**
   * `live` only: the live facts the session refused (ESPN_REQUIRES_COOKIES / ESPN_AUTH_REJECTED), one
   * fixed phrase each, as in `live_unread`. They are unread too, so nothing is conditioned on them,
   * but the call's session line says them (src/mcp/refusals.ts), never as unavailable (changelog
   * §R12, R12-4; the round-5 verifier's F2): the "live conditioning unavailable" warning names only
   * `live_unread`'s facts, and the assumption names both. Leaving a refused fact out of `live_unread`
   * conditioned P(win) on a box score never read (a finished starter scored 0).
   */
  readonly live_refused?: readonly string[];
  /**
   * A later week of a multi-week matchup period: the points each side already holds from the
   * period's earlier weeks (ESPN `points_by_week`), carried into the margin of every method — the
   * normal approximation and every Monte-Carlo path — so P(win), its interval and the margin are
   * the period's, never a 0–0 start (research 05 §2.3; Stage C finding
   * matchup-multiweek-prior-points-ignored). Null / absent: the week is the whole period.
   */
  readonly banked?: { readonly me: number; readonly opponent: number } | null;
  /**
   * Roadmap C35: also read the opponent's lineup as set against his best (`data.opponent_lineup`,
   * `opponent_lineup_notes`). Default off; off, the outcome is byte-identical to a call without it.
   * On, every other field is too as long as the Monte Carlo run completes the same paths: with an
   * injected deterministic pacer, or when no CPU deadline cuts it. Under a real-clock deadline
   * (`loopPacer(clock)` with `deadline_ms`) the other lineup's extra draws cost CPU time, so fewer
   * paths can finish and `p_win`, `completed_paths`, `partial` and the `partial:` warning can differ
   * from the option-off call. No tool passes this option yet (Stage 2 must budget for it first).
   */
  readonly opponent_lineup?: boolean;
  /**
   * Roadmap C35: the week's pro games were read, so a `bye` game state means no game (the seat
   * issue `no_game`). Default false: an unread schedule is not a bye.
   */
  readonly schedule_known?: boolean;
}

/** E3 `pre` / `live`'s outcome. */
export interface MatchupWinOutcome {
  readonly data: MatchupWinData;
  /**
   * `partial` (never cached): the Monte-Carlo sampler stopped at the CPU deadline, or a live call
   * ran without the live facts it names (`live_unread`).
   */
  readonly partial: boolean;
  /** Paths completed (0 for `method: normal`). */
  readonly completed_paths: number;
  readonly warnings: readonly string[];
  /**
   * Roadmap C35, only with `opponent_lineup: true`: the reading's own warnings and assumptions, kept
   * apart so `warnings` and `rec.assumptions` stay byte-identical (Stage 2 decides how they are
   * served), and the paths of a separate run of the other lineup when `p_win`'s own run was skipped
   * (null when it was not needed).
   */
  readonly opponent_lineup_notes?: {
    readonly warnings: readonly string[];
    readonly assumptions: readonly Assumption[];
    readonly alt_completed_paths: number | null;
  };
}

/**
 * A MatchupPlayer from E2's LineupPlayer, the player's lock-plan row (his game's state and kickoff
 * from the pro schedule) and ESPN's actual this period (the box score's `actual.applied_total`). No
 * lock row reads as `tbd` — his game is unknown, which is neither a bye nor a final (a no-team
 * player's row says `bye` itself), so a live call keeps his pre-game distribution.
 */
export function matchupPlayerOf(
  player: LineupPlayer,
  lock: Pick<PlayerLock, "game_state" | "kickoff"> | null,
  actual: number | null,
): MatchupPlayer {
  const k = lock?.kickoff ?? null;
  const ms = k === null ? null : Date.parse(k);
  return {
    player,
    game_state: lock?.game_state ?? "tbd",
    points_so_far: actual,
    kickoff_ms: ms === null || !Number.isFinite(ms) ? null : ms,
  };
}

// --- distributions (ported) -------------------------------------------------------------------------

/**
 * The inverse CDF of a Dist, piecewise linear through its knots (0 → a floor below p10, then
 * p10…p90, 1 → a cap above p90); the zero mass `p_zero` is honoured first.
 */
export function distQuantile(d: Dist, u: number): number {
  if (u < d.p_zero) return 0;
  const lo = Math.min(0, d.p10 - (d.p25 - d.p10));
  const hi = d.p90 + (d.p90 - d.p75) * 1.5;
  const knots: readonly (readonly [number, number])[] = [
    [0, Math.min(lo, d.p10)],
    [0.1, d.p10],
    [0.25, d.p25],
    [0.5, d.p50],
    [0.75, d.p75],
    [0.9, d.p90],
    [1, Math.max(hi, d.p90)],
  ];
  const x = clamp(u, 0, 1);
  const i = Math.max(
    1,
    knots.findIndex(([k]) => x <= k),
  );
  const [u0, v0] = knots[i - 1] ?? [0, 0];
  const [u1, v1] = knots[i] ?? [1, 0];
  return u1 === u0 ? v1 : v0 + ((x - u0) / (u1 - u0)) * (v1 - v0);
}

/** Lower-triangular Cholesky factor of a correlation matrix; a non-PD pivot falls back to 1e-9. */
export function cholesky(c: readonly (readonly number[])[]): number[][] {
  const n = c.length;
  const l = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      const li = l[i] ?? [];
      const lj = l[j] ?? [];
      let s = c[i]?.[j] ?? 0;
      for (let k = 0; k < j; k++) s -= (li[k] ?? 0) * (lj[k] ?? 0);
      li[j] = i === j ? Math.sqrt(Math.max(s, 1e-9)) : s / (lj[j] ?? 1);
    }
  }
  return l;
}

// --- live conditioning ----------------------------------------------------------------------------

/** Where a started player stands (plan 07 E3 `live`). */
export type LiveStatus = "final" | "live" | "pending";

/** One started player's contribution to his side's total. */
export interface Contribution {
  readonly player_id: number;
  readonly side: "me" | "opp";
  readonly status: LiveStatus;
  readonly so_far: number;
  /** The remaining fraction of his game (1 pending, 0 final). */
  readonly fraction_remaining: number;
  readonly rem_mean: number;
  readonly rem_sd: number;
  readonly dist: Dist;
  readonly position: string;
  readonly pro_team_id: number | null;
}

/** The remaining fraction of a game in progress at `nowMs` (research 04 §B.1.7; [U] game length). */
export function fractionRemaining(kickoffMs: number | null, nowMs: number): number {
  if (kickoffMs === null || !Number.isFinite(kickoffMs)) return LIVE.unknownRemaining;
  const f = 1 - (nowMs - kickoffMs) / LIVE.gameMs;
  return clamp(f, LIVE.minRemaining, 1);
}

/** How one started player contributes in `mode` at `nowMs`. */
export function contributionOf(
  p: MatchupPlayer,
  side: "me" | "opp",
  mode: "pre" | "live",
  nowMs: number,
): Contribution {
  const d = p.player.points;
  const sd = sigmaOf(d);
  const base = {
    player_id: p.player.player_id,
    side,
    dist: d,
    position: p.player.position,
    pro_team_id: p.player.pro_team_id,
  };
  const pts = p.points_so_far !== null && Number.isFinite(p.points_so_far) ? p.points_so_far : 0;
  if (mode === "live" && (p.game_state === "final" || p.game_state === "bye"))
    return { ...base, status: "final", so_far: pts, fraction_remaining: 0, rem_mean: 0, rem_sd: 0 };
  if (mode === "live" && p.game_state === "in") {
    const f = fractionRemaining(p.kickoff_ms, nowMs);
    return {
      ...base,
      status: "live",
      so_far: pts,
      fraction_remaining: f,
      rem_mean: f * d.mean,
      rem_sd: Math.sqrt(f) * sd,
    };
  }
  return {
    ...base,
    status: "pending",
    so_far: 0,
    fraction_remaining: 1,
    rem_mean: d.mean,
    rem_sd: sd,
  };
}

const memberOf = (c: Contribution): TotalMember => ({
  player_id: c.player_id,
  position: c.position,
  pro_team_id: c.pro_team_id,
  points: normalDist(c.rem_mean, c.rem_sd, c.dist.basis),
});

/** Mean and variance of a side's total, and the cross-side covariance (unfinished players only). */
export function liveMoments(
  mine: readonly Contribution[],
  theirs: readonly Contribution[],
): { mu_m: number; mu_o: number; v_m: number; v_o: number; cov: number } {
  const side = (cs: readonly Contribution[]): { mu: number; v: number } => {
    let mu = 0;
    let v = 0;
    cs.forEach((a, i) => {
      mu += a.so_far + a.rem_mean;
      v += a.rem_sd * a.rem_sd;
      for (let j = i + 1; j < cs.length; j++) {
        const b = cs[j];
        if (b !== undefined) v += 2 * rho(memberOf(a), memberOf(b)) * a.rem_sd * b.rem_sd;
      }
    });
    return { mu, v: Math.max(0, v) };
  };
  const m = side(mine);
  const o = side(theirs);
  let cov = 0;
  for (const a of mine)
    if (a.rem_sd > 0)
      for (const b of theirs) cov += rho(memberOf(a), memberOf(b)) * a.rem_sd * b.rem_sd;
  return { mu_m: m.mu, mu_o: o.mu, v_m: m.v, v_o: o.v, cov };
}

const A = (text: string, revisit_trigger: string): Assumption => ({ text, revisit_trigger });
/** Points as the assumptions say them: one decimal, no trailing zero. */
const fmtPoints = (x: number): string => String(Math.round(x * 10) / 10);

const isStart = (roster: RosterSlots, slotId: number): boolean => {
  const c = slotClassOf(slotId);
  return (c === "starter" || c === "flex") && roster.slots.some((s) => s.slot_id === slotId);
};

/** Whether a player can still be moved at `nowMs` (never once ESPN locks him or his game starts). */
export function canMove(p: MatchupPlayer, nowMs: number): boolean {
  if (p.player.locked) return false;
  if (p.game_state === "in" || p.game_state === "final") return false;
  const t = p.player.lock_at === null ? null : Date.parse(p.player.lock_at);
  return t === null || !Number.isFinite(t) || t > nowMs;
}

/** Roadmap C35: a player whose `lock_at` has passed (game state not read). */
function lockTimePassed(p: MatchupPlayer, nowMs: number): boolean {
  const t = p.player.lock_at === null ? null : Date.parse(p.player.lock_at);
  return t !== null && Number.isFinite(t) && t <= nowMs;
}

/**
 * My starting seats that can still change (plan 07 E3 `actionable_slots`; sib research 05 §11
 * pitfall "a live update cannot be acted on for locked slots"): an occupied seat whose occupant can
 * move; an empty seat only when an unlocked, non-IR reserve eligible for it exists. Sorted in
 * ESPN's display order.
 */
export function actionableSlots(
  roster: RosterSlots,
  me: readonly MatchupPlayer[],
  nowMs: number,
): { slot: string; lock_at: IsoInstant | null }[] {
  const out: { slot: string; lock_at: IsoInstant | null; order: number }[] = [];
  const order = sortSlotIds(roster.slots.map((s) => s.slot_id));
  const reserves = me.filter(
    (p) => !isStart(roster, p.player.slot_id) && slotClassOf(p.player.slot_id) !== "ir",
  );
  for (const s of roster.slots) {
    if (s.class !== "starter" && s.class !== "flex") continue;
    const occupants = me.filter((p) => p.player.slot_id === s.slot_id);
    for (const p of occupants)
      if (canMove(p, nowMs))
        out.push({ slot: s.name, lock_at: p.player.lock_at, order: order.indexOf(s.slot_id) });
    const empty = s.count - occupants.length;
    if (empty > 0 && reserves.some((r) => canMove(r, nowMs) && canOccupySlot(s.slot_id, r.player)))
      for (let i = 0; i < empty; i++)
        out.push({ slot: s.name, lock_at: null, order: order.indexOf(s.slot_id) });
  }
  return out
    .sort((a, b) => a.order - b.order || (a.lock_at ?? "").localeCompare(b.lock_at ?? ""))
    .map(({ slot, lock_at }) => ({ slot, lock_at }));
}

// --- E3 pre / live ---------------------------------------------------------------------------------

/** One unfinished player's draw: pending = his Dist; live = so far + f·μ + √f·(Dist − μ). */
function drawOf(c: Contribution, u: number): number {
  if (c.status === "final") return c.so_far;
  const x = distQuantile(c.dist, u);
  if (c.status === "pending") return x;
  const f = c.fraction_remaining;
  return c.so_far + f * c.dist.mean + Math.sqrt(f) * (x - c.dist.mean);
}

/**
 * E3 `pre` / `live`. Throws AnalyticsError `roster_empty` when either roster is empty, `invalid_request`
 * (no opponent, bounds).
 */
export async function analyzeMatchupWin(req: MatchupWinRequest): Promise<MatchupWinOutcome> {
  const opponent = req.opponent;
  if (opponent === null)
    throw new AnalyticsError("invalid_request", "no opponent roster for this week", "week");
  // an empty roster — mine or the opponent's — is a league state (before the draft), not an
  // argument error (Stage C round 2)
  ensurePlayers(req.me.length, "players");
  ensurePlayers(opponent.length, "week");
  ensure(
    req.me.length <= LINEUP.maxPlayers && opponent.length <= LINEUP.maxPlayers,
    "roster size out of range",
    "players",
  );
  const method: WinProbMethod = req.method ?? "mc";
  const n = req.n_sims ?? SIMS.default;
  ensure(Number.isInteger(n) && n >= SIMS.min && n <= SIMS.max, "n_sims out of range", "n_sims");
  const ids = new Set<number>();
  for (const p of [...req.me, ...opponent]) {
    ensure(!ids.has(p.player.player_id), "a player is listed twice", "players");
    ids.add(p.player.player_id);
  }
  const banked = req.banked ?? null;
  if (banked !== null)
    ensure(
      Number.isFinite(banked.me) && Number.isFinite(banked.opponent),
      "the banked points must be finite",
      "week",
    );
  /** The period's earlier weeks' margin (mine minus the opponent's), carried into every method. */
  const carry = banked === null ? 0 : banked.me - banked.opponent;
  const nowMs = req.clock.nowMs();
  const mode = req.mode;
  const assumptions: Assumption[] = [];
  const warnings: string[] = [];
  if (banked !== null)
    assumptions.push(
      A(
        `a multi-week matchup period: the earlier weeks' ${fmtPoints(banked.me)}–${fmtPoints(banked.opponent)} is carried into P(win), which is the period's`,
        "the period's earlier scores are corrected",
      ),
    );
  // live facts this call did not read: nothing is conditioned on them (an unread box score is not
  // 0 points, an unknown game is not a bye) — every started player keeps his pre-game distribution.
  // A refused fact is unread too; only its line differs (the session line says it)
  const outage = mode === "live" ? [...new Set(req.live_unread ?? [])] : [];
  const refused =
    mode === "live" ? [...new Set(req.live_refused ?? [])].filter((x) => !outage.includes(x)) : [];
  const unread = [...outage, ...refused];
  const conditioned = unread.length === 0;

  const myStarters = req.me.filter((p) => isStart(req.roster, p.player.slot_id));
  let oppStarters: MatchupPlayer[];
  if (mode === "pre") {
    const best = new Set(
      bestLineup(
        req.roster,
        opponent.map((p) => p.player),
      ).map((p) => p.player_id),
    );
    oppStarters = opponent.filter((p) => best.has(p.player.player_id));
    assumptions.push(
      A(
        "the opponent starts his highest-projected legal lineup (locks respected)",
        "the opponent's set lineup differs",
      ),
    );
  } else {
    oppStarters = opponent.filter((p) => isStart(req.roster, p.player.slot_id));
    assumptions.push(
      A("both lineups as set: only unlocked seats can still change", "a lineup is edited"),
    );
    if (!conditioned) {
      assumptions.push(
        A(
          `live facts not read (${unread.join("; ")}): every started player is scored from his pre-game projection, with no points so far and no game state`,
          outage.length > 0
            ? "the same call again reads them (what this call read is cached)"
            : "an ESPN session is stored, as the session line says, and the same call is made again",
        ),
      );
      if (outage.length > 0)
        warnings.push(
          `live conditioning unavailable: ${outage.join(" and ")} not read; p_win is the pre-game number for the lineups as set (live: null) — call again for the live one`,
        );
    } else if ([...myStarters, ...oppStarters].some((p) => p.game_state === "in"))
      assumptions.push(
        A(
          `a game in progress scores its points so far plus the remaining fraction of the pre-game projection (a ${String(Math.round(LIVE.gameMs / 60000))}-minute game; ESPN sends no in-game clock)`,
          "a live game state feed is read",
        ),
      );
    const unknownKick = [...myStarters, ...oppStarters].filter(
      (p) => p.game_state === "in" && p.kickoff_ms === null,
    ).length;
    if (conditioned && unknownKick > 0)
      warnings.push(
        `${String(unknownKick)} live players without a kickoff: half the game assumed to remain`,
      );
    const finalNoPoints = [...myStarters, ...oppStarters].filter(
      (p) => p.game_state === "final" && p.points_so_far === null,
    ).length;
    if (conditioned && finalNoPoints > 0)
      warnings.push(`${String(finalNoPoints)} finished players without an ESPN actual: scored 0`);
  }
  if (myStarters.length === 0)
    throw new AnalyticsError("invalid_request", "my lineup has no starter", "team_id");
  if (oppStarters.length === 0)
    throw new AnalyticsError("invalid_request", "the opponent's lineup has no starter", "week");

  const scoring = conditioned ? mode : "pre";
  const mine = myStarters.map((p) => contributionOf(p, "me", scoring, nowMs));
  const theirs = oppStarters.map((p) => contributionOf(p, "opp", scoring, nowMs));
  const mo = liveMoments(mine, theirs);
  const dMu = mo.mu_m - mo.mu_o + carry;
  const sd = Math.sqrt(Math.max(0, mo.v_m + mo.v_o - 2 * mo.cov));
  const cdf = (x: number): number => (sd === 0 ? (x > 0 ? 1 : x < 0 ? 0 : 0.5) : normalCdf(x / sd));
  const pNormal = cdf(dMu);

  // roadmap C35 (opt-in): the opponent's other lineup — pre: as set; live: his best
  const olRead =
    req.opponent_lineup === true
      ? readOpponentLineup({
          roster: req.roster,
          opponent,
          // live facts unread: game states are not known either, so only ESPN's lock and the
          // lock time hold a player (an unread `in` / `final` state is not trusted)
          held:
            mode === "live"
              ? conditioned
                ? (p) => !canMove(p, nowMs)
                : (p) => p.player.locked || lockTimePassed(p, nowMs)
              : (p) => p.player.locked,
          schedule_known: req.schedule_known === true,
        })
      : null;
  const alt = olRead === null ? null : altLineupOf(olRead, mode, theirs, scoring, nowMs);

  // Monte Carlo over the copula of the unfinished players (finished ones are constants)
  let pWin = pNormal;
  let completed = 0;
  let partial = false;
  /** The alternate lineup's P(win) (C35 only); the closed form unless a run below replaces it. */
  let pAlt = alt === null ? null : altNormal(mine, alt.contribs, carry);
  let altCompleted: number | null = null;
  const altWarnings: string[] = [];
  const open = [...mine, ...theirs].filter((c) => c.status !== "final");
  if (method === "mc" && open.length > 0 && sd > 0) {
    const constM =
      (banked?.me ?? 0) +
      mine.filter((c) => c.status === "final").reduce((s, c) => s + c.so_far, 0);
    const constO =
      (banked?.opponent ?? 0) +
      theirs.filter((c) => c.status === "final").reduce((s, c) => s + c.so_far, 0);
    const k = open.length;
    const corr = open.map((a) => open.map((b) => (a === b ? 1 : rho(memberOf(a), memberOf(b)))));
    const l = cholesky(corr);
    const stream = req.rng.fork(`matchup:${mode}`);
    const eps = new Float64Array(k);
    let wins = 0;
    // C35: the other lineup's total on the same paths — its shared players' draws, its extra
    // players' draws (appended to the copula on their own stream); `m` and `o` are untouched
    const extra =
      alt === null
        ? null
        : extraSampler(
            open,
            alt,
            req.rng.fork(`matchup:${mode}:opp-alt`),
            (banked?.opponent ?? 0) + finalSum(alt.contribs),
          );
    let winsAlt = 0;
    const run = await runCooperative(
      n,
      extra === null
        ? () => {
            for (let i = 0; i < k; i++) eps[i] = normalDraw(stream);
            let m = constM;
            let o = constO;
            for (let i = 0; i < k; i++) {
              const row = l[i] ?? [];
              let z = 0;
              for (let j = 0; j <= i; j++) z += (row[j] ?? 0) * (eps[j] ?? 0);
              const c = open[i];
              if (c === undefined) continue;
              const x = drawOf(c, normalCdf(z));
              if (c.side === "me") m += x;
              else o += x;
            }
            wins += m > o ? 1 : m === o ? 0.5 : 0;
          }
        : () => {
            for (let i = 0; i < k; i++) eps[i] = normalDraw(stream);
            let m = constM;
            let o = constO;
            let oAlt = extra.constO;
            for (let i = 0; i < k; i++) {
              const row = l[i] ?? [];
              let z = 0;
              for (let j = 0; j <= i; j++) z += (row[j] ?? 0) * (eps[j] ?? 0);
              const c = open[i];
              if (c === undefined) continue;
              const x = drawOf(c, normalCdf(z));
              if (c.side === "me") m += x;
              else o += x;
              if (extra.shared[i] === true) oAlt += x;
            }
            oAlt += extra.draw(eps);
            wins += m > o ? 1 : m === o ? 0.5 : 0;
            winsAlt += m > oAlt ? 1 : m === oAlt ? 0.5 : 0;
          },
      { pacer: req.pacer ?? loopPacer(req.clock), deadlineMs: req.deadline_ms },
    );
    completed = run.completed;
    partial = run.partial;
    if (completed > 0) pWin = wins / completed;
    if (completed > 0 && extra !== null) pAlt = winsAlt / completed;
    if (partial)
      warnings.push(`partial: ${String(completed)} of ${String(n)} paths before the CPU deadline`);
  } else if (method === "mc" && (open.length === 0 || sd === 0)) {
    assumptions.push(A("no score left to draw: the result is decided", "a stat correction"));
    // C35: p_win's run was skipped, but the other lineup can still have a score left to draw
    if (alt !== null) {
      const own = await altOnlyRun(req, mine, alt, n, carry);
      if (own !== null) {
        pAlt = own.p;
        altCompleted = own.completed;
        if (own.partial)
          altWarnings.push(
            `opponent lineup partial: ${String(own.completed)} of ${String(n)} paths of the other lineup's own run before the CPU deadline`,
          );
      }
    }
  }

  // the interval: projection-mean error over the unfinished share of both lineups, on the number
  const openShare = [...mine, ...theirs].reduce((s, c) => s + c.fraction_remaining, 0);
  const e = LINEUP.muErrorSdPerPlayer * Math.sqrt(openShare);
  const shift = pWin - pNormal;
  const interval: readonly [number, number] = [
    round(clamp(cdf(dMu - Z90 * e) + shift, 0, 1)),
    round(clamp(cdf(dMu + Z90 * e) + shift, 0, 1)),
  ];
  assumptions.push(
    A(
      "player spreads from each Dist's p10–p90; same-team correlations from the research 05 §3.2 table",
      "basis player_sim carries per-player variance",
    ),
    A(
      "the interval reflects projection-mean error, not only sampling error",
      "the retrospective calibrates P(win)",
    ),
  );

  const basis: DistBasis = myStarters.every((p) => p.player.points.basis === "player_sim")
    ? "player_sim"
    : "position_cv";
  const actionable = actionableSlots(req.roster, req.me, nowMs);
  const sortedIds = (cs: readonly Contribution[], st: LiveStatus): number[] =>
    cs
      .filter((c) => c.status === st)
      .map((c) => c.player_id)
      .sort((a, b) => a - b);
  const both = [...mine, ...theirs];
  const live: MatchupWinData["live"] =
    mode === "pre" || !conditioned
      ? null
      : {
          players_final: sortedIds(both, "final"),
          players_live: both
            .filter((c) => c.status === "live")
            .sort((a, b) => a.player_id - b.player_id)
            .map((c) => ({
              player_id: c.player_id,
              points_so_far: round(c.so_far, 2),
              fraction_remaining: round(c.fraction_remaining, 3),
            })),
          players_pending: sortedIds(both, "pending"),
          points_so_far: {
            me: round(
              mine.reduce((s, c) => s + c.so_far, 0),
              2,
            ),
            opp: round(
              theirs.reduce((s, c) => s + c.so_far, 0),
              2,
            ),
          },
        };
  const inputs = mergeInputs(collectInputs(req.stamps ?? [], req.clock), req.inputs ?? []);
  const subjects: RecSubject[] = myStarters
    .map((p) => ({
      player_id: p.player.player_id,
      gsis_id: p.player.gsis_id,
      role: "start" as const,
      slot: req.roster.slots.find((s) => s.slot_id === p.player.slot_id)?.name ?? null,
    }))
    .sort((a, b) => a.player_id - b.player_id);
  const sm = Math.sqrt(mo.v_m);
  const nextLock = actionable
    .map((a) => (a.lock_at === null ? null : Date.parse(a.lock_at)))
    .filter((t): t is number => t !== null && Number.isFinite(t) && t > nowMs)
    .sort((a, b) => a - b)[0];
  const rec: Rec = {
    action:
      mode === "pre"
        ? "no lineup action: pre-week win probability of the current lineup"
        : !conditioned
          ? "no lineup action: pre-game win probability of the lineups as set (live facts not read)"
          : actionable.length === 0
            ? "nothing actionable: every starting seat is locked"
            : "no lineup action: live win probability of the lineup as set",
    subjects,
    lineup: null,
    point_estimate: round(mo.mu_m),
    distribution: normalDist(mo.mu_m, sm, basis),
    delta_vs_next: { value: round(dMu), p10: round(dMu - Z90 * sd), p90: round(dMu + Z90 * sd) },
    decision_metric: "p_win",
    drivers: [
      { name: "projected_margin", contribution: round(dMu) },
      ...(live === null
        ? []
        : [
            {
              name: "points_so_far_margin",
              contribution: round(live.points_so_far.me - live.points_so_far.opp),
            },
          ]),
    ],
    assumptions,
    confidence: {
      role_games: Math.min(...myStarters.map((p) => p.player.role_games)),
      inputs,
    },
    as_of: newestAsOf(inputs, req.clock.nowIso()),
    latest_execution_time: nextLock === undefined ? null : new Date(nextLock).toISOString(),
    no_move: true,
    log_id: null,
  };
  const ol =
    olRead === null || alt === null
      ? null
      : opponentLineupReading(
          olRead,
          alt,
          mode,
          pWin,
          pAlt ?? pWin,
          mo.mu_o,
          theirs,
          scoring,
          nowMs,
        );
  return {
    data: {
      mode,
      p_win: round(pWin),
      interval,
      mu_m: round(mo.mu_m),
      sigma_m: round(sm),
      mu_o: round(mo.mu_o),
      sigma_o: round(Math.sqrt(mo.v_o)),
      cov: round(mo.cov),
      method,
      basis,
      live,
      espn_cross_check: req.espn_cross_check ?? null,
      actionable_slots: actionable,
      rec,
      inputs,
      ...(ol === null ? {} : { opponent_lineup: ol.reading }),
    },
    partial: partial || !conditioned,
    completed_paths: completed,
    warnings,
    ...(ol === null
      ? {}
      : {
          opponent_lineup_notes: {
            warnings: [...ol.warnings, ...altWarnings],
            assumptions: ol.assumptions,
            alt_completed_paths: altCompleted,
          },
        }),
  };
}

// --- roadmap C35: the opponent's other lineup (opt-in) ---------------------------------------------

/** The lineup E3 does not score `p_win` against (pre: as set; live: his best), as contributions. */
interface AltLineup {
  readonly contribs: readonly Contribution[];
  /** Its players not in `p_win`'s opponent lineup (unfinished and finished). */
  readonly extras: readonly Contribution[];
  readonly ids: ReadonlySet<number>;
}

function altLineupOf(
  read: OpponentLineupRead,
  mode: "pre" | "live",
  theirs: readonly Contribution[],
  scoring: "pre" | "live",
  nowMs: number,
): AltLineup {
  const mainIds = new Set(theirs.map((c) => c.player_id));
  const byId = new Map(theirs.map((c) => [c.player_id, c] as const));
  const players = mode === "pre" ? read.set : read.best;
  const contribs = players.map(
    (p) => byId.get(p.player.player_id) ?? contributionOf(p, "opp", scoring, nowMs),
  );
  return {
    contribs,
    extras: contribs.filter((c) => !mainIds.has(c.player_id)),
    ids: new Set(contribs.map((c) => c.player_id)),
  };
}

const finalSum = (cs: readonly Contribution[]): number =>
  cs.filter((c) => c.status === "final").reduce((s, c) => s + c.so_far, 0);

/** The closed-form P(win) of my lineup against `theirs`, with the carried margin. */
function altNormal(
  mine: readonly Contribution[],
  theirs: readonly Contribution[],
  carry: number,
): number {
  const mo = liveMoments(mine, theirs);
  const sd = Math.sqrt(Math.max(0, mo.v_m + mo.v_o - 2 * mo.cov));
  const d = mo.mu_m - mo.mu_o + carry;
  return sd === 0 ? (d > 0 ? 1 : d < 0 ? 0 : 0.5) : normalCdf(d / sd);
}

/**
 * The other lineup's draws on `p_win`'s paths: which of `open` it shares, and its unfinished extra
 * players drawn from the copula over `open` + extras. Cholesky rows are row-local, so the extra rows
 * of the joint factor correlate the extras with today's draws without touching them.
 */
function extraSampler(
  open: readonly Contribution[],
  alt: AltLineup,
  stream: Rng,
  constO: number,
): {
  readonly constO: number;
  readonly shared: readonly boolean[];
  readonly draw: (eps: Float64Array) => number;
} {
  const k = open.length;
  const extras = alt.extras.filter((c) => c.status !== "final");
  const kx = extras.length;
  const all = [...open, ...extras];
  const l =
    kx === 0
      ? []
      : cholesky(all.map((a) => all.map((b) => (a === b ? 1 : rho(memberOf(a), memberOf(b))))));
  const epsX = new Float64Array(kx);
  return {
    constO,
    shared: open.map((c) => c.side === "opp" && alt.ids.has(c.player_id)),
    draw: (eps) => {
      let o = 0;
      for (let e = 0; e < kx; e++) epsX[e] = normalDraw(stream);
      for (let e = 0; e < kx; e++) {
        const row = l[k + e] ?? [];
        let z = 0;
        for (let j = 0; j < k; j++) z += (row[j] ?? 0) * (eps[j] ?? 0);
        for (let j = 0; j <= e; j++) z += (row[k + j] ?? 0) * (epsX[j] ?? 0);
        const c = extras[e];
        if (c !== undefined) o += drawOf(c, normalCdf(z));
      }
      return o;
    },
  };
}

/**
 * The other lineup's own run when `p_win`'s was skipped (nothing of mine or his set lineup left to
 * draw): its unfinished players on stream `matchup:<mode>:opp-alt-only`; null when it has nothing
 * to draw either (the closed form stands).
 */
async function altOnlyRun(
  req: MatchupWinRequest,
  mine: readonly Contribution[],
  alt: AltLineup,
  n: number,
  carry: number,
): Promise<{ p: number; completed: number; partial: boolean } | null> {
  const mo = liveMoments(mine, alt.contribs);
  const sd = Math.sqrt(Math.max(0, mo.v_m + mo.v_o - 2 * mo.cov));
  const open = [...mine, ...alt.contribs].filter((c) => c.status !== "final");
  if (open.length === 0 || sd === 0) return null;
  const constM = carry + finalSum(mine);
  const constO = finalSum(alt.contribs);
  const l = cholesky(
    open.map((a) => open.map((b) => (a === b ? 1 : rho(memberOf(a), memberOf(b))))),
  );
  const stream = req.rng.fork(`matchup:${req.mode}:opp-alt-only`);
  const eps = new Float64Array(open.length);
  let wins = 0;
  const run = await runCooperative(
    n,
    () => {
      for (let i = 0; i < open.length; i++) eps[i] = normalDraw(stream);
      let m = constM;
      let o = constO;
      for (let i = 0; i < open.length; i++) {
        const row = l[i] ?? [];
        let z = 0;
        for (let j = 0; j <= i; j++) z += (row[j] ?? 0) * (eps[j] ?? 0);
        const c = open[i];
        if (c === undefined) continue;
        const x = drawOf(c, normalCdf(z));
        if (c.side === "me") m += x;
        else o += x;
      }
      wins += m > o ? 1 : m === o ? 0.5 : 0;
    },
    { pacer: req.pacer ?? loopPacer(req.clock), deadlineMs: req.deadline_ms },
  );
  if (run.completed === 0) return null;
  return { p: wins / run.completed, completed: run.completed, partial: run.partial };
}

/**
 * `data.opponent_lineup` and its notes: the two numbers placed by mode (pre: `p_win` is against
 * his best; live: against his set lineup), the means, the signed points at risk over the players
 * the lineups do not share, the seat issues.
 */
function opponentLineupReading(
  read: OpponentLineupRead,
  alt: AltLineup,
  mode: "pre" | "live",
  pWin: number,
  pAlt: number,
  muMain: number,
  theirs: readonly Contribution[],
  scoring: "pre" | "live",
  nowMs: number,
): { reading: OpponentLineupReading; warnings: string[]; assumptions: Assumption[] } {
  const muAlt = liveMoments([], alt.contribs).mu_o;
  const byId = new Map([...theirs, ...alt.contribs].map((c) => [c.player_id, c] as const));
  const contribOf = (p: MatchupPlayer): Contribution =>
    byId.get(p.player.player_id) ?? contributionOf(p, "opp", scoring, nowMs);
  const setIds = new Set(read.set.map((p) => p.player.player_id));
  const bestIds = new Set(read.best.map((p) => p.player.player_id));
  const gain = read.best.filter((p) => !setIds.has(p.player.player_id)).map(contribOf);
  const loss = read.set.filter((p) => !bestIds.has(p.player.player_id)).map(contribOf);
  const lm = liveMoments(gain, loss);
  const mean = lm.mu_m - lm.mu_o;
  const sd = Math.sqrt(Math.max(0, lm.v_m + lm.v_o - 2 * lm.cov));
  const warnings = [...read.warnings];
  if (mean < -1e-9)
    warnings.push(
      !read.legal
        ? `opponent lineup: points_at_risk is negative (${fmtPoints(mean)}) because his set lineup is not legal (scored as listed)`
        : read.filled_best > read.filled_set
          ? `opponent lineup: points_at_risk is negative (${fmtPoints(mean)}): his best lineup fills a seat the set lineup leaves empty, with a negative projection`
          : `opponent lineup: points_at_risk is negative (${fmtPoints(mean)})`,
    );
  const assumptions: Assumption[] = [
    A(
      "p_win_vs_set is his lineup as set now, if he changes nothing; early in the week it may be last week's carried over",
      "the opponent edits his lineup",
    ),
    A(
      "the two P(win) numbers are not ordered: the two lineups' spreads differ",
      "the lineups' spreads are equal",
    ),
  ];
  if (mode === "pre")
    assumptions.push(
      A(
        "the opponent starts his highest-projected legal lineup (locks respected)",
        "opponent_lineup.set_is_best is false",
      ),
    );
  const pre = mode === "pre";
  return {
    reading: {
      p_win_vs_set: round(pre ? pAlt : pWin),
      p_win_vs_best: round(pre ? pWin : pAlt),
      mu_set: round(pre ? muAlt : muMain),
      mu_best: round(pre ? muMain : muAlt),
      points_at_risk: {
        mean: round(mean),
        p10: round(mean - Z90 * sd),
        p90: round(mean + Z90 * sd),
      },
      set_is_best: read.set_is_best,
      issues: read.issues,
    },
    warnings,
    assumptions,
  };
}
