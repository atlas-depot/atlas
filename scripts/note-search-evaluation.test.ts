import { describe, expect, it } from "vite-plus/test";
import {
  isEvaluationKeyWithinLimit,
  parseEvaluationOptions,
  scoreSearchResults,
  summarizeHitAt3,
} from "./note-search-evaluation.ts";

describe("semantic note-search key guard", () => {
  const metadata = {
    data: { limit: 5, limit_remaining: 4, limit_reset: null, include_byok_in_limit: true },
  };

  it("accepts a $5-capped key only with an explicit ceiling", () => {
    const defaults = parseEvaluationOptions([]);
    const sharedKey = parseEvaluationOptions(["--max-key-limit-usd=5"]);
    expect(defaults).toEqual({ checkFixture: false, maxKeyLimitUsd: 1 });
    expect(sharedKey).toEqual({ checkFixture: false, maxKeyLimitUsd: 5 });
    expect(isEvaluationKeyWithinLimit(metadata, 1)).toBe(false);
    expect(isEvaluationKeyWithinLimit(metadata, 5)).toBe(true);
  });

  it.each(["0", "5.01", "1e0", "NaN", ""])("rejects the key ceiling %j", (value) => {
    expect(() => parseEvaluationOptions([`--max-key-limit-usd=${value}`])).toThrow("Usage:");
  });

  it("keeps offline display replay separate from live options", () => {
    expect(parseEvaluationOptions(["--replay-display"])).toEqual({
      checkFixture: false,
      replayDisplay: true,
    });
    expect(() => parseEvaluationOptions(["--replay-display", "--max-key-limit-usd=5"])).toThrow();
  });

  it("keeps the budget, reset, and BYOK checks for a shared key", () => {
    for (const changes of [
      { limit: 5.01 },
      { limit_remaining: 0 },
      { limit_reset: "daily" },
      { include_byok_in_limit: false },
    ]) {
      expect(isEvaluationKeyWithinLimit({ data: { ...metadata.data, ...changes } }, 5)).toBe(false);
    }
    expect(() => parseEvaluationOptions(["--check-fixture", "--max-key-limit-usd=5"])).toThrow();
  });
});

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
