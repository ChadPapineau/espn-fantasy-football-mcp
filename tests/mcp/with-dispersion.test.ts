// with-dispersion.test.ts — roadmap C17 Stage A hardening (review minor): withDispersion checks the
// merged set as the store's put does (validateProposalSet and the 256 KiB JSON cap) and falls back to
// the retrospective's own set when the store would refuse it, so a merge can never reach put and turn
// into the served "could not be stored" warning. Synthetic data only.
import { describe, expect, it } from "vitest";
import {
  TUNABLE_PARAMETERS,
  proposalHash,
  validateProposalSet,
} from "../../src/domain/reclog/tune.js";
import type { ParameterProposalSet } from "../../src/domain/reclog/types.js";
import type { ToolContext } from "../../src/mcp/define.js";
import { gammaDist } from "../../src/domain/analytics/math.js";
import type { PlayerForecast } from "../../src/domain/reclog/retrospective.js";
import type { ScoringSettings } from "../../src/domain/scoring/types.js";
import {
  MERGED_SET_JSON_MAX,
  currentCvOf,
  tqbFitsAsQb,
  withDispersion,
} from "../../src/mcp/tools/reclog.js";
import { PROPOSAL_JSON_MAX } from "../../src/store/repos/phase3.js";
import { instantPacer, referenceSettings } from "../domain/analytics/helpers.js";

const ctx = { options: { tuned: null }, pacer: instantPacer } as unknown as ToolContext;

function baseSet(over: Partial<ParameterProposalSet> = {}): ParameterProposalSet {
  const base = {
    schema: 1 as const,
    created_at: "2026-10-27T12:00:00.000Z",
    season: 2026,
    week: 8,
    window: { first_week: 1, last_week: 8 },
    proposals: [] as ParameterProposalSet["proposals"],
    evaluated: [] as ParameterProposalSet["evaluated"],
    ...over,
  };
  return { ...base, hash: proposalHash(base.season, base.week, base.proposals) };
}

describe("withDispersion stores only a set the store accepts", () => {
  it("the cap is the store's", () => {
    expect(MERGED_SET_JSON_MAX).toBe(PROPOSAL_JSON_MAX);
  });

  it("a valid merge is returned merged (the dispersion block attached, still valid)", async () => {
    const set = baseSet();
    const out = await withDispersion(ctx, set, [], null);
    expect(out).not.toBe(set);
    expect(out.dispersion).toBeDefined();
    expect(validateProposalSet(JSON.parse(JSON.stringify(out)))).not.toBeNull();
  });

  it("a merge the store would refuse falls back to the original set (same object)", async () => {
    // a set already at the registry's length of evaluations is valid alone; the merge appends the
    // position_cv evaluations and validateProposalSet would refuse it at put
    const p = TUNABLE_PARAMETERS[0];
    if (p === undefined) throw new Error("empty registry");
    const full = baseSet({
      evaluated: TUNABLE_PARAMETERS.map(() => ({
        parameter: p.name,
        fit: p.fit,
        evidence_n: 0,
        outcome: "not_held" as const,
        current: null,
        fitted: null,
      })),
    });
    expect(validateProposalSet(JSON.parse(JSON.stringify(full)))).not.toBeNull();
    expect(await withDispersion(ctx, full, [], null)).toBe(full);
  });
});

/** The reference settings with a different pass-TD value for the TQB unit (position id 15). */
function tqbDiffers(): ScoringSettings {
  const s = referenceSettings(4);
  return {
    ...s,
    rules: s.rules.map((r) =>
      r.canonical === "pass_td" ? { ...r, overrides: { ...r.overrides, "15": 8 } } : r,
    ),
  };
}

const forecast = (position: string, week: number): PlayerForecast => ({
  week,
  player_id: null,
  position,
  ours: gammaDist(14, 0.45, "position_cv"),
  ours_samples: null,
  espn: null,
  outcome: 12,
  p_active: 1,
  active: true,
  model_version: "v1-ensemble",
});

describe("TQB rows join the QB fit only when they share QB's CV in effect (review minor)", () => {
  it("tqbFitsAsQb: no settings, the shipped formula alike, or position_cv.QB applied → true", () => {
    expect(tqbFitsAsQb(null, null)).toBe(true);
    expect(tqbFitsAsQb(referenceSettings(4), null)).toBe(true);
    expect(tqbFitsAsQb(referenceSettings(6), { weight_espn: 0.8 })).toBe(true);
    expect(tqbFitsAsQb(tqbDiffers(), null)).toBe(false);
    expect(tqbFitsAsQb(tqbDiffers(), { weight_espn: 0.8 })).toBe(false);
    expect(tqbFitsAsQb(tqbDiffers(), { "position_cv.QB": 0.5 })).toBe(true);
  });

  it("the stored block counts TQB rows under `position` when TQB's CV differs, and fits them otherwise", async () => {
    const rows = [1, 2, 3, 4].flatMap((w) => [forecast("TQB", w), forecast("QB", w)]);
    const same = await withDispersion(ctx, baseSet(), rows, referenceSettings(4));
    const diff = await withDispersion(ctx, baseSet(), rows, tqbDiffers());
    expect(same.dispersion?.excluded.position).toBe(0);
    expect(same.dispersion?.pooled.all.n).toBe(8);
    expect(diff.dispersion?.excluded.position).toBe(4);
    expect(diff.dispersion?.pooled.all.n).toBe(4);
    // the QB "current" is the value at QB's own id either way
    expect(currentCvOf(tqbDiffers(), null).QB).toBe(currentCvOf(referenceSettings(4), null).QB);
  });
});
