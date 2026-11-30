import { describe, expect, it } from "vite-plus/test";
import { scoreSearchResults, summarizeHitAt3 } from "./note-search-evaluation.ts";

describe("semantic note-search Hit@3", () => {
  const ranked = [
    { label: "long-note", ordinal: 0, score: 0.91 },
    { label: "distractor", ordinal: 0, score: 0.83 },
    { label: "long-note", ordinal: 1, score: 0.72 },
    { label: "long-note", ordinal: 2, score: 0.6 },
  ];

  it("counts a factual question once when one of its acceptable passages ranks third", () => {
    const result = scoreSearchResults(ranked, [
      { label: "long-note", ordinal: 2 },
      { label: "long-note", ordinal: 1 },
    ]);
    expect(result.expectedRank).toBe(3);
    expect(result.top[2]).toEqual({ label: "long-note", ordinal: 1, score: 0.72, rank: 3 });
    expect(result.top).toHaveLength(3);
    expect(summarizeHitAt3([result.expectedRank])).toEqual({
      hits: 1,
      total: 1,
      fraction: "1/1",
      percentage: 100,
    });
  });

  it("records a miss when only wrong passages from the relevant note reach the top three", () => {
    const result = scoreSearchResults(ranked, [{ label: "long-note", ordinal: 2 }]);
    expect(result.expectedRank).toBe(4);
    expect(summarizeHitAt3([3, result.expectedRank, null])).toEqual({
      hits: 1,
      total: 3,
      fraction: "1/3",
      percentage: 100 / 3,
    });
  });
});
