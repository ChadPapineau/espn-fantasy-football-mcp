// median.ts — the weekly game against the league median (roadmap C25 Stage 1; design C25 §1 "New:
// median.ts" and §2.1; changelog §R21, R21-1). A median league gives every team a second result each
// regular-season matchup period: a win when its period score is in the league's top half, a loss
// otherwise. ESPN's token for the option (`scoringEnhancementType`) has only been observed as `NONE`
// and whether `record.overall` counts the median results is unverified [U] (research 03), so nothing
// here keys on a guessed token: whether the standings count two results per week is INFERRED from
// the standings against the decided H2H games, and a non-`NONE` token is corroborating text only.
// - `medianOutcomes`: one period's scores → +1 / 0 / −1 per team.
// - `inferMedianLeague`: do the standings count one result per decided game, or two?
// - `playedMedianResults`: the past periods' median results, rebuilt from the scores.
// - `medianState`: the configured mode (EFF_MEDIAN_GAME) × the inference → what the simulator does.
// Pure. New here.
import { MEDIAN_GAME_MODES, type MedianGameMode } from "../../config/schema.js";
import type { PlayedGame, ScheduledGame } from "./seeding.js";

export { MEDIAN_GAME_MODES, type MedianGameMode };

/** One team's median result for a period: +1 above the median, 0 level on it, −1 below. */
export type MedianOutcome = 1 | 0 | -1;

/** What `medianOutcomes` reports beyond the outcomes. */
export interface MedianOutcomesInfo {
  /** An odd field: the middle score was given −1 (ESPN's odd-n convention is unknown [U]). */
  readonly odd_n: boolean;
  /** A tie straddled the boundary: every team level on it got 0 (a median tie). */
  readonly boundary_tie: boolean;
}

/**
 * One period's median results. The top ⌊n/2⌋ scores get +1, the rest −1; a tie straddling the
 * boundary gives 0 to every team level on it (teams strictly above +1, strictly below −1); an odd
 * field gives the middle score −1 (flagged). Writes into `out` (length ≥ scores.length, a new
 * buffer when none is passed) and returns it. Non-finite scores sort last. n < 2 → all 0.
 */
export function medianOutcomes(
  scores: ArrayLike<number>,
  out: Int8Array = new Int8Array(scores.length),
): { readonly out: Int8Array } & MedianOutcomesInfo {
  const n = scores.length;
  if (n < 2) {
    for (let i = 0; i < n; i++) out[i] = 0;
    return { out, odd_n: n === 1, boundary_tie: false };
  }
  const val = (i: number): number => {
    const s = scores[i] ?? Number.NEGATIVE_INFINITY;
    return Number.isFinite(s) ? s : Number.NEGATIVE_INFINITY;
  };
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => val(b) - val(a) || a - b);
  const k = Math.floor(n / 2);
  const hi = val(idx[k - 1] ?? 0);
  const lo = val(idx[k] ?? 0);
  if (hi > lo) {
    for (let r = 0; r < n; r++) out[idx[r] ?? 0] = r < k ? 1 : -1;
    return { out, odd_n: n % 2 === 1, boundary_tie: false };
  }
  // a tie straddles the boundary: level teams 0, strictly above +1, strictly below −1
  for (let i = 0; i < n; i++) {
    const s = val(i);
    out[i] = s > hi ? 1 : s < hi ? -1 : 0;
  }
  return { out, odd_n: n % 2 === 1, boundary_tie: true };
}

/** A team's standings line as the inference reads it. */
export interface MedianStandingsRow {
  readonly team_id: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
}

/** The inference's verdict on what the standings count. */
export type MedianVerdict = "median" | "single" | "lagging" | "mixed" | "unknown";

