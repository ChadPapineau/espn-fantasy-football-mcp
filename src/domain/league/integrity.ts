// integrity.ts — roadmap C7 Stage A (docs/evals/c7-integrity.md §1, §2, §3; changelog §R21, R21-1):
// the snapshot integrity checks over one mRoster body. Hard checks H1–H6 (a player on two rosters,
// a player twice in one roster, a holder that is not the roster's team on the current week, the
// team set, a non-IR slot over its seats, a slot the league does not have), the cross-view check X1
// (the pool against the rosters) and the soft checks S1–S3, S6 and S7 (S4/S5 — ESPN against the
// official status and NFL team — are ../analytics/integrity-status.ts). Soft findings reach logs
// and the CLI only. Pure: no I/O, never throws on any input, never reads a name (no UntrustedText):
// findings carry codes, counts and ESPN ids only. No repair: a check never guesses which roster
// owns a player.
import { auditIr, seatsOf, validateRoster } from "./roster.js";
import { slotClassOf } from "./slots.js";
import type { InjuryStatus, Matchup, PlatformPlayer, Roster, RosterSlots } from "./types.js";

/** Hard checks: one uncached re-read where the call site allows it (C7 §1 H). */
export const HARD_INTEGRITY_CODES = [
  "player_on_two_rosters",
  "player_twice_in_roster",
  "holder_mismatch",
  "team_set",
  "slot_overflow",
  "slot_not_in_league",
] as const;
/** Cross-view checks: rosters against this call's pool read (C7 §1 X). */
export const CROSS_INTEGRITY_CODES = ["pool_vs_roster"] as const;
/** Soft checks: counted in logs and the CLI only (C7 §1 S). */
export const SOFT_INTEGRITY_CODES = [
  "ir_illegal",
  "roster_limits",
  "normalize_dropped",
  "status_disagrees_official",
  "nfl_team_disagrees_official",
  "status_vs_view",
  "past_week_pool_state",
] as const;

export type HardIntegrityCode = (typeof HARD_INTEGRITY_CODES)[number];
export type CrossIntegrityCode = (typeof CROSS_INTEGRITY_CODES)[number];
export type SoftIntegrityCode = (typeof SOFT_INTEGRITY_CODES)[number];
export type IntegrityCode = HardIntegrityCode | CrossIntegrityCode | SoftIntegrityCode;

/** Every code, in report order (hard, cross, soft). */
export const INTEGRITY_CODES: readonly IntegrityCode[] = Object.freeze([
  ...HARD_INTEGRITY_CODES,
  ...CROSS_INTEGRITY_CODES,
  ...SOFT_INTEGRITY_CODES,
]);

export type IntegritySeverity = "hard" | "cross" | "soft";

/**
 * Codes held at `log` whatever the mode ([U] in C7 §1): H3 has no current-week recording, so its base
 * rate is unknown until stage-B `log` data measures it. A held code never re-reads, never sets
 * `partial` and never fails `eff integrity`.
 */
export const INTEGRITY_HELD_AT_LOG: ReadonlySet<IntegrityCode> = new Set<IntegrityCode>([
  "holder_mismatch",
]);

/** Examples a finding keeps (sorted ascending), and a warning names per code. */
export const INTEGRITY_MAX_EXAMPLES = 3;

/** The envelope's warning cap (src/mcp/envelope.ts WARNING_MAX_CHARS; a test holds them equal). */
export const INTEGRITY_WARNING_MAX_CHARS = 400;

/** What a finding's examples are: ESPN player ids, or team ids (team_set, slot_overflow, S1, S2). */
export type IntegrityExampleKind = "player" | "team";

/** One check that fired. */
export interface IntegrityFinding {
  readonly code: IntegrityCode;
  readonly severity: IntegritySeverity;
  /** Distinct offending players or teams (`normalize_dropped`: dropped rows and stat entries). */
  readonly count: number;
  readonly example_kind: IntegrityExampleKind;
  /** At most INTEGRITY_MAX_EXAMPLES ids, ascending. */
  readonly examples: readonly number[];
}

/** One body's checks: the findings, and which codes ran and which could not. */
export interface IntegrityReport {
  readonly findings: readonly IntegrityFinding[];
  readonly checked: readonly IntegrityCode[];
  readonly unchecked: readonly IntegrityCode[];
}

