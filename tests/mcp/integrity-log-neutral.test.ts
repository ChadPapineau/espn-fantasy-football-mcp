// integrity-log-neutral.test.ts — roadmap C7 Stage B (docs/evals/c7-integrity.md §2 `basisOf`, §4;
// changelog §R21, R21-1): under EFF_INTEGRITY=log the hook makes four zero-budget cache reads per
// call (league, slots, standings, matchups). The fixture goldens
// (tests/golden/output-neutral.test.ts) prove `log` byte-identical on warm fixture caches; this
// proves the same where those reads can touch more of the request path — a cold cache (every basis
// read misses) and a stored session ESPN rejected (the cookie gate's verdict runs on each read) —
// through the composition root (buildServices, not fixture mode), on the recorded public league-a:
// the same tools in the same order under `off` and `log` serve the same bodies, send the same
// requests (views, cookie or not) and leave the same credential-state row. The session file is a
// run-time fake in the world's temp config dir; the fetch is the recorded fixtures; no network.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sessionFileBody } from "../../src/auth/file.js";
import { fingerprintOf } from "../../src/auth/format.js";
import { CREDENTIAL_FORMAT_VERSION } from "../../src/auth/types.js";
import { clearIntegrityMemo } from "../../src/mcp/integrity.js";
import { buildServices } from "../../src/services/index.js";
import { fakeCookies } from "../auth/helpers.js";
import { AGE_KEYS, maskVolatile } from "../golden/output-neutral.js";
import { ROOT, call, connect, fixtureFetchPlus, makeWorld } from "./helpers/world.js";

const STORED_AT = "2026-10-01T11:00:00.000Z";
const REJECTED_AT = "2026-10-05T09:00:00.000Z";

/** Roster readers first, so the hook's basis reads run on a cold cache. */
const CALLS: readonly [string, Record<string, unknown>][] = [
  ["espn_get_roster", { week: 3 }],
  ["espn_get_roster", { all: true }],
  ["espn_analyze_waivers", { positions: ["K"] }],
  ["espn_get_live_scoreboard", {}],
  ["espn_get_league", {}],
  ["espn_get_standings", {}],
  ["espn_get_roster", { week: 3 }],
];

interface Run {
  readonly bodies: string[];
  readonly sent: { views: string; cookie: boolean }[];
  readonly credential: unknown;
  readonly logged: number;
}

async function run(mode: "off" | "log", session: "none" | "rejected"): Promise<Run> {
  clearIntegrityMemo();
  const world = await makeWorld();
  const sent: { views: string; cookie: boolean }[] = [];
  if (session === "rejected") {
    const cookies = fakeCookies("c7-log-neutral");
    writeFileSync(
      world.config.credentialFile,
      sessionFileBody(cookies, {
        storedAt: STORED_AT,
        format_version: CREDENTIAL_FORMAT_VERSION,
        fingerprint: fingerprintOf(cookies.espn_s2),
      }),
      { mode: 0o600 },
    );
    world.store.repos.credentialState.put({
      league_id: "0",
      state: "rejected",
      store: "file",
      stored_at: STORED_AT,
      last_accepted_at: null,
      last_rejected_at: REJECTED_AT,
      rejected_since: REJECTED_AT,
      next_probe_at: null,
      rejected_view: "mRoster",
      board_probe_discriminates: null,
      updated_at: REJECTED_AT,
      updated_by: "server",
    });
  }
  const inner = fixtureFetchPlus("league-a", []);
  const wiring = buildServices({
    config: world.config,
    store: world.store,
    clock: world.clock,
    logger: world.logger,
    packageRoot: ROOT,
    home: path.join(world.root, "home"),
    fetch: (url, init) => {
      sent.push({
        views: new URL(url).searchParams.getAll("view").join("&"),
        cookie: (init.headers as Record<string, string> | undefined)?.cookie !== undefined,
      });
      return inner(url, init);
    },
    loadKeyring: () => Promise.reject(new Error("no keychain in tests")),
  });
  const c = await connect({
    services: { ...wiring.services, newSeed: () => 7 },
    options: { ...wiring.options, integrity: mode },
  });
  try {
    const bodies: string[] = [];
    for (const [tool, args] of CALLS) {
      const r = await call(c.client, tool, args);
      // age_s (seconds since a source loaded) is the running clock, which a loaded machine moves
      // between the off and log runs (seen 0 vs 1 under a coverage shard): masked as the goldens do
      bodies.push(`${tool} ${String(r.isError)} ${maskVolatile(JSON.stringify(r.body), AGE_KEYS)}`);
    }
    const row = world.store.repos.credentialState.get();
    return {
      bodies,
      sent,
      credential: row === null ? null : { ...row, updated_at: "<masked>" },
      logged: world.logLines.filter((l) => l.includes("espn.integrity.")).length,
    };
  } finally {
    await c.close();
    wiring.close();
    world.cleanup();
  }
}

describe("EFF_INTEGRITY=log leaves cold-cache and rejected-session calls byte-identical", () => {
  for (const session of ["none", "rejected"] as const)
    it(`${session === "none" ? "no session, cold cache" : "a rejected stored session"}: off and log serve, send and store the same`, async () => {
      const off = await run("off", session);
      const log = await run("log", session);
      expect(off.logged).toBe(0);
      // the hook ran (at least the roster reads were checked and logged)
      expect(log.logged).toBeGreaterThan(0);
      expect(log.bodies).toEqual(off.bodies);
      expect(log.sent).toEqual(off.sent);
      expect(log.credential).toEqual(off.credential);
      if (session === "rejected") expect(off.sent.some((s) => s.cookie)).toBe(false);
    }, 240_000);
});
