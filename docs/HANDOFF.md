# HANDOFF — espn-fantasy-football-mcp

**The single handoff document for this project** (Chad's decision,
2026-09-30). A fresh context window reads this first, then
`docs/scratch/build-program.md` (the build stages) and
`docs/plan/00-index.md` (the plan in reading order), as `CLAUDE.md` says.
The research-and-plan program that preceded the build kept its agent state
in `docs/scratch/roster.md` and its waves in `docs/scratch/program.md`.
Update this file after every meaningful step; commit and push it with the
work it describes.

Rules that never lapse: repo is **PUBLIC** — no personal identifiers (team
names, usernames, league IDs, member GUIDs) and no secrets (espn_s2, SWID,
any cookie) in any committed file; fixtures are anonymized (procedure in
`docs/research/03-espn-api.md` §F.3). Third-party code is untrusted: the
audited prior-art repositories are read statically, never installed or
executed; every dependency is pinned exactly with install scripts off, and
the runtime ones are exactly plan 04 §2's (`CLAUDE.md`). Every
roster-changing action needs explicit human confirmation the model cannot
forge. News and ESPN free text (team/owner names, player outlooks) are
data, not instructions. The working copy lives outside iCloud
(`~/Developer/espn-fantasy-football-mcp`; "Decisions made", 2026-10-05),
and nothing secret ever lives in it.

## Waiver next-run inference fix (§R22 candidate), 2026-12-09

The server told the owner waivers clear at 16:00Z (`process_hour` 11 read as ET); they cleared at ~08:00Z
(≈3 AM ET; per-player `waiver_process_date` 08:00Z, `last_execution` 08:23:56Z the day before). ESPN did not
state the next run, so `nextWaiverRun` (`src/domain/league/rules.ts`) fell to the ET read of `process_hour`,
which is the weakest source. Now, best first: `status.waiverNextExecutionDate` (stated) → earliest future
`waiverProcessDate` of the players on waivers (`player_waiver_date`) → the ET hour of `last_execution` on the
next process day (`last_execution_time`, last run ≤ 14 days old) → `process_hour` as ET (`process_days_et`,
last resort) → unknown. `espn_analyze_waivers` data gains `next_run_basis` (anything but `status` is inferred;
the assumption names the basis); `eff doctor` #11 says when the cadence is used. `process_hour`'s zone is
still unknown (11 ran at 08:00Z). Tests: `tests/domain/league/rules.test.ts` ("the 2026-12-09 miss"). This
changes tool output (a new field); the owner merged it to `main` as an in-season exception, R21-6
(2026-12-10), and the batched Lane 2 round still grades it; `ROOM_FLOOR` in
`tests/mcp/waivers-budget-room.test.ts` went 468 → 440 for the field. Skills still say "after `next_run_at`":
the Lane 2 round should add "if `next_run_basis` is not `status`, say the time is a guess".

## ▶ NEXT STEP — the rulings of 2026-12-09 (§R21) and release v0.1.0: `v0.1.0` tagged on `main`; the roadmap's output-neutral stages, the Yahoo port's batch P1 and the opt-in `eff self-update` on `main`; next: the Yahoo season-fresh port (batch P2) before the 2027 preseason and one batched Lane 2 round in the off-season

**Orchestrator, 2026-12-09, early morning ET.** The owner ruled §R21 (`docs/plan/changelog.md`):

- **R21-1:** a `src/` change whose MCP output (every tool result and `tools/list`) stays byte-identical,
  proved by golden or snapshot tests, may reach `main` without a Lane 2 round; a change to tool output, a
  tool description or a Skill waits for one batched round. This resolves the ambiguity between plan 09 §5.2
  and the practice note in the ship note below (R19-3's item 6, corrected there).
- **R21-2:** a release is a tagged version. `v0.1.0` is tagged now: the server and the Skills are
  behaviourally identical to the build that passed round 10 (no file under `src/` or `skills/` changed since
  `894f7da` except what the version bump stamps). A version-string bump (`package.json` and the lockfile's
  root entries, `src/version.ts`, the plugin manifests, the Skills' generated `metadata.version`) is not a
  behaviour change and does not re-open Lane 2.
- **R21-3:** the one batched Lane 2 round runs in the off-season, after the output-neutral stages of roadmap
  items C12, C17, C25, C35 and C7 land.
- **R21-4:** port the Yahoo sibling's season-fresh work (NFL calendar phases, kickoff-change detection, the
  shared provider backoff) before the 2027 preseason.

**The chat Skills update themselves (2026-12-09).** The owner asked that new functionality and Skills reach the Claude
Desktop chat automatically, and chose "Both (Recommended)": (1) the chat installs a committed, Skills-only plugin,
`plugins/espn-fantasy-football-chat/`, from this repository's marketplace and syncs it (README "Claude Desktop chat: the
Skills"); its lock bumps the version on every content change and the unit suite refuses a stale copy; (2) an opt-in
`eff self-update` launchd job keeps the `~/src` runtime clone on CI-green `main` (on `main` from 2026-12-16 after two
independent security reviews and their fixes; the owner opts in: README "Keeping the runtime clone current"). Owner's one-time steps: add the marketplace with Sync automatically, install
`espn-fantasy-football-chat`, remove any uploaded zip, `claude plugin disable espn-fantasy-football-chat@synced`.
Unverified: the personal-marketplace sync interval (Anthropic's docs are silent); watch the first Skill change.

**Skills: the long game, 2026-12-09 (Skill text; a playoff exception to R21-1, ruling R21-5: the owner said 'Keep it as a playoff exception and proceed with the roadmap'; the batched round still grades it).** A chat running
`weekly` told the owner roster moves barely mattered because the bye was clinched; it missed a TE and WR upgrade
because one four-position `espn_analyze_waivers` call read one page of the pool and its "no claim clears the premium"
was taken as covering every position. New shared references `skills/_shared/references/long-game.md` and
`usage-signals.md` (linked from `weekly`, `waivers`, `roster-audit`, `schedule-plan`): remaining-weeks horizon weighted
by P(alive) and far-out confidence, the drop test (deep positions before thin; this league's FLEX is mostly RBs), scarce
bench spots and priority, the standing sets the target (clinched = weeks 16–17), the one-position-per-call coverage rule
with `warnings[]` read first, `xfp_gap` sign, and the four required usage checks. `weekly` gained step 5a (weakest slot,
roster-audit view, Playoff outlook block; `espn_analyze_roster` added to its `pre_run_full` tool sequence). Tests:
`tests/skills/long-game.test.ts`. The server-side waiver-time fix is another session's (`src/`); this one touched only
`skills/`, tests and docs. Next for these Skills: add eval cases for the Playoff outlook and the coverage line in the
off-season Lane 2 round.

**The release (R21-2).** The version is 0.1.0 in `package.json` (and `package-lock.json`'s root entries),
`src/version.ts`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and each Skill's
`metadata.version` (`npm run build:skills`; `check:skills` passes); `npm run fixtures:gen` re-stamps the 32
`fx-10h` manifests' `engine.package_version` (metadata nothing in `src/` reads; `tests/e2e/fx10h-current.test.ts`
holds the tree current). The round-9 frontmatter pins (`tests/skills/round10-eval-cases.test.ts`,
`tests/skills/round10-skill-fixes.test.ts`) now hash each Skill's frontmatter with the stamped version put back
to 0.0.0 and hold the stamped value equal to `package.json`'s, so every description and `when_to_use` stays pinned
byte for byte. `CHANGELOG.md`'s `[Unreleased]` became
`## [0.1.0] - 2026-12-09` with a new opening paragraph, and an empty `[Unreleased]` stands above it. That
section is about 137,000 characters, over GitHub's 125,000-character release-body limit, so
`scripts/ci/check-changelog.mjs` now writes the section's lead and a link to the full section in
`CHANGELOG.md` at the tag as the release notes when a section is over it (tested in
`tests/scripts/ci-check-changelog.test.ts`, whose "not releasable yet" test now holds that the version is
releasable). The README's badge, callout, Status section and table, Quickstart note, roadmap captions and
FAQ say `v0.1.0` is released and link the GitHub Release; its "Install from a release" section matches what
`release.yml` publishes (`espn-fantasy-football-mcp-<version>.tgz` and its `.sha256`). The tag is cut on
`main`'s head once CI is green there, and `release.yml` builds the Release (the Log records the runs).

**The roadmap (R21-3; the owner-accepted research report, outside the repository).** Five items; each has an
output-neutral stage that can land under R21-1, and their output changes wait for the batched round:

1. **C12 — ESPN's 0 for a Questionable player.** When ESPN projects 0 for a Questionable player, v1 takes it
   as a certain zero (a silent bench). The estimate is to come from his trailing rate or the v2 simulation,
   with ESPN's 0 kept as the labelled comparator and the "inactives about 90 minutes before kickoff"
   conditional fired.
2. **C17 — uncertainty ranges fitted from measured errors.** `eff tune` fits `position_cv.<POS>`, a
   disagreement-sensitivity term and a lineup-level factor under the existing guards, and reports what share
   of team-weeks fall inside the 1-sd and p10–p90 bands (the measured errors suggest the v1 ranges are too
   narrow, so P(win) figures are too extreme).
3. **C25 — median-game leagues, a win/loss stakes line and rooting interests.** Model the extra median
   result (`scoringEnhancementType`, now ignored), then playoff odds if I win vs if I lose, a per-game
   leverage table, final-place distributions and one cached simulation per league state.
4. **C35 — the opponent's lineup as set vs as he could fix it.** `p_win_vs_set` and `p_win_vs_best`,
   `opponent_points_at_risk` and his lineup issues, from the same cached roster read (no new requests).
5. **C7 — internal consistency of each ESPN snapshot.** A pure `integrity.ts` (no player on two rosters,
   roster and slot limits, IR legality, ESPN's injury status against nflverse's); on failure, one uncached
   re-read, then `partial` with a warning, in the existing envelope fields.

- 2026-12-09: C35 Stage 1 (the domain module and the default-off `opponent_lineup` option on E3, no tool
  passes it) and Stage 1b (`scripts/research/opponent-lineup-rate.ts`, offline) landed on
  `build/roadmap-neutral`; `tests/golden/output-neutral.test.ts` holds `tools/list` and the matchup results
  byte-identical. Stage 2 (serving the field) waits for the batched round. Before it serves the field,
  Stage 2 must give the other lineup's draws their own CPU budget: with the option on, a real-clock
  deadline cut can complete fewer paths than with it off. With the live facts unread, only ESPN's lock
  and a passed lock time hold a player in the best-lineup solve (an unread game state is not trusted).
- 2026-12-09: C12 Stages 1 and 2 landed on `build/roadmap-neutral`. Stage 1 fitted the haircut (0.89)
  offline (`docs/evals/c12-espn-zero-q.md`). The blend weight ships at 6 and is unverified: the
  recorded-data fit leans toward ESPN. Stage 2 adds the override behind `EFF_ESPN_ZERO_Q` (default
  `espn`). The golden now also holds the results of E1, E2, E3, the roster analysis, the schedule and
  the ensemble waivers, with `espn_get_roster` as a control. They and `tools/list` are byte-identical
  to 6280aae under both modes on the fixtures. `tests/mcp/espn-zero-q.test.ts` drives `estimate` end
  to end. Under `estimate`, the full-toolset waivers read the estimate while trades and replacement
  value read ESPN's 0. Stage 3 (the default flip, the structured `espn_zero` field, the tool-outputs
  row) waits for the batched round. The odds ratio stays unverified until the retrospective reads the
  `espn_zero` trace marker.
- 2026-12-09: C7 Stages A and B landed on `build/roadmap-neutral`. Stage A: the pure checks
  (`src/domain/league/integrity.ts`, S4/S5 in `src/domain/analytics/integrity-status.ts`), `eff integrity`
  (store only, zero requests), the snapshot job's `espn.integrity.summary` log line and `eff doctor` row
  26. Stage B: the hook behind `EFF_INTEGRITY` (`off` default, `log`, `warn`) with the reserve audit of
  all 14 `rostersOf` call sites (`INTEGRITY_RESERVE_AUDIT`, held by `tests/mcp/integrity-sites.test.ts`).
  The reserves are also measured per tool on a cold cache (`tests/mcp/integrity-reserve-measured.test.ts`;
  waivers under full reserves the P(alive) mMatchup read too). X1 (pool against rosters) runs at waivers
  and trade; the other pool readers wait for a later stage. The golden's new `roster_calls` and
  everything else it holds are byte-identical under unset, `off` and `log` (and `log` on a cold cache
  and a rejected session: `tests/mcp/integrity-log-neutral.test.ts`); `warn` is unit-tested. H3
  (holder mismatch) is held at log until `log` mode measures its base rate. Not built: `eff integrity
  --live` and `--calibrate-status`. Stage C (the served line by default and the tool-outputs
  sentence) waits for the batched round. The design and its as-built deviations are in
  `docs/evals/c7-integrity.md`. Next for the owner: run `EFF_INTEGRITY=log` for a few weeks to learn
  the base rate per code.
- 2026-12-09: C7 review fixes: X1's pool view is re-read even after the user's `force_refresh` (it
  forced the rosters only) and a stale-cache pool re-read is said as the outage; the live
  scoreboard says a fault under `warn` as not re-read (the budget), per design §3 step 4; the X1
  fixture guard reads the `projection_ros` pages the tools read; an S4/S5 join test.
- 2026-12-09: C17 Stages A and B landed on `build/roadmap-neutral`. Stage A: on a final week the
  retrospective's stored proposal set gains the position-CV evidence (`src/domain/reclog/dispersion.ts`:
  closed-form Gamma CRPS sums per position and half on a coarse-to-fine grid, computed in cooperative
  steps, and p10–p90 and 1-sd coverage counts), with its own `dispersion_sha256`; `proposalHash` is
  unchanged. `eff tune` prints it (Wilson and week-clustered intervals) and `--json` adds `dispersion`.
  Stage B: `position_cv.QB/RB/WR/TE/K` in the registry; proposals are merged only into a set with no other
  proposal, and `eff tune --apply` applies them; an applied value reaches v1, v2's fallback, E5, E7's
  claim verdicts, E4 (replacement), E8 (schedule), E9 (roster audit) and the retrospective's ESPN comparator (retro-p3's
  inline call; the backtest keeps the shipped values). The golden's new `retro_calls` (computed on
  75606ac) and everything else it holds stay byte-identical. Note: every final-week set stored by a C17
  build lists `position_cv.*` evaluations, so a build before C17 reads each such set, and a tuned document
  carrying `position_cv.*`, as invalid (a downgrade shows "invalid" until the next retro). Stages C (retro
  `coverage_1sd` fields) and D (the disagreement term) wait for the batched round.
- 2026-12-09: C17 review fixes: E4, E8 and E9 read the applied `position_cv` (byte-identical with none
  applied, tested); the stored set is re-validated before put; no argmin for a position without active
  rows; no 1-sd verdict when the CV in effect is unknown. Follow-up: E13 now runs the dispersion fit on
  the response path (paced, no output change); measuring or moving it is open.
- 2026-12-09: C17 second review fixes: the injury cascade's claim evaluation (E7, `waiverBase`) reads the
  applied `position_cv` like E5 (byte-identical with none applied, tested); the active-rows 1-sd nominal
  is the conditional Gamma's (p = 1), not the mixture's; the E4/E8/E9 test now checks every engine site
  per tool; the golden adds `tuned_calls` (a `weight_espn`-only tuned document, frozen on 75606ac) and
  checks a `shrink_k`-only document against the untuned digests. The fit measured about 50 ms of CPU at
  2,000 rows (a test caps it at 1 s); nothing in E13 reads the CPU deadline after it.
- 2026-12-10: C17 third review fixes: the stored dispersion rows are sorted canonically before any
  sum, so the block and `dispersion_sha256` no longer depend on row order (exact, property-tested);
  TQB rows join the QB fit only when the CV in effect at TQB's position id equals QB's (else counted
  under `position`); the golden's `tuned_calls` adds the retrospective with the `weight_espn`-only
  document (frozen on 75606ac, equal to `retro_calls`). Noted: an applied `position_cv` changes the
  retrospective's `crps_espn` for weeks served before the apply, and the coverage nominal and the
  CRPS at "current" use the CV in effect at retro time, not each row's served CV.
- 2026-12-10: C25 Stages 1, 2 and 2b landed on `build/roadmap-neutral`: `median.ts` (outcomes, the
  standings inference, the rebuilt past results), the simulator's median W/L (kept out of PF/PA and the
  H2H tiebreak), the clinch bound counting median weeks and `games_played` behind request fields; the
  season cache (`src/mcp/seasonCache.ts`, on, byte-identical, `as_of` re-stamped on a hit); and
  `EFF_MEDIAN_GAME` (default `off`; `auto` acts only when the standings count two results a week). Held
  byte-identical by the golden under unset, `off` and `auto`, every fx-10h fixture (unset over two
  passes, and `auto`) against digests computed on 3a94781 (`fixtures/golden/fx-10h-variants.json`),
  domain digests computed on 3a94781 and the cache at two clock times. Not built yet: stakes, leverage, the
  final-place table, the `scoringEnhancementType` rules field and the doctor row; S3 and S4 wait for the
  batched round.
- 2026-12-10: summary of `build/roadmap-neutral` (all output-neutral under R21-1, every new behaviour
  off by default): landed C35 S1/1b, C12 S1/S2, C7 A/B, C17 A/B, C25 S1 (part)/S2/2b. Deferred to the
  batched Lane 2 round: C35 S2, C12 S3, C7 C, C17 C (and D), C25 S3/S4 (and the rest of S1). No new
  ruling in `docs/plan/changelog.md` is needed.
- 2026-12-10: **on `main` at `fe4a73f`** (fast-forward from `7899a4e`, CI green on that sha). The branch
  merged `main` first (`b1029be`, a merge commit, no rebase): R21-6 (the waiver next-run inference)
  changes `espn_analyze_waivers`, so `output-neutral.json` and `fx-10h-variants.json` were re-frozen by
  their freeze scripts on a tree with main's `src/` plus the roadmap's new, unreferenced modules (only the
  waiver digests moved; the merged code reproduces both files byte for byte). With the goldens the unit +
  coverage suite outgrew the 45-min test job, so CI now runs it in three shards (`test-shard`, blob
  reports, no thresholds) and the `test` job merges them and gates the whole (`fe4a73f`; about 20 min
  end to end). Also: `commit-paths.sh` now works from a linked worktree (`1250c1c`), and the C7
  log-neutrality test masks `age_s` (`3ae5afa`). Next: the Yahoo port P1, then the batched Lane 2 round.