/** The team sets H4 compares the rosters against (each null when it could not be read). */
export interface OtherTeamSets {
  /** The standings' team ids. */
  readonly standings?: readonly number[] | null;
  /** The union of team ids over the regular-season schedule (never one week's matchups). */
  readonly schedule?: readonly number[] | null;
  /**
   * The team ids of the previous stored snapshot run of the same season (the CLI's and doctor's
   * zero-request stand-in for the league size, which the stored settings do not hold).
   */
  readonly previous_snapshot?: readonly number[] | null;
}

/** The provider's normalisation drop counts for the body (S3); null when unknown. */
export interface NormalizeDrops {
  readonly rows_dropped: number;
  readonly stat_entries_failed: number;
}

/** checkRosterSnapshot's input. */
export interface RosterSnapshotCheck {
  readonly rosters: readonly Pick<Roster, "team" | "entries">[];
  /** The week the body is for. */
  readonly week: number;
  /** The league's current scoring period; null when unknown (H3 and S7 are then unchecked). */
  readonly current_week: number | null;
  /** The league's team count; null when unknown (the size comparison is skipped). */
  readonly league_size: number | null;
  /** The league's slots; null when unknown (H5, H6, S1, S2 unchecked). */
  readonly slots: RosterSlots | null;
  /**
   * The settings are older than the body by more than their TTL: H5 and H6 are recorded as soft for
   * this body, since a re-read of mRoster cannot fix stale settings (C7 §1 H6 note).
   */
  readonly settings_older_than_body: boolean;
  readonly other_team_sets?: OtherTeamSets;
  readonly normalize?: NormalizeDrops | null;
}

const asc = (xs: Iterable<number>): number[] => [...xs].sort((a, b) => a - b);
const finiteInt = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x);

function finding(
  code: IntegrityCode,
  severity: IntegritySeverity,
  ids: Iterable<number>,
  kind: IntegrityExampleKind,
  count?: number,
): IntegrityFinding {
  const all = asc(new Set(ids));
  return Object.freeze({
    code,
    severity,
    count: count ?? all.length,
    example_kind: kind,
    examples: Object.freeze(all.slice(0, INTEGRITY_MAX_EXAMPLES)),
  });
}

/** A report from parts: findings in INTEGRITY_CODES order, checked/unchecked de-duplicated. */
function report(
  findings: readonly IntegrityFinding[],
  checked: readonly IntegrityCode[],
  unchecked: readonly IntegrityCode[],
): IntegrityReport {
  const order = (c: IntegrityCode): number => INTEGRITY_CODES.indexOf(c);
  const ran = new Set(checked);
  return Object.freeze({
    findings: Object.freeze(
      [...findings].filter((f) => f.count > 0).sort((a, b) => order(a.code) - order(b.code)),
    ),
    checked: Object.freeze([...ran].sort((a, b) => order(a) - order(b))),
    unchecked: Object.freeze(
      [...new Set(unchecked)].filter((c) => !ran.has(c)).sort((a, b) => order(a) - order(b)),
    ),
  });
}

/** The empty report (nothing checked). */
export const EMPTY_INTEGRITY_REPORT: IntegrityReport = report([], [], []);

/** Two reports as one (a cross-view or S4/S5 report merged into a body's). */
export function mergeIntegrityReports(a: IntegrityReport, b: IntegrityReport): IntegrityReport {
  const byCode = new Map<IntegrityCode, IntegrityFinding>();
  for (const f of [...a.findings, ...b.findings]) byCode.set(f.code, f);
  return report(
    [...byCode.values()],
    [...a.checked, ...b.checked],
    [...a.unchecked, ...b.unchecked],
  );
}

/** A player's team id, when the entry is well-formed. */
function playerIdOf(e: Pick<Roster["entries"][number], "player">): number | null {
  const id = (e as { player?: { ref?: { id?: unknown } } }).player?.ref?.id;
  return finiteInt(id) ? id : null;
}

function teamIdOf(r: Pick<Roster, "team">): number | null {
  const id = (r as { team?: { team_id?: unknown } }).team?.team_id;
  return finiteInt(id) ? id : null;
}

/** Whether a pool status/holder names someone other than `team` (H3 / S7's rule). */
function namesAnotherHolder(
  p: Pick<PlatformPlayer, "status" | "on_team_id">,
  team: number | null,
): boolean {
  const holder = p.on_team_id;
  // a malformed entry (no pool fields) reads as null: never a finding
  if ((holder as number | null | undefined) != null && holder !== team) return true;
  const status = p.status as string | null | undefined;
  return status != null && status !== "ONTEAM";
}

/**
 * The checks of one mRoster body (C7 §1 H1–H6, S1–S3, S7). Total: any input — empty, malformed
 * entries, unknown slots — returns a report; nothing throws.
 */
