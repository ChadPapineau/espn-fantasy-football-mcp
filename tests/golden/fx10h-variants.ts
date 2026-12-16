// fx10h-variants.ts — the frozen digests of the season-reading tools on every fx-10h fixture (roadmap
// C25 Stages 1, 2 and 2b; changelog §R21, R21-1): fx-10h and each variant directory its manifest
// lists, each in a fresh fixture world, the season-reading calls served twice with the clock moved
// 3 minutes between the two passes (with the season cache on, the second pass is served from it).
// Every result is masked as the output-neutral golden masks it (as_of, fetched_at, request_id and
// age_s) and stored as sha256 per call, per pass, in fixtures/golden/fx-10h-variants.json.
// The digests were computed by these helpers on a git-archive tree of 3a94781 (before C25 changed
// src/), so a test holding the current tree against them holds it against the base, not against
// itself. This file reads only what that tree had (no C25 import), so it runs on both.
// Written by tests/golden/freeze-fx10h-variants.ts; compared by tests/mcp/median-game-neutral.test.ts.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { toIso } from "../../src/domain/clock.js";
import type { McpServerOptions, McpServices } from "../../src/mcp/services.js";
import { derivedLeagueClock } from "../../src/providers/espn/fixture-league.js";
import { ESPN_FIXTURES, ROOT, T0, call, connect, makeWorld } from "../mcp/helpers/world.js";
import { AGE_KEYS, maskVolatile, sha256 } from "./output-neutral.js";

/** The committed digests. */
export const FX10H_VARIANTS_PATH = path.join(ROOT, "fixtures", "golden", "fx-10h-variants.json");

/** fx-10h's directory. */
export const FX10H = path.join(ESPN_FIXTURES, "fx-10h");

/** The minutes the clock moves between the two passes. */
export const PASS_GAP_MS = 3 * 60 * 1000;

type J = Record<string, unknown>;

/** The season-reading calls (a season simulation behind each: runSeason, seasonContext or both). */
export const SEASON_CALLS: readonly (readonly [string, J])[] = [
  ["espn_analyze_matchup", { mode: "season", n_sims: 2000, seed: 2026 }],
  ["espn_analyze_lineup", { seed: 5 }],
  ["espn_analyze_schedule", { seed: 11 }],
  ["espn_analyze_roster", { seed: 10 }],
  ["espn_analyze_waivers", {}],
  // no seed: the tool's own seed (a hash of its key)
  ["espn_analyze_matchup", { mode: "season", n_sims: 1000 }],
];

/** fx-10h and every variant directory its manifest lists (relative to fixtures/espn). */
export function fx10hDirs(): string[] {
  const m = JSON.parse(readFileSync(path.join(FX10H, "manifest.json"), "utf8")) as {
    variants: string[];
  };
  const dirs = m.variants
    .map((v) => path.join(FX10H, v))
    .filter((d) => statSync(d, { throwIfNoEntry: false })?.isDirectory() === true);
  if (dirs.length !== m.variants.length) throw new Error("an fx-10h variant directory is missing");
  return [FX10H, ...dirs];
}

/** One served result: its masked text and whether it was an error. */
export interface VariantServed {
  readonly text: string;
  readonly body: J;
  readonly isError: boolean;
}

/**
 * `calls` served in a fresh world on `dir` under `env`, `passes` times, the clock moved PASS_GAP_MS
 * between passes; masked. `wrap` replaces the services (fault injection); `options` are extra
 * server options (the current tree's switches; the base tree ignores none it lacks).
 */
export async function servedPasses(
  dir: string,
  env: Readonly<Record<string, string>> = {},
  o: {
    readonly passes?: number;
    readonly calls?: readonly (readonly [string, J])[];
    readonly wrap?: (s: McpServices) => McpServices;
    readonly options?: Partial<McpServerOptions>;
  } = {},
): Promise<VariantServed[][]> {
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
    my_team_id?: number;
  };
  const world = await makeWorld({
    env: { EFF_FIXTURE_DIR: dir, EFF_TOOLSET: "full", ...env },
    teamId: manifest.my_team_id ?? 2,
    clock: toIso(derivedLeagueClock(dir) ?? Date.parse(T0)),
  });
  try {
    const c = await connect(world, {
      options: { toolset: "full", cpuDeadlineMs: null, ...o.options },
      services: (o.wrap ?? ((s) => s))(world.services),
    });
    try {
      const out: VariantServed[][] = [];
      for (let p = 0; p < (o.passes ?? 1); p++) {
        if (p > 0) world.clock.advance(PASS_GAP_MS);
        const pass: VariantServed[] = [];
        for (const [name, args] of o.calls ?? SEASON_CALLS) {
          const r = await call(c.client, name, args);
          pass.push({
            text: maskVolatile(JSON.stringify(r.body), AGE_KEYS),
            body: r.body,
            isError: r.isError,
          });
        }
        out.push(pass);
      }
      return out;
    } finally {
      await c.close();
    }
  } finally {
    world.cleanup();
  }
}

/** The frozen document: per fixture directory (relative to fixtures/espn), per pass, sha256 per call. */
export interface Fx10hVariantsGolden {
  readonly $comment: string;
  readonly calls: readonly string[];
  readonly digests: Readonly<Record<string, readonly (readonly string[])[]>>;
}

/** Every fx-10h fixture's two passes, four worlds at a time. */
export async function buildFx10hVariants(): Promise<Fx10hVariantsGolden> {
  const dirs = fx10hDirs();
  const digests: Record<string, string[][]> = {};
  for (let i = 0; i < dirs.length; i += 4) {
    const batch = dirs.slice(i, i + 4);
    const runs = await Promise.all(batch.map((d) => servedPasses(d, {}, { passes: 2 })));
    batch.forEach((d, k) => {
      digests[path.relative(ESPN_FIXTURES, d)] = (runs[k] ?? []).map((pass) =>
        pass.map((r) => sha256(r.text)),
      );
    });
  }
  return {
    $comment:
      "Changelog §R21, R21-1 (roadmap C25): sha256 of the season-reading tools' served results on fx-10h and every variant it lists — espn_analyze_matchup season (seeded, and unseeded), espn_analyze_lineup, espn_analyze_schedule, espn_analyze_roster and espn_analyze_waivers under full — twice per fixture world, the clock moved 3 minutes between the passes; as_of, fetched_at, request_id and age_s masked. Computed by tests/golden/fx10h-variants.ts on a git-archive tree of 3a94781 (before C25 changed src/). Written by tests/golden/freeze-fx10h-variants.ts; compared by tests/mcp/median-game-neutral.test.ts. Re-freeze only with a change that is meant to alter the served output (it re-opens Lane 2).",
    calls: SEASON_CALLS.map(([name, args]) => `${name} ${JSON.stringify(args)}`),
    digests,
  };
}
