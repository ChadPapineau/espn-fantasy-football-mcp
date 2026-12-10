// tune-dispersion.test.ts — roadmap C17 Stages A and B in `eff tune` (src/cli/tune.ts; plan 10 §3.3
// C9: proposed by the retrospective, applied only by a human-run `eff tune --apply`): the dry run
// prints the dispersion section (per position, coverage with Wilson and week-clustered intervals) and
// writes nothing; `--json` adds `dispersion` (null for a set without the block); the block survives
// the real store's write and read (migration 002, re-validated); a `position_cv.<POS>` proposal is
// applied through the same confirmation and planApply checks, and the written document is one the
// parser and every CV consumer read. Every test runs in a temp sandbox; no network, no keychain.
import { readFileSync, statSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadLenientRuntime } from "../../src/cli/runtime.js";
import { openStore } from "../../src/cli/store-access.js";
import {
  proposalRepositoryOf,
  storeProposals,
  tune,
  tunedParametersPath,
  type ProposalLookup,
  type TuneDeps,
  type TuneOptions,
} from "../../src/cli/tune.js";
import { gammaDist, gammaDraw } from "../../src/domain/analytics/math.js";
import { positionCv } from "../../src/domain/analytics/projection.js";
import { fixedClock, seededRng } from "../../src/domain/clock.js";
import { dispersionEvidence, toDispersionRows } from "../../src/domain/reclog/dispersion.js";
import type { PlayerForecast } from "../../src/domain/reclog/retrospective.js";
import {
  mergeDispersion,
  parseTunedParameters,
  proposalHash,
} from "../../src/domain/reclog/tune.js";
import type { ParameterProposalSet } from "../../src/domain/reclog/types.js";
import { instantPacer, referenceSettings } from "../domain/analytics/helpers.js";
import { NOW, makeIo, sandbox, type Sandbox, type TestIo } from "./helpers.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox({ create: true });
});
afterEach(() => {
  sb.cleanup();
});

function emptySet(): ParameterProposalSet {
  const base = {
    schema: 1 as const,
    created_at: NOW,
    season: 2026,
    week: 8,
    window: { first_week: 1, last_week: 8 },
    proposals: [] as ParameterProposalSet["proposals"],
    evaluated: [] as ParameterProposalSet["evaluated"],
  };
  return { ...base, hash: proposalHash(base.season, base.week, base.proposals) };
}

/** 1200 RB rows whose truth (0.95) is far wider than the value in effect (0.585), 300 WR at 0.6. */
function forecasts(): PlayerForecast[] {
  const rng = seededRng(17);
  const rows = (position: string, n: number, cv: number): PlayerForecast[] =>
    Array.from({ length: n }, (_, i) => {
      const a = 1 / (cv * cv);
      const mA = 3 + rng.next() * 20;
      return {
        week: 1 + (i % 8),
        player_id: null,
        position,
        ours: gammaDist(mA, 0.6, "position_cv"),
        ours_samples: null,
        espn: null,
        outcome: (gammaDraw(rng, a) * mA) / a,
        p_active: 1,
        active: true,
        model_version: "v1-ensemble",
      };
    });
  return [...rows("RB", 1200, 0.95), ...rows("WR", 300, 0.6)];
}

async function setWithEvidence(base = emptySet()): Promise<ParameterProposalSet> {
  const block = await dispersionEvidence(
    toDispersionRows(forecasts()),
    { QB: 0.391, RB: 0.585, WR: 0.625, TE: 0.665, K: 0.55 },
    { pacer: instantPacer },
  );
  return mergeDispersion(base, block);
}

const found = (set: ParameterProposalSet) => (): ProposalLookup => ({ kind: "found", set });

async function run(io: TestIo, opts: Partial<TuneOptions>, deps: TuneDeps): Promise<number> {
  const { config, log } = await loadLenientRuntime(io);
  return tune(io, config, log, { apply: false, revert: false, json: false, ...opts }, deps);
}

const exists = (p: string): boolean => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

