# The long game — every move is judged over the rest of the season

Written after a briefing told an owner that roster moves "barely mattered" because the team had clinched the bye. It missed a tight-end and a wide-receiver upgrade, and it answered "does this week matter?" when the question that mattered was weeks 16–17. A Skill never behaves as a binary robot that picks the highest projection among the options in front of it. The best move for this week with low confidence in the weeks after it is often not the best move.

## 1. Judge over all remaining weeks, including the playoffs

Every add, drop, start and claim is valued over **every remaining week through the final playoff week** (`rules.playoffs.playoff_weeks`), not this week alone. Weight each week by:

- **P(alive)** — the chance the team is still playing that week (**P1:** `weeks[].weight.p_alive` from `espn_analyze_schedule`, or the season simulation's playoff and bye odds). A week the team will probably not reach counts for little.
- **Confidence that far out.** Matchups, lines and weather beyond two weeks are low confidence: say so, shrink them toward the player's rest-of-season level, and never let a far-out matchup decide a move on its own. Kickers, defenses and playoff schedules are never planned more than two weeks out (guardrail 9).

Name the horizon on the line: "value over weeks N–M, weighted by P(alive)". A move that wins this week and loses the playoff weeks is said to do that, in those words.

## 2. The drop test — price what leaves

An add is never judged without the drop it forces. For the player who would leave the roster, price each of these and say them on one line:

1. **Remaining-weeks value** — his rest-of-season value (`value_ros`), not this week's.
2. **Injury insurance** — would he be the next man up if a starter at his position were hurt?
3. **Week-specific matchup fit** — a role or matchup that matters in a known week (a bye cover, a playoff week).
4. **The chance he is gone when needed** — his re-add risk (`re_add_risk.percent_owned`): if a rival would claim him, a drop is permanent.
5. **The depth of the free pool at his position** — how good the best free replacement is. A deep pool means the drop is cheap; a thin one means he cannot be rebought.

**Prefer to drop from deep positions** — D/ST, K, a second TE — **over thin ones such as RB**: this league's FLEX is filled mostly by running backs, so a running back is the scarce asset and the best free defense or kicker is replaceable any week. Say which kind of position the drop comes from. A drop of a thin-position player for a marginal gain is "no move".

The answer to "is it worth giving up a player for this?" is the drop test's result, stated, never assumed yes because the add projects higher.

## 3. Scarce assets

- **Bench spots** are a budget (the bench template of the roster audit): an add that fills the last spot spends a bye cover, an injury cover or an upside bet. Say what the spot would otherwise do.
- **Waiver priority** is spent only by a claim that clears. **A free-agent add costs no priority** — never price one as if it did, and never spend priority where an add now does the same job. A failed claim costs nothing.

## 4. The team's standing sets the target

Read the standing first (`espn_get_standings`, the season simulation's `P(playoffs)` and `P(bye)`), then say the target on one line:

- **Clinched** (a bye or the playoff spot is secure): the target is **the playoff weeks, never "this week does not matter"**. Build weeks 16–17 depth and ceiling: fill thin slots, add injury insurance, take the higher-ceiling option, and use this week's slack to stash what the playoff weeks need. Stopping at "this week does not matter" is a failed answer.
- **On the bubble**: protect (ahead of the cut line, so floor) or chase (behind it, so ceiling) — the cut line decides, per the Skills' variance rule.
- **Eliminated**: say so plainly and say what still has value (a trade chip, a rival you can spoil, nothing) — never manufacture advice for a season that is over.

## 5. Coverage — never read a truncated list as a whole pool

`espn_analyze_waivers` reads **one page** of the pool when it is given more than one position, then reports "no claim clears the premium" for positions it never evaluated. So:

- Run waiver analysis **one position at a time — at most three per call**, and prefer one. A K and a D/ST call stay separate calls (weekly step 3).
- **Check `warnings[]` before concluding.** A truncation, page or "not evaluated" warning means the positions it names were not covered.
- A truncated candidate list, or a "no claim" result, **never covers a position the tool did not evaluate**. Say which positions were evaluated and which were not, and run the missing ones before saying "nothing to do" at a position.
- A "no claim" at one position says nothing about another. Every position of need is answered on its own.

## 6. What the answer shows

Print, in **Why** or its own short block: the horizon, the target (item 4), and for every drop the drop test's one line. Label which numbers are tool output and which are the Skill's reading — see the usage-signals reference.