export function checkRosterSnapshot(input: RosterSnapshotCheck): IntegrityReport {
  try {
    return checkRosterSnapshotUnsafe(input);
  } catch {
    // a malformed body the checks cannot walk: nothing is claimed about it
    return report([], [], [...HARD_INTEGRITY_CODES, "ir_illegal", "roster_limits"]);
  }
}

function checkRosterSnapshotUnsafe(input: RosterSnapshotCheck): IntegrityReport {
  const rosters: readonly Pick<Roster, "team" | "entries">[] = input.rosters;
  const findings: IntegrityFinding[] = [];
  const checked: IntegrityCode[] = [];
  const unchecked: IntegrityCode[] = [];

  // H1: the same player on two or more rosters (distinct team ids; a duplicated team is H4's)
  const holders = new Map<number, Set<number>>();
  // H2: a player twice in one roster
  const twice: number[] = [];
  let twiceCount = 0;
  for (const r of rosters) {
    const team = teamIdOf(r);
    const seen = new Set<number>();
    const dup = new Set<number>();
    for (const e of r.entries) {
      const id = playerIdOf(e);
      if (id === null) continue;
      if (seen.has(id)) dup.add(id);
      seen.add(id);
      if (team !== null) {
        const s = holders.get(id) ?? new Set<number>();
        s.add(team);
        holders.set(id, s);
      }
    }
    twiceCount += dup.size;
    twice.push(...dup);
  }
  const onTwo = [...holders.entries()].filter(([, s]) => s.size >= 2).map(([id]) => id);
  findings.push(finding("player_on_two_rosters", "hard", onTwo, "player"));
  findings.push(finding("player_twice_in_roster", "hard", twice, "player", twiceCount));
  checked.push("player_on_two_rosters", "player_twice_in_roster");

  // H3 (current week only) and S7 (past weeks): mRoster's pool fields show the state NOW, so on a
  // past week they routinely name another holder (the recorded pages; C7 change 1)
  if (input.current_week === null) unchecked.push("holder_mismatch", "past_week_pool_state");
  else {
    const current = input.week === input.current_week;
    const bad: number[] = [];
    for (const r of rosters) {
      const team = teamIdOf(r);
      for (const e of r.entries) {
        const id = playerIdOf(e);
        if (id !== null && namesAnotherHolder(e.player, team)) bad.push(id);
      }
    }
    if (current) {
      findings.push(finding("holder_mismatch", "hard", bad, "player"));
      checked.push("holder_mismatch");
      unchecked.push("past_week_pool_state");
    } else {
      findings.push(finding("past_week_pool_state", "soft", bad, "player"));
      checked.push("past_week_pool_state");
      unchecked.push("holder_mismatch");
    }
  }

  // H4: the team set — the size, a duplicate team id, the standings' set, the schedule's union
  {
    const ids = rosters.map(teamIdOf).filter((x): x is number => x !== null);
    const offending = new Set<number>();
    const seenTeams = new Set<number>();
    for (const id of ids) {
      if (seenTeams.has(id)) offending.add(id);
      seenTeams.add(id);
    }
    let sizeOff = false;
    if (
      finiteInt(input.league_size) &&
      input.league_size > 0 &&
      rosters.length !== input.league_size
    )
      sizeOff = true;
    for (const other of [
      input.other_team_sets?.standings,
      input.other_team_sets?.schedule,
      input.other_team_sets?.previous_snapshot,
    ]) {
      if (other === null || other === undefined || other.length === 0) continue;
      const set = new Set(other.filter(finiteInt));
      for (const id of seenTeams) if (!set.has(id)) offending.add(id);
      for (const id of set) if (!seenTeams.has(id)) offending.add(id);
    }
    if (sizeOff || offending.size > 0)
      findings.push(finding("team_set", "hard", offending, "team", Math.max(1, offending.size)));
    checked.push("team_set");
  }

  // H5, H6, S1, S2: per-roster validity against the league's slots
  const slots = input.slots;
  if (slots === null)
    unchecked.push("slot_overflow", "slot_not_in_league", "ir_illegal", "roster_limits");
  else {
    const overflowTeams: number[] = [];
    const notInLeague: number[] = [];
    const irTeams: number[] = [];
    const limitTeams: number[] = [];
    rosters.forEach((r, i) => {
      const team = teamIdOf(r) ?? -(i + 1);
      const seats = seatsOf({ entries: r.entries });
      const v = validateRoster(seats, slots);
      // IR over its seats is real league state (auditIr calls it invalid: S1), never H5
      if (v.overflow.some((o) => slotClassOf(o.slot_id) !== "ir")) overflowTeams.push(team);
      for (const x of v.ineligible) if (x.reason === "not_in_league") notInLeague.push(x.player_id);
      if (auditIr(seats, slots).invalid) irTeams.push(team);
      if (
        v.over_capacity ||
        v.position_over_limit.length > 0 ||
        v.bench_over_nominal > 0 ||
        v.ineligible.some((x) => x.reason === "not_eligible")
      )
        limitTeams.push(team);
    });
    // stale settings: an mRoster re-read cannot fix them, so H5/H6 are soft for this body
    const slotSeverity: IntegritySeverity = input.settings_older_than_body ? "soft" : "hard";
    findings.push(finding("slot_overflow", slotSeverity, overflowTeams, "team"));
    findings.push(finding("slot_not_in_league", slotSeverity, notInLeague, "player"));
    findings.push(finding("ir_illegal", "soft", irTeams, "team"));
    findings.push(finding("roster_limits", "soft", limitTeams, "team"));
    checked.push("slot_overflow", "slot_not_in_league", "ir_illegal", "roster_limits");
  }

  // S3: the provider's normalisation drops
  const n = input.normalize;
  if (n === null || n === undefined) unchecked.push("normalize_dropped");
  else {
    const dropped =
      (finiteInt(n.rows_dropped) ? Math.max(0, n.rows_dropped) : 0) +
      (finiteInt(n.stat_entries_failed) ? Math.max(0, n.stat_entries_failed) : 0);
    findings.push(finding("normalize_dropped", "soft", [], "player", dropped));
    checked.push("normalize_dropped");
  }
  // S4/S5 are integrity-status.ts's (official data); S6 and X1 are checkCrossView's
  unchecked.push(
    "status_disagrees_official",
    "nfl_team_disagrees_official",
    "status_vs_view",
    "pool_vs_roster",
  );
  return report(findings, checked, unchecked);
}