/** `inferMedianLeague`'s answer. */
export interface MedianInference {
  readonly verdict: MedianVerdict;
  /** "lagging": the ratio the standings matched one period behind the matchups (1 or 2); else null. */
  readonly lagging_ratio: 1 | 2 | null;
  /** The decided regular-season period the standings do not yet count ("lagging"); else null. */
  readonly lagging_period: number | null;
  /**
   * "single" only: the standings ALSO match a median league one period behind (2 × (games − the
   * latest period's)), which happens with exactly two periods decided. The two readings cannot be
   * told apart; under `on` the past median results are then not rebuilt (that would count the
   * first period's twice if the league is a lagging median one) and a warning says so.
   */
  readonly ambiguous?: boolean;
  /** Plain words for an assumption or a warning (team ids only, never a name). */
  readonly detail: string;
}

/** Decided H2H games per team over regular periods (≤ regularPeriods when given). */
export function decidedGames(
  played: readonly PlayedGame[],
  regularPeriods: number | null,
  exceptPeriod: number | null = null,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const g of played) {
    if (regularPeriods !== null && g.period > regularPeriods) continue;
    if (exceptPeriod !== null && g.period === exceptPeriod) continue;
    out.set(g.home, (out.get(g.home) ?? 0) + 1);
    out.set(g.away, (out.get(g.away) ?? 0) + 1);
  }
  return out;
}

/**
 * Every team with ≥ 1 decided game has W+L+T = ratio × games, and every other team W+L+T = 0. With
 * ratio 2, a team's decided games in a period only part decided (`partial`: some of its games carry
 * a winner, others not yet — a multi-week matchup period) may each lack their median result, which
 * is only known once the whole period is: W+L+T ∈ [2 × games − those, 2 × games].
 */
function matches(
  teams: readonly MedianStandingsRow[],
  games: ReadonlyMap<number, number>,
  ratio: 1 | 2,
  partial: ReadonlyMap<number, number> = new Map(),
): boolean {
  let any = false;
  for (const t of teams) {
    const g = games.get(t.team_id) ?? 0;
    const counted = t.wins + t.losses + t.ties;
    if (g === 0) {
      // a team with no decided game is ignored, unless the standings count results for it
      if (counted !== 0) return false;
      continue;
    }
    any = true;
    const slack = ratio === 2 ? Math.min(g, partial.get(t.team_id) ?? 0) : 0;
    if (counted > ratio * g || counted < ratio * g - slack) return false;
  }
  return any;
}

/** Decided games per team in the periods that are only part decided (also in `remaining`). */
function partialGames(
  regular: readonly PlayedGame[],
  remaining: readonly ScheduledGame[],
): Map<number, number> {
  const open = new Set(remaining.map((g) => g.period));
  return decidedGames(
    regular.filter((g) => open.has(g.period)),
    null,
  );
}

/**
 * Do the standings count one result per decided H2H game ("single") or two ("median")? H2H is
 * counted over regular periods only; teams with no decided game are ignored. When neither holds,
 * the standings may be one period behind the matchups (the views are read apart): the check is
 * repeated without the latest decided period ("lagging", with the ratio it matched). Otherwise
 * "mixed"; no decided game anywhere → "unknown". The plain readings are tried first: a median
 * league one period behind after two periods (2 × 1) is indistinguishable from a single league
 * (1 × 2) and reads as "single", flagged `ambiguous`. `remaining` (the regular games not decided
 * yet) names the periods only part decided, where a median league's standings may not count the
 * median result of a game already decided (see `matches`).
 */
