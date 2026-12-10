// output-neutral-c25.test.ts — part of tests/golden/output-neutral.test.ts (changelog §R21, R21-1), split out so the
// coverage shards (ci.yml test-shard) can run the byte-identity checks in parallel: the C25 median-game modes.
// The golden, what each section holds and where its digests were computed: output-neutral.test.ts's
// header and fixtures/golden/README.md. Fixture mode only: no network, temp HOME.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  OUTPUT_NEUTRAL_PATH,
  hashAll,
  matchupCallTexts,
  projectionCallTexts,
  rosterCallTexts,
  serverLists,
  toolsList,
  type OutputNeutralGolden,
} from "./output-neutral.js";

const golden = JSON.parse(readFileSync(OUTPUT_NEUTRAL_PATH, "utf8")) as OutputNeutralGolden;

describe("the served surface is byte-identical to the frozen golden (R21-1)", () => {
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
});