/**
 * The regular-season schedule's team union, H4's comparison set (never one week's matchups: in a
 * playoff week mMatchup lists only the bracket teams — C7 change 4). Regular season: no playoff tier
 * or `NONE`.
 */
export function scheduleTeamUnion(matchups: readonly Matchup[]): number[] {
  const ids = new Set<number>();
  for (const m of matchups) {
    if (m.playoff_tier !== null && m.playoff_tier !== "NONE") continue;
    ids.add(m.home.team_id);
    if (m.away !== null) ids.add(m.away.team_id);
  }
  return [...ids].sort((a, b) => a - b);
}

/** One pool row as checkCrossView reads it. */
export type PoolRow = Pick<PlatformPlayer, "ref" | "status" | "on_team_id" | "injury_status">;

/**
 * X1 and S6 (C7 §1): this call's pool read against the current week's rosters. X1: a player the pool
 * lists FREEAGENT or WAIVERS while a roster holds him, or ONTEAM with another team's id. S6: his
 * injury status differs between the two views (expected while statuses update; soft). Past weeks are
 * never compared (the pool shows the state now).
 */
export function checkCrossView(
  rosters: readonly Pick<Roster, "team" | "entries">[],
  pool: readonly PoolRow[],
  at: { readonly week: number; readonly current_week: number | null },
): IntegrityReport {
  try {
    if (at.current_week === null || at.week !== at.current_week)
      return report([], [], ["pool_vs_roster", "status_vs_view"]);
    const holder = new Map<number, { team: number | null; injury: InjuryStatus | null }>();
    for (const r of rosters)
      for (const e of r.entries) {
        const id = playerIdOf(e);
        if (id !== null && !holder.has(id))
          holder.set(id, { team: teamIdOf(r), injury: e.player.injury_status ?? null });
      }
    const x1: number[] = [];
    const s6: number[] = [];
    for (const p of pool) {
      const id = (p as { ref?: { id?: unknown } }).ref?.id;
      if (!finiteInt(id)) continue;
      const h = holder.get(id);
      if (h === undefined) continue;
      if (
        p.status === "FREEAGENT" ||
        p.status === "WAIVERS" ||
        (p.status === "ONTEAM" &&
          (p.on_team_id as number | null | undefined) != null &&
          p.on_team_id !== h.team)
      )
        x1.push(id);
      if ((p.injury_status ?? null) !== h.injury) s6.push(id);
    }
    return report(
      [
        finding("pool_vs_roster", "cross", x1, "player"),
        finding("status_vs_view", "soft", s6, "player"),
      ],
      ["pool_vs_roster", "status_vs_view"],
      [],
    );
  } catch {
    return report([], [], ["pool_vs_roster", "status_vs_view"]);
  }
}

