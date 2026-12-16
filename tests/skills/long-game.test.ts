// long-game.test.ts — the long-game rules every roster Skill enforces (owner's rulings after the
// 2026-12-09 briefing that said moves barely mattered because the bye was clinched, and read a
// one-page, four-position waiver call's "no claim clears the premium" as covering every position).
// Held here: the two shared references carry the rules; weekly, waivers, roster-audit and
// schedule-plan link them and carry their own required sections; weekly names the weakest slot,
// runs the audit view, prints a Playoff outlook and never stops at "this week does not matter";
// waiver analysis is one position per call with `warnings[]` read first; `xfp_gap`'s sign is right.
// Placeholders only — no league, team or player identifiers.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./helpers.js";

const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
const LONG = read("skills/_shared/references/long-game.md");
const SIGNALS = read("skills/_shared/references/usage-signals.md");
const FOUR = ["weekly", "waivers", "roster-audit", "schedule-plan"] as const;

/** A SKILL.md body without its frontmatter and generated blocks. */
function ownBody(skill: string): string {
  const text = read(`skills/${skill}/SKILL.md`);
  return text
    .slice(text.indexOf("\n---\n", 4) + 5)
    .replace(/<!-- BEGIN GENERATED[\s\S]*?<!-- END GENERATED[^\n]*\n?/g, "");
}
const flat = (s: string): string => s.replace(/\s+/g, " ");

describe("the long-game reference", () => {
  it("judges every move over all remaining weeks, weighted by P(alive) and far-out confidence", () => {
    const t = flat(LONG);
    expect(t).toContain("every remaining week through the final playoff week");
    expect(t).toContain("P(alive)");
    expect(t).toContain("beyond two weeks are low confidence");
  });

  it("carries the five-part drop test and prefers dropping from deep positions over RB", () => {
    const t = flat(LONG);
    for (const part of [
      "Remaining-weeks value",
      "Injury insurance",
      "Week-specific matchup fit",
      "The chance he is gone when needed",
      "The depth of the free pool at his position",
    ])
      expect(t, part).toContain(part);
    expect(t).toContain("Prefer to drop from deep positions");
    expect(t).toMatch(/D\/ST, K, a second TE/);
    expect(t).toContain("FLEX is filled mostly by running backs");
  });

  it("treats bench spots and waiver priority as scarce, and a free-agent add as free of priority", () => {
    const t = flat(LONG);
    expect(t).toContain("Bench spots");
    expect(t).toContain("A free-agent add costs no priority");
  });

  it("sets the target by standing, and never stops a clinched team at 'this week does not matter'", () => {
    const t = flat(LONG);
    expect(t).toContain("Clinched");
    expect(t).toContain('the target is **the playoff weeks, never "this week does not matter"**');
    expect(t).toContain("On the bubble");
    expect(t).toContain("Eliminated");
  });

  it("states the coverage rule: one position at a time, warnings first, no truncated list read as whole", () => {
    const t = flat(LONG);
    expect(t).toContain("one position at a time — at most three per call");
    expect(t).toContain("Check `warnings[]` before concluding");
    expect(t).toContain("never covers a position the tool did not evaluate");
  });

  it("holds no league, team or credential identifier", () => {
    for (const text of [LONG, SIGNALS]) expect(text).not.toMatch(/espn_s2|SWID|\{[0-9A-F-]{36}\}/i);
  });
});

describe("the usage-signals reference", () => {
  it("reads xfp_gap by its sign: negative scored above usage (regression), positive below (rebound)", () => {
    const t = flat(SIGNALS);
    expect(t).toContain("expected fantasy points minus actual points");
    expect(t).toMatch(
      /\*\*Negative\*\* — he scored \*\*above\*\* his usage[\s\S]{0,40}regression risk/,
    );
    expect(t).toMatch(
      /\*\*Positive\*\* — he scored \*\*below\*\* his usage[\s\S]{0,40}rebound candidate/,
    );
  });

  it("requires the four checks before a claim is ranked", () => {
    const t = flat(SIGNALS);
    for (const c of [
      "Quarterback change",
      "Target split inside the position room",
      "Rival need",
      "Waiver-queue position",
    ])
      expect(t, c).toContain(c);
  });

  it("labels tool output apart from the Skill's reading", () => {
    const t = flat(SIGNALS);
    expect(t).toContain("**Tool output**");
    expect(t).toContain("**The Skill's reading**");
  });
});

