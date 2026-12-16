// weeks.ts — structural week bounds, named once (plan 02 §5 bounds; plan 07 §2 `week`; research 04
// §B.1.1). None of these numbers is a season length: a league's length comes from its settings
// (`matchupPeriodCount`, `matchupPeriods`) and the pro schedule. Every site that means one of these
// bounds imports it from here (tests/config/weeks.test.ts holds the sites to it).
// Ported from sibling @273a45a (src/config/weeks.ts), adapted: ESPN's bounds are the
// `scoringPeriodId` outer bound 22 (the sibling's TOOL_INPUT_WEEK_MAX value), a tool's input `week`
// 1–18 and a matchup period 1–17; the sibling's WEEK_INDEX_MAX 30 has no ESPN counterpart.

/**
 * ESPN `scoringPeriodId` outer bound: 0 preseason … 22 (kickers carry 19–22). Also the most weeks a
 * week-indexed list or a per-call week horizon may hold, and the bound of a week index read from
 * data (a bye week, a dataset row's week).
 */
export const SCORING_PERIOD_MAX = 22;

/** A tool's input `week` (plan 07 §2): 1–18; > 18 → VALIDATION with a hint. Contract-bound. */
export const TOOL_WEEK_MAX = 18;

/** A `matchup_period` input: 1–17. */
export const MATCHUP_PERIOD_MAX = 17;
