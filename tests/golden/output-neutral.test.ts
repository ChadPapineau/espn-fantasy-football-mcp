// output-neutral.test.ts — changelog §R21, R21-1: an output-neutral `src/` change leaves the served
// surface byte-identical. fixtures/golden/output-neutral.json was frozen from the committed code
// (tests/golden/freeze-output-neutral.ts run on c2f6f50, before roadmap C35 Stage 1 changed src/);
// this compares `tools/list` per tool under `core` and `full`, the prompts, resources and template
// lists and every resource's contents, `espn_analyze_matchup` whole results through the fixture
// server (clock stamps and the request id masked) and E3 pre/live domain outcomes, and adds the C35
// property: with the opt-in `opponent_lineup` on, every one of those outcomes minus the new field and
// its notes is byte-identical to the golden too. Fixture mode only: no network, temp HOME.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  OUTPUT_NEUTRAL_PATH,
  buildOutputNeutral,
  matchupDomainTexts,
  sha256,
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
  }, 300_000);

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