export function inferMedianLeague(
  teams: readonly MedianStandingsRow[],
  played: readonly PlayedGame[],
  regularPeriods: number | null,
  remaining: readonly ScheduledGame[] = [],
): MedianInference {
  const regular = played.filter((g) => regularPeriods === null || g.period <= regularPeriods);
  const games = decidedGames(regular, null);
  const open = partialGames(
    regular,
    remaining.filter((g) => regularPeriods === null || g.period <= regularPeriods),
  );
  const none = { lagging_ratio: null, lagging_period: null } as const;
  if (regular.length === 0)
    return { verdict: "unknown", ...none, detail: "no regular-season game decided yet" };
  const latest = regular.reduce((m, g) => Math.max(m, g.period), Number.NEGATIVE_INFINITY);
  const before = decidedGames(regular, null, latest);
  if (matches(teams, games, 1))
    return {
      verdict: "single",
      ...none,
      ...(before.size > 0 && matches(teams, before, 2) ? { ambiguous: true } : {}),
      detail: "the standings count one result per game",
    };
  if (matches(teams, games, 2, open))
    return {
      verdict: "median",
      ...none,
      detail: "the standings count two results per week (a game and the league median)",
    };
  for (const ratio of [1, 2] as const)
    if (before.size > 0 && matches(teams, before, ratio, open))
      return {
        verdict: "lagging",
        lagging_ratio: ratio,
        lagging_period: latest,
        detail: `the standings are one period behind the matchups (period ${String(latest)} not counted yet) and count ${ratio === 2 ? "two results" : "one result"} per week`,
      };
  return {
    verdict: "mixed",
    ...none,
    detail: "the standings count an inconsistent number of results per week",
  };
}

/** One team's rebuilt median record. */
export interface MedianRecord {
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
}

/** `playedMedianResults`' answer. */
export interface PlayedMedianResults {
  /** Team id → its median W/L/T over the counted periods (every team in `teamIds`). */
  readonly byTeam: ReadonlyMap<number, MedianRecord>;
  /** The periods whose median results were rebuilt, ascending. */
  readonly periods: readonly number[];
  /** The periods left out because some team had no score (a bye, a team without a game). */
  readonly skipped: readonly number[];
  /** A counted period had an odd field (the middle score counted as −1). */
  readonly odd_n: boolean;
}

/**
 * The past median results rebuilt from the decided scores: per played period, every team's period
 * score ranked by `medianOutcomes`. A period missing any team's score (a bye, a team without a
 * game, or a period only part decided) gives no result and is named in `skipped`; a team with two
 * scores in one period (a malformed schedule) skips it too. `exceptPeriods` are left out (the
 * standings do not count them yet).
 */
export function playedMedianResults(
  played: readonly PlayedGame[],
  teamIds: readonly number[],
  exceptPeriods: readonly number[] = [],
): PlayedMedianResults {
  const pos = new Map(teamIds.map((id, i) => [id, i]));
  const byPeriod = new Map<number, PlayedGame[]>();
  for (const g of played) {
    if (exceptPeriods.includes(g.period)) continue;
    const list = byPeriod.get(g.period) ?? [];
    list.push(g);
    byPeriod.set(g.period, list);
  }
  const w = new Float64Array(teamIds.length);
  const l = new Float64Array(teamIds.length);
  const t = new Float64Array(teamIds.length);
  const periods: number[] = [];
  const skipped: number[] = [];
  let oddN = false;
  const scores = new Float64Array(teamIds.length);
  const seen = new Uint8Array(teamIds.length);
  for (const p of [...byPeriod.keys()].sort((a, b) => a - b)) {
    scores.fill(0);
    seen.fill(0);
    let ok = true;
    for (const g of byPeriod.get(p) ?? []) {
      for (const [team, pts] of [
        [g.home, g.home_points],
        [g.away, g.away_points],
      ] as const) {
        const i = pos.get(team);
        if (i === undefined || seen[i] === 1 || !Number.isFinite(pts)) {
          ok = false;
          continue;
        }
        seen[i] = 1;
        scores[i] = pts;
      }
    }
    if (!ok || seen.some((x) => x === 0) || teamIds.length < 2) {
      skipped.push(p);
      continue;
    }
    const r = medianOutcomes(scores);
    oddN ||= r.odd_n;
    r.out.forEach((o, i) => {
      if (o > 0) w[i] = (w[i] ?? 0) + 1;
      else if (o < 0) l[i] = (l[i] ?? 0) + 1;
      else t[i] = (t[i] ?? 0) + 1;
    });
    periods.push(p);
  }
  const byTeam = new Map<number, MedianRecord>(
    teamIds.map((id, i) => [id, { wins: w[i] ?? 0, losses: l[i] ?? 0, ties: t[i] ?? 0 }]),
  );
  return { byTeam, periods, skipped, odd_n: oddN };
}

