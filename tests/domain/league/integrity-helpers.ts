// integrity-helpers.ts — synthetic leagues for the roadmap C7 integrity tests (domain, property,
// MCP): placeholder ids only (team ids 1–N, player ids 1000 + team·100 + n), no names but `P<id>`.
import type {
  PlatformPlayer,
  Roster,
  RosterEntry,
  RosterSlots,
} from "../../../src/domain/league/types.js";

/** QB 1, RB 2, WR 2, TE 1, FLEX 1, D/ST 1, K 1, bench 6, IR 1. */
export const SLOTS = {
  slots: [
    { slot_id: 0, name: "QB", class: "starter", count: 1, eligible_positions: ["QB"] },
    { slot_id: 2, name: "RB", class: "starter", count: 2, eligible_positions: ["RB"] },
    { slot_id: 4, name: "WR", class: "starter", count: 2, eligible_positions: ["WR"] },
    { slot_id: 6, name: "TE", class: "starter", count: 1, eligible_positions: ["TE"] },
    { slot_id: 23, name: "FLEX", class: "flex", count: 1, eligible_positions: ["RB", "WR", "TE"] },
    { slot_id: 16, name: "D/ST", class: "starter", count: 1, eligible_positions: ["D/ST"] },
    { slot_id: 17, name: "K", class: "starter", count: 1, eligible_positions: ["K"] },
    { slot_id: 20, name: "BE", class: "bench", count: 6, eligible_positions: [] },
    { slot_id: 21, name: "IR", class: "ir", count: 1, eligible_positions: [] },
  ],
  starters: 9,
  bench: 6,
  ir: 1,
  total: 16,
  lineup_lock_type: null,
  undroppable_list: null,
  position_limits: {},
  move_limit: null,
} as unknown as RosterSlots;

const ELIGIBLE: Record<string, number[]> = {
  QB: [0, 20, 21],
  RB: [2, 23, 20, 21],
  WR: [4, 23, 20, 21],
  TE: [6, 23, 20, 21],
  "D/ST": [16, 20, 21],
  K: [17, 20, 21],
};

/** A synthetic platform player (ids only; the name is a placeholder). */
/** The overrides a test sets (plain numbers for the branded slot ids). */
export type PlayerOver = Partial<Omit<PlatformPlayer, "eligible_slot_ids">> & {
  readonly eligible_slot_ids?: readonly number[];
};

export function player(id: number, position: string, over: PlayerOver = {}): PlatformPlayer {
  return {
    ref: { platform: "espn", id },
    name: `P${String(id)}` as PlatformPlayer["name"],
    position_id: 0,
    position,
    eligible_slot_ids: ELIGIBLE[position] ?? [20],
    eligible_slots: [],
    pro_team_id: (id % 32) + 1,
    pro_team: null,
    jersey: null,
    bye_week: null,
    injury_status: null,
    injured: false,
    droppable: null,
    status: null,
    on_team_id: null,
    waiver_process_date: null,
    ownership: null,
    projection_week_espn: null,
    projection_ros_espn: null,
    rank_week_espn: null,
    draft_rank_espn: null,
    last_news_at: null,
    has_outlook: false,
    ...over,
  } as unknown as PlatformPlayer;
}

export function entry(p: PlatformPlayer, slot_id: number): RosterEntry {
  return {
    player: p,
    slot_id,
    slot: String(slot_id),
    slot_class: slot_id === 20 ? "bench" : slot_id === 21 ? "ir" : "starter",
    is_flex: slot_id === 23,
    lineup_locked: false,
    acquisition: { type: null, date: null },
    points_week_espn: null,
    pending_transaction: false,
  } as unknown as RosterEntry;
}

/** A legal 12-man roster for team `t` (player ids t·100 + 1…12), pool fields naming the team. */
export function roster(t: number, holderFields = true): Roster {
  const base = 1000 + t * 100;
  const own = holderFields ? { status: "ONTEAM" as const, on_team_id: t } : {};
  const rows: [string, number][] = [
    ["QB", 0],
    ["RB", 2],
    ["RB", 2],
    ["WR", 4],
    ["WR", 4],
    ["TE", 6],
    ["WR", 23],
    ["D/ST", 16],
    ["K", 17],
    ["RB", 20],
    ["WR", 20],
    ["QB", 20],
  ];
  return {
    team: { league: { platform: "espn", league_id: "0", season: 2026 }, team_id: t },
    team_name: {
      untrusted_text: { value: "Team", source: "espn.team.name", chars: 4, truncated: false },
    } as never,
    week: 5,
    is_mine: t === 1,
    entries: rows.map(([pos, slot], i) => entry(player(base + i + 1, pos, own), slot)),
  };
}