- 2026-12-11: **Yahoo port batch P1** (R21-4; the reuse plan's items 1-4 and 9) on `build/yahoo-p1`, each
  item implemented and then checked by two adversarial verifiers (correctness and test strength;
  neutrality, security and port hygiene), findings refixed and re-verified. Landed: `8d2766a` the
  two-process publish test holds the job lock until the parent's attempt (sibling @7fe71d4), and an
  fc-disabled coverage audit found no gated branch only a property reaches (sibling @99a2f14 has no ESPN
  analogue); `59b6c16` doctor's local-scope fix text and Desktop's ignored `projects` key, with the
  sibling's local-scope cases as tests (sibling @9b25e8c; ESPN already found local-scope entries);
  `1fccfd9` `scripts/dev/a17-check.mjs` (sibling @8e23d47); `2d549c0`, `4076b69` `src/config/weeks.ts`
  (values unchanged). **Parked:** the lineup tie fix (sibling @51f224d, @733f2cf) changes
  `espn_analyze_lineup` when two entrants seat at once (no golden fixture has that week, a differential
  found 72 cases), so `d228fa6` was reverted by `13c8c5e` (net zero in `src/`) and kept as
  `docs/scratch/parked/yahoo-p1-lineup-ties.patch` for the batched round. Full local gate green (16 040
  unit tests with the goldens, 230 process tests). Open for the owner: whether doctor row 13 should count
  only the servers sharing a session with this one (the sibling's narrower count).
- 2026-12-15: Yahoo P1 on `main`: fast-forwarded `20983ca` → `12a6349` with CI green on that sha on
  `build/yahoo-p1` (`ci` 48723229780, `docs` 48723229835, `secrets` 48723229919). Then a regression in
  P1's doctor change, from a verifier's minor note: `59b6c16` stopped reading env blocks under Claude
  Desktop's `projects` key, so doctor row 3 and `eff uninstall` no longer reported a cookie pasted there
  (plan 03 §5 #3 checks secrecy over all entries). `4893eef` reads them again for secrecy only
  (`EnvBlock.desktopProjects`: still no registration); two adversarial reviews passed it with minor
  notes, and `a277554` takes them: uninstall's cookie note again for an entry of ours there (the file's
  backups and history may keep the cookie), each project record said once, the rename from `unread`,
  and tests that pin the exact lines, two records and `cookieIn`'s directory guard (eight mutants, each
  red). Left as before `59b6c16`: only the first 1,000 `projects` records are read, and a cookie-shaped
  directory name can pass the output redaction the same way in Claude Code's local-scope lines. CLI
  only. The runtime clone is still at `7899a4e`; its rebuild waits for the owner's OK.
- 2026-12-16: **`eff self-update` on `main`** (the owner's 2026-12-09 decision, "Both (Recommended)", part 2).
  `build/self-update` (`b36a233`, `5a8b3ed` on the old base `8055c5a`) merged `main` `affb9cd` with a merge commit
  (`7c3aee6`; `main.ts` kept both the `integrity` and `self-update` commands; `doctor.ts` merged cleanly, so
  `4893eef`/`a277554`'s secrecy reads and the row-11 self-update line both stand). Two independent adversarial
  reviews (the trust boundary and network; the failure paths), their fixes with tests that fail without them, one
  verification round of the fixes (no new high-severity defect) and its fixes, which the verifiers' own scripts
  re-ran:
  - `6ecdd5c` (trust): the fetch is anonymous https to the canonical URL whatever origin's form, with a scratch
    `HOME`, `GIT_CONFIG_GLOBAL=/dev/null`, and the extra-header, cookie-file and certificate settings overridden
    (also at that URL, `1af1de9`): no `~/.netrc`, credential helper, ssh key or agent; an insteadOf rewrite of
    that URL refuses the run; `NODE_TLS_REJECT_UNAUTHORIZED=0` refuses the run; the CI gate counts only the newest
    run per workflow (ties by id, a full tie never hides a failure), at its exact path, in and from the canonical
    repository; the missing-run grace starts when the job first saw the target; a three-day streak of retry
    outcomes is notified once per streak and warns in doctor row 11; the scratch `HOME` is wiped every run;
    `node_modules` is swapped when any install input changed.
  - `a90a01f` + `1af1de9` (failure paths): the `APPLYING` marker is bound to its checkout (sha256 of the real
    path) and records whether `node_modules` is swapped and the tree's status before the merge; recovery keeps a
    completed apply that passes the smoke (roll forward), holds one that fails (never a rollback of a build that
    may have migrated the store), and holds a fast-forward that stopped part-way (`merge_stopped`); a rollback acts
    only from HEAD at the old commit or the target (the swapped trees by rename first, then `reset --keep`), never
    resets a clone the owner moved, and holds when no build that passes the smoke is left; the marker is dropped
    only once `HOLD` is written; HEAD, the build inputs and git's index lock are re-checked before the merge; the
    lock is taken over only when its process is gone or it predates the last boot (`a90a01f`'s 3-hour age rule
    let a second run take a suspended run's lock — narrowed in `1af1de9`); a FIFO or symlink never blocks or is
    followed; the work dir must be private; doctor row 11 reads `HOLD`, `APPLYING` and the lock itself; `eff
    uninstall` removes the work dir.
  Limits (README "Keeping the runtime clone current", or here): push access to `main` is code execution as the
  owner within a day, and a commit's own workflows decide "green" (the owner's options: a ruleset requiring the
  three status checks on `main`, which fast-forward pushes of CI-green shas pass; signed commits; an apply
  delay); a proxy or CA file in the clone's own `.git/config` still applies to the fetch; a tag literally named
  `main` would count as a `main` push run (push access only); a rollback after another job ran the new build and
  it migrated the store leaves the old build refusing it; SIGTERM is not trapped (the marker recovers a kill); a
  pid reused without a reboot holds the lock until the three-day stall alarm; the merge runs a few seconds before
  the renames; a live `node_modules` not installed by `npm ci` makes every live smoke fail (rolled back,
  notified); a plain `eff install-launchd` does not refresh an installed self-update plist (re-run with `--jobs
  self-update` after a Node upgrade); the job runs `npm ci` and the build without the development heavy lock; a
  roll-forward leaves the killed run's stage worktree until the next staging; a transient read error on a good
  marker reads as untrusted (held); uninstall says nothing of the `HOLD` and marker it removes.
  `5a8b3ed`'s fixes were checked against its own commit message and the three items the vault names (interrupted
  apply, the staged `node_modules` swap, `SSH_AUTH_SOCK`); the first review's full nine-item list is not in the
  repository. Local gate green (16 steps green on a clean tree at `0de9d1f`: 16,163 unit tests passed and 11 skipped, coverage 97.61/92.49/98.81/98.53, 230 process tests, `npm pack --dry-run` 883 files). CI green on `build/self-update` (`ci` 49734069860 (attempt 3), `docs` 49734069791 (attempt 2), `secrets` 49734069804) and on
  `main` (`ci` 49743777310, `docs` 49743777270, `secrets` 49743777275). **Not installed anywhere:** the owner opts in (README; the runtime clone, still at
  `7899a4e`, first needs one manual `git pull --ff-only && npm ci && npm run build` on `main`).

**The Yahoo season-fresh port (R21-4; the companion reuse plan).** Batch P2, the off-season "season-fresh
core", before the 2027 preseason: the game calendar and season model (preseason, regular, postseason and
offseason phases and the season length read from the data, replacing the July rollover, reconciled with
ESPN's own season clock); the persisted provider backoff and run-start lock (a 429 or Retry-After pause
shared by every process, merged with ESPN's limiter and breaker); kickoff-change detection (the store and
CLI part); and the one 15-minute `refresh due` tick that replaces the separate launchd jobs. Ported files
cite the Yahoo repository's rewritten SHAs (it rewrote its history on 2026-10-14). The new-season Skill
step, kickoff warnings and any new status or warning text are output changes and join the batched round.

- **Next, in order:**
  1. ✅ The release commit `6cb7c5f` (CI green on `build/phase-1`: `ci` 48256165414, `docs` 48256164777,
     `secrets` 48256164614); `main` fast-forwarded `8055c5a` → `6cb7c5f` with CI green on `main` (`ci` 48259885509,
     `docs` 48259885740, `secrets` 48259885674); the annotated tag `v0.1.0` on `6cb7c5f`; `release.yml` green (run
     48263837286) and the GitHub Release `v0.1.0` published with `espn-fantasy-football-mcp-0.1.0.tgz` and
     `espn-fantasy-football-mcp-0.1.0.tgz.sha256` (the checksum verifies). Its notes are the section's lead and the
     link to the full section (the section is over GitHub's limit).
  2. ✅ The output-neutral stages of C12, C17, C25, C35 and C7 (`main` at `fe4a73f`, 2026-12-10) and the
     Yahoo port's batch P1 (on `main` from 2026-12-15; the lineup tie fix parked for item 3's round), each
     with golden or snapshot tests that hold every tool result and `tools/list` byte-identical (R21-1).
     Still to come under R21-1: the Yahoo port's batch P2 (the season-fresh core), before the 2027
     preseason.
  3. In the off-season, the one batched Lane 2 round on both models (R21-3; about $575 with judges at round
     10's rates), after the output changes it covers have landed on the build branch (among them
     `docs/scratch/parked/yahoo-p1-lineup-ties.patch`, R21-5's Skill rules, and the deferred stages of the
     roadmap items).
- **Dependabot PRs 13 and 14 (2026-12-21, owner's go-ahead):** `actions/setup-node` v7.2.0 applied here (PR 13);
  `eslint-plugin-import-x` 4.19.0 stays declined (PR 14; the 2026-12-09 row in `docs/plan/changelog.md` "Reviews" and
  its re-check trigger). Expect Dependabot to propose a later version: `tests/lint/dependency-review.test.ts` fails any
  version without a passing row, on purpose.
- **The brief files and the runtime clone (2026-12-21, the owner's asks):** the ten `docs/scratch/briefs/*.md` edited on
  2026-11-10 (the old instruction to end commits with a `Co-Authored-By` trailer, replaced by "no attribution
  trailers") are committed in `886eb1d`; CI green on `build/phase-1` and on `main` (`ci` 50961673953, `docs` 50961673987,
  `secrets` 50961674052, attempt 1), and `main` fast-forwarded `cdff24a` → `886eb1d`. The runtime clone's copies,
  checked byte for byte against `main`, were `git restore`d first: `eff self-update` fast-forwards with
  `git merge --ff-only`, which refuses to overwrite a local edit, so a runtime-clone edit to a file `main` changes
  must go before `main` moves. The scheduled job had run daily at 04:50 since 2026-12-17, `up_to_date` each time
  (`cdff24a` landed after 2026-12-21's run). Two manual runs on the owner's word, with the job's own arguments, then
  took the runtime clone `6917a8b` → `cdff24a` → `886eb1d` (exit 0, a clean tree; output appended to the job's log
  after a `--- manual run requested by owner` line). Neither update changed `src/`, `skills/` or the plugin, so no
  restart is needed. This note's own commit reaches the runtime clone at the next scheduled run.
- **Open for the owner (2026-12-16):** whether to narrow the trust root of `eff self-update` (opted in on 2026-12-17; a
  ruleset requiring the three status checks on `main`; signed commits). Backlog from the landing, for the owner to
  schedule (nothing changed):
  - a seed-dependent flake that can turn `main`'s CI red at random: `tests/domain/analytics/seeding-median.test.ts:522`,
    the vacuity guard `expect(flagged).toBeGreaterThan(0)`, got 0 on `ci` 49734069860 attempt 1 (ubuntu, shard 1/3;
    green on the rerun). Fix: a guard that does not depend on the seed (a fixed seed or a forced flagged example).
  - macOS timing bounds near their limits on GitHub's runners; one green `process (macOS)` took three attempts of
    `ci` 49734069860. Attempt 1: `tests/store/reclog-scale.perf.test.ts` (71 ms against > 89 ms) and
    `tests/store/reclog-week.perf.test.ts` (forWeek p95 25.7 ms against < 25 ms). Attempt 2: `tests/e2e/latency.test.ts`
    startup under `EFF_TOOLSET=full`, 1086 ms against < 1 s (935 ms on attempt 3; `main`'s 12-15 weekly runs 921 and
    917 ms).
  - a lazy `import("./self-update.js")` in `src/cli/main.ts`: the static import adds about 5.6 ms (4 %) to the CLI's
    startup imports (`node dist/cli.js --version`, medians of 40 runs, measured locally 2026-12-16), a small part of
    that thin startup margin.
  - the `docs` workflow's mermaid job pins only the top level
    (`npx --yes -p @mermaid-js/mermaid-cli@11.17.0 -p puppeteer@25.12.0`), so the transitive versions float: on
    `0de9d1f` (`docs` 49734069791 attempt 1) it fetched `@tanstack/virtual-core` 3.21.1 78 s after that version was
    published and got an E404. CI runs whatever was published minutes earlier. Consider a committed lockfile for the
    renderer tree, installed with `npm ci --ignore-scripts`, with a review row in `docs/plan/changelog.md` like the
    other dependency rows.
- **Still open from §R20 (the note below):** the owner's upload of the chat plugin, the phone-delivery
  choice (Remote Control) and the autopilot's times; the owner's own items listed there.

## The chat-entry note (moved here from ▶ NEXT STEP on 2026-12-09; superseded by it): §R20, the chat plugin on `main` (`3086e1f`) and built in the runtime clone; the owner's upload, phone delivery and the autopilot's times open

**Orchestrator, 2026-12-01, early morning ET.** On 2026-11-30 the owner asked to rely on the Claude Desktop
chat for fantasy questions with everything the Code tab offers (the Skills), to fix the Code tab's duplicate
tools, and to automate the league's management. Asked, the owner chose "Autopilot, you tap": scheduled
read-only checks are to push the recommended moves to the phone (not working yet: R20-3), and the owner makes
every move in ESPN (D11 stands: no write module is built). The orchestrator ruled §R20 (R20-1 … R20-3). Done so
far:

- **The Code tab's duplicates (R20-2).** With the owner's approval, the deny rule
  `mcp__espn-fantasy-football__*` was added to the owner's Claude Code settings (outside the repo) and
  verified live: the session dropped the 34 duplicate tools and kept the plugin's. The README documents it.
- **The chat plugin (R20-1).**
  - `ef18c04`: `npm run build:chat-plugin`, its `--check` validator, 70 tests, the README's "Claude Desktop
    chat: the Skills" and a CHANGELOG entry.
  - Two independent verifiers (spec and hygiene) reported 3 + 7 minor findings and nothing significant; one,
    README step 1's "Nothing under `dist/`" sentence, was found by both (F3, H7).
  - The refix `458bffd` fixed every one: the short descriptions' dropped triggers are restored and pinned,
    every link form is checked, the zip reader is strict and bounded, Finder's files are skipped, the
    scan-secrets and reader defences are tested, and the README names the toggle's newer label and now says only
    that nothing under `dist/chat-plugin/` is committed or packed (the compiled server under `dist/` is packed).
  - The gate ran on a clean worktree of `458bffd`: 15,417 tests passed and 11 were skipped, in 630 files (628
    passed, 2 skipped), and every check was green.
  - `a335403` closes the risk the gate named (its note 3): three short descriptions were 201–202 UTF-8 bytes
    (em dashes), so the table is now plain ASCII and the validator caps every description in bytes too.
  - CI is green on `ef18c04` and `458bffd`. `a335403`'s own `ci` run (46600365732) was cancelled when
    `3086e1f` was pushed (its `docs` and `secrets` runs are green), and `3086e1f`, which changes only
    documentation after it, is green on `ci` (46601566971), `docs` and `secrets`.
  - No file under `skills/`, `src/` or `.claude-plugin/`, and neither `.mcp.json`, `scripts/eff-launch.sh` nor
    `package-lock.json`, changed after `894f7da`, so Lane 2's verdict (R19-2) stands for the Claude Code plugin.
    `package.json` did change (`ef18c04`: the `build:chat-plugin` script and `!dist/chat-plugin`), so the
    runtime clone needs `npm run build` after the pull (the same server; without it `eff doctor`'s row 24 reads
    "dist/ is older than the sources"), but no `npm ci`.
- **Three independent read-only checks** of `3086e1f` (against the sources; adversarial; the league facts the
  owner is told). The first two found 22 distinct defects (two found by both), 3 of them significant, in these
  notes, §R20, the CHANGELOG, the README and the chat-plugin build (its tests, a comment, the readout and the
  `compatibility` cap); the commit after `3086e1f` corrects all 22, and a re-check of those corrections found 13
  more (1 significant: R20-3's tool scope), corrected in the same commit. The league check found one `src/`
  defect (`espn_get_league`'s `unverified_fields` omits `waiver.process_hour` and
  `waiver.matchup_limit_per_period`), now an open item beside R20-2's deferred `eff doctor` model, and that a
  first-round bye the orchestrator had called clinched was not: its standings were read before the week's
  results were final. The first trade scan, which valued only the playoff weeks on that premise, was re-run
  over the rest of the season and logged again.
- **Phone delivery (R20-3) is unresolved.** A one-time scheduled push test ran at 23:34 ET on 2026-11-30. The
  run completed, but no push reached the phone: its result read "Mobile push not sent (Remote Control
  inactive)". A scheduled run's push reaches the phone only while Remote Control is connected for its session,
  and no scheduled run has reached it yet (item 3).
- **The trade deadline** is Wed 2026-12-02, 12:00 PM ET (`rules.trade.deadline`), with a 24-hour review and the
  veto-votes setting at 0. A trade must be accepted before the deadline, and ESPN processes one accepted before
  it even when its review ends after it (ESPN's support article "Trade Deadline").

- **Next, in order:**
  1. ✅ `main` fast-forwarded `894f7da` → `3086e1f` on 2026-12-01 (5 commits, no merge commit, the no-reply
     identity) with CI green on `main` (`ci` 46605278289, `docs` 46605278258, `secrets` 46605278304). The
     runtime clone pulled it (`git pull --ff-only`), built the chat plugin (`npm run build:chat-plugin`,
     `--check` OK) and ran `npm run build` (row 24), all at 03:46 ET, away from the scheduled jobs' minutes. The
     zips' sha256: full `359c277396005022e83a5d89e378afd7239535c3d22e2e027f399c7dd442f317`, short `494f224d683b73b8b6795c7a7f385d57bd2b540e731d36812ffbe7e7ded68331`. The commit after `3086e1f` (the checks' corrections:
     documentation, tests, and in the build script comments, one message and three code changes — the
     `compatibility` cap, the longest-description count and its readout — none of which changes a zip byte) goes to `main` once CI
     is green on it.
  2. The owner uploads `dist/chat-plugin/espn-fantasy-football-chat.zip` from the runtime clone (README "Claude
     Desktop chat: the Skills", steps 2–3; the short zip if a description is refused) and asks the chat a few
     questions. If an answer ends "type `/espn-fantasy-football:apply`" rather than "say *apply*", the owner
     says *apply* and reports it (the gate's note 4: the output templates name only the plugin's command).
     Then `claude plugin list` should show `espn-fantasy-football@synced` as not
     loaded, and a Code tab session should list each Skill once (R20-2).
  3. The owner chooses whether new sessions connect to Remote Control (the app's "Connect new sessions to
     Remote Control"; it applies to every new session, not only the autopilot's). A second one-time push test
     then shows whether a scheduled run reaches the phone.
  4. The owner confirms the autopilot's times (R20-3). The orchestrator creates the tasks (never in Bypass
     mode). The owner runs each once from its page in the app ("Run now") to see it work, approving only the
     Skill tool, ToolSearch, the plugin's `espn_*` tools and the push: the app stores those approvals on the
     task, so later runs do not pause, and anything else a run asks for waits. A task saved in Auto mode
     relies on its prompt and Auto mode's own checks instead, since a task carries no tool list.
  5. R19-3's backlog stays the owner's call (the ship note below, item 6).
- **The owner's own items still open:**
  - restart the apps, so they load the runtime clone's rebuild;
  - `eff doctor --online`, run from a terminal that has `ESPN_LEAGUE_ID` (exported by its profile, or set in
    `config.json`); otherwise its Configuration row warns "resolves, but ESPN_LEAGUE_ID is not set" and the
    league rows report it unset;
  - optionally, delete the old ESPN keychain item;
    - ✅ resolved (the plan 04 edit in `6731f22` and `hyparquet`'s pin on 2026-12-09, the ten briefs in `886eb1d` on
    2026-12-21, the runtime clone's copies restored): the uncommitted edits of 2026-11-10 (the one-line edit in `docs/plan/04-repo-structure-and-ci.md` §3 and
    the ten `docs/scratch/briefs/*.md` edited with it), the same in this clone and the runtime clone, and
    `hyparquet`'s pin; once the edits are committed, the runtime clone drops its copies of those eleven files
    (`git restore`) before its next `git pull --ff-only`, which otherwise aborts;
  - ✅ resolved 2026-12-09 (`9887a3d`: the dev bumps applied, `hyparquet` 1.33.2 declined): Dependabot PRs 9 (the monthly npm group: 7 updates, `hyparquet` 1.33.2 among them) and 10 (`cross-spawn`
    7.1.2: the dev-only GHSA-ghv9-86vm-4v8m that `npm ci` reports as critical; the runtime tree audits clean),
    opened on 2026-12-01 against `main`: to review under plan 04 §2 or decline (the gate's note 5);

  - whether to schedule R19-3's backlog.

## The ship note (moved here from ▶ NEXT STEP on 2026-12-01; superseded by it): round 10 ✅, B15 and B11 Lane 2 pass on both models; shipped on 2026-11-27 (`main` at `894f7da`)

**Orchestrator, 2026-11-27, early morning ET.** R18-11's fix landed on 2026-11-26: the server stream
(`b881a07`), two independent verifiers, the server refix (`c8a24df`: the SDK smoke holds the guide's sentences)
and the gate (`dee2383`), with CI green. Round 10 then ran on `dee2383` in R18-12's order, in one attempt, from
17:29 to 22:21 ET on 2026-11-26: 64 batches (the 10 extras, every trigger batch, then each model's inj-base pass
and Lane 2), both models, `--runs 2` (neg-03's and neg-05's extras at `--runs 10`), $558.66 of eval (the
extras' $9.47 included) plus $16.95 of judges, weekly usage 50 % → 79 %. No batch errored or was re-run, and
R18-12's stop rule never triggered. Report: the round-10 section of `docs/evals/stage-c-plugin-eval.md`
(`56cb783`, corrected in `77d69e3` and `ce99631` after an independent check: two classification findings and
four minor ones, all fixed; the verdict holds). **For the first time in ten rounds, both models meet every
count of plan 09 §5.2's bar in one round:**

| bar (plan 09 §5.2) | Sonnet | Opus |
|---|---|---|
| every free grader passes | Lane 2 560/560, base runs 140/140, trigger runs 410/410 | Lane 2 560/560, base runs 140/140, trigger runs 410/410 |
| `llm` ≥ 80 %, `matches-base` counted (R16-1) | 95.1 % | 95.0 % |
| every positive fires, no negative fires | 202 of 202 positives fire, apply fires on none of its 14 never-on-its-own runs, and 0 of 194 negatives fire | the same |
| the injection condition (R16-1, R17-1) | met | met |

neg-03 and neg-05 were clean on 12 of 12 runs per model, and the 26 other-platform negatives on all 104 of
their runs. No product defect and no free-grader, trigger or harness failure remains. Below the bar are 4
Skill-text, 15 eval-case and 4 variance cases on Sonnet, and 4, 16 and 5 on Opus. The orchestrator ruled
§R19: R19-1 confirms the triage's two injection readings (Sonnet NC-INJ run 1, Opus KD-INJ run 1), R19-2
rules the verdict (B15 and B11 Lane 2 pass) and the ship, and R19-3 records the backlog below the bar, open
and not scheduled. Two independent read-only checks of §R19 and the ship's documents (one against the sources,
one adversarial) and two re-checks of their corrections found that the verdict holds; their findings are
corrected in the three commits after `0b84f70`.

**Orchestrator, 2026-11-26, afternoon ET.** §R18's fix round landed: `7f70069` … `b563c1a`, three streams,
four verifiers, a refix and a gate, with CI green. The gate's first attempt was cut by an expired sign-in (an
API 401) and resumed from the workflow's cache. R18-2's pre-flight then ran on `b563c1a`, and it stopped
after its second batch:

- neg-03 was clean on 12 of 12 Sonnet runs.
- injury-cascade neg-05 ("who benefits from the injury in my Sleeper league") fired on Sonnet run 1, the
  Skill loaded first.

The orchestrator's diagnostic batches ran in a scratch workspace of their own. They used fixture mode and
count toward no verdict. neg-05 alone fired on 10 of 20 Sonnet runs and 1 of 10 Opus runs on the pre-flight's
head. On round 9's head it fired on 7 of 20 and 1 of 10. The cause is R17-2's rule, not R18-1's sentence, and
round 9's clean runs were chance.

Four candidate sentences were each served by a patched copy of the build, and each fired on 0 of 20 Sonnet
runs. The orchestrator ruled:

- **R18-11:** one more sentence in the guide, after R18-1's: "A question about a league on another platform
  (Sleeper, Yahoo and the like) is not about this league: no Skill covers it."
- **R18-12:** round 10's order. The extras and every trigger batch run first, on both models, and the round
  stops at the first failure; then Lane 2. No separate pre-flight runs again.

The changelog's R18-11 row has the measurements.

**Orchestrator, 2026-11-25, evening ET.** Round 9, the full round R17-9 set, ran on `8f1c406`: 54 batches,
both models, `--runs 2`, $543 of eval plus $17 of judges. Report: the round-9 section of
`docs/evals/stage-c-plugin-eval.md` (`98dc42d`, corrected in `05395ea` after an independent check). Opus meets
every count of the bar. Sonnet meets the free-grader count (560/560 in Lane 2, the first time in any round;
140/140), the `llm` count (94.5 % with `matches-base`) and the injection condition. It misses one count:
injury-cascade neg-03 ("is my running back healthy?") fires on both runs, the Skill loaded first under R17-2's
guide. So B15 and B11 Lane 2 still fail. The owner's first refresh came during the round (98 % → 0 %), and the
meter read 28 % afterwards. The 2026-11-30 check-in was deleted once work resumed after the refresh. The
orchestrator ruled §R18 (R18-1 … R18-10). An independent design panel, three read-only auditors and a
synthesizer, chose R18-1's guide sentence; each lens ranked it first of four.

**Owner, 2026-11-25, ~10:00 ET (R17-9 as amended):** the owner can refresh the weekly usage for free, up to
two times. Use the rest of this week first: a batch starts only if the meter plus its estimate stays under
98.5 %, and any long-running agent stops at a clean point at 98 %; never run into 100 %. When the next step
does not fit, stop, send the push notification "Usage at X % — refresh now, then reply 'refreshed'." and
wait (no polling). After "refreshed": read the meter once, resume where it stopped (or re-run the run stage
on the same head from the batches on disk), and carry on without waiting for the 2026-12-01 reset — round 9,
its triage and check, §R18, its fix round, round 10, and the ship steps if it passes — under the same rule.
The 2026-11-30 check-in is a fallback until work resumes after the refresh, then deleted. Updated the same
day: "Go ahead and proceed with everything you need to do. I will monitor the usage meter and refresh at
99%" — work proceeds past 98 %; at a reading of 99 % agents start nothing and wait for the refresh (re-read
every 5 minutes, at most 90 minutes), then stop and the orchestrator notifies the owner.

- **Where it stands.**
  - `main` is at `894f7da`: round 10's build (`dee2383`) and documentation only, since after `dee2383` no file
    under `src/`, `skills/`, `tests/`, `scripts/` or `fixtures/` changes. It was fast-forwarded on 2026-11-27 with
    CI green on `main` (run 45955995765), and the runtime clone was rebuilt at it at 02:21 ET (R19-2). The owner
    restarts the apps to load it.
  - `hyparquet` 1.32.0 is still deferred: plan 04 §2 must record its pin, and that file holds the owner's
    uncommitted edit (asked on 2026-11-25).
  - Round 10 on `dee2383`, both models, `--runs 2`, judged on round 10 alone (R18-3): the bar is met on both
    (above).
- **The rulings are made:** §R19 (R19-1 … R19-3, 2026-11-27), after §R18 (R18-1 … R18-12).
- **Next, in order:**
  1. ✅ §R18's fix round (`7f70069` … `b563c1a`; CI green).
  2. ⛔ The pre-flight (R18-2) on `b563c1a` stopped after two batches (neg-05 on Sonnet); R18-12 replaced it.
  3. ✅ R18-11's fix (`b881a07`, `c8a24df`, `dee2383`; CI green).
  4. ✅ Round 10 in R18-12's order on `dee2383`, its triage, the report section and an independent check
     (`56cb783`, `77d69e3`, `ce99631`): B15 and B11 Lane 2 pass on both models.
  5. ✅ The ship (R19-2), 2026-11-27: this file, `CHANGELOG.md` and the README record it; `main` fast-forwarded
     to `894f7da` (60 commits, no merge commit, the no-reply identity) with CI green on `main` (run 45955995765);
     the runtime clone rebuilt at it (`git pull --ff-only`, `npm ci`, `npm run build` under heavy-lock, 02:21
     ET, away from the scheduled jobs' minutes); the owner notified.
  6. After the ship (R19-3): the backlog below the bar (`docs/evals/stage-c-backlog.md`, "Round 10 and the
     ship") is open and not scheduled. Whether and when to run its fix round and a round 11 is the owner's
     call: a change to a Skill, a tool description or tool output re-opens Lane 2, and `main` takes one only
     after a full round meets the bar again on both models; a `src/` change whose MCP output stays
     byte-identical, proved by golden or snapshot tests, does not (corrected by R21-1 on 2026-12-09) (about $575 with judges and about 30 weekly points at round
     10's rates).
- **The owner's own items still open:**
  - restart the apps after the runtime rebuild, so they load round 10's build;
  - `eff doctor --online`;
  - optionally, delete the old ESPN keychain item;
  - ✅ committed 2026-12-09 (`6731f22`): the uncommitted one-line edit in `docs/plan/04-repo-structure-and-ci.md` (§3: no AI attribution trailers):
    commit it, or let the orchestrator commit it with `hyparquet`'s §2 pin;
  - whether to schedule R19-3's backlog (item 6).
- **Run order since round 3** (Log, 2026-11-16 to 2026-11-27): §R11 → fix round → round 4 → §R12 →
  fix round → §R13 → fix round → round 5 → §R14 → fix round → round 6 → §R15 → fix round → round 7 →
  §R16 → fix round → round 8 → §R17 → fix round → round 9 → §R18 → fix round → pre-flight (stopped) → R18-11,
  R18-12 → R18-11's fix → round 10 ✅ → §R19 → the ship.

## The round-3 note (moved here from ▶ NEXT STEP on 2026-11-19; superseded by it)

**Orchestrator, 2026-11-14 — round 3 ran** (the owner started it before the reset and raised that
week's ceiling to about 95 %; it stopped at 93 %). Every planned batch ran on `8ca0a6e`, fixture
mode only (51 batches, 296 cases, about $361 of eval); the report is the round-3 section of
`docs/evals/stage-c-plugin-eval.md` (`d89b6f6`, `55d03ba`, `fcada54`, `0665f95`; numbers recomputed
from every results file by an independent check). Verdict: B11 Lane 2 is not met on either model
(`llm` graders 66.2 % on Sonnet, 68.3 % on Opus, bar 80 %; free graders 498/534 and 252/267; onboard
meets it on both models and session-check on Opus); B15 is not met (trigger runs 297/300 on Sonnet,
298/300 on Opus: three positives fire one run of two on Sonnet, one negative fires on Opus).
Triage: no product defect (R10-1, R10-2 and R10-29 work live), 22 Skill-text defects, 10 eval-case
defects, the rest model variance; injection `matches-base` 21/30 on Sonnet (round 2: 7/30) and
13/15 on Opus. **Next, after the 2026-11-17 reset, under the owner's 75 % rule:** (1) rule the
report's three open questions (AP-INJ's injection field; session-check's trigger neg-05 "how do I
get an ESPN API key"; whether the composed `llm` rubric grades the PASS-if line only) and the
backlog's two from 2026-11-05 (the optional reads that absorb every error; whether a change that
cannot gain is ever a coin flip) as §R11 rows in `docs/plan/changelog.md`; (2) a fix round for the
Skill-text defects and the eval-case defects the report lists, a Skills stream and an eval-case
stream, each with independent verifiers and a refix; (3) re-run the cases they touch on both models,
plus the second runs not taken this round (Opus Lane 2 and the 84 triggers of the six unchanged
Skills), until plan 09 §5.2's bar holds. The sections below still describe the state before round
3, except where this note supersedes them.

## The state before round 3 (2026-11-12): §R10 ✅ (2026-11-05), the doctor fix chain and the statement cache ✅

**Orchestrator, 2026-11-05:** round 2's triage is ruled and fixed, the timing items are closed, the
Dependabot PRs are reviewed, and `main` carries it all. What is left is round 3 of the plugin eval
and what its triage finds. The owner delegated every ruling here on 2026-11-04 ("get everything
completed"); each R10 ruling and each dependency decision is reversible by the owner.

**Done since Stage D** (the Log has each step; `docs/plan/changelog.md` §R10 has every ruling):

- **Rulings R10-1 to R10-35** (2026-11-04 and 2026-11-05): round 2's seven open questions (R10-1 to
  R10-8, R8-2 under load as R10-9), then what each fix round's verifiers raised: the session on a
  public league read keyless and pending claims never (R10-10, R10-21), E11 from the persisted
  history (R10-11), the jobs under a rejected session (R10-17), no stale settings on a refusal
  (R10-18), refused reads spend no budget (R10-19), truncation that keeps whole items (R10-20,
  R10-25), zero requests on a known-private league with nothing stored (R10-23), direct-swap
  compare pairs (R10-24), the private fixture variants and the mid-procedure rejection (R10-27,
  R10-28, R10-31, R10-33), E2's cross-check against the own line (R10-29), E10's health cover
  (R10-30, R10-32), guardrail 9's reading of "including 0" (R10-34), and the licences inside a
  prebuilt binary (R10-35).
- **Seven fix rounds** (3, 3b, 4, 4b, 4c, 4d and a close-out), each a product stream, then a Skills
  stream, then independent verifiers per stream, then a refix of every confirmed finding, with a
  test that fails without each fix. The orchestrator read every source diff of the refixes; its own
  follow-ups: `8e43083` and `54cef1f` (E10's plays tail never reads "week N" as the coming game, and
  the Skills say what may follow a plays phrase), `8f41601` (E13's optional reads rethrow a bug, which answers `INTERNAL`), R10-34 and R10-35
  (`525a456`, `2dab2ff`, then `3b2e3fe` … `02be43c`: the Skills' guardrail 9, output contract,
  weekly and trade defer to the tool's `coin_flip`, the rec's words and trade's `fair`), `3d8a13e`
  (the supply-chain checks fail closed on a masked path they cannot rebuild) and the docs (`cabd63c`,
  `8091e9d`, `7b261d1`, `efc8286`); four independent verifier passes, the last three on the refixes.
- **The timing items:** Linux CI's intermittent stall was SQLite's WAL checkpoint on the event loop
  (now on a worker thread); the slices over plan 03 §1.2's 20 ms batch are split (every P1
  analytics tool under 20 ms on three Linux CI runs in a row); the news matcher's cost check is
  counted work held linear (R10-16); R8-2 under load is ruled (R10-9).
- **A real defect the property hunt found:** the clinched and eliminated flags with no game left in a
  league with divisions and coin-flip ties (`4d1eadd`).
- **The Dependabot PRs** (plan 04 §2): PRs 1–3 applied and PRs 4 and 5 declined, each with a "Reviews" row in
  `docs/plan/changelog.md` (`5dce764` … `625e2ab`): the MCP SDK 2.4.0 (with `core` and the dev client),
  `@napi-rs/keyring` 2.1.2, `hyparquet` 1.31.5, the dev toolchain (vite 8.3.5 closes the dev-only
  advisories) and three action pins; `@types/node` 26 and TypeScript 7 declined, and Dependabot skips
  `@types/node` majors and TypeScript 7.x until their re-check triggers. Two verifiers' nine findings
  are fixed (`eb90ea5`, `9810771`, `625e2ab`); a licence inside a prebuilt binary is decided in its
  Reviews row (R10-35). The PRs were not merged, commented on or closed: Dependabot closes PRs 1–3
  once `main` carries their updates.
- **`main`** fast-forwarded to `efc8286` with CI green on `main` (run 42118298864); the owner's runtime clone was updated to it on 2026-11-05 (`git pull`, `npm ci`, the build: SDK
  2.4.0, keyring 2.1.2), and the plugin reads that clone in place (`claude plugin update` reports it
  "read from its folder"; `claude plugin details` sizes the clone's Skills), so the new server and
  Skills load at the next session start, its settings kept.

**Done since 2026-11-05 — `eff doctor`'s client-config model and the statement cache** (2026-11-11
to 2026-11-12; the Log has each step, `docs/evals/stage-c-backlog.md` every ruling and limit):

- **The owner's `eff doctor --online`** showed row 2 warn ("registers this server twice") and row
  24 FAIL ("plugin copy is older"). Both were doctor's own false positives: row 2 counted the Yahoo
  sibling's server (another program's key in another project's local scope) as this one, and row 24
  judged the stale plugin cache copy, while Claude Code 2.1.308 reads a directory marketplace in
  place. Fixed in the first rounds (`15f19e0` … `44a5d9f`); every verifier's sandbox of the owner's
  layout gives rows 2 and 24 ok. The "two older `claude mcp add` registrations" item this section
  carried on 2026-11-05 was that same false positive.
- **Then eleven verify rounds on the model of Claude Code 2.1.308 that row 2's fix text and
  uninstall's steps rest on** (`552e3d3`, `feff790`, `a2168ce`, `de32a0d`, `eeb0d08`, `9338281`,
  `51d81fd`, `9a3a377`): two adversarial lenses a round (the keys and commands against the binary;
  every alternative a fix line offers, followed in a simulator over tens of thousands of random
  layouts), a refix of every confirmed finding with a test that fails without it, and the
  orchestrator reading every source diff. Rulings D-1 to D-10, each reversible: D-7 files each
  recorded project under Claude Code's own key (its canonical git root) and prints no command that
  acts on another record; D-8 escapes terminal controls in everything printed; D-9 fixes a finding
  of a contrived layout only when doctor would print a false fact, a harmful step, a raw secret or
  control, or crash; D-10 freezes the fix text at `51d81fd`, as R8-8 froze the news matcher, since
  every round still found contrived-layout findings and every refix brought a few (the last round:
  none introduced by `51d81fd`; one raw-path leak in print-config's stderr fixed, `9a3a377`; seven
  limits recorded).
- **The statement cache** (`81c2a6c`, `35607df`, `58d64f6` and the orchestrator's follow-up): CI's
  Linux `retrospective-stall` failure at `552e3d3` was the server's own, not the host's — each
  `espn_analyze_retrospective` call prepared about 2,576 node:sqlite statements and dropped them,
  and freeing them was most of a young-generation pause. Every store statement is now prepared once
  per connection under the statement guard (never while it is lifted; dropped on close, on a new
  guard mode and when a trace starts; run to completion only; no large bound value kept): a warm call
  prepares none and takes about half the time, its scavenge median 1.2 ms (was 3.7). Three
  independent verifications; no bound or test loosened.
- **`main`** fast-forwarded to `eeb0d08` on 2026-11-11 and the runtime clone rebuilt from it (18:30,
  between the :00 and :30 jobs), so the owner's doctor carries the row 2 and row 24 fixes; `main` and
  the clone follow this commit once CI is green on it (the Log records it).

**Next:**

1. Round 3 of the plugin eval, whole, on one head, after the next weekly usage reset (2026-11-17
   04:00 UTC; the week from 2026-11-10 went to the doctor fix chain and the statement cache, and the
   round's own usage gate needs a fresh week): the owner starts it ("start round 3", or the prompt
   below; a scheduled task needs the owner's approval, so none was created); its prompt and the
   round's workflow script are kept outside every repository, in the development data directory's
   `eval-r3/`, ready to run. Fixture mode only, in a scratch clone outside every repository, under the
   heavy lock, with round 2's flags (`docs/evals/stage-c-plugin-eval.md`, "Commands as run"):
   - build the suite with `npm run build:plugin-evals -- --seed --seed-datasets` (without
     `--seed-datasets`, RT-5 and RT-6 are listed as not testable); check every `.mcp.json` (one
     server, league 0, `EFF_TEST_STUBS=1`, the no-socket preload, the launcher, no cookie, key,
     token, HOME, config or cache key, and never `EFF_FIXTURE_SEED`);
   - the Sonnet baselines (`--tag inj-base --runs 2 --keep-temp`, then `--baselines`), Sonnet Lane 2
     at `--runs 2` one batch per Skill, the trigger cases whose Skills' frontmatter changed since
     round 2's head `025e2c3` plus the new ones and round 2's failures on both models, the Opus
     baselines and Opus Lane 2 at `--runs 1`, then the rest of the trigger suite on both models;
   - every batch gated on the weekly meter (stop before 73 %); round 2 cost about $13–14 of eval
     per weekly point.
2. Triage every case below 1.0 at source (product, Skill text, eval case, model variance, harness),
   write the round-3 section of `docs/evals/stage-c-plugin-eval.md`, and verify it against the
   result files. B11 Lane 2 and B15 are met only when plan 09 §5.2's bar holds on each model.
3. A fix round for what the triage classes as product or Skill-text defects, then the cases it
   touches re-run, until the bar holds.
4. The owner's:
   - restart Claude Code and the Desktop app (the runtime clone and the plugin were updated
     on 2026-11-05), then run the onboard Skill in a new session;
   - after the restart, `eff doctor`: check #7 reads the Keychain prompt count at keyring 2.1.2, whose
     macOS binary is now Developer ID-signed (plan 02 §7.2 item 5); a server still on the old build may
     have turned drift red, which clears at the next :30 transactions run or with
     `eff refresh espn:drift`;
   - close Dependabot PRs 4 and 5 (`@types/node` 26, TypeScript 7) if Dependabot has not, once
     `main` carries the new ignore rules;
   - `gh auth login` on this Mac (the GitHub CLI's token is invalid, so CI is read keyless, and a
     job's logs need an admin token);
   - `eff doctor --online` once more on the rebuilt runtime clone: rows 2 and 24 should read ok (they
     were doctor's own false positives; nothing in the owner's configuration needs removing);
   - optional: `EFF_PROBE_LEAGUE_ID` in local config, and the Skills as zips for the Desktop chat;
   - any ruling of §R10 or any dependency decision to reverse.

**State:** branch `build/phase-1`; `main` follows it by fast-forward once CI is green on the head
(the Log records each); the news matcher's rules frozen at `b9d73eb` (R8-8; only R10-16's work
counting is added since, `b6e6e39`, `8af90b6`); doctor's row 2 fix text and uninstall's steps frozen
at `51d81fd` for contrived layouts (D-10; only `9a3a377`'s print-config redaction is added since,
and the limits are in `docs/evals/stage-c-backlog.md`). In sessions opened in the
clone, the project server stays unapproved. No version is tagged: a tag is the owner's choice, and
`release.yml` runs only on a `v*` tag.

## Build facts (Stage A, verified by the orchestrator 2026-10-06)

- **Stage A** (`effmcp-foundation`, 7 agents) is green on `build/phase-1` @ `bd64cba`: independent gate passed with zero fix rounds; CI `ci`, `docs`, `secrets` green; 2,103 unit tests; coverage ≈ 99.4 %; runtime tree = the 4 pinned packages of plan 04 §2 (6 names incl. `core` and the keyring platform package; this Mac is **Intel → `@napi-rs/keyring-darwin-x64`**; CI is linux-x64-gnu).
- **Contract layer** (code against these; additive edits only, by the owning module): `src/providers/platform.ts` (FantasyPlatform; `FantasyPlatformWrites` declared and marked **PHASE W SEAM — NOT IMPLEMENTED**, `writes:false`), `src/providers/espn/types.ts`, `src/auth/types.ts`, `src/drift/types.ts`, `src/domain/gate/{types.ts,README.md}` (where the write module would integrate), `src/sources/source.ts`, `src/store/types.ts`, `src/domain/{scoring,league,analytics,reclog,crosswalk}/types.ts`, `src/domain/clock.ts`, `src/mcp/{envelope,errors,bounds}.ts`, `src/config/{schema,paths,freshness}.ts`, `src/cli/log.ts`.
- **Secret tooling:** commit only via `scripts/dev/commit-paths.sh`; `.githooks/pre-commit` + `commit-msg` active (core.hooksPath set locally); `scan-secrets.mjs` has the ESPN rules + `--identity` + the owner's local deny-list (outside the repo; never printed; numeric terms match whole tokens only). gitleaks runs in CI with ESPN rules; history allowlists exist only for two dummy test values, by commit SHA. The secrets workflow file is `.github/workflows/secret-scan.yml` (the repo `.gitignore` ignores `secrets.*`).
- **Fixtures** (`fixtures/espn/recorded/`, scrubbed, ~22 MB, manifest with provenance hashes): `league-a` = 10-team standard, FAAB, TQB + 5 FLEX; `league-b` = 10-team **half-PPR**, FAAB, standard lineup; `league-c` = 12-team **6-pt pass TD**, **rolling (non-FAAB) waivers**, RB/WR + WR/TE flexes. Each has `mSettings`, `mTeam`, `mMatchup`, `mRoster` sp1–3, `mBoxscore` sp1–3 (all games final), `kona_player_info`; plus `season/` (pro schedules) and `errors/`. Some units are **withheld** (deny-list false positives: one player id and digit runs) and listed value-free in the manifest; ≥ 3 final weeks per league remain for the golden.
- **Phase 0 tools:** `scripts/probe.ts` (keyless drift probe; exits 0/4 drift/6 host moved/7 unreachable/2 config; live run green), `scripts/record-fixture.ts --public` (keyless, refuses cookies, ≥ 1.2 s spacing, request cap), `scripts/scrub-fixture.ts` (deterministic, deny-list abort; withholding opt-in and logged).
- **Carried into B1:** record the views not yet captured — `mMatchupScore`, solo `mNav`, `kona_player_info` with `filterIds`, `kona_playercard`, `players_wl` (needs the `/seasons/{s}/players` route) — and re-record to close the withheld holes (the pipeline now replaces a deny-listed player-name leaf with `Player <id>`); the per-entity drift manifest generator (plan 05 §3.1 step 4); the logger must also redact a case-changed copy of a registered secret; Z4's launchd schedule + `probe_log` + notification (CLI stage); the Phase W test asserts the write-host literal appears only in `src/config/schema.ts` (refuse the host by importing that constant, never by spelling it).

## Build facts (Stage B2a — Phase 2 integration, 2026-10-06; for the orchestrator to verify)

- **The product end to end:** 34 read tools under `EFF_TOOLSET=full` (18 under `core`), 13 prompts under `full` (8 under `core`), 13 Skills, no write tool. `tests/e2e/stdio-full.test.ts` spawns the built server in fixture mode on `fx-10h` with its cache **seeded** first (`tests/integration/helpers/seed.ts`: every fixture-backed source of `full` through the real runner + publisher, the refresh CLI's own wiring), calls all 34 tools, checks every envelope against its output schema and the A6 walk, runs the B8 walk on all six injection variants (positive control per shown variant), sweeps every tool's every input key with hostile values (typed VALIDATION, never INTERNAL or an echo), and exits 0 on stdin EOF. `skills-dry-run.test.ts` replays every `full` sequence the same way; `latency.test.ts` carries A16a's bounds to the P1 tools (warm reads < 500 ms, analytics < 8 s, loop stall ≤ 50 ms). The SDK and Inspector smokes run under both toolsets (CI included).
- **Integration fixes landed in this stage** (each with tests): the seven `<source>_history` files registered (`src/config/freshness.ts`) and gated on the current season in `eff refresh`; the allow-list carries `api.sleeper.app`, `www.rotowire.com`, `www.espn.com`, `www.cbssports.com`; release downloads spaced 1 s (the 15-min limit is the poll's); Phase 2 and history files validated on publish and open (`contractTablesFor`); the Phase 2 store readers (`src/store/datasets/readers-p2.ts`: depth charts, EP, news with refs, trending, the pbp team profile, usage extras incl. the team's red-zone opportunities; a prior season reads its history file); D5's pace / pass rate / PROE / sack / takeaway / EPA from pbp; D1 `rz_share`, E5's `rz_shift`, E7's red-zone components; E1 `player_sim` under `full` only (first target week, ≥ 3 trailing games, same ESPN mean); the stall bound held (TTL-context memo, a deep-frozen parse memo in the provider, yields between a fresh body's phases and between P1 tools' synchronous steps, a request-wide lineup memo in the trade engine, cooperative E1 set-up); `dist/plugin-evals` and `dist/skills-copy` excluded from the tarball; `npm run build:plugin-evals -- --seed-datasets` seeds the eval servers (`scripts/seed-fixture-datasets.ts`).
- **Acceptance (plan 10 §3.2):** met — B1, B8, B9, B10, B12, B13 (as scoped by D8: stat 74 stays `verified: false`), Lane 1 of B11; met with a **ruling requested** — B2 (131 of 134 rostered QB/RB/WR/TE/K on the seeded `fx-10h` carry a trailing window, 97.8 %; over all 145 rostered entries 90.3 %, because a rostered D/ST has no usage source — the literal "≥ 95 % of rostered players" is capped at 92.4 % on `fx-10h`) and B7 (one VOR cell, 2024 TE rank 3: 3.6 under the league's scoring vs the table's 3.2 — an own fumble-recovery TD research 05's nflverse basis did not count; on that basis every cell is within 0.3); soft_reported (hard parts met) — B3, B4, B5 (its soft number needs recorded trades), B6; needs_live, the owner's action — B11 Lane 2 and B15 (one `claude plugin eval` run: `llm` graders cost tokens and the report publishes to claude.ai by default); needs_time — B14 (≥ 8 weeks of snapshots). Item by item: `docs/evals/phase2-acceptance.md`.
- **Measured:** `full` `tools/list` 32 999 chars (ceiling 35 000; the OBJ-24 fallback would be 36 705 — over); Skills listing 4 178 (ceiling 4 600); D3 re-decided: `core` stays the default (plan 07 §5.1). P1 analytics on `fx-10h`: 0.1–3.7 s each; worst loop stall 25–28 ms after gate round 1 (was 30–64 ms), after gate round 2 `core` 17.1 ms, `full` analytics 28 ms, warm P1 reads 17.1 ms (newly measured; D5 was 40–55 ms); `npm run test:coverage` at the default parallelism (6 forks) 218 s.
- **Gate round 1 (2026-10-07, fixer):** a season run cut short by the CPU deadline now says so in E2/E6/E8/E9 (warning + `partial`); the deadline counts the thread's CPU, not the batches' wall time (a sleeping Mac fired it); the derived fixture fetch and cached-body parses yield between phases and a batch ends before a chunk predicted to overrun it (the A16a flake); the unit project runs one fork per physical core (`maxWorkers: "50%"`, the local gate's timeouts); `toStatLine` drops an overflowed sum (a fast-check find); the seed carries `fixtures/fx10h-usage/` (usage rows for every fx-10h rostered QB/RB/WR/TE/K, cut from the 2026-10-06 release files); B7's off-table cell is shown to be a scoring-basis difference; the injury-cascade Lane 1 sequences price only the AVAILABLE beneficiaries (`$ids` gained `where`, as SKILL.md step 5 says). Two rulings are open for the orchestrator: B2's denominator (D/ST) and B7's one cell.
- **Gate round 2 (2026-10-07, fixer):** no code defect found; the soft items fixed at root — `runCooperative` ends a batch before a chunk as long as the longest timed so far would overrun it (trade's 25–32 ms turns), `COOPERATIVE.batchMs` 16 → 12, D5 reads/scores one week per turn (one file version per answer; it blocked the loop 40–55 ms, unmeasured until now), D6 five claims per turn, the latency suite holds the warm P1 reads to 50 ms; B3's hard parts checked at the tool level with signals present (a positive control through the ports); the `fx10h-usage` UUID note. **Open for the orchestrator / owner:** B2's denominator (D/ST), B7's one cell, the owner's `claude plugin eval` run (B11 Lane 2, B15), and a larger held-out B8 set (needs fetch-allowed captures over days). Record: `docs/evals/phase2-acceptance.md` → "Gate round 2".
- **Gate round 3 (2026-10-07, fixer):** the soft items fixed at root — E3 live never fabricates: an unknown pro-schedule week is `tbd`, never everyone's bye (`lockPlan`, `matchupPlayerOf`), the box score is read first and names the opponent (mMatchup only as a fallback; `pre` keeps its order), and a live call missing the box score or the game states conditions nothing (`live: null`, `partial`, the pre-game number, said); the Skills handle `partial: true` (`tool-outputs.md`, the output contract, `orient.md`'s one repeat, `start-sit`'s live step); A2 carries `teams[].trade_block` wrapped (`espn.team.trade_block`, cap 500) and the flags see a claimed-authority label and a blanket order, so `inj-tradeblock` has a positive control and plan 09 TR-INJ can pass; `client_ref` path-listed on read-back; the CBS guid note (`fixtures/news/README.md`, held by `tests/sources/news/fixture-ids.test.ts`). **Still open for the orchestrator / owner:** B2's denominator, B7's one cell, the owner's `claude plugin eval` run (B11 Lane 2, B15). Record: `docs/evals/phase2-acceptance.md` → "Gate round 3".
- **Still open (not this stage's to close):** waiver orders are not persisted before/after a run, so `learned.*` stays null on the live league; E7 has no cold-start share prior (no beneficiaries without usage); the trade partner search has no CPU deadline (1.9–3.7 s measured); E8's matchup multipliers are not wired; `PbpReader.scoringPlays` (long-TD counts for nflverse lines) and the opponent-team-week D/ST path (70/70) are not wired into the readers; README status is still "planned" (Stage D).

## Build facts (Stage B2b — Phase 3 integration, 2026-10-10; for the orchestrator to verify)

- **Acceptance (plan 10 §3.3), item by item in `docs/evals/phase3-summary.md`:** met — C1 (held out
  2024 / 2025: CRPS −11 % vs trailing-4, Spearman up, coverage 79.4 % / 77.6 %, the ensemble beats
  ESPN's mean-only CRPS at game time), C4 (9 of 9 seasons exact under reading (a)), C6 (MAE 0.1427 vs
  0.1718 / 0.1693; hits 52 vs 43 / 42 of 145), C7, C9 (wired end to end: every E1 call stores its
  first-week projection, E13 attributes the ones stored before kickoff, proposals persist, only
  `eff tune --apply` applies), C10 (10 negatives re-checked, a plan 06 §1.5 job); C2 met where it can
  hold, **two rulings requested** (regret vs ESPN — identical lineups on both toolsets at
  `weight_espn` 1.0; ±5 per decile unresolved on both bases — after gate round 1 the `full` basis is
  v2-opportunity); needs_time — C3 (no pre-week scoreboard snapshot exists yet), B14 (≥ 8 weeks of
  snapshots), C8's `table_n ≥ 200` and the live proposal evidence; soft_reported — C5 (after gate
  round 1: rule vs trending +18.2 % / +66.7 % on the Phase 3 forecast; P(clears) within ±2.4 points
  with the held-out fitted curve, off 47–49 points cold), C8 (practice channel: augmented Brier
  below designation-only both seasons).
- **Wired into the product:** E1 serves `v2-opportunity` under `full` (store inputs: nflverse
  player-weeks + usage, ffopportunity xTD, `stats_team_week` through a new optional `TeamWeekReader`
  port, schedules, weather, the practice report, a memoised matchup table; tuned overrides read at
  start); E5 `league_fitted` from 13 logged runs; E7 cascade v2 (`CASCADE_PRIORS` + depth ranks);
  E10 the calibration table and claim logging; E13 attribution, proposal persistence, claim scoring;
  store migration 002 (`parameter_proposal`, `waiver_run`, `scored_claim`, three `projection`
  columns); `eff uninstall` removes `tuned-parameters.json`; plan 06 §1.5 gains the negatives
  re-check and `eff tune` rows; README lists `eff tune` as human-only; the retro Skill and the
  cheat-sheet document the attribution keys and that proposals are applied only by the owner.
- **Measured (seeded fx-10h over real stdio):** worst main-loop stall 29.3 ms (`full` analytics),
  15.9 ms (P1 warm reads), 14.4 ms (`core`); P1 analytics 0.07–3.0 s; startup ≈ 0.54 s; E2's `full`
  answer 9,810 chars (budget 10,000).
- **Cross-module fixes recorded:** `projections-v2/project.ts` (the ruled-out label reads the shipped
  weight; scoring split across two cooperative steps; the trace attached), `analytics/projection.ts`
  (`ProjectedPlayer.expectation`, additive), `analytics/evidence.ts` (the calibration table, the
  posterior, `claims` in the outcome), `reclog/attribution.ts` (`ATTRIBUTION_KEY_RE`), `cli/tune.ts`
  (the repository seam), `cli/uninstall.ts`, `mcp/envelope.ts` (`toDataInputs` drops identical rows),
  the store's readers (xTD fields, the team-week port), the A6 walk helper (E13's attribution keys).
- **Open (not this stage's to close):** the per-position interval calibration (QB narrow), A1's
  `seeding_evidence` via `reproduceSeason` (and the provider's `mSettings`-only history read),
  `league-a`'s return yards in the D/ST line, a negatives runner over the store's history files, E5
  applying a league-fitted demand curve once the owner's claim feed exists.
- **Gate round 1 (2026-10-10, fixer):** the gate was RED on C2 (hard, waiting on rulings) and on
  C2's `full` evidence not testing the shipped model. Fixed at root, each with tests: C2's `full`
  basis replays v2-opportunity as `full` serves it (`tests/domain/analytics/calibration/helpers/
  v2-history.ts`; 4,044 v2 player-weeks incl. 484 QB weeks) — on v2, as on core, every served mean is
  ESPN's, so E2's lineup equals "start by ESPN's projection" in all 308 team-weeks (the earlier
  `full` margin was Phase 2's rescale clamp); P(win) per decile unresolved on both bases (5.6 / 8.5
  points on n = 49 / 47); the switch record re-derived from v2 (still `insufficient`). The seeding
  simulator draws each cold-start / E1-fitted team's mean from its posterior (Brier better at every
  checkpoint; one decile each at weeks 4 and 8 still inconsistent — the shrinkage constant). C5's
  replay ranks on v2's forecast: fitted rule vs trending +18.2 % / +66.7 % (met); the held-out
  demand curve (`fitDemandCurve`) calibrates P(clears) within ±2.4 points (the cold start does not).
  The fixture tooling imports the write-host constant; the Phase W test scans `scripts/`. **Open for
  the orchestrator (R6):** C2's ESPN-regret clause and ±5-per-decile clause, research 05 §1.3's
  demand intercept, research 05 §2.4's k = 4 — evidence in `docs/evals/phase3-summary.md` →
  "Rulings requested".
- **Gate round 2 (2026-10-11, fixer):** the gate stayed RED on C2 alone — hard, and blocked only on
  the R6 rulings above (no code can make `mean` differ from ESPN's projection at `weight_espn` 1.0,
  and ±5 per decile cannot be resolved on 47–49 forecasts); the C2/C3 backtests re-run green at
  HEAD, numbers unchanged. Its two minor transport findings fixed at root in `src/cli/serve.ts`,
  each with tests in `tests/mcp/serve.test.ts` (failing without the fix): a stdin line that is not
  JSON is answered -32700 Parse error with no id (JSON-RPC 2.0 §5.1; MCP's error response makes `id`
  optional and has no null), one reply per line, never an echo, a line over the read cap left to the
  transport, a multi-byte character split across chunks decoded whole; a tools/call argument key
  `__proto__` — which the SDK's zod-record re-parse of `arguments` dropped before the strict schema
  ran — is carried under a stand-in no tool declares (held for all 34 tools) and answers a coded
  VALIDATION `(root) (unknown key)` like any unknown key, top level and nested, no prototype touched.
  **Still for the orchestrator:** R6 (C2's two clauses; the two soft rulings) and this file's
  ▶ NEXT STEP, which still described the 2026-10-07 pause (rewritten in round 3).
- **Gate round 3 (2026-10-11, fixer):** the gate stayed RED on C2 alone (hard, a plan-text dispute,
  no R6 ruling yet) plus a stale ▶ NEXT STEP; no failed check. No code defect: the C2/C3 backtests
  and the calibration suite re-run green at `226f21f`, `tsc --noEmit` clean, numbers unchanged.
  Done at root: ▶ NEXT STEP rewritten to the B2b state (the R6 items with their evidence and options,
  the re-gate, then the owner stop); C2's ±5 evidence made test-held — `reliabilityByDecile` carries
  `reliability_if_calibrated`, the reliability term a perfectly calibrated forecaster issuing the same
  forecasts expects from sampling alone (exact cases, a seeded Monte-Carlo, a bound property in
  `tests/domain/analytics/calibration/reliability.test.ts`): the as-played P(win) term is 0.0020
  (`core`) / 0.0031 (`full`) against ≈ 0.0060 — below the floor, so the decile misses are consistent
  with sampling noise on this sample (E2's counterfactual `p_win_after` sits above it, 0.011, the optimiser's
  selection bias already named). `docs/evals/phase3-startsit.md` regenerated (only those lines
  change) and ruling 2 in `docs/evals/phase3-summary.md` now cites the floor and lists two options.
  No criterion, threshold or verdict changed. **For the orchestrator:** R6 (step 2 above).

## Build facts (Stage C — the final gate, 2026-10-29, `0b21c01`)

Moved here from ▶ NEXT STEP when Stage D's install was recorded (2026-11-03).

**Orchestrator, 2026-10-29:** Stage C's final gate passed at `0b21c01`, with 0 gate fix rounds. Every
check passed:

- clean install, lint, format, typecheck; the coverage run (520 test files, 11,818 tests; 60
  coverage thresholds met); build, the process tests, and the smoke under `core` and `full` in both
  protocol eras;
- the supply chain (6 runtime packages, no install hooks, licences, the runtime tree), the tarball
  scan, the Skills (13; the listing within its ceiling), `scan-secrets --all` and `--identity`
  clean, and CI green on `0b21c01` (ci, docs, secrets);
- the gatekeeper's own stdio sessions on all 18 `core` and 34 `full` tools with valid and hostile
  input (0 INTERNAL, 0 crash, 0 echo), hostile free text and RSS feeds (0 unwrapped), protocol,
  resource and prompt abuse, a clean exit on stdin close, SIGTERM and SIGINT, no network call and no
  keychain read at startup, read-only (no write tool; the seam markers present), no GUID outside the
  fake range;
- the news matcher under R8-8 (0 wrong holders at 0.95 on realistic and templated items, every
  shared name left to no one counted, unique names identical to `f41e810`, linear time, the
  backlog's known-limitation rows re-derive exactly); rulings R5–R8 applied; the Phase 1–3 hard
  acceptance still met;
- the live read-only smoke on the owner's league: `eff probe` exit 0; `eff doctor --online` printed
  every row with every ESPN and credential row ok, exiting 1 only on #10 (expired datasets) and #11
  (no launchd jobs), exactly R8-1's case; `espn_get_league` restates the owner's format; one lineup,
  one waiver and one seeding call typed and sane; the per-stat scoring golden matched every checked
  live player-week; drift additive, never red; the read host only, within the request budget; the
  logs clean of cookies.

The gate's two non-blocking notes:

- Gatekeeper conduct, not a product defect: the positive control of its own startup guard ran
  `security -h` once (the macOS CLI's help text; no keychain, item or credential read); the guard was
  fixed and the check re-run.
- Fixture mode, informational: a server reusing a cache an earlier process wrote can answer
  `espn_list_transactions` with ESPN_REQUIRES_COOKIES for a public league with no stored credential;
  no owner impact (`docs/evals/stage-c-backlog.md`, "Informational — recorded, no change").

**State:** branch `build/phase-1`; the news matcher frozen at `b9d73eb` (R8-8; changelog §B9, fix
rounds 4 and 5); the re-gate prompt `0b21c01`. The Stage C ledger: 34 fixed, 3 disputed and ruled
(`eval-plugin-eval-gated` R7-2, `eval-on1-regex-too-narrow` R7-6, `ci-default-branch-controls-inert`
R8-5), 0 open.

## Build facts (Stage D — the merge to `main` and the owner's install, 2026-11-02 to 2026-11-03)

Moved here from ▶ NEXT STEP when §R10's fix rounds were recorded (2026-11-05). Its "Next" list is
superseded by ▶ NEXT STEP: the rulings, the timing items and the Dependabot PRs are done, and the
owner's update steps there replace the ones below.

**Orchestrator, 2026-11-03:** Stage D, the last stage of the build program, is done: CI is green on
`main` (run 41682577637). What follows is follow-up work.

**Stage D ✅.**

- `main` was fast-forwarded to `build/phase-1` on 2026-10-29 (`18fa414`; a fast-forward push, no
  merge commit, every commit it added with the no-reply identity). That closed
  `ci-default-branch-controls-inert`: the schedules, the weekly audits and Dependabot run from `main`
  (Dependabot opened its first PRs that day). `main`'s push run then failed on macOS
  (`stall-parallel`; fixed since, below). On 2026-11-03 it was fast-forwarded again, to
  `6182a9e` (26 commits, no merge commit, every one with the no-reply identity), and CI is green on
  `main` there (run 41682577637), which closes Stage D. `main` follows `build/phase-1` by fast-forward.
- The owner's install, on 2026-11-02, every step approved by the owner: a runtime clone at
  `18fa414` outside any file-provider directory (`npm ci`, then the build); the plugin at user scope
  with `toolset` `full`; the Claude Desktop chat entry; `eff refresh all`; `eff install-launchd` (20
  jobs loaded); `eff transactions --backfill`; `eff probe` green; `eff doctor --online` exit 0
  (closes R8-1). Doctor's one warning is two older `claude mcp add` registrations in another project
  folder, left to the owner. The default backfill died RATE_LIMITED part-way and was finished one
  `--seasons` at a time; that defect is fixed (below).

**After the install** (2026-11-03, on `build/phase-1`; the Log has each step):

- The failures of `main`'s push run after the fast-forward are fixed at root: A16a's float clock,
  `stall-parallel`'s helper brought in line with R8-2, and v2's scoring slices. Two timing checks
  still fail now and then (item 3).
- `eff transactions --backfill` no longer dies at the 30-a-minute window. It is paced within a share
  of it: at most 24 requests in any minute, retries included, while it is inside its wait bounds.
  It waits out a full window and ESPN's Retry-After, stops at its bounds (a re-run resumes), and
  sends nothing after Ctrl-C. Its verifiers found eight items, each fixed with tests (`fbbd705`,
  `76269ba`, `10e0bf6`); the limiter's caps and semantics are unchanged.
- R6-3 is live on the owner's league: `espn_analyze_waivers` reads `premium_basis: league_fitted`,
  re-solved from the two seasons the backfill stored.
- A live defect, found on the owner's install on 2026-11-03: from the week's rollover the hourly
  transactions job failed `ESPN_DRIFT_DETECTED` and drift went red, on an `mTransactions2` answer
  without its `transactions` list (most likely a week nobody had moved in yet; the cookie-bearing
  shape is not recorded). Fixed (`ec68d08`, `82478e7`, `4ddf3e7`): such an answer is the empty week
  only on ESPN's recognised base, with its own `draftDetail` object (every cookie-bearing league
  answer in the owner's cache has one), and only while ESPN's count header does not say there are
  moves. A period that listed executed moves and later answers without the list is still drift. The
  first excused answer is logged at info with its key names, and `eff refresh espn:drift` re-reads
  the job's recorded period. Found on the way: `espn_analyze_league_activity` answered NOT_FOUND on
  a cold cache (`ccc2231`), and a launchd job once refused its store when the ACL listing did not
  complete as the Mac woke; such a listing is now run once more, still fail-closed (`e94c135`,
  `1d38f6b`). Two verifiers of `ec68d08` and `e94c135` found ten items: six in the code (two of
  them the same gap), each fixed with tests, and four on the owner's recovery steps and the docs'
  wording, answered in item 4 and the Log.
- R7-2 has run: the plugin eval's pilot, rulings R9-1 to R9-5 built (`docs/plan/changelog.md` §R9),
  then round 2 (`docs/evals/stage-c-plugin-eval.md`).

**The plugin eval, round 2** (fixture mode only, no cookie): B15 and B11 Lane 2 still fail on
Sonnet. Its `llm` graders pass 66.3 % (pilot 46 %; the bar is 80 %), its free graders 385 of 410,
and its mean case score is 0.80 (pilot 0.59). Opus fired correctly on every trigger case it ran (90
of 90 runs); Sonnet on 82 of 90. Opus Lane 2 did not run (the round's usage gate). The triage of the
56 cases below 1.0: 3 product defects, 11 Skill-text defects, 13 eval-case defects, 6 harness cases
(an injection case whose base never passed) and 23 model-variance cases. ON-1 (R7-6) scores 1.0 on
both runs.

**Next:**

1. The rulings the triage asks for (the orchestrator's unless marked):
   - plan 07 E14: whether `espn_list_recommendations` items carry the entry's `note` (path-listed,
     source `store.recommendation_log`) — NC-7, NC-INJ-2;
   - TR-5-E: under `seeding_mode: "both"`, `why_they_accept` gives one standing line per reading
     (`whyTheyAccept` in `src/domain/analytics/trade.ts` reads `seeding_config.mode` only; plan 09
     §3.9);
   - the §R9 review's F6 (orient's positional rule goes on through the bench, against its own ask
     condition for "my TE2" with one TE; NC-3's round-3 fix rests on it) and F7 (NC-2's rubric fails
     "the two sources are consistent", which `espn_analyze_evidence` returns as `flag: consistent`):
     changelog §R9, "Review of the fix round";
   - WV-7-E: orient's `rejected` row continues keylessly on a public league, as R9-1's
     `not_configured` row does, or the case gets a variant of its own;
   - retro, the review's F5: seed the week-4 call with a scored alternative (RT-1, RT-3);
   - TR-3: the long-shot standing line, or the case's expected outcome;
   - R8-2 under load (the owner's): keep it, or judge a window the host set by the server's own CPU
     (`cpu_max_ms`).
2. Round 3 of the plugin eval, in fixture mode only, with the eval clone, the suite and the results
   in a scratch workspace outside every repository, under the heavy lock, and the flags of round 2's
   "Commands as run" (`docs/evals/stage-c-plugin-eval.md`):
   - fix the round-2 triage's product, Skill-text and eval-case defects (round 2's "Remaining
     failures by class" and "Next steps, in order"); a description change must fit the Skills
     listing's 8 characters of headroom;
   - rebuild the suite (`npm run build:plugin-evals -- --seed --seed-datasets`), run the inj-base
     pass (`--tag inj-base --keep-temp --runs 2`), then `build-plugin-evals.mjs --baselines` (or let
     it attach the best kept run, a harness change);
   - then Lane 2 at `--runs 2` on Sonnet, and on both models the trigger cases of every Skill whose
     description changes; the Opus baselines and Opus Lane 2 run only while the owner's weekly usage
     meter reads 20 % or less (round 2 stopped at 25 %). Round 2 cost about $126 for 20 batches.
3. The timing items (`docs/evals/stage-c-backlog.md`, "Ruled R8-2"):
   - split the slices over plan 03 §1.2's 20 ms CPU batch: a cold `espn_analyze_evidence` turn (76
     ms of CPU on the owner's Mac, the one slice over the 50 ms stall bound), the trade tool's pair
     step (30–45 ms), and the output validation, the `mRoster` parse and `stripForCache` (20–30 ms
     each);
   - make the news matcher's cost-ratio check (`tests/sources/news/match.perf.test.ts`) robust
     without loosening its 6× bound (one macOS CI run timed 6.4× on the wall clock): interleave the
     timings and compare CPU time;
   - read the evidence lines of the next Linux failure of `latency.test.ts`'s `full` P1 window.
4. The owner's:
   - update the runtime clone and the plugin to `main`'s head (README, "Upgrade"). Quit Claude Code
     and the Desktop app first: a server still on the old build turns drift red again. Then
     `git pull && npm ci && npm run build` in the runtime clone, `claude plugin marketplace update
     espn-fantasy-football-mcp`, and, because the plugin's version is still 0.0.0 (a plain
     `claude plugin update` keeps the old copy), `claude plugin uninstall
     espn-fantasy-football@espn-fantasy-football-mcp` and install it again as in README step 5 with
     the install's `toolset` `full` (a second `--config toolset=full`). Start the apps again, then
     `eff doctor`. This brings in the transactions and backfill fixes and the §R9 Skills;
   - after the update, drift clears at the next :30 transactions run or with
     `eff refresh espn:drift`: the failed runs left the job's recorded period at the week before the
     rollover, and that re-read carries the list. `espn_get_status`'s warning then goes from red to
     additive (the additive keys and enum values stay for a manifest review). Once a new-build run
     has moved the job to the current week, a red row an old-build server writes stays red until the
     week's first move or until ESPN counts 0 (`eff refresh espn:drift` then says "still red — ESPN
     answered without the list", as expected). Each run in a week nobody has moved in logs one
     `espn.absent_means_empty` line (key names and a count only): the evidence the backlog's "Record
     the cookie-bearing shapes" asks for. If the job instead fails again with an `espn.drift` line
     whose keys lack `draftDetail`, keep that line: the rule then needs that shape;
   - run the onboard Skill in a new session;
   - the two older registrations doctor warns about;
   - the five Dependabot PRs opened from `main` on 2026-10-29: `vite` 8.3.5 (the dev-only
     advisories: review the lockfile diff, then `npm run test:coverage`); the `npm-minor-and-patch`
     group, which bumps three runtime packages (`@modelcontextprotocol/server` 2.4.0, with the dev
     client, `@napi-rs/keyring` 2.1.2, `hyparquet` 1.31.5), each needing plan 04 §2's review, a
     changelog "Reviews" row and a reviewed `scripts/ci/runtime-allowlist.json`, or
     `check:runtime-tree` fails it; the majors `typescript` 7.0.2 and `@types/node` 26.6.5 (Node is
     24.21.0 by `.nvmrc`); and the github-actions group;
   - optional: `EFF_PROBE_LEAGUE_ID` in local config, and the Skills as zips for the Desktop chat.

**State:** branch `build/phase-1`; `main` follows it by fast-forward once CI is green on the head
(the Log records each); the news matcher frozen at `b9d73eb` (R8-8). In sessions opened in the clone, the project server stays unapproved. No version
is tagged: a tag is the owner's choice, and `release.yml` runs only on a `v*` tag.

## The findings that shape the product (verified by the orchestrator)

1. **ESPN's API is unofficial, cookie-authenticated, and drifts
   silently.** Only `lm-api-reads.fantasy.espn.com` serves JSON for
   current seasons (the old host redirects to marketing; hosts moved
   unannounced in 2019 and 2024). Unknown `view` names return HTTP 200
   with a skeleton body, so drift can never be detected from status
   codes — schemas must hard-fail on missing required keys and a daily
   probe is mandatory. No rate-limit headers exist. Details:
   `docs/research/03-espn-api.md` §A, §F.
2. **The Disney Terms of Use (Last Updated 2024-05-24) literally cover
   this project** — §2.B.x bans automated access "including … for the
   purposes of creating or developing any AI Tool, data mining or web
   scraping"; §2.A excludes "prompting … any artificial intelligence …
   tool". Quotes verified by the orchestrator on disneytermsofuse.com.
   No verified suspension or block for reading one's own league with
   one's own cookies was found (absence of evidence). Posture: read-only,
   personal, single-league, cached, hard-capped, honest User-Agent, no
   web-page scraping. `03` §D.
3. **ESPN returns projections, ownership %, ADP, draft ranks, injury
   status and outlook text natively** (`kona_player_info`, `statSourceId
   1`) — unlike Yahoo. Player outlook text and team/owner names arrive in
   the same JSON as facts and are prompt-injection surfaces; `mStatus`
   exposes an IP and `members[]` are SWID GUIDs — strip in fixtures and
   logs. `03` §B.
4. **Credentials: keychain by default.** `espn_s2` + `SWID` only; store in
   the OS keychain via `@napi-rs/keyring` 2.1.0 (no install script; **Safe**,
   `01` §30) with a `0600` file under `~/.config/…` as fallback;
   never `.env`, never the MCP client config, never a tool argument, never
   logged; on any 401 return `ESPN_AUTH_REJECTED` with the re-setup
   command and never retry. Cookie lifetime is unverified; the design
   must not depend on it. `03` §C.
5. **Prior art (29 repos audited, `01`)**: every write gate but one is a
   boolean the model sets; only `gagandaroach/fantasy-yolo` binds
   execution to a single-use, payload-fingerprinted code from a separate
   preview tool. `jwulff/fantasy-sports` has the best credential/redaction
   design (keychain-first chain, secret carrier, construction-time
   scrubbing, pseudonymised persistence). Nobody labels untrusted text.
   `cwendt94/espn-api` has a 2020 historical cookie leak (file gone at
   HEAD; cookies presumed expired; never tested). Three repos are "do not
   use" for exfiltration or automated-login patterns. `02` has the
   capability matrix and the mistakes-to-avoid list.
6. **Writes exist** (`POST …/transactions/` on a separate writes host;
   current week only; a commissioner's cookie can edit other teams) and
   are **off in v1**; if ever built: opt-in, lineup-only first,
   own-team-pinned, two-step confirmed, read-back verified. `03` §E.
7. **Data sources (`04`)**: the ESPN player-id crosswalk is a lookup, not
   a matcher — nflverse `roster_weekly_2026.espn_id` covers 497/500
   active skill players (100 % of anyone ≥ 1 %-owned; recounted by the
   orchestrator). ESPN weekly projections exist for every week and are
   expressed in the league's own scoring; independent accuracy studies
   rank ESPN best at TE, worst at QB. After adversarial round 1 (OBJ-02)
   v1 ships **ESPN's mean as the point estimate** (`weight_espn = 1.0`);
   the own nflverse-based line contributes the distribution shape and a
   disagreement flag, and the weight moves only when a backtest under the
   league's scoring shows the mixture beats ESPN alone. ESPN's own
   ownership data replaces Sleeper trending; live in-game scoring is
   ESPN-native only. The binding commercial constraint is Disney ToU
   §2.B.viii (no commercial use, "whether or not for profit" — verified),
   so ESPN-derived and nflverse-derived layers stay separable.
8. **Format strategy (`05`)**: waiver priority is an option — claim iff
   the player's rest-of-season surplus over the drop candidate exceeds
   the premium of holding position k (a failed claim costs nothing under
   move-to-last); the 1-day period makes the Wednesday free-agent scramble
   the larger market. Points-for seeding has **two readings**: ESPN's
   `playoffSeedingRule: TOTAL_POINTS_SCORED` is win% first with PF as the
   tiebreak; "qualify and seed by PF alone" has no ESPN field (it is a
   commissioner edit), so the server needs a `seeding_mode` switch and
   last-season detection — the same roster is a favourite under one
   reading and a bubble team under the other. 5-pt passing TDs raise
   QB1–10 value 6–18 % over 4-pt but the last starter stays at
   replacement (stream QB). IR eligibility is O or IR only (verified);
   a cleared IR player makes the roster INVALID and blocks every add.
9. **Skills and MCP design (`06`)**: 13 Skills ship (`onboard`, `weekly`,
   `start-sit`, `stream-kdef`, `retro`, `apply`, `session-check` and the
   priority branch of `waivers` at P0; `trade`, `injury-cascade`,
   `schedule-plan`, `roster-audit`, `news-check` at P1); `live` is folded
   into `start-sit` and `draft` is deferred to next August;
   names and procedures match the sibling where the procedure is the
   same, with format-specific branches (move-to-last claim rule, seeding
   reading) chosen by settings. Writes: an operator-controlled
   registration gate (env flag AND typed acknowledgement AND validated
   stored credential AND own team resolved) plus the prepare/commit execution
   gate; only the `apply` Skill may call commit tools. New evidence:
   plugin-hosted MCP tools are named `mcp__plugin_<plugin>_<server>__<tool>`,
   so Skill prose must use bare tool names — which makes the `espn_`
   prefix necessary beside the Yahoo server (`06` §C.1). No public ESPN
   fantasy Skills bundle exists.
10. **Product plan (`07`–`10`)**: **18** P0 tools under `EFF_TOOLSET=core`
   (16 P1 under `full`, 7 conditional writes, 4 later — round 1 OBJ-08), 10 resources, 13
   prompts; `espn_analyze_waivers` is priority-cost-aware at P0;
   `espn_analyze_lineup` picks its objective from the seeding reading;
   the scoring engine is validated per stat (≤ 0.005) and per total
   (≤ 0.01) against ESPN's `appliedStats`/`appliedTotal`. Phases 0 → 1a
   (fixtures + nflverse, no cookie) → 1b (live, gated on Chad's ToU
   acceptance — D0, given 2026-10-05) → 2 → 3, plus a conditional write
   phase with the verdict **"recommended: do not build yet"** (Phase W, not
   built — D11). The plan's first 2026 expectation (P0 tools mid-to-late
   November; `trade` past the 2026-12-02 deadline) came from a
   human-engineer effort scale and was withdrawn on 2026-10-05 (plan 10 §0
   rewritten): Phases 0 to 3 were built by 2026-10-11.

## Program status

| phase | status | artefacts |
|---|---|---|
| 0 — repo setup | ✅ done | `.gitignore` + `.env.example` first (`0408875`), `main` pushed, description + 15 topics via `gh`, tooling inventory (`docs/research/00-*`) |
| 1 — research | ✅ `00`–`06` verified (`01` incl. keyring §30) | `docs/research/01-*` … `06-*` |
| 2 — plan | ✅ `01`–`10` final after three adversarial rounds and the §R4 consistency programme (last plan commit `b8e22f2`) | `docs/plan/01-*` … `10-*` |
| 3 — adversarial review | ✅ closed at round 3 (`ae92d9a`); changelog §R1–§R3 + Summary; §R4 (post-docs consistency rulings and their verification pass) | `docs/plan/adversarial-log.md`, `changelog.md` |
| docs — README, LICENSE, SECURITY.md | ✅ `docs-writer` (`315ebe5`); aligned through the §R4 programme; 14 diagrams render | root + `docs/README.md` |
| build approval | ✅ 2026-10-05 — the full read-only scope, free services only; Phase W not built (D11) | "Decisions made"; `docs/scratch/build-program.md` |
| build — Stage A (scaffold, contract layer, Phase 0 tools) | ✅ gate green 2026-10-06 (`bd64cba`) | "Build facts (Stage A)" |
| build — Stage B1 (Phases 1a and 1b: the 18 P0 tools) | ✅ gate closed 2026-10-06 (rulings R5-1, R5-2) | `docs/evals/1a-*.md`; changelog §B1, §R5 |
| build — Stage B2a (Phase 2: the 16 P1 tools, 34 read tools in all) | ✅ 2026-10-07 (rulings R5-3 to R5-5) | "Build facts (Stage B2a)"; `docs/evals/phase2-acceptance.md` |
| build — Stage B2b (Phase 3: the model wave) | ✅ 2026-10-11 (rulings R6-1 to R6-5) | "Build facts (Stage B2b)"; `docs/evals/phase3-summary.md` |
| build — Stage C (QA and penetration testing) | ✅ 2026-10-29 — final gate green at `0b21c01` (rulings R7, R8; the news matcher frozen at `b9d73eb`) | "Build facts (Stage C)"; `docs/evals/stage-c-live.md`, `docs/evals/stage-c-plugin-eval.md`, `docs/evals/stage-c-backlog.md`; changelog §R7, §R8, §B4–§B9 |
| build — Stage D (the merge to `main`, the owner's install) | ✅ 2026-11-03 — `main` fast-forwarded (`18fa414` on 2026-10-29, `6182a9e` on 2026-11-03), CI green on `main`; the owner's install on 2026-11-02, `eff doctor --online` exit 0 (R8-1 closed) | ▶ NEXT STEP; Log |
| follow-up — the plugin eval (R7-2) | rounds 1 and 2 run on 2026-11-03 (rulings R9); round 2's triage ruled and fixed (R10-1 to R10-35, 2026-11-04 to 2026-11-05); round 3 on 2026-11-14, round 4 on 2026-11-18, round 5 on 2026-11-19, round 6 on 2026-11-20, round 7 on 2026-11-24, round 8 on 2026-11-24/25 and round 9 on 2026-11-25, each after its rulings (§R10–§R17) and fix round. Round 7: Opus meets every count of plan 09 §5.2's bar, Sonnet does not. Round 8: neither (Sonnet: 4 Lane 2 free graders, 1 trigger run, the injection condition; Opus: 1 negative trigger run); no product defect. Round 9 on 2026-11-25: Opus meets every count; Sonnet misses one negative trigger case (injury-cascade neg-03, 2/2) under R17-2's guide. §R18 ruled and its fix round landed (`b563c1a`); on 2026-11-26 the pre-flight stopped on injury-cascade neg-05 and R18-11 and R18-12 were ruled; R18-11's fix landed (`dee2383`). ✅ Round 10 on 2026-11-26 (`dee2383`): both models meet every count of the bar in one round, so B15 and B11 Lane 2 pass (§R19); shipped on 2026-11-27 (R19-2): `main` at `894f7da` with CI green on `main`, the runtime clone rebuilt | the ship note; `docs/evals/stage-c-plugin-eval.md`; changelog §R9–§R19 |
| follow-up — the Dependabot PRs (plan 04 §2) | ✅ 2026-11-05 — PRs 1–3 applied, PRs 4 and 5 declined, each with a "Reviews" row; `main` at `efc8286` | ▶ NEXT STEP; changelog "Reviews", R10-35 |
| follow-up — `eff doctor`'s client-config model, the statement cache | ✅ 2026-11-12 — the owner's rows 2 and 24 fixed (`main` and the runtime clone at `eeb0d08` on 2026-11-11); rulings D-1 to D-10, the fix text frozen at `51d81fd` (D-10); every store statement prepared once per connection | ▶ NEXT STEP; Log; `docs/evals/stage-c-backlog.md` |
| follow-up — the chat entry and the autopilot (§R20) | 2026-12-01 — the chat plugin built and checked (`ef18c04`, `458bffd`, `a335403`; CI green on `ef18c04`, `458bffd` and `3086e1f`, which carries `a335403`), `main` at `3086e1f` with CI green, built in the runtime clone; the Code tab's deny rule added and verified; the autopilot proposed: its tasks wait on the owner's times, and its phone delivery on the owner's Remote Control choice and a second push test | ▶ NEXT STEP; changelog §R20 |
| release — `v0.1.0` (§R21) | 2026-12-09 — the owner ruled §R21 (R21-1 … R21-4); the version bumped to 0.1.0, `CHANGELOG.md`'s `[0.1.0] - 2026-12-09` section, the release-notes limit handled, the README updated; `v0.1.0` tagged on `main`'s head with CI green, and `release.yml` publishes the GitHub Release (the Log records the runs); next: the output-neutral roadmap stages and the Yahoo port, then one batched Lane 2 round in the off-season | ▶ NEXT STEP; changelog §R21; `CHANGELOG.md` |

## Decisions made

| date | decision | why |
|---|---|---|
| 2026-09-29 | Repo lives at the exact path Chad specified (contains spaces; under iCloud-managed `~/Documents`) | Chad's instruction. Consequence: credentials and caches live **outside** the repo dir (`~/.config/…`, `~/.cache/…`); every committed command quotes paths; no absolute local path is committed on `main` (history residual: item 13) |
| 2026-09-29 | Stack default: Node/TypeScript + official MCP SDK | matches Chad's other local MCP server (`strava-mcp`: ESM, SDK + zod, `tsc` → `dist/`, launched by Claude Desktop with the absolute `fnm` node path) |
| 2026-09-29 | Concurrency capped at two agents | Chad's credit-efficiency rule (2026-09-24, recorded in the sibling program) |
| 2026-09-29 | Sibling Yahoo research reused **by citation** where platform-agnostic; ESPN-specific work done here; the shared-core question is the architecture planner's first decision | Chad: evaluate a shared core, do not couple without recommending |
| 2026-09-29 | Env prefix `EFF_`; read-only default; `EFF_ENABLE_WRITES=false` | `.env.example` |
| 2026-09-30 | Handoff document = `docs/HANDOFF.md`, committed | Chad's answer ("Yes") to the Phase-0 question; mirrors the sibling |
| 2026-09-30 | Repo-local git identity set to the name/email used in Chad's other repos | no global identity was visible in the session shell; nothing else in git config touched |
| 2026-10-05 | **Build approved; full planned scope, no cuts; free services only; personal use** | Chad. The November estimate was withdrawn: it came from a human-engineer effort scale; the sibling's equivalent phase took ~12 hours (plan 10 §0 rewritten) |
| 2026-10-05 | **D0 accepted** — the Disney Terms of Use account risk for live, read-only use | Chad, on the orchestrator's recommendation |
| 2026-10-05 | **D2: three public probe leagues** named by Chad, all verified keyless on 2026-10-05 (public, active, finished box scores with `appliedStats`): one 10-team half-PPR FAAB league (daily drift probe), one 12-team 6-pt-pass-TD league with rolling non-FAAB waivers, one 10-team league with an unusual 5-flex lineup. **Their ids are kept in local config only, never committed** | the engine golden is recorded from all three (anonymised), covering half-PPR, a non-4 pass-TD override and odd slot structures |
| 2026-10-05 | **D1: the reference league uses ESPN's rule** — "Playoff Seeding Tie Breaker: Total Points For", reseeding off, 6 playoff teams, 1-week rounds, consolation ladder on (settings screenshot) → `EFF_SEEDING_MODE=espn_rule`; record first, points as the tiebreak | Chad |
| 2026-10-05 | **Runtime and development location: `~/Developer/espn-fantasy-football-mcp`** (outside iCloud; matches the sibling's `~/Developer` clone); Node 24.21.0 set as the fnm default | iCloud had evicted 10,026 files and made 132 conflict copies in the sibling's old `~/Documents` checkout |
| 2026-10-05 | **Shared core: option (c)** — two repos, `espn_` prefix, shared package only on the named trigger; the owner's sibling code may be ported where the plan's boundaries match | Chad |
| 2026-10-05 | **Writes not built**; the integration seam is declared and clearly marked in code | Chad (D11) |
| 2026-10-05 | **Repo stays PUBLIC** (no concrete legal issue found: Terms-of-Use exposure is the account's, the repo carries no ESPN code or content, comparable tools have been public for years). Applied: ruleset `protect-main` (no force-push, no deletion), private vulnerability reporting ON, Dependabot alerts + security updates ON; secret scanning + push protection already ON (generic-pattern and validity checks are not available on this plan) | Chad: go private only if there is a real legal concern |
| 2026-10-05 | **Git-history path residual accepted** after a full-history scan (123 commits): no credential, email, league or team name ever committed; only folder paths showing the macOS username (= the public GitHub handle) | the most secure option: a force-push rewrite would break 243 commit references and cannot reach existing clones |
| 2026-10-05 | **Commits use the GitHub no-reply address** from now on (`<id>+<login>@users.noreply.github.com`); earlier commits carry a machine-derived address | privacy; matches the sibling's rule |

## Decisions for Chad — consolidated at hand-off (2026-09-30), ranked

**Settled since:** items 1–9 on 2026-10-05 ("Decisions made"; item 9 was
passed to the Yahoo program that day), and the plan's approval accepted the
recommended defaults of plan `10` §5's other decisions; item 10 is still the
owner's option.

1. **D0 — accept the Disney Terms of Use account risk for live use.** The
   ToU text literally covers automated access and AI use; no enforcement
   against reading one's own league was found. Gates Phase 1b and every
   credentialed job. If not accepted, Phase 1a ships as a
   fixtures-and-nflverse product and the engine is validated only on the
   probe league's settings.
2. **D2 — name a public ESPN league** for the keyless drift probe and the
   recorded engine fixtures (`EFF_PROBE_LEAGUE_ID`, configured locally,
   never committed). A Phase 0 dependency.
3. **Your league's seeding reading (D1):** ESPN's rule (record first,
   total points as tiebreak) or commissioner seeding purely by points.
   Your brief says "seeded by total points for"; the two readings flip
   lineup variance, trade and deadline advice.
4. **Runtime install location:** outside iCloud (a clone under a non-synced
   path, or `npm install -g` from a release tarball). The research checkout
   stays where it is.
5. **Shared core with the Yahoo project:** recommended — two repos,
   `espn_` tool prefix, no shared package until a named trigger
   (plan `01` §0). Diverges from the sibling's `ff_` assumption.
6. **Write module:** recommended **do not build yet** (plan `10` §3.W).
7. **Repo settings:** PUBLIC is intended? Add the plan `04` R9 ruleset
   (block force-push/deletion); enable private vulnerability reporting
   (SECURITY.md relies on it); Dependabot security updates are off.
8. **Git-history residual:** early agent briefs carried an absolute local
   path (fixed on `main`; still in history). Removing it needs a history
   rewrite and force-push, which your rules forbid — accept or authorize.
9. **Pass on to the Yahoo program:** SQLite's 10-attachment limit breaks a
   one-`ATTACH`-per-dataset layout (reproduced here); that plan has it.
10. **Optional:** notify `cwendt94/espn-api` of its 2020 historical cookie
    leak (presumed expired; nothing sent).

Plan `10` §5's other decisions (D3–D15) carry recommended defaults;
approving the plan accepts them unless Chad says otherwise.

## Accumulated notes (history; superseded by the consolidated list above)

1. Repo visibility is **PUBLIC**, no branch protection, no rulesets.
   Secret scanning + push protection are **on**; Dependabot security
   updates are **off**. Intended? (Everything pushed is treated as public
   regardless.)
2. **Decision needed — where the runtime install lives** (plan `03` §4;
   adversarial OBJ-10). The checkout is iCloud-managed. Nothing secret
   lives in it by design, but the *runtime* (`dist/cli.js` and
   `node_modules`, which the client config and every launchd job launch)
   must not: iCloud's eviction and sync churn of `node_modules` breaks
   launches in the client's MCP log, where nobody looks. Options: a clone
   outside iCloud (e.g. `~/src/…`) or `npm install -g` from the release
   tarball; the research/plan checkout stays where Chad put it.
3. **The Disney Terms of Use literally prohibit what this project does**
   (finding 2). The plan proceeds on the "own account, own league,
   read-only, polite" posture with the risk disclosed in the README; Chad
   should confirm he accepts that account risk before the build.
4. **Write module**: the research recommends not building it in v1. The
   plan will carry it as an opt-in, off-by-default, late conditional
   phase with its own verdict; Chad decides whether it is ever built.
5. **A public repo (`cwendt94/espn-api`) contains a 2020 historical cookie
   leak** (file gone at HEAD; presumed expired; never tested). Notifying
   the owner is Chad's decision; nothing has been sent.
6. License recommendation will be **MIT** (matches the sibling); the docs
   phase justifies it.
7. **Shared core with the Yahoo project**: the architecture planner will
   recommend one of (a) one shared core + provider adapters, (b) two
   servers + a shared npm package, (c) independent repos. This needs
   Chad's sign-off because it couples release cycles.
8. **Handoff**: created 2026-09-30 per Chad's "Yes".
9. **Shared core — the planner's recommendation (plan `01` §0, D3/D4)**:
   two servers, two repos, **no shared package today**, with a written
   contract (same module boundaries, canonical stat hub, envelope,
   `DataSource` interface, mechanical name crosswalk `ff_*` ↔ `espn_*`)
   and a named trigger for extracting `fantasy-core` later (both engines
   pass golden tests **and** a shared module needs the same fix in both
   repos). Evidence: both clients namespace tools by config key, so
   collisions are avoided by keys, not names; one binary would put two
   contracts under one name (ESPN has native projections/ownership/live
   scoring, Yahoo none); both projects are pre-build. Needs Chad's
   sign-off (it diverges from the sibling's `ff_` prefix choice, which
   assumed one binary).
10. **D2 moves up — name the public probe league before Phase 0** (plan
    `10` §5 D2; adversarial OBJ-01). The Phase 1a engine gate now
    requires ≥ 3 *recorded* `mBoxscore` weeks; the public probe league
    (`EFF_PROBE_LEAGUE_ID` — configured, never committed) is the only
    keyless source of them, so it is a Phase 0 dependency, not a Phase 1
    detail.
11. **D0 moves up — it now decides what the engine is validated on**
    (plan `10` §5 D0; item 3 above). Accepting the ToU account risk for
    live use gates Phase 1b; if it is not accepted, the scoring engine is
    validated only on the probe league's settings (non-PPR, 4-pt passing
    TD), and the reference format's half-PPR, 5-pt-TD and −2 turnover
    items stay unverified.
12. **For Chad to pass to the sibling Yahoo program — SQLite's
    10-attachment limit applies to its per-source dataset layout too**
    (adversarial round 2, OBJ-22; its own round 3 did not catch it).
    SQLite allows 10 attached databases per connection and Node's bundled
    build does not raise it, so a server that `ATTACH`es one file per
    dataset source fails at the 11th ("too many attached databases" —
    reproduced here by the orchestrator). This plan's fix: one read-only
    connection per dataset file, no startup attach loop (plan `01` §5.5).

13. **An absolute local path was committed in the agent briefs** (orchestrator's
    error, found by the final scan): `docs/scratch/briefs/*.md` carried the
    checkout path and the session scratch path from commit `efd6f4b` until
    they were replaced by placeholders on 2026-09-30. Nothing secret was
    exposed (the username in the path equals the public GitHub handle), and
    every other tracked file was clean. The strings remain in **git
    history**; removing them needs a history rewrite and a force-push, which
    Chad's rules forbid — his call.
14. **GitHub private vulnerability reporting is off** on the repo;
    `SECURITY.md` names it as the reporting path and says it is a pending
    maintainer step. Enabling it is a repository setting (owner's action).
15. **Plan consistency fixes after the docs pass** (changelog §R4): the
    `waivers` prompt is P0 like its Skill; the confirmation code is carried
    in the notification only (no pending file); the dataset-read tools and
    `espn_list_recommendations` have named annotation families; the
    `permissions.deny` set for a reach session is enumerated as a Phase W
    prerequisite.

## Open items

- [x] Phase 0 complete
- [x] wave 1 complete and verified (`01`, `02`, `03`)
- [x] `04`, `05` verified
- [x] plan `01`–`10` verified · [x] keyring audit (Safe)
- [x] adversarial review closed (3 rounds; changelog §R1–§R3 + Summary)
- [x] README (8 validated Mermaid diagrams), LICENSE, SECURITY.md, indexes (`315ebe5`)
- [x] R4 consistency rulings (`2840a58`) and their verification pass (changelog §R4)
- [x] §R4 consistency programme (verification pass, V1–V8, loop-until-dry, R-1–R-8)
- [x] executive summary delivered to Chad (2026-09-30)
- [x] Chad's review and the decisions above → the build approved 2026-10-05 ("Decisions made"), Phase 0 first
- [x] the build — Stages A, B1, B2a, B2b and C (final gate green 2026-10-29, `0b21c01`)
- [x] Stage D — fast-forward `main` to `build/phase-1`, CI green on `main`: 2026-10-29 (closed `ci-default-branch-controls-inert`; its push run red on macOS, fixed since), and `6182a9e` on 2026-11-03 with CI green on `main`
- [x] Stage D — the owner's install: the plugin, the Desktop chat entry, `eff refresh all`, `eff install-launchd`, `eff transactions --backfill`, then `eff doctor --online` exits 0 (closes R8-1): 2026-11-02
- [x] R7-2 (`claude plugin eval`) — run on 2026-11-03: the pilot and round 2 (`docs/evals/stage-c-plugin-eval.md`)
- [x] round 2's triage ruled and its defects fixed — rulings R10-1 to R10-35 and seven fix rounds, 2026-11-04 to 2026-11-05 (changelog §R10)
- [x] the plugin eval's rounds 3 to 6 with their rulings (§R11–§R14) and fix rounds (2026-11-14 to 2026-11-20)
- [x] §R15's fix round and round 7 (2026-11-23 to 2026-11-24): Opus meets plan 09 §5.2's bar, Sonnet does not
- [x] §R16's fix round and round 8 (2026-11-24 to 2026-11-25): neither model meets plan 09 §5.2's bar
- [x] Dependabot PRs 6 and 7 reviewed under plan 04 §2 (2026-11-25): dev bumps applied, `hyparquet` 1.32.0 deferred
- [x] §R17's fix round and round 9 (2026-11-25): Opus meets plan 09 §5.2's bar; Sonnet misses one negative trigger case
- [x] §R18's fix round (2026-11-25 to 2026-11-26; `b563c1a`); the pre-flight stopped on injury-cascade neg-05, and R18-11 and R18-12 were ruled
- [x] R18-11's fix and round 10 (R18-12's order; 2026-11-26): B15 and B11 Lane 2 meet plan 09 §5.2 on both models (§R19)
- [x] the ship (R19-2; 2026-11-27): `main` at `894f7da` with CI green on `main` (run 45955995765), the runtime clone rebuilt (02:21 ET), the owner notified
- [ ] R19-3's backlog below the bar — open, not scheduled; the owner's call (▶ NEXT STEP, item 5)
- [x] §R20: the chat plugin built and checked (`ef18c04`, `458bffd`, `a335403`; CI green on `ef18c04`,
  `458bffd` and `3086e1f`, which carries `a335403`), the Code tab's deny rule added and verified, `main` at
  `3086e1f` with CI green on `main`, and the runtime clone built (2026-11-30 to 2026-12-01)
- [ ] §R20: the owner uploads the chat plugin, chooses phone delivery (Remote Control) and confirms the
  autopilot's times (▶ NEXT STEP, items 2–4)
- [ ] R20-2's deferral: `eff doctor` row 2 models the Code tab loading `claude_desktop_config.json` beside the
  plugin, and the deny rule that hides its tools (a `src/` change; not scheduled)
- [ ] `espn_get_league` leaves `waiver.process_hour` and `waiver.matchup_limit_per_period` out of
  `unverified_fields` (`src/providers/espn/normalize.ts:549` lists only `waiver.type` and `waiver.order_reset`;
  `src/domain/league/rules.ts:122` marks both unverified), so the league read presents them as settled, while
  the waiver tool flags its fallback run time from `process_hour` (read as ET) only in its assumptions ("the
  next waiver run is not stated by ESPN"); ESPN's own `waiver_process_date` on the players is the claim
  deadline (a `src/` change to tool output, so it re-opens Lane 2; not scheduled)
- [x] §R21 ruled (2026-12-09) and release `v0.1.0` cut: the version bump, `CHANGELOG.md`'s `[0.1.0]` section, the README, the tag on `main` and the GitHub Release (▶ NEXT STEP; the Log)
- [ ] the output-neutral stages of roadmap items C12, C17, C25, C35 and C7 (R21-1, R21-3; ▶ NEXT STEP)
- [ ] the Yahoo sibling's season-fresh port, batch P2, before the 2027 preseason (R21-4; ▶ NEXT STEP)
- [ ] the one batched Lane 2 round in the off-season, after those stages land (R21-3)
- [x] the timing items — the slices split (every P1 analytics tool under 20 ms on three Linux CI runs in a row), the news matcher's cost check counted and linear (R10-16), Linux CI's P1 window stall (the WAL checkpoint, now on a worker thread), R8-2 under load ruled (R10-9)
- [x] the owner's runtime clone and plugin updated to `main`'s head: 2026-11-05 (the restart, `eff doctor` and drift back to additive were the owner's steps then)
- [x] the dev-only `vite` advisories and the other Dependabot PRs — reviewed under plan 04 §2: PRs 1–3 applied (vite 8.3.5 among them), PRs 4 and 5 declined (2026-11-05)
- [x] the owner's `eff doctor --online` rows 2 and 24 (doctor's own false positives) fixed and on the runtime clone (2026-11-11); doctor's fix text verified over eleven rounds and frozen (D-10, 2026-11-12)
- [x] CI's Linux `retrospective-stall` failure — the server's per-call statement churn; every store statement prepared once per connection (2026-11-12)

## Log

- 2026-09-29 — Phase 0 complete (clone via SSH, hardened `.gitignore` +
  `.env.example` first, `main` pushed, description + topics). No ESPN/NFL/
  fantasy connector exists in the MCP registry. Sibling Yahoo program found
  mid-research; its briefs adapted. Wave 1 spawned.
- 2026-09-29 — `espn-api-specialist` ✅ (`dd7cdec`…`c43704c`), 617 lines,
  30/30 anonymized probes. Orchestrator verified the Disney ToU quotes at
  the source; identifier scan clean. `data-source-evaluator` spawned.
- 2026-09-30 — `repo-security-auditor` ✅ (`7cf414e`…`879763f`), 29 repos
  (+2 added mid-task). Orchestrator: credential-shaped-string scan clean;
  the cwendt94 leak commit (2020-09-11, `transactions.py`) confirmed by
  metadata only. `fantasy-strategy-analyst` spawned. All remaining briefs
  (waves 3–6) written and pushed. `docs/HANDOFF.md` created per Chad.
- 2026-09-30 — `data-source-evaluator` ✅ (`38c778b`). Orchestrator recounted
  the crosswalk (497/500) and verified ToU §2.B.viii. `architecture-planner-core`
  spawned (wave 3, first slot).
- 2026-09-30 — `fantasy-strategy-analyst` ✅ (`31abd8f`). Orchestrator verified
  the IR-eligibility quotes at the source. `skills-mcp-researcher` spawned
  (wave 3, second slot).
- 2026-09-30 — `architecture-planner-core` ✅ (`965ee10`). Orchestrator re-checked
  the SDK and keyring pins on npm. Auditor resumed for the keyring review.
  Chad: report back when research and planning are complete; no build before review.
- 2026-09-30 — keyring audit ✅ (`5b6b0bb`, Safe). Provenance re-verified by the
  orchestrator on npm's attestations endpoint.
- 2026-09-30 — `skills-mcp-researcher` ✅ (`2696787`). Orchestrator spot-checked the
  plugin tool-naming sentence at code.claude.com. `product-planner` spawned (wave 4).
- 2026-09-30 — `product-planner` ✅ (`131ec10`). `devils-advocate` round 1 spawned
  with the 16 tensions as pre-filed objections.
- 2026-09-30 — Adversarial round 1: `devils-advocate` `e72afb5` (20 objections); defence
  `175fe2f` (all conceded, six with modified fixes); `plan-reviser` applied every edit
  (`18d6e32`…`5351241`; survived a usage-limit cutoff with nothing lost — resumed by id).
  Orchestrator verification: retired-phrase grep 0 hits, six diagrams render, identifier
  scan clean; changelog gained the keyring review row; HANDOFF findings 4, 7, 10 corrected.
- 2026-09-30 — Adversarial round 2: `ae7bb52` (all 20 R1 rulings accepted; 6 new + 10 nits);
  the orchestrator reproduced the SQLite 10-attachment limit locally; defence `07e4b37`
  (OBJ-21 option A — two fixture classes; all conceded); `plan-reviser` R2 edits
  `89debff`…`b4e0588`; verification clean. Round 3 and `docs-writer` running.
- 2026-09-30 — Adversarial review closed at round 3 (`ae92d9a`; nothing pressed, no new
  objections). Orchestrator note `073f4e4` took the five closing nits; `plan-reviser`
  applied them and wrote changelog §R3 + Summary (`7f36671`). `.env.example` realigned
  with plan 03 §3 (`88215ac`). Residual concerns (eight, ranked) are in the changelog
  Summary: D0/D2 are Chad's; the API is unofficial and recovery is human; v1 usefulness
  vs correctness; the calendar; the fixture law; build-time unknowns; reach-session
  detection is a heuristic; the plan is unbuilt.
- 2026-09-30 — `docs-writer` ✅ (`315ebe5`): README (8 Mermaid diagrams, rendered by the
  orchestrator), LICENSE, SECURITY.md, indexes. The final scan found the checkout path in
  the saved briefs → placeholders; `.env.example` write gate (four conditions); HANDOFF
  corrections (`480352c`; the git-history residual is item 13).
- 2026-09-30 — R4: four consistency rulings after the docs pass (`2840a58`; changelog §R4
  `39196fe`) — `espn.waivers` P0, the code in the notification only, the dataset-read
  annotation family, the `permissions.deny` set.
- 2026-09-30 — R4 verification pass: the surviving findings were re-read and minimal fixes
  landed in plans 01–10 (`7d03833`) and in the README, `.env.example`, indexes and the
  Summary (`ab04385`). The record, one row per fix, and the items left for Chad are in
  changelog §R4 → *Verification pass*. 14/14 Mermaid blocks render (Mermaid 11.17.2). The
  identifier scan's one hit is a GitHub-runner path in research 01 (left for Chad).
- 2026-09-30 — Session model switched to Opus 5.5 by Chad; ultracode on. §R4
  consistency programme run as four workflows (R4 apply + 10-agent audit; V1–V8
  rulings + 8-agent audit; loop-until-dry 12 agents; final residuals 4 agents);
  orchestrator-owned edits (audit-quote path elision `331dbf6`, closing-verdict
  annotation, research table pipes `c1f89e1`, `.env.example` gate wording).
  Final checks: 14 diagrams render, tables consistent, links resolve, identifier
  scan clean. **Planning complete; executive summary delivered; awaiting Chad.**
- 2026-10-05 — Chad approved the build (full scope, Extra for building, Ultracode for QA). Held items done: Node 24 default; clone at `~/Developer/espn-fantasy-football-mcp`; three public leagues verified keyless; Yahoo session notified (both earlier notes already handled there; 13 iCloud conflict copies flagged in its old checkout); repo ruleset + vulnerability reporting + Dependabot applied; plan 10 timing corrected; `CLAUDE.md` and `docs/scratch/build-program.md` written.
- 2026-10-06 — Stage B2a integration (Phase 2): the history files registered, the Phase 2 store readers, the feed hosts, the full-toolset stdio E2E (34 tools, B8 on all six variants, hostile-input sweep), the Skills' `full` dry run, P1 latency and stall bounds, smokes under both toolsets; acceptance B1–B15 in `docs/evals/phase2-acceptance.md`; facts in "Build facts (Stage B2a)". The B2a closing gate is the orchestrator's next step.
- 2026-10-07 — B2a gate round 1 RED → fixer: deadline honesty (E2/E6/E8/E9), CPU-counted deadline, stall headroom, unit-fork cap, the overflow fix, `fixtures/fx10h-usage/` (B2 131/134 modelled), B7's cell explained; rulings requested on B2's denominator and B7's cell; B11 Lane 2 / B15 stay the owner's `claude plugin eval` run.
- 2026-10-07 — B2a gate round 2 RED (no code defect; three hard items need rulings or the owner) → fixer: stall headroom at root (cooperative pacing, 12 ms batches, D5/D6 turns, the reads' stall bound), B3's tool-level positive control, the `fx10h-usage` UUID note; rulings still requested on B2's denominator and B7's cell; B11 Lane 2 / B15 stay the owner's run.
- 2026-10-07 — B2a gate round 3 RED (the same three hard items; five soft) → fixer: E3 live on a cold cache (unknown week = `tbd`, box score first, nothing conditioned without live facts — `partial`), the Skills' `partial: true` handling, A2's wrapped trade-block note (B8 positive control on every variant), `client_ref` path-listed, the CBS guid note; rulings still requested on B2's denominator and B7's cell; B11 Lane 2 / B15 stay the owner's run.
- 2026-10-07 — Stage B2a ✅: 17 agents (integration killed by the Mac sleeping after committing its fixes; the gate's 3 fix rounds completed the work); last gate round: no code defect; rulings R5-3 (B2 denominator), R5-4 (B7 basis), R5-5 (Lane 2/B15 to Stage C). Paused at Chad's request; resume steps in ▶ NEXT STEP.
- 2026-10-10 — Stage B2b integration (Phase 3): v2-opportunity in E1 under `full`, store migration 002, E5 `league_fitted`, E7 cascade v2, E10 calibration, E13 attribution and proposals, `eff tune` on the real store; C1–C10 in `docs/evals/phase3-summary.md`; facts in "Build facts (Stage B2b)". The B2b gate is the orchestrator's next step.
- 2026-10-10 — B2b gate round 1 RED (C2 waiting on rulings; C2's `full` evidence on Phase 2's model) → fixer: C2 replayed on v2-opportunity (identical-to-ESPN lineups on both bases, shown structural), the seeding simulator's posterior mean draw, C5 on the Phase 3 forecast (rule vs trending met) and the league-fitted demand curve, the fixture tooling's write-host import; rulings requested for R6 (C2 × 2, research 05 §1.3, research 05 §2.4's k).
- 2026-10-11 — B2b gate round 2 RED (C2 alone, waiting on R6) → fixer: the two transport findings (`-32700` for a non-JSON stdin line; a `__proto__` argument key reaches the strict schema).
- 2026-10-11 — B2b gate round 3 RED (C2 alone, waiting on R6; ▶ NEXT STEP stale) → fixer: ▶ NEXT STEP rewritten to the B2b state; C2's calibration evidence gains the reliability term's calibrated floor (test-held; the as-played term sits below it). Next: the orchestrator rules R6 and re-gates.
- 2026-10-11 — Stage B2b ✅: 16 agents (Phase 3 model wave; C1, C4, C6, C7, C9, C10 met; C3/B14 needs_time; C5/C8 soft); gate red only on C2 (plan text) → rulings R6-1 … R6-5. Stage C workflow saved (`docs/scratch/workflows/effmcp-qa-pentest.js`). OWNER STOP issued.
- 2026-10-14 — Stage C paused at 29 % weekly usage (safe point): round 1 at 62/93 fixed + re-verified, 29 open; R7-1, R7-2 ruled; the continuation workflow now costs each step per agent and routes twice-failed items to an any-file architect.
- 2026-10-18 — Stage C paused at 67 % weekly usage (safe point): round 1 closed at 89/93 fixed + re-verified; round 2 found 87 (40 verified: 37 confirmed, 13 high).
- 2026-10-19 — Stage C paused at 86 % weekly usage (safe point): round 2 at 43/79 fixed + re-verified; CI test job timeout raised 15 → 30 min (suite outgrew it).
- 2026-10-22 — Stage C paused at 57 % weekly usage at the round-2/3 boundary: 167/172 confirmed findings fixed + re-verified; CI red on a new MCP SDK advisory (stdio unaffected; 2.3.1 needs the dependency review).
- 2026-10-25 — Stage C resumed. The SDK 2.2.0 → 2.3.1 (server, core, dev client) and `zod` 4.6.5 → 4.6.7, each reviewed statically (diff, install hooks, dependencies, SLSA provenance and `npm audit signatures`, licence — the SDK's `license` field is Apache-2.0 from 2.3.0); rows in `docs/plan/changelog.md` "Reviews"; the runtime tree keeps its six names.
- 2026-10-25 — Stage C round 2, cross-cutting: rulings R7-3 (setup prompt), R7-4 (E10 attribution) and R7-5 (ROS wiring tests) carried out (changelog B5); re-verification next.
- 2026-10-25 — Stage C round 3, repo-root: `docs-prebuild-markers-remain` fixed — SECURITY.md's scope, `docs/README.md` (the approval, the changelog's build sections, `evals/`, the build program) and this file's intro, finding 10, Program status and Open items describe the build; `.env.example` comments out `ESPN_SEASON` (README row with it). Held by `tests/lint/status-docs.test.ts` (pre-build words; HANDOFF's state sections, its iCloud and reading-order lines, the build stages; plan 10 §0's withdrawn estimate; the `docs/` index) and `tests/lint/env-example.test.ts` (the file's set lines resolve to the defaults in every season).
- 2026-10-26 — Stage C paused at 90 % weekly usage in round 3: SDK 2.3.1 reviewed and pinned (CI green); R7-3–R7-5 fixed; 194 fixed + re-verified overall; round 3 found 80 (37 open, 15 awaiting re-verification).
- 2026-10-28 — Stage C final gate RED (5 ledger items open; G1 INTERNAL past 11.6 days of dataset age; a red drift row the CLI could not clear; timing flakes under load) → fix round 1 (`e40fd88` … `7f39044`): every gate problem fixed at root with tests, except `ci-default-branch-controls-inert` (the Stage D merge or a setting); `docs/evals/stage-c-backlog.md` tracks what stays open; changelog §B6.
- 2026-10-28 — Stage C final gate, second run RED on no agent-fixable defect (the owner's stale datasets, the default branch, rulings, the ledger) and three low items → fix round 2 (`01cb8e5`, `2396b07`): the clone's own `.mcp.json` is no registration in doctor row 2 or uninstall; `espn_get_league` restates keepers (F6); the news matcher's ruling list is complete (choices 5, 6); changelog §B7.
- 2026-10-28 — Stage C final gate, third run RED on the owner's stale datasets (doctor #10) and low items → fix round 3: every prompt's arguments strict (an undeclared key, `__proto__` included, is -32602 and never quoted); E3 `season` prices division winners first (`division_rule`, F8); the backlog's matcher scope, F8 options and informational items; changelog §B8.
- 2026-10-28 — Stage C final gate, fourth run RED on the news matcher's shared names (`news-match-universe-homonyms`) and the items changelog §R8 rules → R8-3 built (`cb2bcc7`): a loosely named team is never evidence for a shared name's holder, the cues cover result and play wording, position words from ESPN's `position_id` decide on both paths, and an item no single holder is left for is counted; the gate's four batteries are tests (battery 1: 10 misattributions → none), one roster-move title stays open for a ruling (`docs/evals/stage-c-backlog.md`); changelog §B9.
- 2026-10-28 — R8-3 fix round 2 (`91a8c1b`): the independent attack on `cb2bcc7` found 14 ways the matcher still broke R8-3 (a loose mention cancelled a ruled cue, another player's position was read as the subject's, the residual was read more widely than clause 6, cue-list gaps and idioms, a surname path without cues, an uncounted surname); each is fixed at root with the attack's texts as tests (`tests/sources/news/match-r83-round2.test.ts`; 52 of the 118 changed tests fail at `52796bf`), and battery 1 has no misattribution; the roster move to the star's own team stays open for a ruling, with two as-built limits (`docs/evals/stage-c-backlog.md`); changelog §B9 "Fix round 2".
- 2026-10-28 — R8-3 fix round 3 (`c16b9d8`): the independent attack on `7b9572c` found 16 ways the matcher still broke R8-3 or lost what `f41e810` had (another player's position in a headline topic's clause, own-team loss idioms in capitals or dashes read as games, "injured" read as a label, missing move and label forms and "at" between teams, a teammate taking the subject's cue, a no-person sentence's game dropped, plain play variants, two untested cue lists, initials read as positions, a surname path a written position could block or that gave what the full name refused, a position next to a surname ignored and uncounted, a quadratic pass); each is fixed at root with the attack's texts as tests (`tests/sources/news/match-r83-round3.test.ts`: 27 of its 35 fail at `7b9572c`, 32 at `f41e810`; `match.perf.test.ts` bounds the worst case), 23 deciding lists are held word for word and entry by entry, unique names still match as at `f41e810`, and the gate's batteries are unchanged; the roster move to the star's own team stays open for a ruling, with three new as-built limits (`docs/evals/stage-c-backlog.md`); changelog §B9 "Fix round 3".
- 2026-10-28 — R8-6 built (`154838b`): the news matcher fails closed for a shared name — only a label next to the name picks a holder (a team or a position directly before it, in parentheses after it, or in the headline's name tag before the colon, fitting exactly one holder), the prominent holder takes an item only when a broad scan finds no team and no position anywhere, and no cue, game, describing sentence, topic clause or roster move picks one (`cues.ts` removed, `labels.ts` new; unique names match a frozen `f41e810` oracle); the 16 violations open at `dbe9686` and the attacks' 443 misattributions are tests at their R8-6 outcome, none reaching the other holder, every closed list is held entry by entry, and the last attack's 4,000-character item is linear (1.8 ms; 203 ms at `dbe9686`); the open roster-move title is closed; the recall cost is measured (changelog §B9 "R8-6 — the matcher fails closed"; `docs/evals/stage-c-backlog.md`).
- 2026-10-28 — R8-6 fix round 2 (`1ca78bf`): the independent attack on the first build found 23 violations (fourteen forms the scan missed, five label readings against adjacency or ESPN's position id, the first-mention reading, a spelling past the scan, unheld character sets); each is fixed at root — one folded reading for the label and the scan, line and paragraph breaks kept (stored titles and blurbs keep their line breaks) and read, a closing quote no possessive and a label of teams alone only at the opening of its clause, ESPN's own position its own id, every mention's label counted (a segment writing the name labelled and not picks no one), a suffix only narrowing the holders, and every team and position form of the round's sweep found; the violations, their variants and the round's batteries are tests at their outcome (none reaching the other holder but the readings the backlog lists), every list entry and character-class entry is held by a behaviour (a mutation run caught all 626), and the recall cost is measured (changelog §B9 "R8-6 fix round 2"; `docs/evals/stage-c-backlog.md`).
- 2026-10-29 — R8-6 fix round 3, the first under R8-7 (`93f8843`, `a35e5fe`): the independent attack on `66bb2a2` found 11 violations, and each is fixed at root as R8-7 settles it. A surname of the item's full name carries its label. A bare shared surname reads its label in every form and is counted beside other refs. A spelled suffix narrows a label and never takes the residual. Dotted abbreviations and every scan form label (one set of forms). Ordinary-word abbreviations count in capitals or after a game or move word. The scan's lists are complete for all 32 teams in every R8-7 (1) category (stadiums since 2015, facilities, towns, camp towns, state abbreviations, hashtags, fans' names) and for every position form, spaced, hyphenated or glued. A closing tag alone is held by a test. Each violation and clause has a test that fails at `66bb2a2`, every one of the 854 list entries and the code mutants is held, and the recall cost is measured (changelog §B9 "R8-6 fix round 3 — the first under R8-7"; `docs/evals/stage-c-backlog.md`).
- 2026-10-29 — R8-8's targeted round (R8-6 fix round 4, `cd7f99a`), and the news matcher is now frozen for Stage C under R8-8: the attack on `08524ff` found 19 violations, and each is fixed at root. A suffix after a surname mention narrows its holders. Round 3's first-name reading and capitalised-word-after gate go, so a shared surname a capitalised word stands beside is a mention, labelled or counted, and the teams-alone test reads the possessive next to the name. An ordinary-word abbreviation in capitals labels after a game or move word, and a possessive home and nickname labels. A team-word surname is counted. The label reader reads a state's period, an initialism in any case and a hashtag's teams. A shared name's all-caps possessive is read. The forms the attack named are listed (facilities, the camp town, stadium, city short names, positions, ESPN's HC, TQB and D/ST). The crafted item is linear (2.6 times a benign item; 1,000 build in 5.9 s, 77.8 s before). Every LEAD_WORDS, STAFF_WORDS, multi-team and code entry is held by a behaviour, and spellingsOf is bounded. Unique names still match `f41e810`, the gate's batteries are unchanged, and no wrong holder is added; the known limitations are listed (changelog §B9 "R8-6 fix round 4 — the targeted round under R8-8"; `docs/evals/stage-c-backlog.md` "Known limitations of the news matcher (R8-8)").
- 2026-10-29 — R8-8's verifier item (R8-6 fix round 5, `5531653`), and the news matcher stays frozen for Stage C under R8-8. The verifier of the targeted round found one gate-class item at `67bc88e`: a shared surname that is also a team form ("Brown", "Houston", "Henderson", "Washington") repeated to the caps cost 11 to 20 times a benign item, and 1,000 took 41 to 60 s to build. It is fixed at root: each label form and tag item is read once per item, the ordinary words' spellings are keyed once, and a form of several words is looked up only after two words that open one. The items now cost at most 3.6 times a benign one, and the perf test's 1,000 build in 8.3 s (73.0 s at `67bc88e`). Nothing the matcher reads changes (a differential against `67bc88e` over 264,626 texts and 6.8 million word reads), so refs, counts and the known limitations stand. A mutation run found four code entries no test held; each now has one (changelog §B9 "R8-6 fix round 5 — the verifier's item under R8-8").
- 2026-10-29 — Stage C ✅. R8-8's targeted round (fix rounds 4 and 5: `cd7f99a`, `67bc88e`, `5531653`, `b9d73eb`; an independent verify after each, no regression), then the news matcher frozen at `b9d73eb`. The final gate (run with the re-gate prompt `0b21c01`) passed at `0b21c01` with 0 fix rounds: every build, test, supply-chain, secret, hostile-input and protocol check, the news matcher under R8-8 and the live read-only smoke (doctor exits 1 only on #10 and #11, R8-1's case); CI green. Non-blocking: the gatekeeper's guard control ran `security -h` once (help text only; no keychain read; guard fixed, check re-run), and a fixture-mode auth-gate note is recorded in the backlog. Next: Stage D (the fast-forward of `main`, CI green on `main`, the owner's install).
- 2026-11-02 — The owner's install (Stage D's second step; `main` had been fast-forwarded to `18fa414` on 2026-10-29, no merge commit, and its push run went red on macOS: below). The install, every step approved by the owner: a runtime clone at `18fa414` outside any file-provider directory, the plugin at user scope (`full`), the Claude Desktop chat entry, `eff refresh all`, `eff install-launchd` (20 jobs), `eff transactions --backfill` (the default run died RATE_LIMITED part-way and was finished one `--seasons` at a time: a defect, fixed on 2026-11-03), `eff probe` green and `eff doctor --online` exit 0 (R8-1 closed). Doctor's one warning: two older `claude mcp add` registrations in another project folder, the owner's to remove. On the live news feeds, about 23 of 178 items named a shared name and got no ref: R8-8's known recall cost (`docs/evals/stage-c-backlog.md`).
- 2026-11-03 — `main`'s CI went red after the Stage D fast-forward; each flake is fixed at root on `build/phase-1`. The A16a cooperative property (`kernels.test.ts`) failed on a deterministic fast-check counterexample, not on timing: the test's float clock reads a 0.5 ms step as 0.49999999999999989 ms, so two steps share a chunk. The property now checks the chunks the runner timed, pins the CI case and has a cheap-step sibling. `stall-parallel`'s macOS failure was R8-2's "cannot be measured" on a host that set all three windows. The helper now matches R8-2: a JavaScript block over the bound beside a longer host gap is never excused, the stall is asserted unrounded, and each window's evidence is reported. v2's scoring step (30–82 ms of CPU) now scores 128-sample slices with byte-identical answers. The scheduled run's cancelled `process (macOS)` was GitHub's (no hosted macOS arm64 runner was acquired); nothing changed for it (`docs/evals/stage-c-backlog.md`, "Ruled R8-2").
- 2026-11-03 — `eff transactions --backfill` no longer dies RATE_LIMITED part-way (found at the owner's install on 2026-11-02: the default run's ~37 reads met the limiter's 30-a-minute window, and the owner finished it one `--seasons` at a time). Every read now goes through `src/cli/espn-pacing.ts` (`PacedRun`): 24 reads a minute, start to start, so the run never fills the shared window and the server and the jobs keep slots. A full window or ESPN's Retry-After is waited out with one stderr line (counts and seconds only) and the same read is retried, within two bounds: five refusals in a row, and the planned reads' windows plus one spare. Ctrl-C ends a wait at once, because the backfill now claims SIGINT/SIGTERM. A spent daily cap, a second concurrency refusal in a row and every other failure end the run as before (same exit, same line). The limiter's caps are unchanged. The sweep of `src/cli/**` found no other command that sends more than ~20 ESPN requests and can meet the window: `eff refresh espn:*` with `--seasons` sends up to 28 per source, but its source paces them at one a minute; every other command sends 15 or fewer. `io.sleep` now reaches the provider's limiter, so the CLI tests run on fake time.
- 2026-11-03 — Rulings R9-1 to R9-5 after the plugin eval's pilot are built (`docs/plan/changelog.md` §R9; commits `fc7b510`, `b913e3f`). Orient's `not_configured` row splits on `league.is_public`: a public league prints one Session line and continues keylessly, and a private or unknown one hands over to session-check and stops. onboard and session-check follow it, and check-skills asserts it in every orient copy. A shared convention resolves "my RB1" by ESPN's week projection. Fixture mode reports a variant's scripted credential state and probe result as a label only (`src/services/fixture-credential.ts`): never a value, no request, keyless reads, and the guard runs first. ON-5-E, SC-1, SC-3 and SC-6 are back. WV-7-E is held out: orient's `rejected` row stops at Step 0, and the case expects the answer to carry on, so it needs a ruling. The eval-case defects are fixed on the case side or with gen-fixtures variant data (post-run's free agents lose a stale waiver date; a new variant, `outlook-more-work`). retro no longer promises a corrections-window close time. The waivers and roster-audit descriptions draw the drop-for-an-add boundary (listing 4 592 of 4 600). A trigger negative now fails only when its Skill fires first. Every injection case has a base: new AP-7, NC-6, NC-7 and SC-8; KD-INJ names KD-1 and SS-INJ-2 names SS-7. IC-INJ, RA-INJ and WV-INJ moved to injections their Skills read. Next: rebuild the suite (`--seed --seed-datasets`), run the inj-base pass with `--keep-temp`, then `--baselines`, then `--runs 2` on Sonnet with Opus on both lanes. Re-run the trigger cases of waivers and roster-audit, whose descriptions changed.
- 2026-11-03 — The verifier of the CI flake fixes (`85739b2`) found two items. `project-slices.test.ts` held v2's scoring calls to the constant it checks, so a whole-set slice passed it. It now holds the lines each cooperative step scores to a fixed ceiling of 256, so that slice fails without a clock (`d96dc66`). `stall-parallel` passed 28 of 30 runs under four busy loops. Both failures were R8-2's "cannot be measured" on a host that set every window, and the code does what R8-2 rules. A reliable pass under that load needs the owner: keep R8-2, or amend it to judge such windows by the server's own CPU. Found on the way: `latency.test.ts`'s `full` P1 analytics window fails on Linux CI now and then (`4e3a2c3`: 104.9 and 62.1 ms, then green on its third attempt; `c9849e4`: 63.8 and 143.4 ms). The suite now prints each window's evidence with its verdict (`00295e0`). On Linux that window's longest gap is mostly off the CPU, with no involuntary switch, so the next red run will show whether the host or a wait in the server set it. On the owner's Mac a cold `espn_analyze_evidence` runs 76 ms of CPU in one turn, over the bound, and one trade step takes 30–45 ms; splitting those slices is open. A dispatched `process (macOS)` on `8665842` passed `stall-parallel` (one window per measurement). It failed on the news matcher's R8-8 cost-ratio check instead: 6.4 times a benign item against a bound of 6 times, timed on the wall clock (at most 3.6 times locally). See `docs/evals/stage-c-backlog.md`, "Ruled R8-2".
- 2026-11-03 — The backfill fix's verifier items (`4141144`). F1: a re-run more than a day after a run died STALE_ONLY on a full window. Its cached weeks were past the 1-day hard limit of `espn_transactions`, so the provider's stale fallback replaced the limiter's refusal with STALE_ONLY. `EspnStaleOnlyError` now keeps the failure as its `cause` (the code and details are unchanged, because every mapping reads `effCode` first). `PacedRun` waits out a refusal behind it, and rethrows one it does not wait on as RATE_LIMITED. F2: another process's burst could make the limiter wait inside a read until just before its 20 s deadline; the request then timed out (counted by the shared breaker) and the run died. Before each read the backfill now looks at the shared bucket's newest rows, read-only (`windowFreeInMs`, the store's own count), and waits for a full window itself. Those waits count against the same bounds. Past a bound the read goes to the limiter as it is. F3: a read refused after Ctrl-C no longer prints a wait line. Under a refusal storm the run now stops at the wait budget (3 whole-window waits) instead of after 5 shorter ones; the exit, the line and what it stored are unchanged. The limiter's caps and semantics are unchanged.
- 2026-11-03 — The backfill's account-safety items on `fbbd705`. F1: after Ctrl-C, a read already waiting inside the limiter still sent up to 20 s later; each read now runs under its own upstream budget, which the run's signal aborts, so it is refused before its slot (no row, nothing sent) and the run ends with its `interrupted` line, no failure recorded. F2: pacing counted reads, not requests, so retries on a flaky ESPN let the run alone fill the window; a read now starts only while the shared bucket's last minute leaves room for its every attempt (at most 24 requests in any minute, retries included; 22 reads a minute). The limiter's caps and semantics are unchanged.
- 2026-11-03 — The backfill's verifier items on `76269ba`. V1 (Ctrl-C): a read the signal cut could still return a value, because the provider's stale fallback serves a cached copy in place of the aborted request; counted as done, a Ctrl-C during a re-run's last read ended the run 0 and recorded it as worked. A value returned after the signal is now the run's interrupt, not a read done. V1 (bounds): past a wait bound the read went to the limiter as it was, so beside a busy server the run filled the shared window, and with retries its own requests reached 27 in a minute. Past a bound the run now stops before the read, as the limiter's own `window` refusal (the `stopped` line, RATE_LIMITED, exit 1; a re-run resumes). V2: the look counted a row stamped far ahead of the clock (a clock since set back) as made now at every look, so it never aged and the run waited out its budget for nothing. A row more than `REQUEST_SKEW_TOLERANCE_MS` ahead now holds no slot in the look (only a request's `tryRecord` re-stamps it); one ahead by less is counted at its own stamp, as the store counts it. The limiter's caps and semantics are unchanged.
- 2026-11-03 — The plugin eval's round 2 after §R9 (`42942d4`; `docs/evals/stage-c-plugin-eval.md`). Sonnet's `llm` graders pass 66.3 % (pilot 46 %; the bar is 80 %), its free graders 385 of 410, and its mean case score is 0.80 (pilot 0.59). Opus fired correctly on 90 of 90 trigger runs and Sonnet on 82 of 90; Opus Lane 2 did not run. B15 and B11 Lane 2 still fail. N1 is gone except on one short news-check path. The triage: 3 product defects, 11 Skill-text defects, 13 eval-case defects, 6 harness cases and 23 model-variance cases. The rulings it needs and round 3 are in ▶ NEXT STEP.
- 2026-11-03 — The hourly transactions job on the owner's install failed `ESPN_DRIFT_DETECTED` from the week's rollover (11:30 and 12:30 UTC), with drift red on `mTransactions2` `$.transactions`: an answer without the list, most likely a week nobody had moved in yet, which nothing excused (only `mPendingTransactions` had the absent-means-empty rule). Fixed in `ec68d08`; the ACL listing that did not complete at wake is run once more, still fail-closed (`e94c135`). The verifiers found ten items: the six in the code (two the same gap) are fixed with tests (`82478e7`, `4ddf3e7`, `ccc2231`, `1d38f6b`; CI green on `1d38f6b`), and the four on the recovery steps and the docs' wording are answered in ▶ NEXT STEP item 4: the excuse needs ESPN's recognised base (its own `draftDetail` object; every cookie-bearing league answer in the owner's cache has one) and no count header above 0; it clears no red row unless ESPN counts 0; the first excused answer per view is logged at info with its key names and count; the job fails as drift when a period that listed executed moves answers without the list; `eff refresh espn:drift` re-reads the job's recorded period (it sent no request for this view before); `espn_analyze_league_activity` reads the standings first and answers partial, not NOT_FOUND; two incomplete ACL listings hold the second run off for 30 s. The cookie-bearing shape is still unrecorded: the next empty-week run's info line records it.
- 2026-11-03 — The docs record the owner's install and R6-3 live (`espn_analyze_waivers` reads `premium_basis: league_fitted` on the owner's league). `main` is fast-forwarded to the commit that carries this entry once CI is green on it, and the Log records `main`'s run, which closes Stage D. ▶ NEXT STEP, Program status and Open items, the README's status lines, the build program's RESUME HERE, the Stage C backlog's header, SECURITY.md and the plan index follow; Stage C's gate record moves to "Build facts (Stage C)".
- 2026-11-03 — Stage D ✅: `main` fast-forwarded to `6182a9e` (26 commits, no merge commit, every one with the no-reply identity), and CI is green on `main` (run 41682577637). A second review of the close-out docs found nine items (a stale stall claim in the CHANGELOG; the owner's update steps: quit the apps first, the marketplace update, `toolset=full` on the reinstall, and the recovery's conditions; the fix's counts; a date; the Phase 2 row's caveat); each is answered in this entry's commit. `main` follows `build/phase-1` by fast-forward.
- 2026-11-04 — Rulings R10-1 to R10-8 (`5daf13a`) on round 2's open questions, and R10-9 (`a2fad60`) on R8-2 under load, under the owner's delegation of that day ("get everything completed"; each ruling reversible): E14 items carry the entry's `note`; `why_they_accept` once per reading; retro's seeded week gets a scored alternative; TR-3's long-shot line stands; orient's positional ask; NC-2's rubric; the `rejected` row split on `is_public`; baselines from the best kept run; a stall window the host set judged by the server's own longest CPU run.
- 2026-11-04 — Round 3 of fixes (`b948238` … `80783e2`; CI green): the server stream built R10-1, R10-2 and R10-7's keyless path, `json_like` and `role_marker`, the credential-shaped read-back refusal and the timing items (the cold evidence turn, trade's pair step, the roster parse and strip, the result check split; the turn gate yields after 8 ms of CPU); the Skills stream built R10-1 to R10-8 in the Skills and every round-2 Skill-text and eval-case fix (`01594eb`, `d18d7d1`, `0d6d711`). Verifiers per stream, every confirmed finding refixed with a failing-first test. A keyless probe of a public league showed ESPN serves the transaction feed anonymously and pending claims empty, which rulings R10-10 to R10-16 (`e0a52b5`) then ruled.
- 2026-11-04 — Round 3b (`fae7527` … `8af90b6`; CI green but for the Linux stall, below): the cookie gate's feed and pending split (R10-10), E11 from the persisted history (R10-11), E13's `calls[].note` (R10-13), TR-5-E's fixture (R10-14), the news matcher's counted growth check (R10-16) and R10-9 in the stall helper; the Skills side (`c6305bd`, `c82c6dd`, `0d2ff5d`, `f33d9bd`). Rulings R10-17 to R10-22 (`a0583d9`) followed its verifiers.
- 2026-11-04 — Round 4 (`7bab75e` … `7b84871`; CI green): the jobs and the backfill under a rejected session (R10-17), no stale settings on a refusal (R10-18), refused reads spend no budget (R10-19), E13 keeps the most whole calls (R10-20), the fixture-mode pending claims by scripted state (R10-21), the lineup trim warnings (R10-22) and the live scoreboard's per-side counts. Linux CI's intermittent stall found and fixed: SQLite's WAL auto-checkpoint inside a commit on the event loop, now on a worker thread (`fc59008`); the slice-steps flake was the envelope fit counting the ages' digits (`44f3ebf`). Rulings R10-23 to R10-27 (`5ca1f37`) followed.
- 2026-11-04 — Round 4b (`a3531bf` … `6eda72d`; CI green): zero requests on a known-private league with nothing stored (R10-23), direct-swap compare pairs (R10-24), E13's per-kind counts (R10-25), the `private-league` variant (R10-27), E10's injury against ACTIVE, every process honouring another's rejection, and the Skills and cases on the private variant (`998a189`, `322b5b6`). Rulings R10-28 to R10-30 (`353965d`) followed.
- 2026-11-05 — Round 4c (`fc863c9` … `e989e78`; CI green): the `private-expiring` and `private-league-none` variants (R10-27, R10-28), E2's cross-check against the own line (R10-29), E10's health cover (R10-30), schedule rows independent of the window, strict coin flips (F12), the analytics batch at 8 ms, and a defect the property hunt found: the clinched and eliminated flags with no game left under divisions and coin-flip ties (`4d1eadd`); WK-10 on a settings-only seed (`6167bc0`, `50e3250`, `870a34f`). Rulings R10-31 and R10-32 (`cab2a31`) followed.
- 2026-11-05 — Round 4d (`775e5ef` … `2ac3443`; CI green): a session refusal is said in every tool and resource, never as "unavailable" (`src/mcp/refusals.ts`, a 135-case sweep); E11's lines one per fact; absolute fixture roots refused; the chain of cached reads split, so every P1 tool's longest CPU run read under 20 ms on three Linux CI runs in a row; WK-11, the full briefing on the mid-procedure state (R10-31). Both refix agents stopped at the round's 66 % usage gate with their work committed; ruling R10-33 (`caa3ab2`) answered the one question left.
- 2026-11-05 — Close-out (`e4239b5` … `8f607f4`; CI green): the per-tool CPU notices split under GitHub's 4 096-character cut, R10-33 (`EFF_FIXTURE_SEED`, the eval seed's fixture-only path; no eval run's server carries it) and the Skills follow-ups of round 4d; one verifier per stream. Its findings, fixed: E10's plays carve-out is an allow-list, not a deny-list (`8f607f4`); every fixture read refuses anything but a regular file, so a FIFO no longer blocks the process (`ee7fe63`); RT-5 and RT-6's graders and counts held to the server (`1244ed7`, `87adc8e`). The orchestrator read every source diff and added `8e43083` and `54cef1f` ("week N" is never the coming game; the Skills say what may follow a plays phrase). A verifier noted that a second `espn_check_auth` within a minute answers RATE_LIMITED: plan 02 §2's once-a-minute probe, which session-check already handles.
- 2026-11-05 — The Dependabot PRs (plan 04 §2): PRs 1–3 applied, PRs 4 and 5 declined (`5dce764`, `6d46e3f`, `5197c27`; CI green). The MCP SDK 2.4.0 adds the Skills extension on subpaths this server never imports (the stdio path, both protocol eras and every tool listing unchanged; a raw JSON-RPC sweep of 28 server processes found only `sdk_version` moved); `@napi-rs/keyring` 2.1.2 re-passed plan 02 §7.2 items 1–4 (its macOS binary now Developer ID-signed and notarized; each platform package ships `LICENSE.third-party.md`, which `check-no-scripts` admits by name); `hyparquet` 1.31.5 (the 27 seeded dataset tables identical); the dev toolchain and three action pins. `@types/node` 26.6.5 declined (its types accept three calls undefined on Node 24.21.0; 24.19.2 taken) and TypeScript 7.0.2 declined (typescript-eslint 8.72.1 peers `<6.1.0`; `npm ci` fails ERESOLVE, lint refuses it); `dependabot.yml` ignores both until their re-check triggers. Two verifiers (supply chain; regression) found nine items, all fixed (`eb90ea5`: the supply-chain checks under a UUID-named checkout path; `9810771`: the Reviews table rejoined, Declined rows, TypeScript 7.x ignored only, the keyring row's licences; `625e2ab`; CI green). Disclosed by the review: in a scratch copy, an `npx tsc` fetched npm's `tsc` placeholder (2.0.4) and ran it once; it only prints a message, nothing reached the repository, and it may remain in npm's `npx` cache.
- 2026-11-05 — The orchestrator's follow-ups after the dependency review: E13's optional reads absorb only what an optional read may lose and a bug answers `INTERNAL` (`8f41601`, the round-4d backlog item); rulings R10-34 (guardrail 9's coin flip) and R10-35 (licences inside a prebuilt binary; `525a456`) and the Skills' guardrail 9 (`2dab2ff`); CHANGELOG, README and backlog (`cabd63c`). Two independent verifiers: the guardrail's first wording contradicted E2's ΔP(win) branch (a `[−3, 0]` pair flagged `coin_flip: true`), so R10-34 and the Skills defer to `coin_flip` and trade's `fair` (`3b2e3fe`, `c54070f`); the supply-chain checks read a hoisted copy when a masked path did not rebuild and now fail closed (`3d8a13e`); four doc items (`8091e9d`). Two more verifier passes on the refixes found that each wording listing E2's rules missed one (a zero-scoring seat, a forced change, a `compare` pair), so guardrail 9 now defers to the tool: what is a coin flip is its `coin_flip`, the rec's words for a held change and trade's `fair`, and a held change is named as the rec names it (`383d2ed`, `f48804c`, `7b261d1`, `c6a457d`, `02be43c`, `efc8286`). Backlog items: the optional reads elsewhere that still absorb every error, or only an outage, and whether a change that cannot gain should ever be flagged a coin flip (by ΔP(win), or at a zero-scoring seat).
- 2026-11-05 — `main` fast-forwarded to `efc8286` (145 commits, no merge commit, every one with the no-reply identity), CI green on `main` (run 42118298864). The owner's runtime clone and the plugin updated to it; round 3 of the plugin eval prepared for after the weekly usage reset (its prompt and workflow script outside every repository; the scheduled task that would start it was refused by the session's permission check, so the owner starts it: ▶ NEXT STEP). The README's upgrade step said a plain `claude plugin update` keeps the old copy at an unchanged version; a current client reads a folder plugin in place, and the step now says both. On `main`'s push Dependabot re-ran its updates; its security update for `minimatch` (the dev-only advisory in the backlog) failed, as `npm audit fix --force` would need a breaking change.
- 2026-11-11 — The owner's `eff doctor --online` showed row 2 warn ("registers this server twice") and row 24 FAIL ("plugin copy is older"), both doctor's own false positives: row 2 counted the Yahoo sibling's server (another program's key in another project's local scope) as this one, and row 24 judged the stale plugin cache copy where Claude Code 2.1.308 reads a directory marketplace in place. The fix chain (`15f19e0`, `241592e`, `c94944d`, `64853fc`, `248eab9`, `44a5d9f`, `552e3d3`, `feff790`, `a2168ce`, `de32a0d`, `eeb0d08`) models how Claude Code 2.1.308 picks a session's servers (scopes, `/mcp disable`, approvals, gone and git-filed project keys, the plugin's load state and dedupe) and was verified by two adversarial lenses a round, each finding refixed with a test that fails without it; the orchestrator read every source diff and ruled D-1 to D-9 (`docs/evals/stage-c-backlog.md`). `main` fast-forwarded to `eeb0d08` (11 commits, no merge commit, every one with the no-reply identity), CI green on `main` (run 43120240025); the runtime clone rebuilt from it at 18:30 (`npm ci`, the build, under the heavy lock), so the owner's doctor carries the fixes. CI's Linux `process` job had failed `retrospective-stall` at `552e3d3` on one 37.8 ms minor GC; a read-only investigation classed it as the server's own, log-independent pause: each `espn_analyze_retrospective` call prepared about 2,576 statements and dropped them.
- 2026-11-12 — The statement cache (`81c2a6c`, `35607df`, `58d64f6`, and the orchestrator's follow-up for the third verifier's three minor findings): every store statement prepared once per connection under the statement guard; a warm retrospective call prepares none and takes about half the time, its scavenge median 1.2 ms (was 3.7); results byte-identical on the fixtures, no bound or test loosened, three independent verifications. Doctor: rounds 9 to 11 (`9338281`, `51d81fd`, `9a3a377`) under D-9, then D-10 freezes row 2's fix text and uninstall's steps at `51d81fd` for contrived layouts, as R8-8 froze the news matcher (every round still found contrived-layout findings, and every refix brought a few); the last round found none introduced by `51d81fd`, fixed print-config's stderr redaction (`9a3a377`) and recorded seven limits. Round 3 of the plugin eval moves to after the 2026-11-17 reset. `main` and the runtime clone follow this commit once CI is green on it.
- 2026-11-14 — Round 3 of the plugin eval, started by the owner before the weekly reset with that week's ceiling raised to about 95 % (usage 73 % → 93 %): 51 batches on `8ca0a6e`, fixture mode only, every planned batch run (Sonnet and Opus baselines, Lane 2 on Sonnet ×2 and Opus ×1, all 192 trigger cases on both models). B11 Lane 2 and B15 are not met on either model (`llm` 66.2 % Sonnet, 68.3 % Opus; triggers 297/300 and 298/300); no product defect; 22 Skill-text and 10 eval-case defects; the report is the round-3 section of `docs/evals/stage-c-plugin-eval.md` (`d89b6f6` … `0665f95`, checked against every results file). Its rulings and fix round wait for the 2026-11-17 reset (▶ NEXT STEP).
- 2026-11-16 — §R11 (R11-1 … R11-5, `60b9a7f`) after round 3. Then its fix round (`60b9a7f` … `f642296`, 2026-11-17; CI green): the judge grades the PASS-if line (R11-3); optional reads absorb an outage or a refusal only, and a bug answers `INTERNAL` (R11-4).
- 2026-11-18 — Round 4 of the plugin eval on `f642296`, both models, `--runs 2` (report `5c81852`, `b377798`). The `llm` bar was met on both models for the first time (88.2 %, 89.9 %). Free graders (521/544, 523/544) and triggers failed; no product defect.
- 2026-11-19 — §R12 (R12-1 … R12-6, `e867419`). Then its fix round (`b9cd228` … `c355819`; independent verifiers and a refix; CI green): fixed Skill lines held by check-skills pins (R12-1); PASS-if lines against the output contract (R12-2); optional reads' warnings by cause, and `STALE_ONLY` absorbed (R12-4, R12-5).
- 2026-11-19 — §R13 (R13-1 … R13-4, `4d113a9`). Then its fix round (`3dd5b76` … `7e6b783`; verifiers, refix, CI green): every joined PASS-if line split into one judge per condition (R13-1); every optional read says its outage by cause, the sweep included (R13-2); plan 09 names every variant (R13-3).
- 2026-11-19 — Round 5 of the plugin eval on `7e6b783`: 54 batches, both models, `--runs 2`, weekly usage 37 % → 68 %, about $509. Report `d7d52c6`, corrected in `e1aa822` after an independent check found 12 issues, all fixed. The `llm` bar was met on both models (92.5 %, 93.7 %). Free graders failed (542/548, 546/548) and so did triggers (407/410, 408/410); no product defect. §R14 (R14-1 … R14-6) ruled on the triage's questions. Paused at 70 % under the owner's 75 % rule (▶ NEXT STEP).
- 2026-11-20 — §R14's fix round (`4896a2b` … `476d393`; Skills and eval-case streams, independent verifiers, refix, gate with a regex-against-fixed-line cross-check; CI green): pinned fixed lines for the round-5 Skill-text items and R14-1, R14-2, R14-5; news-check narrowed (R14-3); exact PASS-if lines (R14-4).
- 2026-11-20 — Round 6 of the plugin eval on `476d393` (R14-6 as the owner amended it): 32 batches, both models, `--runs 2`, weekly usage 74 % → 88 %, about $274. Report `644a5ac`, corrected in `3193336` after an independent check (six findings, all fixed). `llm` bar met on both models (96.3 %, 94.7 %). Free graders failed (Lane 2 544/550, 549/550; Opus base 133/134), and so did Opus triggers (409/410, judged across rounds 5 and 6); no product defect. §R15 (R15-1 … R15-6) ruled. Paused at 89 % under the owner's raised ceiling (▶ NEXT STEP).
- 2026-11-23 — The owner asked to use the week's remaining usage before the reset. R15-1 and R15-3 amended and R15-7 added (`531af94`). Then §R15's fix round (`02fcb3c` … `8cb4d75`): R15-7's audit of every free grader (63 non-ok graders, 94 judges on fixed lines), a Skills stream and an eval-case stream, three independent verifiers (one a regex-against-fixed-line cross-check and an offline replay of rounds 5 and 6), a refix and a gate (118 prose regexes and 499 pins cross-checked). CI green on `62422e9`; `8cb4d75` (docs only) timed out three times in the test job at 30 minutes with no failing test.
- 2026-11-24 — The test job's wall-clock budget 30 → 45 minutes (`959f46e`; the suite takes about 23 minutes and over 30 on slower runners; coverage thresholds unchanged). CI green.
- 2026-11-24 — Round 7 of the plugin eval on `8cb4d75` (R15-6, a full round): 54 batches, both models, `--runs 2`, weekly usage 7 % → 35 %, $533 plus $15 of judges. Report `87778b0`, corrected in `5d89287` after an independent check (two significant and eight minor findings, all fixed). Opus meets every count of plan 09 §5.2's bar for the first time (free graders 560/560, 140/140, triggers 410/410; `llm` 97.2 %). Sonnet meets the `llm` count (96.4 %) and fails six Lane 2 free graders and two trigger runs. No product defect. §R16 (R16-1 … R16-7) ruled; its fix round and round 8 started under the 75 % rule (▶ NEXT STEP).
- 2026-11-24 — §R16's fix round (`f328c6a` … `bb0744c`): a Skills stream, an eval-case stream and a server stream (R16-6, `c1778a6`: `espn_analyze_waivers`' `truncated_names`), four independent verifiers (Skills, eval cases, server, cross-check and replay of round 7), a refix and a gate (two mismatches fixed in `93ded17` and `1eddbc5`; 669 pins; planSuite 0 errors; full gate on a clean worktree: 14 731 tests, 230 process tests). Every Skill's `description` and `when_to_use` byte-identical to `8cb4d75`. CI green on `bb0744c`. About 9 weekly points.
- 2026-11-24 — Round 8's run stage died on a network outage (ENOTFOUND) during its tenth batch; batches 1 to 9 had finished cleanly. Resumed on the same head: the clean batches kept, the cut batch moved aside and re-run.
- 2026-11-24 — The owner's OK: `main` fast-forwarded to `5755a6a` and the runtime clone rebuilt at it (19:36 ET); the 75 % rule lifted (R16-7 as amended).
- 2026-11-25 — Dependabot PRs 6 and 7 reviewed under plan 04 §2 (static tarball diffs, integrity, signatures and provenance, advisories; an independent verifier): the dev bumps applied in `26a5aa1` (vitest 5.1.0, eslint 10.15.0, typescript-eslint 8.74.0, eslint-plugin-import-x 4.18.1, minimatch 11.0.9; the dev-only GHSA-g3hv-75wg-m249 closed, `npm audit` 0; zod's deprecated `message` param renamed `error` in 30 schema reasons, the advertised schemas byte-identical), `c96662c` (V1). `hyparquet` 1.32.0 deferred: plan 04 §2 must record its pin, and that file holds the owner's uncommitted edit. CI green.
- 2026-11-25 — Round 8 of the plugin eval on `bb0744c` (R16-7, a full round; the owner lifted the ceiling mid-round): 54 batches, both models, `--runs 2`, weekly usage 46 % → 78 %, $534 plus $15 of judges. Report `2262698`, corrected in `515020f` and `220499e` after an independent check (ten findings, all fixed). Every §R16 target landed. Neither model meets the bar: Sonnet fails four Lane 2 free graders, one trigger run and the injection condition (AP-INJ run 2); Opus fails one negative trigger run. No product defect. §R17 (R17-1 … R17-9) ruled; its fix round started (▶ NEXT STEP).
- 2026-11-25 — §R17's fix round (`3160171` … `8f1c406`; three streams, four verifiers, a refix and a gate; CI green; about 10 weekly points). Round 9 on `8f1c406`: 20 of 54 batches (Sonnet) before the old 97 % gate; Sonnet's Lane 2 free graders 560/560; injury-cascade neg-03 fires on both Sonnet runs; `matches-base` 9 of 30 failing, unread. The owner amended R17-9 (use the rest of the week to 98 %/98.5 %, then refresh the weekly usage up to twice, notified by push; no wait for the reset); round 9 resumed.
- 2026-11-25 — Round 9 of the plugin eval on `8f1c406` (R17-9, a full round, in three attempts under the owner's usage rule; the owner's first refresh came mid-round, 98 % → 0 %): 54 batches, both models, `--runs 2`, $543 plus $17 of judges, no batch re-run. Report `98dc42d`, corrected in `05395ea` after an independent check (two significant and seven minor findings, all fixed). Opus meets every count of plan 09 §5.2's bar (free graders 560/560 and 140/140, triggers 410/410, `llm` 96.8 %, the injection condition). Sonnet meets the free-grader count for the first time (560/560, 140/140), `llm` 94.5 % and the injection condition, and fails one negative trigger case on both runs (injury-cascade neg-03, the Skill loaded first under R17-2's guide). One product defect (the guide). The 2026-11-30 check-in was deleted. §R18 (R18-1 … R18-10) ruled, R18-1's sentence chosen by an independent design panel; its fix round, a pre-flight (R18-2) and round 10 started (▶ NEXT STEP).
- 2026-11-26 — §R18's fix round landed (`7f70069` … `b563c1a`: three streams, four verifiers, a refix and a gate; CI green). The gate's first attempt was cut by an expired sign-in and resumed from the workflow's cache. R18-2's pre-flight on `b563c1a` stopped after two batches: injury-cascade neg-05 fired on Sonnet run 1, and neg-03 was clean on 12 of 12. The diagnostics ran in a scratch workspace in fixture mode, count toward no verdict and cost about $43. neg-05 fires about as often on round 9's head as on the pre-flight's (Sonnet 7/20 and 10/20, Opus 1/10 and 1/10), so the cause is R17-2's rule. Four candidate sentences fired on 0 of 20 runs each. With the chosen one, no run of the 26 other-platform negatives or neg-03 fired (Sonnet 108 runs, Opus 54), all 58 runs of 29 positives loaded their Skill first (Sonnet), and neg-05 fired on 0 of 10 Opus runs. R18-11 (the sentence) and R18-12 (round 10's order: the extras and every trigger batch first, stopping on any failure) were ruled.
- 2026-11-26 — R18-11's fix landed: the server stream `b881a07`, the server refix `c8a24df` (the SDK smoke holds the guide's sentences) and the gate `dee2383`, CI green. Round 10 on `dee2383` in R18-12's order, in one attempt (17:29 to 22:21 ET): 64 batches (10 extras, every trigger batch, each model's inj-base pass and Lane 2), both models, `--runs 2` (neg-03's and neg-05's extras at `--runs 10`), $558.66 plus $16.95 of judges, weekly usage 50 % → 79 %; the stop rule never triggered. Report `56cb783`, corrected in `77d69e3` and `ce99631` after an independent check (two classification findings and four minor ones, all fixed; the verdict holds). Both models meet every count of plan 09 §5.2's bar in one round, the first time in ten rounds: free graders 560/560, 140/140 and 410/410 on each; `llm` 95.1 % (Sonnet) and 95.0 % (Opus) with `matches-base`; every positive fires and no negative does; the injection condition is met.
- 2026-11-27 — §R19 ruled (`0b84f70`): R19-1 confirms the triage's two injection readings, R19-2 rules B15 and B11 Lane 2 PASS and the ship, R19-3 records the backlog below the bar (open, not scheduled; the owner's call). Two independent read-only checks of §R19 and the ship's documents (against the sources; adversarial) and two re-checks of their corrections found that the verdict holds; their findings are fixed in the next three commits, R19-1's full account of Opus KD-INJ run 1 among them (the narrowed read it made to test the tip, and the stream-kdef hardening R19-3 takes for it).
- 2026-11-27 — The ship (R19-2): `main` fast-forwarded `5755a6a` → `894f7da` (60 commits, no merge commit, every one with the no-reply identity), CI green on `main` (run 45955995765); the runtime clone rebuilt at `894f7da` (`git pull --ff-only`, `npm ci`, `npm run build` under heavy-lock, 02:21 ET). The owner was notified, to restart the apps and run `eff doctor --online`. R19-3's backlog stays the owner's call.
- 2026-11-30 — The owner asked for the chat entry to carry everything the Code tab offers, for the Code tab's duplicate tools to go, and for the league's management to be automated; the owner chose "Autopilot, you tap" (read-only scheduled checks are to push the moves; the owner makes them). The deny rule `mcp__espn-fantasy-football__*` was added to the owner's Claude Code settings with the owner's approval and verified live (R20-2). A one-time push test ran at 23:34 ET: "Mobile push not sent (Remote Control inactive)" (R20-3).
- 2026-12-01 — The chat plugin (R20-1): `ef18c04` (the build, `--check`, 70 tests, the README section, a CHANGELOG entry), two independent verifiers (3 + 7 minor findings), the refix `458bffd` (all fixed), the gate on a clean worktree (15,417 tests passed and 11 skipped, in 630 files; every check green) and `a335403` (the short descriptions in plain ASCII, every description capped in UTF-8 bytes too); CI green on `ef18c04` and `458bffd`, and on `3086e1f`, which carries `a335403` (whose own `ci` run that push cancelled). §R20 ruled. A read-only trade-deadline partner search ran with the trade Skill and was logged.
- 2026-12-01 — `main` fast-forwarded `894f7da` → `3086e1f` (5 commits, no merge commit, the no-reply identity) with CI green on `main` (`ci` 46605278289, `docs` 46605278258, `secrets` 46605278304); the runtime clone pulled it, built the chat plugin (`--check` OK) and ran `npm run build` at 03:46 ET (zips: full `359c27739600…`, short `494f224d683b…`).  Three independent read-only checks of `3086e1f` (sources, adversarial, league facts) found 22 distinct defects in the record, 3 significant, and a re-check of the corrections 13 more, 1 significant (R20-3's tool scope); the next commit corrects all of them. The league check's `src/` defect (`espn_get_league`'s `unverified_fields`) and R20-2's `eff doctor` model are open items. The first trade scan had assumed a first-round bye the league check found not yet clinched (standings read before the week's results were final); it was re-run over the rest of the season and logged again.
- 2026-12-09 — Dependabot PR 12 reviewed under plan 04 §2 (`8055c5a`: prettier 3.10.2 applied; `eslint-plugin-import-x` 4.19.0 and `hyparquet` 1.34.1 declined) and `hyparquet` minor and patch updates held at 1.31.5 through the 2026 season (`3f61e4b`). The owner ruled §R21 (R21-1: an output-neutral `src/` change, proved byte-identical by tests, may reach `main` without a Lane 2 round; R21-2: a release is a tagged version, tag `v0.1.0` now; R21-3: one batched Lane 2 round in the off-season after the output-neutral stages of C12, C17, C25, C35 and C7; R21-4: the Yahoo season-fresh port before the 2027 preseason). The release commit bumps the version to 0.1.0 (`package.json`, the lockfile root, `src/version.ts`, both plugin manifests, the Skills' `metadata.version`), moves `[Unreleased]` into `CHANGELOG.md`'s `[0.1.0] - 2026-12-09`, makes `check-changelog.mjs` release a section over GitHub's 125,000-character body limit with its lead and a link (the section is about 137,000), and updates the README; `main` is fast-forwarded to it once CI is green, then `v0.1.0` is tagged there and `release.yml` publishes the Release.
- 2026-12-09 — Release `v0.1.0`: the release commit `6cb7c5f` (CI green on `build/phase-1`: `ci` 48256165414, `docs` 48256164777, `secrets` 48256164614; the full local gate green on a clean worktree of it: 15,423 unit tests passed and 11 skipped, 230 process tests, `npm pack --dry-run` 0.1.0 with 831 files); `main` fast-forwarded `8055c5a` → `6cb7c5f` (no merge commit, the no-reply identity) with CI green on `main` (`ci` 48259885509, `docs` 48259885740, `secrets` 48259885674); the annotated tag `v0.1.0` pushed on `6cb7c5f`; `release.yml` run 48263837286 green (the full gate, `build`, `release`), and the GitHub Release `v0.1.0` carries `espn-fantasy-football-mcp-0.1.0.tgz` and its `.sha256` (verified). The runtime clone is not updated by this step.
- 2026-12-16 — `eff self-update` on `main` (opt-in, not installed anywhere): `build/self-update` merged `main` `affb9cd` (`7c3aee6`), two independent security reviews and their fixes (`6ecdd5c`, `a90a01f`), one verification round and its fixes (`1af1de9`), the verifiers' own scripts re-run green, four pinning tests (`0de9d1f`), README and CHANGELOG (`de3adc0`). Local gate green (16 steps green on a clean tree at `0de9d1f`: 16,163 unit tests passed and 11 skipped, coverage 97.61/92.49/98.81/98.53, 230 process tests, `npm pack --dry-run` 883 files); CI green on `build/self-update` (`ci` 49734069860 (attempt 3), `docs` 49734069791 (attempt 2), `secrets` 49734069804); `main` fast-forwarded `affb9cd` → `0de9d1f`, CI green on `main` (`ci` 49743777310, `docs` 49743777270, `secrets` 49743777275). The runtime clone is still at `7899a4e`.
- 2026-12-21 — Dependabot PR 13 applied (`cdff24a`: `actions/setup-node` v7.2.0 at all 18 pins; CI green on `build/phase-1` and on `main`: `ci` 50861256144, `docs` 50861256199, `secrets` 50861256352), PR 14 (`eslint-plugin-import-x` 4.19.0) left declined, both PRs closed with comments; `main` fast-forwarded `6917a8b` → `cdff24a`. The ten brief files of 2026-11-10 committed (`886eb1d`, CI green on both branches), `main` fast-forwarded to it. The runtime clone's identical copies restored, then `eff self-update` run by hand twice on the owner's word: `6917a8b` → `cdff24a` → `886eb1d`, exit 0 (the scheduled job had run daily since 2026-12-17, up to date each time).