describe("the four Skills enforce it", () => {
  it.each(FOUR)("%s links both references and ships them", (skill) => {
    const body = read(`skills/${skill}/SKILL.md`);
    expect(body).toContain("[the long game](references/long-game.md)");
    expect(body).toContain("[usage signals](references/usage-signals.md)");
    expect(read(`skills/${skill}/references/long-game.md`)).toBe(LONG);
    expect(read(`skills/${skill}/references/usage-signals.md`)).toBe(SIGNALS);
  });

  it.each(["weekly", "waivers", "roster-audit", "schedule-plan"])(
    "%s carries the drop test and the deep-before-thin drop rule",
    (skill) => {
      const t = flat(ownBody(skill));
      expect(t).toMatch(/drop test/i);
      expect(t).toMatch(/deep position|deep positions/);
      expect(t).toMatch(/thin/);
    },
  );

  it("weekly names the weakest slot, runs the audit view, prints a Playoff outlook, and never stops at 'does not matter'", () => {
    const t = flat(ownBody("weekly"));
    expect(t).toContain("Name the weakest starting slot unprompted");
    expect(t).toContain("`espn-fantasy-football:roster-audit` view");
    expect(t).toContain("`espn_analyze_roster`");
    expect(t).toContain("**Playoff outlook**");
    expect(t).toContain("P(alive)");
    expect(t).toContain("thin slots");
    expect(t).toContain("injury exposure");
    expect(t).toContain("clinched — the target is weeks 16–17");
    expect(t).toContain('Never stop at "this week does not matter"');
  });

  it("weekly's Playoff outlook is a block, not a seventh section: the six headings stay verbatim", () => {
    const t = flat(ownBody("weekly"));
    expect(t).toContain("not a seventh section");
    expect(t).toContain(
      "**Last week**, **This week's matchup and lineup**, **Waivers**, **K and D/ST**, **Injuries and byes**, **League activity**",
    );
  });

  it.each(["weekly", "waivers"])(
    "%s runs waiver analysis one position per call and reads warnings first",
    (skill) => {
      const t = flat(ownBody(skill));
      expect(t).toMatch(/(one position (at a time|per call)|single position in each call)/i);
      expect(t).toContain("at most three positions in a call");
      expect(t).toContain("`warnings[]`");
      expect(t).toContain("never covers a position the tool did not evaluate");
    },
  );

  it("waivers prints the coverage line and the usage checks with the xfp_gap sign", () => {
    const t = flat(ownBody("waivers"));
    expect(t).toContain("Positions evaluated: <list>; not evaluated: <list or none>");
    expect(t).toContain(
      "quarterback change, target split in the position room, rival need, waiver-queue position",
    );
    expect(t).toContain("negative: scored above his usage, a regression risk");
    expect(t).toContain("positive: below, a rebound candidate");
    expect(t).toContain("My reading (not tool output):");
  });

  it("roster-audit and schedule-plan hold the coverage rule for any free-agent read", () => {
    for (const s of ["roster-audit", "schedule-plan"]) {
      const t = flat(ownBody(s));
      expect(t, s).toContain("one position at a time");
      expect(t, s).toContain("never covers a position");
    }
  });

  it("weekly's tool sequence runs the roster audit once under the full toolset", () => {
    const j = JSON.parse(read("skills/weekly/evals/tool_sequence.json")) as {
      sequences: { id: string; steps: { id: string; tool: string }[] }[];
    };
    const full = j.sequences.find((s) => s.id === "pre_run_full");
    expect(full?.steps.filter((s) => s.tool === "espn_analyze_roster")).toHaveLength(1);
  });
});