describe("the dry run's dispersion section (Stage A)", () => {
  it("prints per position and pooled coverage, the step, and writes nothing", async () => {
    const set = await setWithEvidence();
    const io = makeIo(sb);
    expect(await run(io, {}, { proposals: found(set) })).toBe(0);
    const t = io.out.text;
    expect(t).toMatch(/^dispersion \(position CV fit and band coverage/m);
    expect(t).toMatch(/ {2}RB: n 1200 \(active 1200\), cv in effect 0\.585, CRPS argmin 0\.9\d\d/);
    expect(t).toMatch(/RB: .*; proposed 0\.585 -> 0\.635/);
    expect(t).toMatch(/ {2}WR: n 300 .*; not proposed \(/);
    expect(t).toMatch(/ {2}QB: n 0 \(active 0\).*not proposed \(n too small\)/);
    expect(t).toMatch(
      /p10-p90 all: \d\.\d\d of 1200 \(nominal 0\.80; Wilson 0\.\d\d-0\.\d\d, week-clustered 0\.\d\d-0\.\d\d\)/,
    );
    expect(t).toMatch(/1-sd all: .*normal reference 0\.683/);
    expect(t).toMatch(/ {2}pooled:/);
    expect(t).toMatch(/excluded: none/);
    expect(t).toContain("would change:");
    expect(t).toContain("  position_cv.RB: 0.585 (model default) -> 0.635  [evidence n=1200]");
    expect(exists(tunedParametersPath(sb.configDir))).toBe(false);
  });

  it("--json adds `dispersion` (numbers, position keys and fixed words); null without a block", async () => {
    const set = await setWithEvidence();
    const io = makeIo(sb);
    expect(await run(io, { json: true }, { proposals: found(set) })).toBe(0);
    const doc = JSON.parse(io.out.text) as {
      dispersion: {
        positions: { position: string; n: number; proposed: number | null }[];
        pooled: unknown;
        excluded: Record<string, number>;
        normal_1sd_reference: number;
      };
    };
    expect(doc.dispersion.positions.map((p) => p.position)).toEqual(["QB", "RB", "WR", "TE", "K"]);
    expect(doc.dispersion.positions.find((p) => p.position === "RB")).toMatchObject({
      n: 1200,
      proposed: 0.635,
    });
    const plain = makeIo(sb);
    expect(await run(plain, { json: true }, { proposals: found(emptySet()) })).toBe(0);
    expect((JSON.parse(plain.out.text) as { dispersion: unknown }).dispersion).toBeNull();
    const text = makeIo(sb);
    expect(await run(text, {}, { proposals: found(emptySet()) })).toBe(0);
    expect(text.out.text).not.toMatch(/dispersion/);
  });

  it("a set with another proposal shows the CV step as held back", async () => {
    const other = emptySet();
    const withBeta = {
      ...other,
      proposals: [
        {
          parameter: "matchup_beta.RB",
          current: 0.2,
          proposed: 0.3,
          evidence_n: 300,
          fit: "matchup_beta" as const,
          loss_current: 9,
          loss_proposed: 8,
        },
      ],
    };
    const set = await setWithEvidence({
      ...withBeta,
      hash: proposalHash(2026, 8, withBeta.proposals),
    });
    const io = makeIo(sb);
    expect(await run(io, {}, { proposals: found(set) })).toBe(0);
    expect(io.out.text).toMatch(/RB: .*held back \(the set proposes another parameter\)/);
    expect(io.out.text).not.toContain("position_cv.RB: 0.585");
  });

  it("the block survives the real store's write and read (re-validated)", async () => {
    const set = await setWithEvidence();
    const io = makeIo(sb, { env: { ESPN_LEAGUE_ID: "0" } });
    const { config: c, log } = await loadLenientRuntime(io);
    const st = openStore(c, fixedClock(NOW), log, { migrate: true });
    proposalRepositoryOf(st.repos)?.put("0", set);
    st.close();
    const got = storeProposals(io, log)(c);
    expect(got.kind).toBe("found");
    if (got.kind === "found") {
      expect(got.set).toEqual(set);
      expect(got.set.dispersion_sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("--apply on a position_cv proposal (Stage B)", () => {
  it("asks, writes the 0600 document, and every CV consumer reads the value", async () => {
    const set = await setWithEvidence();
    const io = makeIo(sb, { stdin: new PassThrough() });
    Object.assign(io.stdin, { isTTY: true });
    Object.assign(io.stdout, { isTTY: true });
    let question = "";
    const code = await run(
      io,
      { apply: true },
      {
        proposals: found(set),
        confirm: (q) => {
          question = q;
          return Promise.resolve("apply");
        },
      },
    );
    expect(code).toBe(0);
    expect(question).toBe("Type apply to write 1 change: ");
    const file = tunedParametersPath(sb.configDir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const doc = parseTunedParameters(readFileSync(file, "utf8"));
    expect(doc.values).toEqual({ "position_cv.RB": 0.635 });
    expect(doc.history[0]?.proposal_hash).toBe(set.hash);
    expect(positionCv("RB", 2, referenceSettings(), doc.values)).toBe(0.635);
    expect(positionCv("WR", 3, referenceSettings(), doc.values)).toBe(0.625);
  });
});
