import { expect, it } from "vite-plus/test";
import { lexicalExcerpts } from "./note-search.ts";

it("prefers lexical excerpts with more of the query's words, then document order", () => {
  const passages = ["Atlas kickoff.", "Atlas budget.", "Atlas demo on Friday.", "Friday."].map(
    (text) => ({ text }),
  );
  expect(lexicalExcerpts(passages, ["atlas", "fri"]).map(({ text }) => text)).toEqual([
    "Atlas demo on Friday.",
    "Atlas kickoff.",
  ]);
});
