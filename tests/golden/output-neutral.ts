// output-neutral.ts — the served surface an output-neutral `src/` change must leave byte-identical
// (changelog §R21, R21-1: every tool result and `tools/list` — names, descriptions, input and output
// schemas — proved by golden tests). Builds four snapshots, each a map of name → sha256 of the exact
// bytes: `tools/list` per tool under `core` and `full`; the prompts, resources and resource-template
// lists and every listed resource's contents under both toolsets; `espn_analyze_matchup` whole
// results through the fixture server (every content block, `structuredContent` and `isError`; the
// clock-derived stamps `as_of` / `fetched_at` and the random `request_id` masked, nothing else); and
// E3 `pre` / `live` outcomes (src/domain/analytics/matchup.ts) over synthetic
// rosters that reach every branch (Monte Carlo, normal, a decided game, a deadline cut, live
// conditioning, carried points, an unread box score). `tests/golden/freeze-output-neutral.ts` writes
// fixtures/golden/output-neutral.json from the committed code; `output-neutral.test.ts` compares.
// Placeholders only: fixture league id 0, synthetic player ids. New here (roadmap C35 Stage 1).
import { createHash } from "node:crypto";
import path from "node:path";
import {
  analyzeMatchupWin,
  type MatchupPlayer,
  type MatchupWinOutcome,
  type MatchupWinRequest,
} from "../../src/domain/analytics/matchup.js";
import type { LineupPlayer } from "../../src/domain/analytics/lineup.js";
import { seededRng, toIso } from "../../src/domain/clock.js";
import type { BareText, GameState } from "../../src/domain/league/types.js";
import { derivedLeagueClock } from "../../src/providers/espn/fixture-league.js";
import {
  clockAndRng,
  dist,
  ELIGIBLE,
  instantPacer,
  referenceSlots,
  steppingPacer,
} from "../domain/analytics/helpers.js";
import { datasetDir, storePath } from "../../src/config/paths.js";
import { SERVED_DIST_KEY, clearMatchupMemo } from "../../src/mcp/tools/projection-v2.js";
import type { TunedOverrides } from "../../src/mcp/services.js";
import { seedDatasets } from "../integration/helpers/seed.js";
import { gammaDist } from "../../src/domain/analytics/math.js";
import {
  ESPN_FIXTURES,
  ROOT,
  SEASON,
  T0,
  connect,
  makeWorld,
  type World,
} from "../mcp/helpers/world.js";

/** The committed golden file. */
export const OUTPUT_NEUTRAL_PATH = path.join(ROOT, "fixtures", "golden", "output-neutral.json");

/** The golden's shape: one sha256 per served item. */
export interface OutputNeutralGolden {
  readonly $comment: string;
  readonly tools_list: {
    readonly core: Record<string, string>;
    readonly full: Record<string, string>;
  };
  readonly server_lists: {
    readonly core: Record<string, string>;
    readonly full: Record<string, string>;
  };
  readonly matchup_calls: Record<string, string>;
  readonly matchup_domain: Record<string, string>;
  /**
   * E1-fed tool results through the fixture server with the nflverse fixtures published (v1's
   * trailing shape and, under `full`, v2's first week), per toolset (roadmap C12 Stage 2).
   */
  readonly projection_calls: {
    readonly core: Record<string, string>;
    readonly full: Record<string, string>;
  };
  /**
   * Roadmap C7 Stage B: every other tool that reads the league's rosters (rostersOf's 14 call sites
   * and the live scoreboard's direct read), under `full`, through the fixture server with the
   * datasets seeded — the tools EFF_INTEGRITY hooks.
   */
  readonly roster_calls: Record<string, string>;
  /**
   * Roadmap C17: espn_analyze_retrospective on fx-10h week 4 (a final week) with a pre-lock served
   * projection stored for every box-score player of weeks 1–4 — the evidence the position-CV fit
   * reads, sized so a position_cv proposal is made — under core and full.
   */
  readonly retro_calls: Record<string, string>;
  /**
   * Roadmap C17 Stage B (review follow-up): the E1-fed calls under `full` and the roster calls with
   * a tuned document that holds no position_cv but does change the served output (weight_espn 0.8,
   * TUNED_NO_CV) — the position-CV threading must leave a doc that alters other parameters as it was.
   */
  readonly tuned_calls: {
    readonly projection_full: Record<string, string>;
    readonly roster: Record<string, string>;
    /**
     * espn_analyze_retrospective (RETRO_CALLS) with the same document: retro-p3 threads the tuned
     * values into the ESPN comparator's positionCv, and a document with no position_cv must leave it.
     */
    readonly retro: Record<string, string>;
  };
}

/** A tuned document with no position_cv that the served output does read (weight_espn). */
export const TUNED_NO_CV: TunedOverrides = Object.freeze({
  values: Object.freeze({ weight_espn: 0.8 }),
  updated_at: "2026-10-01T00:00:00.000Z",
});

