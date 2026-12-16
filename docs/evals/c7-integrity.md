# C7 — snapshot integrity: the design (stages A and B)

Roadmap item C7 (HANDOFF ▶ NEXT STEP; ruling R21-1 in `docs/plan/changelog.md` §R21). This is the
reviewed design the C7 code cites as "the C7 design §N" (sections 1 to 7 as reviewed; the review's
change list and effort estimate are left out). Stages A and B are built; stage C (the served line by
default and the tool-outputs sentence) waits for the batched Lane 2 round (R21-3).

## 1. Check catalogue

**Hard (H): one uncached re-read where allowed, then `partial` plus one line if the fault persists.**

| Code | Rule | Notes |
|---|---|---|
| H1 `player_on_two_rosters` | The same `player.ref.id` is on two or more rosters in one body. | Any week. |
| H2 `player_twice_in_roster` | `validateRoster().duplicates`. | Any week. |
| H3 `holder_mismatch` | Current week only: `on_team_id` is non-null and differs from `roster.team.team_id`, or `status` is non-null and not ONTEAM. | `[U]`: held at `log` until stage-B data shows its base rate. Never checked on past weeks. |
| H4 `team_set` | `rosters.length ≠ league.size`, a duplicate team id, or the roster team set differs from the standings team set or the regular-season schedule's team union. | The comparison sets come only from `cachedOnly`; a missing set is skipped (listed in `unchecked`). Skipped on the snapshot fallback. |
| H5 `slot_overflow` | `validateRoster().overflow`, without IR. | |
| H6 `slot_not_in_league` | `ineligible` with reason `not_in_league`. | If the cached settings are older than the roster body, H5 and H6 are recorded as soft for that call: a re-read of mRoster can't fix stale settings. |

**Cross-view (X):** only tools that read both views (waivers, trade, players), current week only.

| Code | Rule |
|---|---|
| X1 `pool_vs_roster` | A player is FREEAGENT or WAIVERS in this call's pool read but on a current-week roster, or ONTEAM in the pool with an `on_team_id` different from the roster holding him. The re-read targets the older view (by `stamp.fetched_at`), under the same reserve rule; usually that is the pool, and usually the result is `persisted`. |

**Soft (S): counted in logs and the CLI only.** They never set `partial`, never cause a re-read, and never reach tool output.

| Code | Rule |
|---|---|
| S1 `ir_illegal` | `auditIr().invalid`. |
| S2 `roster_limits` | `over_capacity`, `position_over_limit`, `bench_over_nominal` or `not_eligible`. |
| S3 `normalize_dropped` | `rows_dropped` or `stat_entries_failed` above 0. |
| S4 `status_disagrees_official` | See §3. |
| S5 `nfl_team_disagrees_official` | See §3. |
| S6 `status_vs_view` | `injury_status` differs between the roster entry and the pool entry (formerly X2). |
| S7 `past_week_pool_state` | Past-week entries whose pool fields name another holder or a non-ONTEAM status. Expected (§0); counted only for drift. |

## 2. Files

**Add `src/domain/league/integrity.ts`.** Pure code: no I/O, never throws, and it never takes `UntrustedText`.
- Exports:
  - `IntegrityCode`, `IntegritySeverity` (`"hard" | "cross" | "soft"`), `IntegrityFinding { code, severity, count /* distinct offending players or teams */, examples ≤3 sorted }` and `IntegrityReport { findings, checked, unchecked }`.
  - `checkRosterSnapshot({ rosters, week, current_week, league_size, slots | null, settings_older_than_body: boolean, other_team_sets, normalize? })`.
  - `checkCrossView(rosters, pool, { week, current_week })`.
  - `hardOf`, `sameHardFindings`.
  - `integrityWarning(report, { week, outcome, waiver_window })`: ASCII, ≤ 400 chars (`WARNING_MAX_CHARS`), ids only, at most 3 examples per code then `+N more`.

**Add `src/domain/analytics/integrity-status.ts`:** S4 and S5 ordinals, `statusDisagreement`, `binomialUpperTail(k, n, p)`. It reuses `wilsonInterval` from the same domain.

**Modify the indexes** in `src/domain/league/index.ts` and the analytics index.

**Add `src/mcp/integrity.ts`:**
- `IntegrityLog` per call: `record(report, outcome)` and `unsaid()`.
- `checkedRosters(ctx, w, got, inputs, warnings, { reserve: number | null, fallback: boolean })`: §3 below. `reserve === null` means never re-read.
- `sayIntegrity(out, log)`.
- Two process maps, each capped at 64 entries: the memo of re-read bodies, and the in-flight re-reads keyed by `(rosterKey, fetched_at)`.

**Modify:**
- `define.ts`: `ToolContext.integrity`, and `sayIntegrity` after `sayRefusals`.
- `roster.ts` `rostersOf`:
  - Add an optional `integrity?: { reserve: number }` parameter.
  - On success, call `checkedRosters` and then `take` once on the kept body.
  - On the fallback branch, soft checks only.
  - Each of the 14 call sites declares its reserve: waivers counts its pool pages plus standings; trade and players their remaining required reads. Unlisted sites get no re-read.
