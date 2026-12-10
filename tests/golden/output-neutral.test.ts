// output-neutral.test.ts — changelog §R21, R21-1: an output-neutral `src/` change leaves the served
// surface byte-identical. fixtures/golden/output-neutral.json was frozen from the committed code
// (tests/golden/freeze-output-neutral.ts run on c2f6f50, before roadmap C35 Stage 1 changed src/);
// this compares `tools/list` per tool under `core` and `full`, the prompts, resources and template
// lists and every resource's contents, `espn_analyze_matchup` whole results through the fixture
// server (clock stamps and the request id masked) and E3 pre/live domain outcomes, and adds the C35
// property: with the opt-in `opponent_lineup` on, every one of those outcomes minus the new field and
// its notes is byte-identical to the golden too. Roadmap C12 Stage 2 adds the E1-fed tool results —
// espn_project_players and espn_analyze_lineup under core and full; espn_analyze_matchup,
// espn_analyze_roster, espn_analyze_schedule and espn_analyze_waivers (value_source ensemble) under
// full; espn_get_roster (ESPN's own projection, not E1-fed) as a control — with every fixture
// dataset seeded so v1's trailing shape and v2's first week run. Their digests were computed by
// output-neutral.ts's helpers, with the datasets' `age_s` masked (a running-clock distance a loaded
// machine stretches), on a `git archive 6280aae` tree — the code before C12 changed src/ — and
// equal what the current code serves. The C12 property: with EFF_ESPN_ZERO_Q set to `espn`
// explicitly, and to `estimate`, tools/list, the server lists and every one of those results hash to
// the golden. Under `estimate` this proves only that the flag is inert on the fixtures (no fixture
// player is a questionable week ESPN projects at 0); the override itself is driven end to end by
// tests/mcp/espn-zero-q.test.ts. Roadmap C7 Stage B adds `roster_calls` — every other tool that
// reads the league's rosters (the 14 rostersOf call sites' tools and the live scoreboard), computed by
// the helpers on a `git archive 3c1e296` tree, before C7 changed src/ — and the C7 property: with
// EFF_INTEGRITY unset (the default), `off` and `log`, tools/list, the server lists, the matchup
// calls, every E1-fed call and every roster call hash to the golden. Under `off` rostersOf never enters
// the hook (by construction). Under `log` the hook makes four extra zero-request cache reads per call
// (league, slots, standings, matchups) before the call's later reads and only logs: its identity rests
// on those reads having no side effect on what the call serves, which these hashes check on every
// held call (warm fixture caches; tests/mcp/integrity-log-neutral.test.ts checks a cold cache and a
// rejected stored session). `warn` changes served output by design (a re-read, a partial line) and stays off by
// default: it is not asserted here — a future fixture with a real hard fault would fail this golden
// for the wrong reason — and is driven by tests/mcp/integrity-reread.test.ts, with the fixture guard
// (tests/mcp/integrity-fixtures.test.ts) proving no fixture body carries a hard fault. Roadmap C17
// adds `retro_calls` — espn_analyze_retrospective on fx-10h week 4 under core and full with a pre-lock
// served projection stored for every box-score player of weeks 1–4, computed by the helpers on a
// `git archive 75606ac` tree, before C17 changed src/ — and the C17 property: the position-CV fit now
// runs on that call and its stored set carries the dispersion block and position_cv proposals, while
// the served result (its `parameter_changes_proposed`, `rec` and warnings included) hashes to the
// golden; with no tuned position_cv applied every E1-fed and roster-reading result above stays as
// frozen (the CV overrides are threaded but absent). C17 Stage B's review follow-up adds
// `tuned_calls` — the E1-fed calls under full and the roster calls with a tuned document holding
// weight_espn 0.8 and no position_cv, frozen on the same 75606ac tree — and checks a document holding
// only shrink_k.yards_per_target against the untuned digests (equal on 75606ac too). Roadmap C25
// (Stages 1, 2 and 2b: the season simulator's median game, `games_played` and the season cache)
// adds a property, no digest: with EFF_MEDIAN_GAME unset (the main test, the cache on), `off` and
// `auto`, tools/list, the lists, the matchup calls, every E1-fed call and every roster call hash to
// the golden (fx-10h counts one result per game, so `auto` stays off there; every fx-10h variant is
// tests/mcp/median-game-neutral.test.ts, the cache at two clock times tests/mcp/season-cache.test.ts
// and season-cache-unit.test.ts). Fixture mode only: no network, temp HOME.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateProposalSet } from "../../src/domain/reclog/tune.js";
import type { ParameterProposalSet } from "../../src/domain/reclog/types.js";
import type { TunedOverrides } from "../../src/mcp/services.js";
import {
  AGE_KEYS,
  OUTPUT_NEUTRAL_PATH,
  PROJECTION_CALLS,
  buildOutputNeutral,
  hashAll,
  matchupCallTexts,
  matchupDomainTexts,
  projectionCallTexts,
  RETRO_CALLS,
  ROSTER_CALLS,
  ROSTER_MASK,
  retroCallTexts,
  rosterCallTexts,
  serverLists,
  sha256,
  toolsList,
  type OutputNeutralGolden,
} from "./output-neutral.js";

