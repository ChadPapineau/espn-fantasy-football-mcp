// integrity.test.ts — roadmap C7 Stage A (docs/evals/c7-integrity.md §2 "CLI (stage A)", §4 "CLI
// tests"): the nightly `snapshot roster` logs the stored set's integrity as codes and counts and
// sends no request for it; `eff integrity` reads the store only (a fetch that throws proves zero
// requests), prints codes, counts and ESPN player ids — never a team or member name — exits 1 on an
// actionable hard finding and 0 when only the held H3 fires, has a stable `--json`, and refuses a
// bad `--week`; `eff doctor` row 26 reports the same set. The recorded league-a stand-in (league id
// 0), keyless.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkSnapshotIntegrity } from "../../src/cli/doctor.js";
import {
  checkSnapshotSet,
  compareOfficial,
  newestSnapshotSet,
  type OfficialSources,
  parseIntegrityWeek,
  previousSnapshotTeams,
  renderIntegrity,
} from "../../src/cli/integrity.js";
import { main } from "../../src/cli/main.js";
import { loadRuntime } from "../../src/cli/runtime.js";
import { snapshotRoster } from "../../src/cli/snapshot.js";
import { openStore } from "../../src/cli/store-access.js";
import { composeBodies } from "../../src/providers/espn/index.js";
import { entry, player } from "../domain/league/integrity-helpers.js";
import {
  ROOT,
  fakeExec,
  fakeFetch,
  fakePackage,
  makeIo,
  movingClock,
  noNetwork,
  sandbox,
  type Sandbox,
} from "./helpers.js";

let sb: Sandbox;
afterEach(() => {
  // a pure test sets no sandbox (run alone, none exists yet)
  (sb as Sandbox | undefined)?.cleanup();
});

const REC = path.join(ROOT, "fixtures", "espn", "recorded");
const rec = (rel: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(REC, rel), "utf8")) as Record<string, unknown>;
const jsonRes = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const merge = (...bodies: Record<string, unknown>[]): unknown =>
  bodies.reduce<unknown>((acc, b) => (acc === null ? b : composeBodies(acc, b)), null);

/** The league-a stand-in (as tests/cli/jobs-fixture.test.ts): every view the jobs ask, keyless. */
function leagueA() {
  return fakeFetch((url) => {
    const u = new URL(url);
    const views = u.searchParams.getAll("view");
    if (views.includes("proTeamSchedules_wl"))
      return jsonRes(rec("season/proTeamSchedules_wl.json"));
    if (!u.pathname.includes("/leagues/0")) return new Response(null, { status: 404 });
    const parts: Record<string, unknown>[] = [];
    for (const v of views) {
      if (v === "mSettings") parts.push(rec("league-a/mSettings.json"));
      else if (v === "mNav") parts.push(rec("league-a/mNav.json"));
      else if (v === "mTeam" || v === "mStandings") parts.push(rec("league-a/mTeam.json"));
      else if (v === "mRoster") {
        const a = rec("league-a/mRoster.sp3.p1.json");
        const b = rec("league-a/mRoster.sp3.p2.json");
        parts.push({ ...a, teams: [...(a.teams as unknown[]), ...(b.teams as unknown[])] });
      } else if (v === "mBoxscore") parts.push(rec("league-a/mBoxscore.sp3.json"));
      else if (v === "mMatchup") parts.push(rec("league-a/mMatchup.json"));
      else return jsonRes({ messages: ["no fixture"] }, 404);
    }
    return jsonRes(merge(...parts));
  });
}

const TEAM_NAMES = (rec("league-a/mTeam.json").teams as { name: string; abbrev: string }[]).flatMap(
  (t) => [t.name, t.abbrev],
);

async function runtime(at: string, fetch = leagueA().fetch) {
  const io = makeIo(sb, {
    fetch,
    clock: movingClock(at),
    platform: "darwin",
    exec: fakeExec().exec,
    packageRoot: fakePackage(sb),
    env: {
      ESPN_LEAGUE_ID: "0",
      EFF_CREDENTIAL_STORE: "file",
      ESPN_SEASON: "2026",
      ESPN_TEAM_ID: "1",
      EFF_LOG_LEVEL: "info",
    },
  });
  const { config, log } = await loadRuntime(io);
  return { io, config, log };
}

