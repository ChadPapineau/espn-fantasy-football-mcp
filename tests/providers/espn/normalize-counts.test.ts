// normalize-counts.test.ts — roadmap C7 Stage A, S3 (docs/evals/c7-integrity.md §1 S3): the
// snapshot job reads `normalizeCountsOf("mRoster")` right after its one getRosters call. That is
// that read's counts because getRosters normalises the body and records the counts synchronously on
// EVERY call — an uncached fetch and a cache hit alike — before it returns. Recorded league-a,
// keyless.
import { describe, expect, it } from "vitest";
import { makeWorld } from "./helpers.js";

describe("normalizeCountsOf: the counts of the newest getRosters call, cached or not", () => {
  it("null before a read; set by an uncached read; set again (not left over) by a cache hit", async () => {
    const w = makeWorld({ slot: "league-a" });
    expect(w.provider.normalizeCountsOf("mRoster")).toBeNull();
    await w.provider.getRosters(w.ref, 3);
    const first = w.provider.normalizeCountsOf("mRoster");
    expect(first).not.toBeNull();
    const sent = w.sent.length;
    const again = await w.provider.getRosters(w.ref, 3);
    // a cache hit: no request, and the counts are this call's (equal body, equal counts)
    expect(w.sent.length).toBe(sent);
    expect(again.stamp.cache).toBe("hit");
    const second = w.provider.normalizeCountsOf("mRoster");
    expect(second).toEqual(first);
    // a copy each time: a caller cannot change the provider's record
    expect(second).not.toBe(first);
  });
});