/** The only token shape quoted in a note: an upper-case enum word (ESPN's tokens look like this). */
const SAFE_TOKEN = /^[A-Z][A-Z0-9_]{0,31}$/;

/** What the simulator does with the median game, and why. */
export interface MedianState {
  /** Simulate a median result each remaining regular period. */
  readonly enabled: boolean;
  /** Add the rebuilt past median results to the standings (ESPN's do not count them). */
  readonly add_past: boolean;
  /** Why it is on: the configured `on`, `auto` with a median verdict, or off. */
  readonly source: "config_on" | "auto_inferred" | "off";
  readonly verdict: MedianVerdict;
  /** The verdict the state acted on: a "lagging" verdict read as the ratio it matched. */
  readonly effective_verdict: Exclude<MedianVerdict, "lagging">;
  /** ESPN's `scoringEnhancementType` when read (corroborating text only, never acted on). */
  readonly espn_token: string | null;
  /** Assumption lines (plain words). */
  readonly notes: readonly string[];
  /** Warning lines (plain words). */
  readonly warnings: readonly string[];
}

/**
 * The configured mode × the inference. `off` → disabled. `auto` → enabled (standings already count
 * it, nothing added) iff the standings count two results per week. `on` → enabled whatever the
 * standings say: a median verdict counts it already; a single or unknown verdict is a commissioner
 * tracking the median by hand (or no week decided), so the past results are rebuilt and added;
 * "mixed" simulates the median game but adds nothing and warns. "lagging" is read as the ratio it
 * matched, with a note. `token`: a non-null value other than `NONE` is quoted, never acted on.
 */
export function medianState(
  config: MedianGameMode,
  inference: MedianInference,
  token: string | null = null,
): MedianState {
  const verdict = inference.verdict;
  const effective: Exclude<MedianVerdict, "lagging"> =
    verdict === "lagging" ? (inference.lagging_ratio === 2 ? "median" : "single") : verdict;
  const notes: string[] = [];
  const warnings: string[] = [];
  if (verdict === "lagging") notes.push(inference.detail);
  // ESPN's token is third-party text (plan 02 §6): only a plain enum-shaped value is quoted
  if (token !== null && token !== "NONE")
    notes.push(
      SAFE_TOKEN.test(token)
        ? `ESPN's scoring enhancement reads "${token}" (its meaning is unverified)`
        : "ESPN's scoring enhancement reads an unrecognised value (its meaning is unverified)",
    );
  const base = { verdict, effective_verdict: effective, espn_token: token } as const;
  if (config === "off")
    return { ...base, enabled: false, add_past: false, source: "off", notes, warnings };
  if (config === "auto")
    return effective === "median"
      ? {
          ...base,
          enabled: true,
          add_past: false,
          source: "auto_inferred",
          notes: [...notes, "ESPN's standings count the median game"],
          warnings,
        }
      : { ...base, enabled: false, add_past: false, source: "off", notes, warnings };
  if (effective === "median")
    return {
      ...base,
      enabled: true,
      add_past: false,
      source: "config_on",
      notes: [...notes, "ESPN's standings count the median game"],
      warnings,
    };
  if (effective === "single" && inference.ambiguous === true) {
    warnings.push(
      "standings may count the median game one period behind; past median results not reconstructed",
    );
    return { ...base, enabled: true, add_past: false, source: "config_on", notes, warnings };
  }
  if (effective === "mixed") {
    warnings.push(
      "standings count an inconsistent number of results; median results not reconstructed",
    );
    return { ...base, enabled: true, add_past: false, source: "config_on", notes, warnings };
  }
  return {
    ...base,
    enabled: true,
    add_past: effective === "single",
    source: "config_on",
    notes: [
      ...notes,
      effective === "single"
        ? "past median results computed from the scores (ESPN's standings do not count them)"
        : "no regular-season week decided: no past median result to add",
    ],
    warnings,
  };
}