/** One nightly snapshot of the stand-in league into the sandbox's store. */
async function nightly(): Promise<{ urls: string[]; stderr: string }> {
  const f = leagueA();
  const { io, config, log } = await runtime("2026-10-06T18:00:00.000Z", f.fetch);
  expect(await snapshotRoster(io, config, log, { notify: false, preKickoff: false })).toBe(0);
  return { urls: f.urls, stderr: io.err.text };
}

const views = (urls: readonly string[]): string[] =>
  urls.flatMap((u) => new URL(u).searchParams.getAll("view"));

describe("the nightly snapshot's integrity line", () => {
  it("logs codes and counts of the stored set, and reads nothing for it", async () => {
    sb = sandbox();
    const { urls, stderr } = await nightly();
    const line = stderr.split("\n").find((l) => l.includes("espn.integrity.summary"));
    expect(line).toBeDefined();
    const ev = JSON.parse(line ?? "{}") as {
      counts: Record<string, number>;
      unchecked: string[];
      hard: number;
    };
    expect(ev.hard).toBe(0);
    // the recorded mRoster's pool fields show the state now: on the job's current week H3 fires,
    // held at log (C7 change 1), never a hard count
    expect(ev.counts.holder_mismatch).toBeGreaterThan(0);
    expect(ev.counts.player_on_two_rosters).toBeUndefined();
    for (const n of TEAM_NAMES) expect(line).not.toContain(n);
    // the comparison views come from cache only: the job never asks for the season schedule
    expect(views(urls)).not.toContain("mMatchup");
    expect(views(urls).filter((v) => v === "mRoster")).toHaveLength(1);
  });
});