/**
 * `sha256:<hex>`: the prefix keeps a digest stored under a key like `espn_check_auth` from reading
 * as a credential to gitleaks' generic-api-key rule (its value class has no `:`).
 */
export const sha256 = (s: string): string =>
  `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;

/**
 * The keys whose values depend on the wall clock or a random id — masked before hashing
 * (`last_success_at`: a source's load time in espn-ff://status and its freshness resource).
 */
const VOLATILE = new Set(["as_of", "fetched_at", "request_id", "last_success_at"]);

/**
 * The seconds since a dataset was loaded (`meta.age_s`, `data.inputs[].age_s`): the running clock's
 * distance from the seed, which a loaded machine stretches past a second. Masked in the E1-fed calls
 * only (`PROJECTION_CALLS`; the matchup calls read no seeded dataset).
 */
export const AGE_KEYS: ReadonlySet<string> = new Set(["age_s"]);

/**
 * A served value with the volatile values masked, every other byte as served (key order kept);
 * `extra`: further keys masked whatever their type.
 */
export function maskVolatileValue(value: unknown, extra: ReadonlySet<string> = new Set()): unknown {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [
          k,
          (VOLATILE.has(k) && typeof x === "string") ||
          extra.has(k) ||
          // the running Node version (espn-ff://status `server.node`): the runtime, not the code
          (k === "node" && x === process.versions.node)
            ? "<masked>"
            : walk(x),
        ]),
      );
    return v;
  };
  return walk(value);
}

/** A served JSON text with the volatile values masked, every other byte as served. */
export function maskVolatile(text: string, extra: ReadonlySet<string> = new Set()): string {
  return JSON.stringify(maskVolatileValue(JSON.parse(text), extra));
}

/**
 * The prompts, resources and resource-template lists, and each listed resource's contents, under one
 * toolset (sha256 of the exact served objects; a resource body's text is hashed as served).
 */
export async function serverLists(
  toolset: "core" | "full",
  env: Record<string, string> = {},
): Promise<Record<string, string>> {
  const world = await makeWorld({ env: { EFF_TOOLSET: toolset, ...env } });
  const c = await connect(world, { options: { toolset } });
  try {
    const resources = (await c.client.listResources()).resources;
    const out: Record<string, string> = {
      "prompts/list": sha256(JSON.stringify((await c.client.listPrompts()).prompts)),
      "resources/list": sha256(JSON.stringify(resources)),
      "resources/templates/list": sha256(
        JSON.stringify((await c.client.listResourceTemplates()).resourceTemplates),
      ),
    };
    for (const r of resources)
      out[`resources/read ${r.uri}`] = sha256(
        JSON.stringify(
          (await c.client.readResource({ uri: r.uri })).contents.map((b) =>
            "text" in b && typeof b.text === "string" && b.mimeType === "application/json"
              ? { ...b, text: maskVolatile(b.text) }
              : b,
          ),
        ),
      );
    return out;
  } finally {
    await c.close();
    world.cleanup();
  }
}

/** `tools/list` per tool (the exact served object, serialised) under one toolset. */
export async function toolsList(
  toolset: "core" | "full",
  env: Record<string, string> = {},
): Promise<Record<string, string>> {
  const world = await makeWorld({ env: { EFF_TOOLSET: toolset, ...env } });
  const c = await connect(world, { options: { toolset } });
  try {
    const out: Record<string, string> = {};
    for (const t of (await c.client.listTools()).tools) out[t.name] = sha256(JSON.stringify(t));
    return out;
  } finally {
    await c.close();
    world.cleanup();
  }
}

/** The fixture calls of `espn_analyze_matchup` the golden holds (league, team, clock, arguments). */
export const MATCHUP_CALLS: readonly {
  readonly name: string;
  readonly fixtureDir: string | null;
  readonly teamId: number;
  readonly args: Record<string, unknown>;
}[] = [
  { name: "league-a pre w4 mc", fixtureDir: null, teamId: 1, args: { week: 4, seed: 3 } },
  {
    name: "league-a pre w4 normal",
    fixtureDir: null,
    teamId: 1,
    args: { week: 4, method: "normal" },
  },
  {
    name: "league-a live w3 mc",
    fixtureDir: null,
    teamId: 1,
    args: { week: 3, mode: "live", seed: 3 },
  },
  {
    name: "fx-10h pre w5 mc",
    fixtureDir: path.join(ESPN_FIXTURES, "fx-10h"),
    teamId: 2,
    args: { mode: "pre", n_sims: 2000, seed: 1 },
  },
];

/**
 * Each MATCHUP_CALLS whole result (every content block with each JSON text masked, the masked
 * `structuredContent`, `isError`), serialised, by name.
 */
export async function matchupCallTexts(
  env: Record<string, string> = {},
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const m of MATCHUP_CALLS) {
    const at =
      m.fixtureDir === null ? T0 : toIso(derivedLeagueClock(m.fixtureDir) ?? Date.parse(T0));
    const world = await makeWorld({
      env: {
        EFF_TOOLSET: "full",
        ...(m.fixtureDir === null ? {} : { EFF_FIXTURE_DIR: m.fixtureDir }),
        ...env,
      },
      teamId: m.teamId,
      clock: at,
    });
    const c = await connect(world, { options: { toolset: "full" } });
    try {
      const r = await c.client.callTool(
        { name: "espn_analyze_matchup", arguments: m.args },
        { timeout: 300_000 },
      );
      const res = r as {
        content: { type: string; text?: string }[];
        structuredContent?: unknown;
        isError?: boolean;
      };
      if (res.content.length === 0) throw new Error(`${m.name}: no content`);
      out[m.name] = JSON.stringify({
        content: res.content.map((b) =>
          b.type === "text" && typeof b.text === "string"
            ? { ...b, text: maskVolatile(b.text) }
            : b,
        ),
        structuredContent:
          res.structuredContent === undefined ? null : maskVolatileValue(res.structuredContent),
        isError: res.isError ?? false,
      });
    } finally {
      await c.close();
      world.cleanup();
    }
  }
  return out;
}

// --- E3 domain scenarios -----------------------------------------------------------------------------

/** The scenarios' clock (a Sunday of the fixture season, 18:05 UTC). */
export const SCENARIO_NOW = "2026-10-11T18:05:00.000Z";
const NOW_MS = Date.parse(SCENARIO_NOW);

/** A synthetic lineup player (ids only; the name is a placeholder). */
export function gp(
  id: number,
  pos: string,
  mean: number,
  slot: number,
  over: Partial<LineupPlayer> = {},
): LineupPlayer {
  return {
    player_id: id,
    gsis_id: null,
    name: `P${String(id)}` as BareText,
    position: pos,
    eligible_slot_ids: ELIGIBLE[pos] ?? [],
    injury_status: null,
    pro_team_id: (id % 32) + 1,
    slot_id: slot,
    locked: false,
    lock_at: null,
    points: dist(mean, 0.45),
    p_active: 1,
    espn_projection: mean,
    percent_started: null,
    role_games: 4,
    ...over,
  };
}

export const gmp = (
  p: LineupPlayer,
  game_state: GameState = "pre",
  points_so_far: number | null = null,
  kickoff_ms: number | null = null,
): MatchupPlayer => ({ player: p, game_state, points_so_far, kickoff_ms });

/** A full reference roster (QB, 2 RB, 2 WR, TE, FLEX, D/ST, K) plus two bench players. */
export function fullRoster(base: number, scale = 1): LineupPlayer[] {
  return [
    gp(base + 1, "QB", 20 * scale, 0),
    gp(base + 2, "RB", 14 * scale, 2),
    gp(base + 3, "RB", 12 * scale, 2),
    gp(base + 4, "WR", 13 * scale, 4),
    gp(base + 5, "WR", 11 * scale, 4),
    gp(base + 6, "TE", 9 * scale, 6),
    gp(base + 7, "WR", 10 * scale, 23),
    gp(base + 8, "D/ST", 7 * scale, 16),
    gp(base + 9, "K", 8 * scale, 17),
    gp(base + 10, "RB", 9 * scale, 20),
    gp(base + 11, "WR", 6 * scale, 20),
  ];
}

/**
 * An opponent whose set lineup is not his best: a 3-point WR in FLEX while a 15-point RB sits, an OUT
 * TE at 0 started over a bench TE, an empty K seat with a K on the bench.
 */
export function weakOpponent(base: number): LineupPlayer[] {
  return [
    gp(base + 1, "QB", 19, 0),
    gp(base + 2, "RB", 13, 2),
    gp(base + 3, "RB", 11, 2),
    gp(base + 4, "WR", 12, 4),
    gp(base + 5, "WR", 10, 4),
    gp(base + 6, "TE", 0, 6, {
      injury_status: "OUT",
      p_active: 0,
      points: { mean: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0, p_zero: 1, basis: "position_cv" },
    }),
    gp(base + 7, "WR", 3, 23),
    gp(base + 8, "D/ST", 7, 16),
    gp(base + 9, "K", 8, 20),
    gp(base + 10, "RB", 15, 20),
    gp(base + 11, "TE", 7, 20),
  ];
}

/** A pre-built E3 request (deterministic: fixed clock, seeded rng, instant pacer). */
export function scenarioRequest(over: Partial<MatchupWinRequest> = {}): MatchupWinRequest {
  const { clock } = clockAndRng(SCENARIO_NOW);
  return {
    mode: "pre",
    roster: referenceSlots(),
    me: fullRoster(100).map((p) => gmp(p)),
    opponent: weakOpponent(200).map((p) => gmp(p)),
    method: "mc",
    n_sims: 2000,
    clock,
    rng: seededRng(3),
    pacer: instantPacer,
    deadline_ms: null,
    ...over,
  };
}

/** A live Sunday: my players final / in progress / pending; his likewise, with a pending bench RB. */
function liveSunday(): Pick<MatchupWinRequest, "me" | "opponent"> {
  const k1 = NOW_MS - 65 * 60 * 1000;
  const k2 = NOW_MS + 3 * 60 * 60 * 1000;
  const states: readonly (readonly [GameState, number | null, number | null])[] = [
    ["final", 22.4, null],
    ["in", 6.1, k1],
    ["in", 3.0, k1],
    ["pre", null, k2],
    ["final", 8.8, null],
    ["pre", null, k2],
    ["in", 2.2, null],
    ["pre", null, k2],
    ["final", 0, null],
    ["pre", null, k2],
    ["final", 11.0, null],
  ];
  const me = fullRoster(100).map((p, i) => {
    const [g, s, k] = states[i] ?? ["pre", null, null];
    return gmp({ ...p, locked: g !== "pre" }, g, s, k);
  });
  const opponent = weakOpponent(200).map((p, i) => {
    const [g, s, k] = states[(i + 3) % states.length] ?? ["pre", null, null];
    return gmp({ ...p, locked: g !== "pre" }, g, s, k);
  });
  return { me, opponent };
}

/** The E3 scenarios the golden holds, by name. */
export function matchupScenarios(): Record<string, () => MatchupWinRequest> {
  const decided = (base: number): LineupPlayer[] =>
    fullRoster(base).map((p) => ({
      ...p,
      points: {
        ...p.points,
        p10: p.points.mean,
        p25: p.points.mean,
        p50: p.points.mean,
        p75: p.points.mean,
        p90: p.points.mean,
        p_zero: 0,
      },
    }));
  return {
    "pre mc": () => scenarioRequest(),
    "pre normal": () => scenarioRequest({ method: "normal" }),
    "pre mc locked starter": () =>
      scenarioRequest({
        opponent: weakOpponent(200).map((p) =>
          gmp(p.player_id === 207 ? { ...p, locked: true } : p),
        ),
      }),
    "pre mc decided": () =>
      scenarioRequest({
        me: decided(100).map((p) => gmp(p)),
        opponent: decided(200).map((p) => gmp(p)),
      }),
    "pre mc deadline": () =>
      scenarioRequest({ n_sims: 20_000, pacer: steppingPacer(40), deadline_ms: 1000 }),
    "pre mc banked": () => scenarioRequest({ banked: { me: 101.5, opponent: 88.25 } }),
    "live mc": () => scenarioRequest({ mode: "live", ...liveSunday() }),
    "live normal": () => scenarioRequest({ mode: "live", method: "normal", ...liveSunday() }),
    "live mc banked": () =>
      scenarioRequest({ mode: "live", banked: { me: 64, opponent: 70.5 }, ...liveSunday() }),
    "live mc unread": () =>
      scenarioRequest({
        mode: "live",
        live_unread: ["the box score's points so far"],
        ...liveSunday(),
      }),
  };
}

/** Each scenario's outcome, serialised. */
export async function matchupDomainTexts(
  extra: Partial<MatchupWinRequest> = {},
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, build] of Object.entries(matchupScenarios())) {
    const o: MatchupWinOutcome = await analyzeMatchupWin({ ...build(), ...extra });
    out[name] = JSON.stringify(o);
  }
  return out;
}

// --- E1-fed tool calls (roadmap C12 Stage 2: EFF_ESPN_ZERO_Q=espn must leave them byte-identical) ----

/** The E1-fed calls the golden holds (fixture variant, tool, arguments, toolsets that serve it). */
export const PROJECTION_CALLS: readonly {
  readonly name: string;
  /** null: league-a at T0 (team 1); "" fx-10h itself, else one of its variants (its clock, team 2). */
  readonly variant: string | null;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly toolsets: readonly ("core" | "full")[];
}[] = [
  {
    name: "E1 fx-10h week",
    variant: "",
    tool: "espn_project_players",
    args: { players: { team_id: 2 }, horizon: "week", seed: 1, n_sims: 1000 },
    toolsets: ["core", "full"],
  },
  {
    name: "E1 fx-10h ros",
    variant: "",
    tool: "espn_project_players",
    args: { players: { team_id: 2 }, horizon: "ros", seed: 2, n_sims: 1000 },
    toolsets: ["core", "full"],
  },
  {
    name: "E1 fx-10h questionable-late week",
    variant: "questionable-late",
    tool: "espn_project_players",
    args: { players: { team_id: 2 }, horizon: "week", seed: 3, n_sims: 1000 },
    toolsets: ["core", "full"],
  },
  {
    name: "E1 league-a week",
    variant: null,
    tool: "espn_project_players",
    args: { players: { team_id: 1 }, horizon: "week", week: 4, seed: 4, n_sims: 1000 },
    toolsets: ["core", "full"],
  },
  {
    name: "E2 fx-10h",
    variant: "",
    tool: "espn_analyze_lineup",
    args: { seed: 5 },
    toolsets: ["core", "full"],
  },
  {
    name: "E2 fx-10h questionable-late",
    variant: "questionable-late",
    tool: "espn_analyze_lineup",
    args: { seed: 6 },
    toolsets: ["core", "full"],
  },
  // a control, not E1-fed: espn_get_roster serves ESPN's own weekly projection only (roster.ts), so
  // its digest is the same under core and full and no E1 change can move it
  {
    name: "roster fx-10h week 5",
    variant: "",
    tool: "espn_get_roster",
    args: { week: 5 },
    toolsets: ["core", "full"],
  },
  {
    name: "E3 fx-10h pre mc",
    variant: "",
    tool: "espn_analyze_matchup",
    args: { mode: "pre", n_sims: 2000, seed: 7 },
    toolsets: ["full"],
  },
  {
    name: "E3 fx-10h questionable-late pre mc",
    variant: "questionable-late",
    tool: "espn_analyze_matchup",
    args: { mode: "pre", n_sims: 2000, seed: 8 },
    toolsets: ["full"],
  },
  // the P1 tools that read E1 through projectMany (analytics-p1.ts, analytics.ts): the roster
  // analysis, the schedule stress test and the waivers' ensemble values
  {
    name: "P1 roster analysis fx-10h questionable-late",
    variant: "questionable-late",
    tool: "espn_analyze_roster",
    args: { seed: 10 },
    toolsets: ["full"],
  },
  {
    name: "P1 schedule fx-10h questionable-late weeks 5-7",
    variant: "questionable-late",
    tool: "espn_analyze_schedule",
    args: { weeks: [5, 6, 7], include_playoffs: false, seed: 11 },
    toolsets: ["full"],
  },
  {
    name: "E9 waivers ensemble fx-10h questionable-late",
    variant: "questionable-late",
    tool: "espn_analyze_waivers",
    args: { value_source: "ensemble" },
    toolsets: ["full"],
  },
];

/** One tool result serialised as the golden hashes it (every block masked, structuredContent, isError). */
function resultText(name: string, r: unknown, extra: ReadonlySet<string>): string {
  const res = r as {
    content: { type: string; text?: string }[];
    structuredContent?: unknown;
    isError?: boolean;
  };
  if (res.content.length === 0) throw new Error(`${name}: no content`);
  // every held call is a served answer, never a refusal (a hashed error would guard nothing)
  if (res.isError === true) throw new Error(`${name}: an error result`);
  return JSON.stringify({
    content: res.content.map((b) =>
      b.type === "text" && typeof b.text === "string"
        ? { ...b, text: maskVolatile(b.text, extra) }
        : b,
    ),
    structuredContent:
      res.structuredContent === undefined ? null : maskVolatileValue(res.structuredContent, extra),
    isError: res.isError ?? false,
  });
}

/**
 * Each PROJECTION_CALLS whole result under one toolset, serialised, by name. `env` adds server
 * configuration (C12: `EFF_ESPN_ZERO_Q`); the CPU deadline is off so a loaded machine cannot cut
 * a sampler short (the comparison is of the code, not of the machine).
 */
export async function projectionCallTexts(
  toolset: "core" | "full",
  env: Record<string, string> = {},
  extra: ReadonlySet<string> = AGE_KEYS,
  tuned: TunedOverrides | null = null,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const m of PROJECTION_CALLS) {
    if (!m.toolsets.includes(toolset)) continue;
    const dir =
      m.variant === null
        ? null
        : path.join(ESPN_FIXTURES, "fx-10h", ...(m.variant === "" ? [] : [m.variant]));
    const at = dir === null ? T0 : toIso(derivedLeagueClock(dir) ?? Date.parse(T0));
    const world = await makeWorld({
      env: { EFF_TOOLSET: toolset, ...(dir === null ? {} : { EFF_FIXTURE_DIR: dir }), ...env },
      teamId: dir === null ? 1 : 2,
      clock: at,
      publishEspn: false,
    });
    try {
      // every fixture-backed dataset, as the stdio suites see it (v1's trailing lines, v2's inputs)
      await seedDatasets(world.store, {
        storePath: storePath(world.cache),
        datasetDir: datasetDir(world.cache),
        cache: world.cache,
        clock: world.clock,
        season: SEASON,
        ...(dir === null ? {} : { fixtureDir: dir }),
      });
      world.store.reopenChangedDatasets();
      clearMatchupMemo();
      const c = await connect(world, {
        options: { toolset, cpuDeadlineMs: null, ...(tuned === null ? {} : { tuned }) },
      });
      try {
        const r = await c.client.callTool(
          { name: m.tool, arguments: m.args },
          { timeout: 300_000 },
        );
        out[m.name] = resultText(m.name, r, extra);
      } finally {
        await c.close();
      }
    } finally {
      world.cleanup();
    }
  }
  return out;
}

// --- roster-reading tool calls (roadmap C7 Stage B: EFF_INTEGRITY off/log must leave them as frozen) --

/**
 * The roster calls' masked keys: the datasets' `age_s` (AGE_KEYS), at any depth. E11's `window` is
 * masked by path only (ROSTER_PATH_MASKS): its `from` and `to` are the call's instant less
 * `since_days`, read off the running clock to the millisecond; a `window` anywhere else is compared.
 */
export const ROSTER_MASK: ReadonlySet<string> = AGE_KEYS;

/** The served paths masked per held roster call (E11's clock-derived `data.window` only). */
export const ROSTER_PATH_MASKS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  "E11 league activity": [["data", "window"]],
};

/** `value` with each path's value replaced by "<masked>" (a path the value lacks is left alone). */
export function maskPaths(value: unknown, paths: readonly (readonly string[])[]): unknown {
  let out = value;
  for (const p of paths) {
    const set = (v: unknown, i: number): unknown => {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
      const k = p[i];
      if (k === undefined || !Object.hasOwn(v, k)) return v;
      const o = v as Record<string, unknown>;
      return { ...o, [k]: i === p.length - 1 ? "<masked>" : set(o[k], i + 1) };
    };
    out = set(out, 0);
  }
  return out;
}

/** A probe of the call's world before the held call: my roster's ids by position, team 3's. */
interface RosterProbe {
  readonly mine: readonly { readonly player_id: number; readonly position: string }[];
  readonly team3: readonly { readonly player_id: number; readonly position: string }[];
}

/**
 * The first id of `position` in a probed roster. Throws when there is none: a held call must run
 * its success path (an error result for a placeholder id would say nothing about the hook).
 */
function probeId(
  rows: readonly { readonly player_id: number; readonly position: string }[],
  position: string,
): number {
  const id = rows.find((x) => x.position === position)?.player_id;
  if (id === undefined) throw new Error(`roster probe: no ${position} on the probed roster`);
  return id;
}

/** The roster-reading calls the golden holds (fx-10h base, team 2, its clock, `full`). */
export const ROSTER_CALLS: readonly {
  readonly name: string;
  readonly tool: string;
  readonly args: (p: RosterProbe) => Record<string, unknown>;
}[] = [
  { name: "B1 roster all", tool: "espn_get_roster", args: () => ({ all: true }) },
  { name: "B1 roster team 3", tool: "espn_get_roster", args: () => ({ team_id: 3, week: 5 }) },
  { name: "E5 waivers default", tool: "espn_analyze_waivers", args: () => ({}) },
  {
    name: "E5 waivers RB WR",
    tool: "espn_analyze_waivers",
    args: () => ({ positions: ["RB", "WR"] }),
  },
  {
    name: "E6 trade offer",
    tool: "espn_analyze_trade",
    args: (p) => ({
      offer: {
        partner_team_id: 3,
        give: [probeId(p.mine, "WR")],
        get: [probeId(p.team3, "RB")],
      },
      seed: 9,
    }),
  },
  {
    name: "E7 injury cascade",
    tool: "espn_analyze_injury_cascade",
    args: (p) => ({
      player: { player_ids: [probeId(p.mine, "RB")] },
      assume_weeks_out: 2,
    }),
  },
  {
    name: "E10 evidence",
    tool: "espn_analyze_evidence",
    args: (p) => ({
      player: { player_ids: [probeId(p.mine, "RB")] },
    }),
  },
  {
    name: "E11 league activity",
    tool: "espn_analyze_league_activity",
    args: () => ({ since_days: 30 }),
  },
  {
    name: "E3 season",
    tool: "espn_analyze_matchup",
    args: () => ({ mode: "season", n_sims: 2000, seed: 2026 }),
  },
  {
    name: "E4 replacement ros",
    tool: "espn_analyze_replacement",
    args: () => ({ horizon: "ros" }),
  },
  {
    name: "C4 outlook team",
    tool: "espn_get_player_outlook",
    args: () => ({ players: { team_id: 2 } }),
  },
  { name: "A4 live scoreboard", tool: "espn_get_live_scoreboard", args: () => ({}) },
  { name: "D2 injuries my roster", tool: "espn_get_injuries", args: () => ({}) },
  {
    name: "D1 player usage team 2",
    tool: "espn_get_player_usage",
    args: () => ({ players: { team_id: 2 } }),
  },
];

/**
 * Each ROSTER_CALLS whole result under `full` in a world of its own (fx-10h, the datasets seeded, the
 * CPU deadline off), serialised, by name. Before the held call the world reads two rosters through
 * the platform (the probe the arguments need), so every held call starts from the same warm cache.
 */
export async function rosterCallTexts(
  env: Record<string, string> = {},
  extra: ReadonlySet<string> = ROSTER_MASK,
  tuned: TunedOverrides | null = null,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const dir = path.join(ESPN_FIXTURES, "fx-10h");
  const at = toIso(derivedLeagueClock(dir) ?? Date.parse(T0));
  for (const m of ROSTER_CALLS) {
    const world = await makeWorld({
      env: { EFF_TOOLSET: "full", EFF_FIXTURE_DIR: dir, ...env },
      teamId: 2,
      clock: at,
      publishEspn: false,
    });
    try {
      await seedDatasets(world.store, {
        storePath: storePath(world.cache),
        datasetDir: datasetDir(world.cache),
        cache: world.cache,
        clock: world.clock,
        season: SEASON,
        fixtureDir: dir,
      });
      world.store.reopenChangedDatasets();
      clearMatchupMemo();
      const ref = world.services.league;
      const rows = async (team: number) =>
        (await world.services.platform.getRoster({ league: ref, team_id: team }, 5)).value.entries
          .map((e) => ({ player_id: e.player.ref.id, position: e.player.position }))
          .sort((a, b) => a.player_id - b.player_id);
      const probe: RosterProbe = { mine: await rows(2), team3: await rows(3) };
      const c = await connect(world, {
        options: { toolset: "full", cpuDeadlineMs: null, ...(tuned === null ? {} : { tuned }) },
      });
      try {
        const r = await c.client.callTool(
          { name: m.tool, arguments: m.args(probe) },
          { timeout: 300_000 },
        );
        const paths = ROSTER_PATH_MASKS[m.name] ?? [];
        out[m.name] = resultText(m.name, paths.length === 0 ? r : maskResultPaths(r, paths), extra);
      } finally {
        await c.close();
      }
    } finally {
      world.cleanup();
    }
  }
  return out;
}

/** A tool result with `paths` masked in each JSON text block and in `structuredContent`. */
function maskResultPaths(r: unknown, paths: readonly (readonly string[])[]): unknown {
  const res = r as { content: { type: string; text?: string }[]; structuredContent?: unknown };
  return {
    ...res,
    content: res.content.map((b) =>
      b.type === "text" && typeof b.text === "string"
        ? { ...b, text: JSON.stringify(maskPaths(JSON.parse(b.text), paths)) }
        : b,
    ),
    ...(res.structuredContent === undefined
      ? {}
      : { structuredContent: maskPaths(res.structuredContent, paths) }),
  };
}

// --- the retrospective (roadmap C17: the position-CV fit runs after the served answer is final) ------

/** The retrospective calls the golden holds (toolset, arguments). */
export const RETRO_CALLS: readonly {
  readonly name: string;
  readonly toolset: "core" | "full";
  readonly args: Record<string, unknown>;
}[] = [
  { name: "E13 fx-10h week 4 core", toolset: "core", args: { week: 4 } },
  { name: "E13 fx-10h week 4 full", toolset: "full", args: { week: 4 } },
  { name: "E13 fx-10h week 4 min_n 1 full", toolset: "full", args: { week: 4, min_n: 1 } },
];

/** The instant every seeded projection was made (before fx-10h week 1's first kickoff). */
export const RETRO_SEEDED_AT = "2026-09-01T12:00:00.000Z";

/**
 * Seeds, for every box-score player of fx-10h weeks 1–4 with a final line, a `v1-ensemble`
 * projection stored before kickoff with an empty expectation (no attribution row: no other parameter
 * can be proposed) and a served `position_cv` Dist centred on |his points| + 1 with CV 0.6 — a mean so
 * informative that the position-CV fit proposes a narrower CV wherever its evidence suffices. Uses
 * only the store's projection port and the served-Dist trace key, unchanged since before C17.
 */
export async function seedRetroProjections(world: World): Promise<number> {
  const ref = world.services.league;
  let n = 0;
  for (let w = 1; w <= 4; w++) {
    const boxes = (await world.services.platform.getBoxScores(ref, w)).value;
    for (const m of boxes)
      for (const side of [m.home, m.away])
        for (const e of side?.entries ?? []) {
          const y = e.actual?.applied_total ?? null;
          if (y === null || e.player.ref.id <= 0) continue;
          const mean = Math.round((Math.abs(y) + 1) * 100) / 100;
          const r = world.store.repos.projections.put({
            player_id: e.player.ref.id,
            gsis_id: null,
            season: SEASON,
            week: w,
            model_version: "v1-ensemble",
            made_at: RETRO_SEEDED_AT,
            inputs_as_of: RETRO_SEEDED_AT,
            expectation: {},
            samples: [],
            p_active: 1,
            reported_mean: mean,
            trace: { [SERVED_DIST_KEY]: gammaDist(mean, 0.6, "position_cv") },
          });
          if (r.written) n += 1;
        }
  }
  return n;
}

/**
 * Each RETRO_CALLS whole result in a world of its own (fx-10h, its clock, team 2, the datasets seeded,
 * the projections seeded), serialised, by name. `inspect` sees the world after each call (the stored
 * proposal set) before it is cleaned up.
 */
export async function retroCallTexts(
  env: Record<string, string> = {},
  inspect?: (name: string, world: World) => void,
  tuned: TunedOverrides | null = null,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const dir = path.join(ESPN_FIXTURES, "fx-10h");
  const at = toIso(derivedLeagueClock(dir) ?? Date.parse(T0));
  for (const m of RETRO_CALLS) {
    const world = await makeWorld({
      env: { EFF_TOOLSET: m.toolset, EFF_FIXTURE_DIR: dir, ...env },
      teamId: 2,
      clock: at,
      publishEspn: false,
    });
    try {
      await seedDatasets(world.store, {
        storePath: storePath(world.cache),
        datasetDir: datasetDir(world.cache),
        cache: world.cache,
        clock: world.clock,
        season: SEASON,
        fixtureDir: dir,
      });
      world.store.reopenChangedDatasets();
      clearMatchupMemo();
      if ((await seedRetroProjections(world)) < 300) throw new Error("retro seed: too few rows");
      const c = await connect(world, {
        options: { toolset: m.toolset, cpuDeadlineMs: null, ...(tuned === null ? {} : { tuned }) },
      });
      try {
        const r = await c.client.callTool(
          { name: "espn_analyze_retrospective", arguments: m.args },
          { timeout: 300_000 },
        );
        out[m.name] = resultText(m.name, r, AGE_KEYS);
      } finally {
        await c.close();
      }
      inspect?.(m.name, world);
    } finally {
      world.cleanup();
    }
  }
  return out;
}

export const hashAll = (m: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k, sha256(v)]));

/** The whole golden, computed from the code as it stands. */
export async function buildOutputNeutral(): Promise<OutputNeutralGolden> {
  return {
    $comment:
      "Changelog §R21, R21-1: sha256 of the served bytes an output-neutral src/ change must keep — tools/list per tool (core, full), the prompts, resources and resource-template lists and every listed resource's contents (core, full), espn_analyze_matchup whole fixture results (every content block, structuredContent and isError; as_of, fetched_at and request_id masked), E3 pre/live domain outcomes and (roadmap C12) the E1-fed tool results with the nflverse fixtures published — espn_project_players and espn_analyze_lineup (core, full); espn_analyze_matchup, espn_analyze_roster, espn_analyze_schedule and espn_analyze_waivers with value_source ensemble (full); and espn_get_roster (core, full) as a control E1 does not feed — with the datasets' age_s also masked. The C12 digests were computed by these helpers on a git-archive tree of 6280aae (before C12 changed src/). Roadmap C7 Stage B adds roster_calls: every other tool that reads the league's rosters (espn_get_roster all and team, espn_analyze_waivers default and by position, espn_analyze_trade, espn_analyze_injury_cascade, espn_analyze_evidence, espn_analyze_league_activity, espn_analyze_matchup season, espn_analyze_replacement, espn_get_player_outlook, espn_get_live_scoreboard, espn_get_injuries, espn_get_player_usage) under full on fx-10h with the datasets seeded, age_s and E11's clock-derived data.window (by path) masked; computed by these helpers on a git-archive tree of 3c1e296 (before C7 changed src/). Roadmap C17 adds retro_calls: espn_analyze_retrospective on fx-10h week 4 (core and full; and min_n 1 under full) with the datasets seeded and a pre-lock served position_cv projection stored for every box-score player of weeks 1-4 (enough evidence that the position-CV fit proposes position_cv.RB and .WR into the stored set), age_s masked; computed by these helpers on a git-archive tree of 75606ac (before C17 changed src/). Roadmap C17 Stage B adds tuned_calls: the E1-fed calls under full and the roster calls with a tuned document holding weight_espn 0.8 and no position_cv (TUNED_NO_CV), and espn_analyze_retrospective (the retro_calls set) with the same document, computed by these helpers on the same 75606ac tree. Written by tests/golden/freeze-output-neutral.ts from the committed code (the C12, C7 and C17 blocks above were computed on the git-archive trees named; a plain re-freeze recomputes every block from the code it runs on); compared by tests/golden/output-neutral.test.ts. Re-freeze only with a change that is meant to alter the served output (it re-opens Lane 2).",
    tools_list: { core: await toolsList("core"), full: await toolsList("full") },
    server_lists: { core: await serverLists("core"), full: await serverLists("full") },
    matchup_calls: hashAll(await matchupCallTexts()),
    matchup_domain: hashAll(await matchupDomainTexts()),
    projection_calls: {
      core: hashAll(await projectionCallTexts("core")),
      full: hashAll(await projectionCallTexts("full")),
    },
    roster_calls: hashAll(await rosterCallTexts()),
    retro_calls: hashAll(await retroCallTexts()),
    tuned_calls: {
      projection_full: hashAll(await projectionCallTexts("full", {}, AGE_KEYS, TUNED_NO_CV)),
      roster: hashAll(await rosterCallTexts({}, ROSTER_MASK, TUNED_NO_CV)),
      retro: hashAll(await retroCallTexts({}, undefined, TUNED_NO_CV)),
    },
  };
}
