# fixtures/golden — the scoring engine's frozen outputs and its nflverse cross-check excerpt

Plan 08 §6 step 1 and E8. Nothing here is ESPN evidence: the golden compares the engine with
ESPN's own `appliedStats`/`appliedTotal`, read only from [`../espn/recorded/`](../espn/recorded/)
through a path guard (`tests/golden/recorded.ts`). These files pin the engine's own output and hold
the second source the engine is cross-checked against.

| file | what | made by |
|---|---|---|
| `espn-recorded.json` | the engine's points for every rostered player-week of `league-a/b/c` weeks 1–3 (actual and projected lines) and each league's `settings_hash` — an engine change that silently alters a score fails `tests/golden/espn-recorded.test.ts` even when the ESPN fixtures are unchanged | `tests/golden/freeze.ts` (refuses to run unless every player-week matches ESPN) |
| `manifest.json` | the content hash of `espn-recorded.json` and the recorded sources it was built from (a re-recording forces a re-freeze) | `tests/golden/freeze.ts` |
| `nflverse-crosscheck.json` | nflverse rows for the [fixture roster](../players/fixture-roster.json), 2026 weeks 1–3: each player's `ds_stats_player_week` row (the `src/store/datasets/tables.ts` columns, verbatim) and each fixture D/ST unit's `ds_team_defense_week` row aggregated by that table's contract, with the game facts points allowed is computed from | a one-off extraction from the 2026-10-06 release files (sources and sha256 inside) |
| `nflverse-phase2-evidence.json` | plan 10 B13 (plan 08 §3.2 U-6, §4.3): for each of the 70 recorded D/ST weeks the game, both teams, the opponent's final score and the opponent's `ds_stats_team_week` counts points/yards allowed read; every 2026 week 1–3 pbp play with a TD or a safety (a `no_play` row included) and the try after each TD the team without the ball scored, in `ds_pbp` column names; the `espn_id → gsis_id` pair of every recorded QB/RB/WR/TE. `tests/golden/nflverse-phase2.test.ts` and `docs/evals/phase2-engine-families.md` read it | `tests/golden/extract-nflverse-evidence.ts`, a one-off run on local copies of the 2026-10-06 release files (sources and sha256 inside; it never fetches) |
| `output-neutral.json` | changelog §R21, ruling R21-1: sha256 of the served surface an output-neutral `src/` change must keep byte-identical — `tools/list` per tool (core and full toolsets), the prompts, resources and resource-template lists and every listed resource's contents, four `espn_analyze_matchup` fixture results (every content block, `structuredContent` and `isError`; the clock stamps, the request id, sources' load times and the running Node version masked) and E3 `pre`/`live` domain outcomes over synthetic rosters, and (roadmap C12) the E1-fed tool results with every fixture dataset seeded — `espn_project_players` and `espn_analyze_lineup` under both toolsets; `espn_analyze_matchup`, `espn_analyze_roster`, `espn_analyze_schedule` and `espn_analyze_waivers` (`value_source` ensemble) under `full`; and `espn_get_roster`, which E1 does not feed, as a control (the datasets' `age_s` also masked; computed by the test's own helpers on a `git archive 6280aae` tree, the code before C12 changed `src/`). Roadmap C7 Stage B adds `roster_calls`: every other tool that reads the league's rosters (`espn_get_roster` all and one team, `espn_analyze_waivers` default and by position, `espn_analyze_trade`, `espn_analyze_injury_cascade`, `espn_analyze_evidence`, `espn_analyze_league_activity`, `espn_analyze_matchup` season, `espn_analyze_replacement`, `espn_get_player_outlook`, `espn_get_live_scoreboard`, `espn_get_injuries`, `espn_get_player_usage`) under `full` on fx-10h with the datasets seeded, `age_s` and E11's clock-derived `window` masked (computed on a `git archive 3c1e296` tree, the code before C7 changed `src/`). Roadmap C17 adds `retro_calls`: `espn_analyze_retrospective` on fx-10h week 4 under `core` and `full` (and `min_n` 1 under `full`) with the datasets seeded and a pre-lock served `position_cv` projection stored for every box-score player of weeks 1–4 (computed on a `git archive 75606ac` tree, before C17 changed `src/`); the stored set carries `position_cv` proposals while the served result is unchanged. C17 Stage B adds `tuned_calls`: the E1-fed calls under `full` and the roster calls with a tuned document holding `weight_espn` 0.8 and no `position_cv`, and `espn_analyze_retrospective` (the `retro_calls` set) with the same document (computed on the same 75606ac tree). `tests/golden/output-neutral.test.ts` compares. Re-freeze it only with a change meant to alter the served output; such a change re-opens Lane 2 under R21-1 | `tests/golden/freeze-output-neutral.ts`, run on the commit whose served output is the reference (frozen on c2f6f50, before roadmap C35 Stage 1 changed `src/`; the C12 `projection_calls` digests: the test's own helpers on a `git archive 6280aae` tree) |
| `p14-yahoo.json` | plan 08 P14 (the `fantasy-core` guard): the sibling `yahoo-fantasy-football-mcp`'s own normaliser output for a canonical rule table both hubs share by name, and its engine's points for 150 deterministic canonical lines — frozen JSON, no shared code (plan 01 D3) | a one-off run of the sibling's code at the commit named inside; regenerate only when a shared canonical name changes |

Regenerate the frozen outputs only after a deliberate engine change the golden test explains, or a
re-recording: `scripts/dev/with-node.sh npx tsx tests/golden/freeze.ts`.

## Licence and attribution

`nflverse-crosscheck.json` is **nflverse data**, © the nflverse contributors, licensed under the
**Creative Commons Attribution 4.0 International licence (CC-BY 4.0)** —
<https://github.com/nflverse/nflverse-data> (<https://creativecommons.org/licenses/by/4.0/>). It is
a selection of rows and columns of `stats_player/stats_player_week_2026.parquet` and
`schedules/games.parquet` (retrieved 2026-10-06); values are unchanged, the D/ST rows are sums of
the player rows as the dataset contract defines them.

`nflverse-phase2-evidence.json` is **nflverse data** under the same licence and attribution: a
selection of rows and columns of `schedules/games.parquet`, `pbp/play_by_play_2026.parquet`,
`stats_team/stats_team_week_2026.parquet` and `weekly_rosters/roster_weekly_2026.parquet`
(retrieved 2026-10-06); values are unchanged. It holds public NFL ids only (game ids, team
abbreviations, gsis and ESPN player ids, the ESPN D/ST unit ids) — no player name and no fantasy
league, team or member identifier. No league, team or member identifier of any
fantasy league is included — only public NFL data.
