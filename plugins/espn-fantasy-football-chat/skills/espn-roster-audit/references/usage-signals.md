# Reading usage signals — required checks before ranking a claim

Applies wherever a Skill ranks a waiver or free-agent claim, a start, or a drop. Pair it with the long-game reference. **P1:** usage numbers come from `espn_get_player_usage` and `espn_get_depth_chart` (full toolset); under `core` skip them and say the ranking rests on ESPN's projections.

## `xfp_gap` — the sign

`xfp_gap` is **expected fantasy points minus actual points**, over the trailing window.

- **Negative** — he scored **above** his usage. That is a **regression risk**: do not pay for last week's points.
- **Positive** — he scored **below** his usage. That is a **rebound candidate**: the opportunity is there and the points have not followed.

Never reverse the sign, and never read a hot box score as a trend (guardrail 9).

## Required checks before ranking a claim

Run all four, for each leading candidate and for the player he would replace. A ranking that skipped one says which and why.

1. **Quarterback change.** Did the player's team change starting quarterback this week, or is one injured or benched? **P1:** read `espn_get_depth_chart` and `espn_get_news`. A new quarterback moves every receiver and tight end on that team, up or down; name the direction and the sample (often one game).
2. **Target split inside the position room.** Within his team's receivers or tight ends, who holds the targets? Use `target_share`, `target_share_jump` and `snap_pct`. A share that rose because a teammate is out is borrowed and ends when the teammate returns; a share taken from a healthy teammate is a role change.
3. **Rival need.** Which rivals have a hole at his position (`espn_get_roster` with `all: true`; **P1:** `espn_analyze_league_activity`)? A candidate nobody else needs can wait for a free-agent add; one a rival needs is a claim or an add now.
4. **Waiver-queue position.** Where the user stands in the order (`waiver_rank` from `espn_get_standings`, `k`) against how many rivals want him decides claim versus free-agent add (the priority-waivers reference). A free agent costs no priority.

## Label the source of every number

Every number in an answer is one of two kinds, and the answer says which:

- **Tool output** — `E`, `p10`, `p90`, `s`, `Π`, `xfp_gap`, `target_share`, `p_alive`, `p_active`, ESPN's `*_espn` fields (labelled ESPN's) — shown with its field name or label.
- **The Skill's reading** — the horizon, the target, the drop-test judgment, the quarterback-change and target-split calls, "regression risk" and "rebound candidate" — said as a reading ("my reading: …"), never dressed as a tool number.

When a reading disagrees with a tool's verdict, show both and say which one the answer follows and why (guardrail 6); a reading never changes a tool's number.
