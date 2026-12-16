// opponent-lineup.ts — the opponent's lineup as set against his best lineup (plan 07 E3; roadmap
// C35 Stage 1, design §3–§4): which of his players start as set, which start in his best legal
// lineup by mean (the same solve E3 `pre` assumes, every player who can no longer move held in his
// seat or on the bench), and why each of his starting seats scores less than it could — an empty
// seat, a starter with no game, ruled out, doubtful or projected at a point mass of 0, an overfilled
// seat or a player in a seat he is not eligible for (anomalous data: scored as listed, warned). Ids
// and enums only, at most 30 issues in ESPN's slot display order. The P(win) numbers and the points
// at risk are matchup.ts' (`opponent_lineup: true`, default off). Pure. New here.
import { canOccupySlot, slotClassOf, sortSlotIds } from "../league/slots.js";
import type { RosterSlots } from "../league/types.js";
import { bestLineup, scoresZero } from "./lineup.js";
import type { MatchupPlayer } from "./matchup.js";
import type { OpponentSeatIssue, OpponentSeatIssueKind } from "./types.js";

/** Roadmap C35 bounds. */
export const OPPONENT_LINEUP = Object.freeze({
  /** The most seat issues listed (the rest are counted in a warning). */
  maxIssues: 30,
});

/** ESPN statuses that keep a player from playing this week. */
const RULED_OUT: ReadonlySet<string> = new Set(["OUT", "INJURY_RESERVE", "SUSPENSION"]);

/** What `readOpponentLineup` reads. */
export interface OpponentLineupInput {
  readonly roster: RosterSlots;
  readonly opponent: readonly MatchupPlayer[];
  /**
   * A player who can no longer move (live: `!canMove`, or with the live facts unread ESPN's
   * `locked` or a passed `lock_at` only; pre: ESPN's `locked`, as E3 `pre` reads it): kept in his
   * seat, or on the bench, by the best-lineup solve.
   */
  readonly held: (p: MatchupPlayer) => boolean;
  /**
   * The week's pro games were read: only then does a `bye` game state mean no game (an unread
   * schedule is not a bye; a player without an NFL team also reads `bye`).
   */
  readonly schedule_known: boolean;
}

/** The two lineups and the set lineup's seat issues. */
export interface OpponentLineupRead {
  /** His starters as set (starting seats of this league only; IR and unknown slots never start). */
  readonly set: readonly MatchupPlayer[];
  /** His best legal lineup's starters, in roster order. */
  readonly best: readonly MatchupPlayer[];
  readonly set_is_best: boolean;
  /** No seat is overfilled and no player sits in a seat he is not eligible for. */
  readonly legal: boolean;
  /** Starting seats each lineup fills. */
  readonly filled_set: number;
  readonly filled_best: number;
  /** At most `OPPONENT_LINEUP.maxIssues`, in display order. */
  readonly issues: readonly OpponentSeatIssue[];
  readonly issues_total: number;
  readonly warnings: readonly string[];
}

const isStartingSlot = (roster: RosterSlots, slotId: number): boolean => {
  const c = slotClassOf(slotId);
  return (c === "starter" || c === "flex") && roster.slots.some((s) => s.slot_id === slotId);
};

/** The status issue of one occupant (the first that applies), or null. */
function statusKind(p: MatchupPlayer, scheduleKnown: boolean): OpponentSeatIssueKind | null {
  if (scheduleKnown && p.game_state === "bye") return "no_game";
  const st = p.player.injury_status;
  if ((st !== null && RULED_OUT.has(st)) || p.player.p_active === 0) return "ruled_out";
  if (st === "DOUBTFUL") return "doubtful";
  if (scoresZero(p.player.points)) return "zero_projection";
  return null;
}

/** Reads the opponent's set and best lineups and the set lineup's seat issues. */
export function readOpponentLineup(input: OpponentLineupInput): OpponentLineupRead {
  const { roster, opponent, held } = input;
  const set = opponent.filter((p) => isStartingSlot(roster, p.player.slot_id));
  const bestIds = new Set(
    bestLineup(
      roster,
      opponent.map((p) => (held(p) && !p.player.locked ? { ...p.player, locked: true } : p.player)),
    ).map((p) => p.player_id),
  );
  const best = opponent.filter((p) => bestIds.has(p.player.player_id));
  const setIds = new Set(set.map((p) => p.player.player_id));
  const setIsBest = setIds.size === bestIds.size && [...setIds].every((id) => bestIds.has(id));

  const reserves = opponent.filter(
    (p) => !setIds.has(p.player.player_id) && slotClassOf(p.player.slot_id) !== "ir" && !held(p),
  );
  const seats = roster.slots.filter((s) => s.class === "starter" || s.class === "flex");
  const order = sortSlotIds(seats.map((s) => s.slot_id));
  const issues: OpponentSeatIssue[] = [];
  const warnings: string[] = [];
  let legal = true;
  let filledSet = 0;
  for (const slotId of order) {
    const s = seats.find((x) => x.slot_id === slotId);
    if (s === undefined) continue;
    const occupants = set
      .filter((p) => p.player.slot_id === s.slot_id)
      .sort((a, b) => a.player.player_id - b.player.player_id);
    filledSet += Math.min(occupants.length, s.count);
    const reserve = reserves.some(
      (r) => r.player.points.mean > 0 && canOccupySlot(s.slot_id, r.player),
    );
    if (occupants.length > s.count) {
      legal = false;
      issues.push({
        slot: s.name,
        player_id: null,
        kind: "seat_overfilled",
        fixable: occupants.some((p) => !held(p)),
      });
      warnings.push(
        `the opponent's set lineup is not legal: ${String(occupants.length)} players in ${s.name}'s ${String(s.count)} seats (scored as listed)`,
      );
    }
    for (const p of occupants) {
      const fixable = !held(p) && reserve;
      if (!canOccupySlot(s.slot_id, p.player)) {
        legal = false;
        issues.push({
          slot: s.name,
          player_id: p.player.player_id,
          kind: "ineligible_seat",
          fixable,
        });
        warnings.push(
          `the opponent's set lineup is not legal: a player in ${s.name} is not eligible for it (scored as listed)`,
        );
      }
      const kind = statusKind(p, input.schedule_known);
      if (kind !== null)
        issues.push({ slot: s.name, player_id: p.player.player_id, kind, fixable });
    }
    for (let i = occupants.length; i < s.count; i++)
      issues.push({ slot: s.name, player_id: null, kind: "empty_seat", fixable: reserve });
  }
  const total = issues.length;
  if (total > OPPONENT_LINEUP.maxIssues)
    warnings.push(
      `${String(total - OPPONENT_LINEUP.maxIssues)} more of the opponent's seat issues not listed`,
    );
  return {
    set,
    best,
    set_is_best: setIsBest,
    legal,
    filled_set: filledSet,
    filled_best: best.length,
    issues: issues.slice(0, OPPONENT_LINEUP.maxIssues),
    issues_total: total,
    warnings,
  };
}
