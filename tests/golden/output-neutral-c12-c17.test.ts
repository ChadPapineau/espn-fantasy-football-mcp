// output-neutral-c12-c17.test.ts — part of tests/golden/output-neutral.test.ts (changelog §R21, R21-1), split out so the
// coverage shards (ci.yml test-shard) can run the byte-identity checks in parallel: the C12 flag and the two C17 properties.
// The golden, what each section holds and where its digests were computed: output-neutral.test.ts's
// header and fixtures/golden/README.md. Fixture mode only: no network, temp HOME.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateProposalSet } from "../../src/domain/reclog/tune.js";
import type { ParameterProposalSet } from "../../src/domain/reclog/types.js";
import type { TunedOverrides } from "../../src/mcp/services.js";
import {
  AGE_KEYS,
  OUTPUT_NEUTRAL_PATH,
  hashAll,
  projectionCallTexts,
  RETRO_CALLS,
  ROSTER_MASK,
  retroCallTexts,
  rosterCallTexts,
  serverLists,
  toolsList,
  type OutputNeutralGolden,
} from "./output-neutral.js";

const golden = JSON.parse(readFileSync(OUTPUT_NEUTRAL_PATH, "utf8")) as OutputNeutralGolden;

describe("the served surface is byte-identical to the frozen golden (R21-1)", () => {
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
});
