# C12 — ESPN's 0 for a Questionable player: the offline evidence (Stage 1)

Roadmap item C12 (HANDOFF ▶ NEXT STEP; ruling R21-1 in `docs/plan/changelog.md` §R21). When ESPN
projects exactly 0 for a player it lists QUESTIONABLE, E1 serves a certain 0 while it reports
P(active) 0.71. Stage 2 adds an estimate behind `EFF_ESPN_ZERO_Q=estimate` (default `espn`, which
changes nothing): the week is P(active) × his points if active, where

- P(active) is the designation's, with its odds multiplied by `odds_ratio` (ESPN's 0 read as evidence
  he misses);
- his points if active are μ_A × h, with μ_A = (w_sum × trailing rate + k × ESPN's rate) ÷ (w_sum + k),
  clamped to 3 × ESPN's rate and to a positional ceiling.

This note records the numbers behind h and k.

**Which tools the estimate reaches.** Every tool that values players through E1:
`espn_project_players`, `espn_analyze_lineup`, `espn_analyze_matchup`, `espn_analyze_roster`,
`espn_analyze_schedule`, and, under `EFF_TOOLSET=full` with `value_source` `auto` or `ensemble`,
`espn_analyze_waivers`. Tools that value players from ESPN's own weekly number keep ESPN's 0:
`espn_analyze_trade`, `espn_analyze_replacement`, `espn_get_roster`, and `espn_analyze_waivers` under
`core` or with `value_source` `espn_ros`. `tests/mcp/espn-zero-q.test.ts` pins this split. So, under
`estimate`, the waiver tool and the trade tool can value the same player differently for that week. Every number is measured by committed code
(`tests/backtest/helpers/q-active.ts`, asserted by `tests/backtest/q-active.test.ts`) on committed,
keyless data. No ESPN request was made.

## Data

- The C1 nflverse excerpt (`tests/domain/analytics/projections-v2/data`): QB/RB/WR/TE player-weeks
  of 2023–2025, scored under the reference league's scoring (half-PPR, 5-point passing TD), and each
  week's final injury report with the last practice.
- league-b's recorded box scores (`fixtures/espn/recorded/history`, 2024–2025): ESPN's weekly
  projection and the player's nflverse points under league-b's scoring.

The trailing rate is E1's own: the exponentially weighted mean of his games before the week (this
season and the prior one, at most 8 games, half-life 3 games, a prior-season game weighted 0.5).
`w_sum` is that window's weight mass, at most about 4.08.

## h, the active haircut

h = Σ points ÷ Σ trailing rate, over the player-weeks with a final-report `Questionable`
designation in which he played (weeks 2–17).

| Seasons | Questionable weeks | Played | h | Unlisted control |
|---|---|---|---|---|
| 2023 | 386 | 227 | 0.902 | 1.023 |
| 2024 | 342 | 200 | 0.888 | 1.014 |
| 2025 | 305 | 185 | 0.883 | 0.992 |
| 2023–2025 | 1,033 | 612 | **0.892** | 1.009 |

The h column counts the played weeks that have a positive trailing rate (595 in the pool). The
control is every unlisted player-week he played (14,127 in the pool). Its ratio is about 1, so the
cut of about 11 % comes from the designation, not from regression to the mean. Shipped:
`active_haircut` 0.89.

The played rates by last practice are DNP 45 %, LP 59 % and FP 69 % (no practice listed: 85 % of
20). They keep `P_ACTIVE_V2`'s order. They sit below its values, which were fitted on 2023's
relevant (high-opportunity) cases only.

## k, the weight of ESPN's rate

k is the grid value that minimises the mean absolute error of h × μ_A against his points. The cases
are league-b's 184 recorded Questionable player-weeks in which he played and ESPN projected more than
0.05. No historical ESPN rest-of-season share is recorded, so ESPN's weekly projection stands in for
it.

| k | 0 (trailing only) | 1 | 2 | 4 | 6 | 8 | **12** | 16 | ∞ (ESPN only) |
|---|---|---|---|---|---|---|---|---|---|
| MAE (h = 0.89) | 5.375 | 5.171 | 5.080 | 5.001 | 4.980 | 4.974 | **4.972** | 4.972 | 4.993 |

The curve is flat from about 6, and the blend beats both rates alone. This fit leans toward ESPN,
for three reasons:

- The stand-in for ESPN's rate is ESPN's weekly projection for the same week, recorded post-game, so
  it may carry week-specific news. At run time ESPN's rate is a rest-of-season share that knows
  nothing about the week.
- The sample holds only weeks ESPN projected above 0, the opposite of the weeks the override serves.
- MAE picks the median, not the mean E1 serves. Fantasy points are right-skewed, so MAE favours the
  lower of the two signals.

Shipped: `shrink_k` 6, marked unverified [U]: the lowest grid value within 0.2 % of the minimum (the
conservative end of the flat region). With `w_sum` at most about 4.08, the trailing rate gets at most
about 40 % of the weight. The test asserts that 6 is that lowest value and that it sits at or below
the grid's minimiser (12).

## Not measured offline

- `odds_ratio` (0.4) stays [U]. Measuring it needs ESPN's pre-game zeros, which are not recorded:
  ESPN's recorded projections are post-game, where a 0 marks a player who was inactive. Under
  `estimate`, the stored projection's trace marks each overridden week (`espn_zero`), so the
  retrospective can measure it from the owner's own runs.
- `p_min` (0.2) and the positional ceilings `mu_max` also stay [U].

## Operating notes (Stage 2)

- Projections stored while `EFF_ESPN_ZERO_Q=estimate` keep the estimate (and the `espn_zero` trace
  marker) after the owner switches back to `espn`. `espn_analyze_retrospective` then shows those
  weeks' estimate-era numbers under the default config. This is stored data, not a change to the
  default output, so it is not an R21-1 breach; the trace marker tells the two eras apart.
- With `weight_espn` tuned to 0, the override's anchored run is not counted in v2's sample budget,
  so no other player's sample count moves. The cost: with every target overridden, v2 simulates up
  to twice `V2_SIMS.maxTotalLines`. The CPU deadline still bounds the time
  (`tests/domain/analytics/projections-v2/espn-zero-edges.test.ts`). At the shipped weight (1) the
  budget already counts two runs per target.
- A sampler the deadline stops before its first sample serves an overridden week as X = B·Y, so its
  zero mass agrees with the reported P(active), in v1 and v2. v2 judges the inactives-time warning at
  v1's clock read, so one call never warns in one model and not the other. A week v1 kept at ESPN's 0
  loses its "kept at 0" text when a tuned v2 weight serves a positive mean.

## Licence

nflverse data © the nflverse contributors, CC-BY 4.0 (see the excerpt's README).