/** The hard and cross findings (what a re-read is for). */
export function hardOf(r: IntegrityReport): IntegrityFinding[] {
  return r.findings.filter((f) => f.severity === "hard" || f.severity === "cross");
}

/** The hard and cross findings a mode may act on: hardOf without the codes held at `log`. */
export function actionableOf(r: IntegrityReport): IntegrityFinding[] {
  return hardOf(r).filter((f) => !INTEGRITY_HELD_AT_LOG.has(f.code));
}

/** Whether two reports carry the same hard and cross findings (code, count and examples). */
export function sameHardFindings(a: IntegrityReport, b: IntegrityReport): boolean {
  const key = (r: IntegrityReport): string =>
    JSON.stringify(hardOf(r).map((f) => [f.code, f.count, f.examples]));
  return key(a) === key(b);
}

/** Each finding's code and count (the log events' and the CLI's only content). */
export function integrityCounts(r: IntegrityReport): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of r.findings) out[f.code] = f.count;
  return out;
}

/** How a hard finding was handled (C7 §3). */
export type IntegrityOutcome =
  | "cleared"
  | "persisted"
  | "not_reread_budget"
  | "not_reread_outage"
  | "not_reread_session"
  | "not_reread_gate"
  /** The older view was one the call had already used (the trade's rosters, read before its pool). */
  | "not_reread_used";

const OUTCOME_TEXT: Readonly<Record<Exclude<IntegrityOutcome, "cleared">, string>> = {
  persisted: "after one uncached re-read",
  not_reread_budget: "not re-read (this call's 3-request budget)",
  not_reread_outage: "not re-read (ESPN unavailable)",
  not_reread_session: "not re-read (session)",
  not_reread_gate: "not re-read (a forced refresh of it ran within the last 60 s)",
  not_reread_used: "not re-read (the older view was already used by this call)",
};

function exampleText(f: IntegrityFinding, n: number): string {
  if (n === 0 || f.examples.length === 0) return "";
  const shown = f.examples.slice(0, n);
  const more = f.count - shown.length;
  const noun =
    f.example_kind === "team"
      ? f.count === 1
        ? "team"
        : "teams"
      : f.count === 1
        ? "player"
        : "players";
  return ` (${noun} ${shown.map(String).join(", ")}${more > 0 ? ` +${String(more)} more` : ""})`;
}

/**
 * The one warning line for a hard finding that persisted or could not be re-read (C7 §3; stage C
 * serves it). ASCII, ids only, at most INTEGRITY_MAX_EXAMPLES per code then `+N more`, and never
 * longer than INTEGRITY_WARNING_MAX_CHARS: examples shrink first, then codes leave from the end.
 * Deliberately not the budget's `partial: espn:<view> was not requested (` form. Null when the
 * report has nothing actionable or the outcome is `cleared`.
 */
export function integrityWarning(
  r: IntegrityReport,
  o: {
    readonly week: number;
    readonly outcome: IntegrityOutcome;
    /** Waivers processed within ±15 min of the read. */
    readonly waiver_window: boolean;
    /** The views the line names (default `espn:mRoster`); fixed vocabulary only. */
    readonly views?: string;
  },
): string | null {
  const hard = actionableOf(r);
  if (hard.length === 0 || o.outcome === "cleared") return null;
  const views = o.views ?? "espn:mRoster";
  const head = `partial: ${views} week ${String(o.week)} failed integrity ${OUTCOME_TEXT[o.outcome]}: `;
  const tail = `; figures for these players may be wrong; the roster cache (5 min) re-checks on expiry${o.waiver_window ? "; waivers were processing" : ""}`;
  const build = (n: number, codes: number): string => {
    const parts = hard
      .slice(0, codes)
      .map((f) => `${f.code} x${String(f.count)}${exampleText(f, n)}`);
    const left = hard.length - codes;
    return `${head}${parts.join("; ")}${left > 0 ? `; +${String(left)} more codes` : ""}${tail}`;
  };
  for (let codes = hard.length; codes >= 1; codes--)
    for (let n = INTEGRITY_MAX_EXAMPLES; n >= 0; n--) {
      const line = build(n, codes);
      if (line.length <= INTEGRITY_WARNING_MAX_CHARS) return line;
    }
  // the head and tail alone are under the cap; one code without examples always fits
  return build(0, 1).slice(0, INTEGRITY_WARNING_MAX_CHARS);
}