describe("eff integrity", () => {
  it("reads the store only, prints codes, counts and ids, exit 0 with only H3 held", async () => {
    sb = sandbox();
    await nightly();
    const { io } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    const code = await main(["integrity"], io);
    expect(io.err.text.split("\n").filter((l) => l.startsWith("eff "))).toEqual([]);
    expect(code).toBe(0);
    const out = io.out.text;
    expect(out).toMatch(
      /^eff integrity: week \d+ snapshot taken \S+: \d+ team\(s\), \d+ roster entries/,
    );
    expect(out).toMatch(/held +holder_mismatch +\d+ \(player ids [-\d, ]+/);
    expect(out).toMatch(/ +player_on_two_rosters +0\n/);
    expect(out).toContain("exit 0: no hard finding");
    for (const n of TEAM_NAMES) expect(out).not.toContain(n);
  });
  it("--json is the stable shape; a planted duplicate player exits 1 and names his id", async () => {
    sb = sandbox();
    await nightly();
    const { io, config, log } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    // plant a newer set with team 2's first player also on team 3's roster
    const store = openStore(config, io.clock, log, { migrate: false });
    const set = newestSnapshotSet(store.repos.rosterSnapshots);
    if (set === null) throw new Error("no set");
    const t2 = set.rosters.find((r) => r.team.team_id === 2)!;
    const moved = t2.entries[0];
    if (moved === undefined) throw new Error("fixture");
    const later = "2026-10-06T18:30:00.000Z";
    for (const r of set.rosters)
      store.repos.rosterSnapshots.put({
        team_id: r.team.team_id,
        week: set.week,
        taken_at: later,
        roster: r.team.team_id === 3 ? { ...r, entries: [...r.entries, moved] } : r,
      });
    store.close();
    const code = await main(["integrity", "--json"], io);
    expect(code).toBe(1);
    const j = JSON.parse(io.out.text) as Record<string, unknown>;
    expect(Object.keys(j)).toEqual([
      "week",
      "taken_at",
      "teams",
      "roster_entries",
      "findings",
      "counts",
      "checked",
      "unchecked",
      "held_at_log",
      "official",
      "exit_code",
    ]);
    expect(j.taken_at).toBe(later);
    expect(j.exit_code).toBe(1);
    expect((j.counts as Record<string, number>).player_on_two_rosters).toBe(1);
    const f = (j.findings as { code: string; examples: number[] }[]).find(
      (x) => x.code === "player_on_two_rosters",
    );
    expect(f?.examples).toEqual([moved.player.ref.id]);
    expect(j.held_at_log).toEqual(["holder_mismatch"]);
    for (const n of TEAM_NAMES) expect(io.out.text).not.toContain(n);
    // the text form names the code and the id too
    const t = await runtime("2026-10-06T19:05:00.000Z", noNetwork);
    expect(await main(["integrity"], t.io)).toBe(1);
    expect(t.io.out.text).toContain(
      `player_on_two_rosters        1 (player ids ${String(moved.player.ref.id)})`,
    );
  });
  it("--week picks that week's set; another week is not found; a bad value is a usage error", async () => {
    sb = sandbox();
    await nightly();
    const { io } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    const week = Number(
      /week (\d+)/.exec(
        await (async () => {
          await main(["integrity"], io);
          return io.out.text;
        })(),
      )?.[1],
    );
    const a = await runtime("2026-10-06T19:01:00.000Z", noNetwork);
    expect(await main(["integrity", "--week", String(week)], a.io)).toBe(0);
    const b = await runtime("2026-10-06T19:02:00.000Z", noNetwork);
    expect(await main(["integrity", "--week", String(week === 9 ? 10 : 9)], b.io)).toBe(1);
    expect(b.io.err.text).toContain("no roster snapshot of week");
    const c = await runtime("2026-10-06T19:03:00.000Z", noNetwork);
    expect(await main(["integrity", "--week", "x1"], c.io)).toBe(2);
    expect(() => parseIntegrityWeek("26")).toThrow();
    expect(() => parseIntegrityWeek("0")).toThrow();
    expect(parseIntegrityWeek(undefined)).toBeUndefined();
  });
  it("no store, or a store with no snapshot: exit 1 with what to run", async () => {
    sb = sandbox();
    const { io } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    expect(await main(["integrity"], io)).toBe(1);
    expect(io.err.text).toContain("no store yet");
    const { config, log } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    openStore(config, io.clock, log, { migrate: true }).close();
    const again = await runtime("2026-10-06T19:01:00.000Z", noNetwork);
    expect(await main(["integrity"], again.io)).toBe(1);
    expect(again.io.err.text).toContain("holds no roster snapshot");
  });
});

describe("a team missing from the newest set (H4 against the previous run)", () => {
  it("eff integrity and doctor row 26 flag the missing team by id; a lone set or another season's run does not", async () => {
    sb = sandbox();
    await nightly();
    const { io, config, log } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    const store = openStore(config, io.clock, log, { migrate: false });
    let gone = 0;
    try {
      const set = newestSnapshotSet(store.repos.rosterSnapshots);
      if (set === null) throw new Error("no set");
      // a lone run: no previous team set to compare, nothing flagged
      expect(previousSnapshotTeams(store.repos.rosterSnapshots, set)).toBeNull();
      expect(checkSnapshotIntegrity(store, config).status).toBe("ok");
      // a later run that stored every team but the last
      const last = set.rosters[set.rosters.length - 1]!;
      gone = last.team.team_id;
      for (const r of set.rosters)
        if (r.team.team_id !== gone)
          store.repos.rosterSnapshots.put({
            team_id: r.team.team_id,
            week: set.week,
            taken_at: "2026-10-06T18:50:00.000Z",
            roster: r,
          });
      const newer = newestSnapshotSet(store.repos.rosterSnapshots);
      if (newer === null) throw new Error("no set");
      expect(previousSnapshotTeams(store.repos.rosterSnapshots, newer)).toEqual(
        set.rosters.map((r) => r.team.team_id).sort((a, b) => a - b),
      );
      // a previous run two weeks back is another stretch of the season (or another season): no stand-in
      expect(
        previousSnapshotTeams(store.repos.rosterSnapshots, { ...newer, week: newer.week + 2 }),
      ).toBeNull();
      const row = checkSnapshotIntegrity(store, config);
      expect(row.status).toBe("warn");
      expect(row.message).toContain("team_set x1");
    } finally {
      store.close();
    }
    const t = await runtime("2026-10-06T19:05:00.000Z", noNetwork);
    expect(await main(["integrity", "--json"], t.io)).toBe(1);
    const j = JSON.parse(t.io.out.text) as { findings: { code: string; examples: number[] }[] };
    expect(j.findings.find((f) => f.code === "team_set")?.examples).toEqual([gone]);
  });
});

describe("eff doctor row 26", () => {
  it("skip without a store or a snapshot; ok on the recorded set; warn on a planted fault", async () => {
    sb = sandbox();
    expect(checkSnapshotIntegrity(null, null).status).toBe("skip");
    const { io, config, log } = await runtime("2026-10-06T19:00:00.000Z", noNetwork);
    const empty = openStore(config, io.clock, log, { migrate: true });
    expect(checkSnapshotIntegrity(empty, config).message).toContain("no roster snapshot");
    empty.close();
    await nightly();
    const store = openStore(config, io.clock, log, { migrate: false });
    try {
      const ok = checkSnapshotIntegrity(store, config);
      expect(ok).toMatchObject({ n: 26, id: "snapshot_integrity", status: "ok" });
      const set = newestSnapshotSet(store.repos.rosterSnapshots);
      if (set === null) throw new Error("no set");
      const first = set.rosters[0]!;
      for (const r of set.rosters)
        store.repos.rosterSnapshots.put({
          team_id: r.team.team_id,
          week: set.week,
          taken_at: "2026-10-06T18:40:00.000Z",
          roster:
            r.team.team_id === first.team.team_id
              ? { ...r, entries: [...r.entries, ...r.entries.slice(0, 1)] }
              : r,
        });
      const warn = checkSnapshotIntegrity(store, config);
      expect(warn.status).toBe("warn");
      expect(warn.message).toContain("player_twice_in_roster x1");
      for (const n of TEAM_NAMES) expect(JSON.stringify(warn)).not.toContain(n);
    } finally {
      store.close();
    }
  });
});

describe("set helpers", () => {
  it("renderIntegrity says unchecked codes and the official rates", () => {
    const r = checkSnapshotSet(
      { week: 5, taken_at: "2026-10-06T18:00:00.000Z", rosters: [] },
      { slots: null, settingsFetchedAt: null },
    );
    const lines = renderIntegrity(r);
    expect(lines.some((l) => /slot_overflow +not checked/.test(l))).toBe(true);
    expect(lines.some((l) => /status_disagrees_official +not checked/.test(l))).toBe(true);
    expect(
      renderIntegrity({
        ...r,
        status: {
          k: 1,
          n: 10,
          wilson: [0.02, 0.4],
          by_method: { id: { k: 1, n: 10, wilson: [0.02, 0.4] } },
        },
      }).join("\n"),
    ).toContain(
      "1/10 (95% CI 2.0%-40.0%); by crosswalk method: id 1/10; no flag until p0 is calibrated",
    );
  });
});

describe("compareOfficial: the S4/S5 join (crosswalk, report, kickoff, eligibility)", () => {
  // one team, placeholder ids 1101-1106; pro team ids (id % 32) + 1 = 14-19, one game each
  const TAKEN = "2026-10-06T18:00:00.000Z";
  const FUTURE = "2026-10-11T17:00:00.000Z";
  const PAST = "2026-10-06T12:00:00.000Z";
  const REPORT_AT = "2026-10-05T20:00:00.000Z";
  const mk = (id: number, pos: string, status: string | null, team: string) =>
    entry(player(id, pos, { injury_status: status as never, pro_team: team }), 20);
  const set = {
    week: 5,
    taken_at: TAKEN,
    rosters: [
      {
        team: { league: { platform: "espn", league_id: "0", season: 2026 }, team_id: 1 },
        team_name: null as never,
        week: 5,
        is_mine: true,
        entries: [
          mk(1101, "QB", "ACTIVE", "NYG"), // report Out: strong (S4); same team
          mk(1102, "RB", "QUESTIONABLE", "WSH"), // agree; WSH is WAS (no S5)
          mk(1103, "RB", null, "KC"), // agree; report says BUF (S5)
          mk(1104, "WR", "ACTIVE", "DAL"), // crosswalk confidence 0.9: not a pair
          mk(1105, "WR", "ACTIVE", "DAL"), // his game kicked off before the snapshot: not eligible
          mk(1106, "TE", "ACTIVE", "DAL"), // no report row of this week: not a pair
        ],
      },
    ],
  } as unknown as Parameters<typeof compareOfficial>[0];
  const xw: Record<number, { gsis_id: string; method: string; confidence: number }> = {
    1101: { gsis_id: "00-0000001", method: "id", confidence: 1 },
    1102: { gsis_id: "00-0000002", method: "match", confidence: 1 },
    1103: { gsis_id: "00-0000003", method: "id", confidence: 1 },
    1104: { gsis_id: "00-0000004", method: "match", confidence: 0.9 },
    1105: { gsis_id: "00-0000005", method: "id", confidence: 1 },
    1106: { gsis_id: "00-0000006", method: "id", confidence: 1 },
  };
  const rows: Record<string, { status: string | null; team: string; week: number }> = {
    "00-0000001": { status: "Out", team: "NYG", week: 5 },
    "00-0000002": { status: "Questionable", team: "WAS", week: 5 },
    "00-0000003": { status: null, team: "BUF", week: 5 },
    "00-0000004": { status: "Out", team: "DAL", week: 5 },
    "00-0000005": { status: "Out", team: "DAL", week: 5 },
  };
  const asked: { reports: [number, number, string[]][]; games: [number, unknown][] } = {
    reports: [],
    games: [],
  };
  const src = {
    season: 2026,
    crosswalk: {
      get: (id: number) => {
        const x = xw[id];
        return x === undefined ? null : { espn_id: id, ...x };
      },
    },
    datasets: {
      injuries: {
        reports: (season: number, week: number, gsis: string[]) => {
          asked.reports.push([season, week, [...gsis].sort()]);
          return {
            stamp: { as_of: REPORT_AT },
            rows: gsis.flatMap((g) => {
              const r = rows[g];
              return r?.week !== week
                ? []
                : [
                    {
                      gsis_id: g,
                      season,
                      week: r.week,
                      nfl_team: r.team,
                      report_status: r.status,
                      practice: [],
                      as_of: REPORT_AT,
                    },
                  ];
            }),
          };
        },
      },
      proSchedule: {
        games: (season: number, weeks: unknown) => {
          asked.games.push([season, weeks]);
          return {
            stamp: { as_of: REPORT_AT },
            rows: [14, 15, 16, 17, 18, 19].map((t) => ({
              week: 5,
              home_pro_team_id: t,
              away_pro_team_id: t + 10,
              kickoff: t === 18 ? PAST : FUTURE,
              start_time_tbd: false,
            })),
          };
        },
      },
    },
  } as unknown as OfficialSources;

  it("counts k/n over the eligible confidence-1 pairs only, by method, and names the ids", () => {
    const c = compareOfficial(set, src);
    // asked by gsis id (never the ESPN id) for the set's week; confidence 0.9 not asked
    expect(asked.reports).toEqual([
      [2026, 5, ["00-0000001", "00-0000002", "00-0000003", "00-0000005", "00-0000006"]],
    ]);
    expect(asked.games).toEqual([[2026, [5]]]);
    expect(c.status).toMatchObject({ k: 1, n: 3 });
    expect(c.status?.by_method).toMatchObject({ id: { k: 1, n: 2 }, match: { k: 0, n: 1 } });
    expect(c.team).toMatchObject({ k: 1, n: 3 });
    const by = new Map(c.report.findings.map((f) => [f.code, f]));
    expect(by.get("status_disagrees_official")).toMatchObject({ count: 1, examples: [1101] });
    expect(by.get("nfl_team_disagrees_official")).toMatchObject({ count: 1, examples: [1103] });
    // and through the set check and its rendering: the rates, never a name
    const r = checkSnapshotSet(set, { slots: null, settingsFetchedAt: null, official: src });
    const text = renderIntegrity(r).join("\n");
    expect(text).toMatch(
      /status_disagrees_official +1\/3 .*by crosswalk method: id 1\/2, match 0\/1/,
    );
    expect(text).toMatch(/nfl_team_disagrees_official +1\/3/);
    expect(text).not.toContain("P110");
  });

  it("no pair (no crosswalk, no report stamp, a thrown read): nothing compared, never a throw", () => {
    const none = { ...src, crosswalk: { get: () => null } } as unknown as OfficialSources;
    expect(compareOfficial(set, none)).toMatchObject({ status: null, team: null });
    const noStamp = {
      ...src,
      datasets: { ...src.datasets, injuries: { reports: () => ({ stamp: null, rows: [] }) } },
    } as unknown as OfficialSources;
    expect(compareOfficial(set, noStamp)).toMatchObject({ status: null, team: null });
    const throws = {
      ...src,
      datasets: {
        ...src.datasets,
        proSchedule: {
          games: () => {
            throw new Error("bad read");
          },
        },
      },
    } as unknown as OfficialSources;
    expect(compareOfficial(set, throws)).toMatchObject({ status: null, team: null });
  });
});