- `league.ts:1034`: checks run, `reserve: null`.
- `common.ts`: `cachedOnly` moves here from `ops.ts`, with no behaviour change.
- Cross-view call sites (waivers, trade, players): `checkCrossView` after both reads.
- `src/config/schema.ts`: `EFF_INTEGRITY` = `off | log | warn`, `{ file: true }`. Update the README config table and `eff print-config` in the same commit.
- Optional `PlatformStamp.normalize?` set by `getRosters` (`provider.ts:~1018`); `stampToInput` ignores it.

**CLI (stage A):**
- `src/cli/integrity.ts`, the `eff integrity [--week N] [--live] [--json] [--calibrate-status]` report.
  - The default reads the store's newest snapshot set (same `taken_at`) and cached settings: zero requests.
  - `--live`: at most 2 requests.
  - Output: codes, counts and player ids only.
  - Exit 1 on hard findings, except H3 while it is `[U]`.
- Wire it in `main.ts`.
- `snapshot.ts:195`: run `checkRosterSnapshot` (current week, so H3 is valid) and log `espn.integrity.summary` with codes and counts. The slots read moves outside the `mine` branch only if it is cached; otherwise the slot checks are skipped. No `checks[]` entry.
- `doctor-rows.ts`: a snapshot-integrity row at zero requests.

## 3. Algorithms and statistics

**`checkedRosters`, mode `warn`:**
1. Compute r0 using the memoised league and slots from `cachedOnly`, with the H3 gate on the current week. If `hardOf(r0)` is empty, keep the body and spend nothing.
2. Memo: if `(rosterKey, fetched_at)` was already re-read, record `persisted`.
3. If a re-read for that key is in flight, await it and use its result.
4. If `reserve === null`, or `budget.used() + 1 + reserve > 3`, or `!budget.canStart(now)`, record `not_reread_budget`.
5. Re-read: `platform.getRosters(ref, w, { ...readOpts(ctx, args), force_refresh: true })`, called directly (no `withinBudget`).
   - Budget exhaustion: `not_reread_budget`.
   - Optional-read failure: `not_reread_outage` (a session refusal is stated by `sayRefusals`).
   - Anything else: rethrow (INTERNAL).
   - The same `fetched_at` or the same `as_of`: `not_reread_gate`.
6. Run the check on the re-read body and keep the newer body (`take` once). Add it to the memo. If the re-read is clean, log `espn.integrity.cleared` with no line; otherwise record `persisted`.

Example line: `partial: espn:mRoster week 12 failed integrity after one uncached re-read: player_on_two_rosters x1 (player N, teams 3 and 7); holder_mismatch x1; figures for these players may be wrong; the roster cache (5 min) re-checks on expiry`. Append `; waivers were processing` within ±15 min of `waiver_last_execution`. The line deliberately does not match `isPartialWarning`.

**Mode `log`:** step 1 plus log events, including the H3 base rate and the would-re-read count. No requests, and the output is byte-identical.
**Mode `off`:** no checks.

**No repair.** Never guess which roster owns a player.

**Counters and decision rule:** `checked`, `hard` by code, `cleared`, `persisted`, `not_reread_*`, codes only. After a season, if `cleared / (cleared + persisted) < 0.2`, drop the re-read. Each H code, H3 first, is promoted from log to warn only once its `log`-mode base rate is known.

**S4, ESPN vs the official status:**
- Ordinals: ESPN `ACTIVE`/null = 0, `QUESTIONABLE`/`DAY_TO_DAY` = 1, `DOUBTFUL` = 2, `OUT`/`SUSPENSION` = 3, `INJURY_RESERVE` = 4, capped at 3. nflverse `report_status`: none = 0, Questionable 1, Doubtful 2, Out 3.
- Eligible pairs: a confidence-1.0 crosswalk, the same week, a report `as_of` within 72 h, and the player's game not yet kicked off.
- Strong disagreement:
  - `espn ≤ official − 2`; or
  - `espn ≥ 3` while the official status is none and the latest practice entry is `Full`.
- System flag: `P(X ≥ k | n, p0_hi) < 0.01 / m`, where m is the number of flags tested and `p0_hi` is the Wilson 95 % upper bound of p0.
  - p0 comes from `--calibrate-status`, one pair per player-week.
  - With fewer than about 300 pairs there is no flag; the CLI reports k/n and the Wilson interval.
- Split k by crosswalk method. Disagreement concentrated in `match` pairs becomes a crosswalk-review line.

**S5:** ESPN `pro_team` mapped through the crosswalk team map (WSH→WAS, LAR→LA) against `InjuryReport.nfl_team`. The same flag machinery applies.

## 4. Tests

**fast-check properties** (`tests/property/integrity.test.ts`):
- **P1, consistent means no hard findings:**
  - one generator over the current week with holders set;
  - one over a past week with arbitrary pool fields, also giving no hard findings.
