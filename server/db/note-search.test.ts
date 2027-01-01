import { expect, it } from "vite-plus/test";
import { lexicalExcerpts, rankManualSearch } from "./note-search.ts";

it("prefers lexical excerpts with more of the query's words, then document order", () => {
  const passages = ["Atlas kickoff.", "Atlas budget.", "Atlas demo on Friday.", "Friday."].map(
    (text) => ({ text }),
  );
  expect(lexicalExcerpts(passages, ["atlas", "fri"]).map(({ text }) => text)).toEqual([
    "Atlas demo on Friday.",
    "Atlas kickoff.",
  ]);
});

function semantic(text: string, score: number) {
  return { text, score, match: "semantic" as const };
}

it("uses distinct content words to break close semantic ties without modifying scores", () => {
  const generic = semantic("How will the budget budget budget change?", 0.61);
  const relevant = semantic("Review the workshop budget", 0.6);
  const input = [generic, relevant];
  expect(rankManualSearch("How will we review the workshop budget?", input)).toEqual([
    relevant,
    generic,
  ]);
  expect(input).toEqual([generic, relevant]);
  expect(relevant.score).toBe(0.6);
});

it("ignores Turkish filler and folds dotted capitals", () => {
  const filler = semantic("Hangi saat için?", 0.61);
  const relevant = semantic("İstanbul treni", 0.6);
  expect(rankManualSearch("İSTANBUL treni hangi gün?", [filler, relevant])).toEqual([
    relevant,
    filler,
  ]);
});

it("keeps a clear semantic lead and preserves ties", () => {
  const input = [
    semantic("Public transport", 0.78),
    semantic("Bus schedule", 0.7),
    semantic("Schedule bus", 0.7),
  ];
  expect(rankManualSearch("Bus schedule", input)).toEqual(input);
});

it.each(["both", "lexical"] as const)("does not cross a %s result", (match) => {
  const input = [
    semantic("Public transport", 0.61),
    { text: "Timetable", score: match === "both" ? 0.6 : null, match },
    semantic("Bus schedule", 0.6),
  ];
  expect(rankManualSearch("Bus schedule", input)).toEqual(input);
});
