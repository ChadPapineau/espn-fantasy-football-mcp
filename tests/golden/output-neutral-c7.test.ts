// output-neutral-c7.test.ts — part of tests/golden/output-neutral.test.ts (changelog §R21, R21-1), split out so the
// coverage shards (ci.yml test-shard) can run the byte-identity checks in parallel: the C7 integrity modes.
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
});