const golden = JSON.parse(readFileSync(OUTPUT_NEUTRAL_PATH, "utf8")) as OutputNeutralGolden;

describe("the served surface is byte-identical to the frozen golden (R21-1)", () => {
  it("tools/list (core and full), espn_analyze_matchup results and E3 outcomes", async () => {
    const now = await buildOutputNeutral();
    expect(Object.keys(now.tools_list.core)).toEqual(Object.keys(golden.tools_list.core));
    expect(Object.keys(now.tools_list.full)).toEqual(Object.keys(golden.tools_list.full));
    expect(now.tools_list).toEqual(golden.tools_list);
    expect(now.server_lists).toEqual(golden.server_lists);
    expect(now.matchup_calls).toEqual(golden.matchup_calls);
    expect(now.matchup_domain).toEqual(golden.matchup_domain);
    expect(now.projection_calls).toEqual(golden.projection_calls);
    expect(now.roster_calls).toEqual(golden.roster_calls);
    expect(now.retro_calls).toEqual(golden.retro_calls);
    expect(now.tuned_calls).toEqual(golden.tuned_calls);
    // the tuned document really is read (weight_espn moves E1's served numbers): the hold is not vacuous
    expect(golden.tuned_calls.projection_full).not.toEqual(golden.projection_calls.full);
    expect(Object.keys(golden.tuned_calls.projection_full).sort()).toEqual(
      Object.keys(golden.projection_calls.full).sort(),
    );
    expect(Object.keys(golden.tuned_calls.roster).sort()).toEqual(
      Object.keys(golden.roster_calls).sort(),
    );
    expect(Object.keys(golden.retro_calls).sort()).toEqual(RETRO_CALLS.map((m) => m.name).sort());
    // the retro with the tuned document (retro-p3 threads it into the ESPN comparator's positionCv)
    // served the untuned retro bytes on 75606ac too: retro reads no weight_espn and the doc has no
    // position_cv
    expect(golden.tuned_calls.retro).toEqual(golden.retro_calls);
    expect(Object.keys(golden.roster_calls).sort()).toEqual(ROSTER_CALLS.map((m) => m.name).sort());
    // the golden covers what it claims: 18 core tools, 34 full, the matchup tool (a P1 tool) in full
    expect(Object.keys(golden.tools_list.core)).toHaveLength(18);
    expect(Object.keys(golden.tools_list.full)).toHaveLength(34);
    expect(golden.tools_list.full.espn_analyze_matchup).toBeDefined();
    for (const t of ["core", "full"] as const) {
      expect(golden.server_lists[t]["prompts/list"], t).toBeDefined();
      expect(golden.server_lists[t]["resources/list"], t).toBeDefined();
      expect(golden.server_lists[t]["resources/templates/list"], t).toBeDefined();
      expect(
        Object.keys(golden.server_lists[t]).some((k) => k.startsWith("resources/read ")),
        t,
      ).toBe(true);
    }
    expect(Object.keys(golden.matchup_calls)).toHaveLength(4);
    expect(Object.keys(golden.matchup_domain).length).toBeGreaterThanOrEqual(10);
    // C12: every E1-fed call is held — E1 and E2 under both toolsets; E3, the roster analysis, the
    // schedule and the waivers' ensemble under full — with espn_get_roster as a control
    for (const t of ["core", "full"] as const)
      expect(Object.keys(golden.projection_calls[t]).sort(), t).toEqual(
        PROJECTION_CALLS.filter((m) => m.toolsets.includes(t))
          .map((m) => m.name)
          .sort(),
      );
    for (const tool of ["espn_project_players", "espn_analyze_lineup"])
      expect(
        PROJECTION_CALLS.filter((m) => m.tool === tool && m.toolsets.length === 2).length,
      ).toBeGreaterThan(1);
    for (const tool of [
      "espn_analyze_matchup",
      "espn_analyze_roster",
      "espn_analyze_schedule",
      "espn_analyze_waivers",
    ])
      expect(
        PROJECTION_CALLS.some((m) => m.tool === tool && m.toolsets.includes("full")),
        tool,
      ).toBe(true);
  }, 900_000);

  it("C12: EFF_ESPN_ZERO_Q=espn and =estimate leave tools/list, the lists and every E1-fed result as frozen", async () => {
    for (const mode of ["espn", "estimate"] as const) {
      const env = { EFF_ESPN_ZERO_Q: mode };
      for (const t of ["core", "full"] as const) {
        expect(await toolsList(t, env), `${mode} ${t}`).toEqual(golden.tools_list[t]);
        expect(await serverLists(t, env), `${mode} ${t}`).toEqual(golden.server_lists[t]);
        expect(hashAll(await projectionCallTexts(t, env)), `${mode} ${t}`).toEqual(
          golden.projection_calls[t],
        );
      }
    }
  }, 600_000);

  it("C7: EFF_INTEGRITY off and log leave tools/list, the lists and every roster-reading result as frozen", async () => {
    for (const mode of ["off", "log"] as const) {
      const env = { EFF_INTEGRITY: mode };
      for (const t of ["core", "full"] as const) {
        expect(await toolsList(t, env), `${mode} ${t}`).toEqual(golden.tools_list[t]);
        expect(await serverLists(t, env), `${mode} ${t}`).toEqual(golden.server_lists[t]);
      }
      expect(hashAll(await matchupCallTexts(env)), mode).toEqual(golden.matchup_calls);
      expect(hashAll(await projectionCallTexts("full", env)), mode).toEqual(
        golden.projection_calls.full,
      );
      expect(hashAll(await rosterCallTexts(env)), mode).toEqual(golden.roster_calls);
    }
  }, 1_200_000);

  it("C25: EFF_MEDIAN_GAME off and auto leave tools/list, the lists and every season-reading result as frozen", async () => {
    // fx-10h's standings count one result per game, so `auto` leaves the median game off there; the
    // season cache (on by default) runs in every held call. The held calls that read the season
    // simulator: the matchup calls' fixture league, E3/E9/the roster analysis/the schedule among the
    // E1-fed calls, and E3 season, E5 waivers (P(alive)) and E6 trade among the roster calls
    for (const mode of ["off", "auto"] as const) {
      const env = { EFF_MEDIAN_GAME: mode };
      for (const t of ["core", "full"] as const) {
        expect(await toolsList(t, env), `${mode} ${t}`).toEqual(golden.tools_list[t]);
        expect(await serverLists(t, env), `${mode} ${t}`).toEqual(golden.server_lists[t]);
      }
      expect(hashAll(await matchupCallTexts(env)), mode).toEqual(golden.matchup_calls);
      for (const t of ["core", "full"] as const)
        expect(hashAll(await projectionCallTexts(t, env)), `${mode} ${t}`).toEqual(
          golden.projection_calls[t],
        );
      expect(hashAll(await rosterCallTexts(env)), mode).toEqual(golden.roster_calls);
    }
  }, 1_800_000);

  it("C17: the retrospective stores the position-CV evidence and proposals; what it serves is as frozen", async () => {
    const stored: Record<string, ParameterProposalSet | null> = {};
    const texts = await retroCallTexts({}, (name, world) => {
      const raw = world.store.repos.parameterProposals.latest("0", 2026);
      stored[name] = raw === null ? null : validateProposalSet(raw);
    });
    expect(hashAll(texts)).toEqual(golden.retro_calls);
    for (const m of RETRO_CALLS) {
      const set = stored[m.name];
      // the fit ran: the block and its own hash are stored, and position_cv was proposed (no other
      // parameter had evidence, so the set carries only position_cv proposals)
      expect(set?.dispersion, m.name).toBeDefined();
      expect(set?.dispersion_sha256, m.name).toMatch(/^[0-9a-f]{64}$/);
      expect(set?.proposals.length, m.name).toBeGreaterThan(0);
      expect(
        set?.proposals.every((p) => p.fit === "position_cv"),
        m.name,
      ).toBe(true);
      // ... and none of it reached the served result
      const body = JSON.parse(texts[m.name] ?? "{}") as { structuredContent: unknown };
      // (`position_cv` alone is a served Dist basis; the parameter names carry a dot)
      expect(JSON.stringify(body), m.name).not.toMatch(/position_cv\.|dispersion/);
      const data = (body.structuredContent as { data: { parameter_changes_proposed: unknown } })
        .data;
      expect(data.parameter_changes_proposed, m.name).toEqual([]);
    }
  }, 600_000);

  it("C17: a tuned document with no position_cv that v1/v2 do not read serves the untuned golden", async () => {
    // on the 75606ac tree this document served the untuned digests exactly (checked when tuned_calls
    // was frozen); with the CV overrides threaded it still does — E1-fed calls and roster calls
    const doc: TunedOverrides = {
      values: { "shrink_k.yards_per_target": 50 },
      updated_at: "2026-10-01T00:00:00.000Z",
    };
    expect(hashAll(await projectionCallTexts("full", {}, AGE_KEYS, doc))).toEqual(
      golden.projection_calls.full,
    );
    expect(hashAll(await rosterCallTexts({}, ROSTER_MASK, doc))).toEqual(golden.roster_calls);
  }, 900_000);

  it("C35 opt-in on: every scenario minus opponent_lineup and its notes hashes to the golden", async () => {
    for (const schedule_known of [false, true]) {
      const on = await matchupDomainTexts({ opponent_lineup: true, schedule_known });
      for (const [name, text] of Object.entries(on)) {
        const o = JSON.parse(text) as {
          data: Record<string, unknown>;
          opponent_lineup_notes?: unknown;
        };
        expect(o.data.opponent_lineup, name).toBeDefined();
        expect(o.opponent_lineup_notes, name).toBeDefined();
        const { opponent_lineup: _ol, ...data } = o.data;
        const { opponent_lineup_notes: _n, ...rest } = o;
        expect(sha256(JSON.stringify({ ...rest, data })), name).toBe(golden.matchup_domain[name]);
      }
    }
  }, 120_000);
});
