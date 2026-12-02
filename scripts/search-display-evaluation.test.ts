import { beforeEach, expect, it, vi } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { replaySearchDisplay } from "./search-display-evaluation.ts";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));

const candidates = ["A", "B", "C"].map((label, index) => ({
  label,
  ordinal: 0,
  score: 1 / (index + 1),
  rank: index + 1,
}));
const question = {
  query: "Who has the key?",
  expected: [{ label: "A", ordinal: 0 }],
  top: candidates,
};
const archived = {
  fixtureSha256: "fixture",
  fingerprint: "encoding",
  factual: [question],
  unrelated: [],
  nearMiss: [],
};
const queries = [{ kind: "factual" as const, text: question.query, expected: question.expected }];
const passages = candidates.map(({ label, ordinal }) => ({ label, ordinal, text: label }));

beforeEach(() => {
  vi.mocked(readFile).mockReset().mockResolvedValue(JSON.stringify(archived));
});

it("rejects rankings for another fixture", async () => {
  await expect(replaySearchDisplay("different", "encoding", passages, queries)).rejects.toThrow(
    "do not match the frozen fixture",
  );
});

it("rejects a ranked passage missing from the workspace", async () => {
  await expect(
    replaySearchDisplay("fixture", "encoding", passages.slice(1), queries),
  ).rejects.toThrow("Unknown stored passage A/0");
});

it("rejects two archive entries for one frozen question", async () => {
  vi.mocked(readFile).mockResolvedValue(
    JSON.stringify({ ...archived, factual: [question, question] }),
  );
  await expect(replaySearchDisplay("fixture", "encoding", passages, queries)).rejects.toThrow(
    "cover each frozen query exactly once",
  );
});