- **P2, exact fault localisation:** inject one fault per H code; for H3, only on the current week.
- **P3, permutation invariance.**
- **P4, monotonicity:** adding entries never lowers a count.
- **P5, warning bounds:** ≤ 400 chars, ASCII, at most 3 examples plus `+N more`. Hostile team names never appear.
- **P6, total function:** never throws, and `slots: null` sends the slot checks to `unchecked`.
- **P7, IR overflow:** IR over its seats never yields H5.
- **P8, status ordinal and asymmetry.**
- **P9, binomial tail:** in [0,1], decreasing in k, increasing in p, and exact for n ≤ 30.

**MCP tests** (`tests/mcp/integrity-reread.test.ts`, fake counting platform):

| Case | Expectation |
|---|---|
| (a) consistent | 0 extra calls; envelope deep-equal to `off`. |
| (b) bad, then good | 1 forced call; no partial; newer data and stamp; exactly one input stamp. |
| (c) bad twice | 1 call; partial; one line. |
| (d) the reserve doesn't fit | 0 calls; `not re-read`; the tool's required read still succeeds. Waivers with a cold pool is the case that would have failed before. |
| (e) gate refusal | Same `fetched_at`, or same `as_of`: no loop. |
| (f) memo | 0 calls. |
| (g) outage | Original data and partial. A session refusal gives exactly one session line plus the integrity line. A `TypeError` gives INTERNAL. |
| (h) fallback | Soft only. |
| (i) concurrency | 1 forced request; both calls see the re-read result through the in-flight map. |
| (j) X1 | The older view is re-read only within the reserve. |
| (k) `log` | Byte-identical output, events emitted. |
| (l) the user passed `force_refresh: true` | `not_reread_gate`, no second request. |
| (m) past-week roster call | Never H3, even with WAIVERS entries. |

**Fixture guard:** zero H and X findings across `fx-10h` and its variants, `recorded/league-*` (pages concatenated per the README) and `synthetic/`. The recorded past-week pages are the regression test for change 1. Each roster-reading tool on `fx-10h` must give byte-identical envelopes under `off` and `warn`.

**CLI tests:** format, exit codes, `--json`, and a scan for ids and names. A transport counter shows the snapshot job sends no extra request.

**Gate:** `tsc --noEmit` and plan 05 §7 coverage.

## 5. Tool-output change

- Stages A and B: none.
- Stage C: one line plus `partial: true`, only when an H or X finding persists or no re-read was possible. A fault that clears uses the newer read. No schema or description change; soft findings never appear in output.

## 6. Lane 2 and staging

- **Stage A** (domain, CLI, snapshot log, doctor row; about 2 days): no tool output or Skill change. Open ruling (b): may a `src/` change that touches no tool reach `main` without a round?
- **Stage B** (the hook behind `EFF_INTEGRITY`, default `off`, with call-site reserves; about 1.5 days): byte-identical by default. The owner runs `log` for a few weeks to measure the base rate per code, H3 especially.
- **Stage C:** **C2 only** — a sentence in `skills/_shared/references/tool-outputs.md`: an integrity line means the named players' figures may be wrong; don't repeat the call; present the rest and name them in Confidence & freshness. That re-opens Lane 2, so it is bundled into the next full round or the pre-release round. C1 is rejected: under the current rule the model would retry for nothing and withhold the answer.
- **S4 and S5 in output:** out of scope for C7.

## 7. ESPN request budget

- Consistent snapshot: 0 extra requests; all comparison sets come from `cachedOnly`.
- A hard finding: at most +1 forced request, only when the call site's declared reserve still fits under the 3-request cap. Limited process-wide by the gate, the memo and the in-flight map, which allows about +1 per 5-min window per week key on a persistently bad answer.
- CLI: 0 by default; `--live` at most 2. The nightly check: 0.
- Never the write host; no cookie in tests.

## As built: deviations and interpretations

- **H5/H6 soft on stale settings (§1).** "Settings older than the roster body" is read as older by
  more than the settings TTL (1 day): taken literally it would make H5 and H6 soft on almost every
  call, since the settings are read before the rosters (`settingsOlderThanBody`).
- **The live scoreboard (§2, `league.ts`).** Its roster read is checked with no reserve: under `log`
  it is logged; under `warn` a hard finding is said as `not re-read (this call's 3-request budget)`
  (§3 step 4), never re-read.
- **X1's gate shortcut (§3, test (l)).** The user's `force_refresh` forces the rosters read only (no
  pool read passes it), so it answers `not_reread_gate` only when the rosters are the older view. A
  forced pool page served from stale cache (ESPN failed) is said as the outage, not the gate.
- **X1 sites.** X1 runs at waivers and the trade. The design's third site, `players`
  (`selectPlayers`), reads no pool; the other pool readers wait for a later stage.
- **Not built:** `eff integrity --live` and `--calibrate-status` (§2 CLI). The CLI reads the store
  only.
- **`log` mode's reads.** The four zero-budget basis reads (league, slots, standings, matchups) are
  proved side-effect free on warm fixture caches by the output-neutral golden and on a cold cache and
  a rejected stored session by `tests/mcp/integrity-log-neutral.test.ts`.
