import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { createNoteEmbedder } from "../agents/organizer/embeddings.ts";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_FINGERPRINT,
  EMBEDDING_MODEL,
  encodeSearchQuery,
} from "../shared/embedding.ts";
import { projectNotePassages } from "../server/passages.ts";

import {
  isEvaluationKeyWithinLimit,
  parseEvaluationOptions,
  scoreSearchResults,
  summarizeHitAt3,
} from "./note-search-evaluation.ts";
import { replaySearchDisplay } from "./search-display-evaluation.ts";

const fixtureSchema = z.strictObject({
  description: z.string(),
  notes: z
    .array(
      z.strictObject({
        label: z.string().min(1),
        content: z.string().min(1),
        authorship: z.enum(["authored", "saved-ai"]),
      }),
    )
    .min(30),
  queries: z.array(
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("factual"),
        text: z.string().min(1),
        expected: z.array(z.strictObject({ label: z.string(), text: z.string().min(1) })).min(1),
      }),
      z.strictObject({ kind: z.enum(["near-miss", "unrelated"]), text: z.string().min(1) }),
    ]),
  ),
});

const rawFixture = await readFile(
  new URL("../fixtures/search/semantic-evaluation.json", import.meta.url),
);
const fixture = fixtureSchema.parse(JSON.parse(rawFixture.toString("utf8")));
if (
  new Set(fixture.notes.map(({ label }) => label)).size !== fixture.notes.length ||
  new Set(fixture.queries.map(({ text }) => text)).size !== fixture.queries.length
) {
  throw new Error("Evaluation notes and queries must have unique labels and texts, respectively.");
}

const passages = fixture.notes.flatMap(({ label, content }, index) => {
  const noteId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
  const projection = projectNotePassages({
    noteId,
    version: JSON.stringify(`${noteId}:1`),
    content,
  });
  if (projection.status !== "complete") throw new Error(`Invalid evaluation note ${label}.`);
  return projection.passages.map((passage, ordinal) => ({ label, ordinal, text: passage.text }));
});
if (passages.length + fixture.queries.length > 100)
  throw new Error("Evaluation exceeds input cap.");

const queries = fixture.queries.map((query) => ({
  kind: query.kind,
  text: query.text,
  expected:
    query.kind === "factual"
      ? query.expected.map(({ label, text }) => {
          const matches = passages.filter(
            (passage) => passage.label === label && passage.text === text,
          );
          if (matches.length !== 1)
            throw new Error(`Expected one supporting passage in ${label} for "${query.text}".`);
          return { label, ordinal: matches[0].ordinal };
        })
      : [],
}));
const queryCounts = {
  factual: queries.filter(({ kind }) => kind === "factual").length,
  nearMiss: queries.filter(({ kind }) => kind === "near-miss").length,
  unrelated: queries.filter(({ kind }) => kind === "unrelated").length,
};
if (queryCounts.factual < 20 || !queryCounts.nearMiss || !queryCounts.unrelated)
  throw new Error(
    "Evaluation requires at least 20 factual queries and both unsupported query categories.",
  );

const configuration = {
  model: EMBEDDING_MODEL,
  dimensions: EMBEDDING_DIMENSIONS,
  fingerprint: EMBEDDING_FINGERPRINT,
  ranking: "cosine similarity over projected passages; ties in fixture note and passage order",
  fixtureSha256: createHash("sha256").update(rawFixture).digest("hex"),
  noteCount: fixture.notes.length,
  passageCount: passages.length,
  queryCounts,
};
const args = process.argv.slice(2);
const options = parseEvaluationOptions(args);
if (options.checkFixture) {
  console.log(JSON.stringify(configuration, null, 2));
} else if (options.replayDisplay) {
  const replay = await replaySearchDisplay(
    configuration.fixtureSha256,
    configuration.fingerprint,
    passages,
    queries,
  );
  console.log(JSON.stringify({ ...configuration, ...replay }, null, 2));
} else {
  await runLiveEvaluation(options.maxKeyLimitUsd);
}

async function runLiveEvaluation(maxKeyLimitUsd: number) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey)
    throw new Error(
      "OPENROUTER_API_KEY is required for the separately authorized live evaluation.",
    );

  let tokens = 0;
  const maxRequests = Math.ceil(passages.length / 16) + Math.ceil(fixture.queries.length / 16);
  let requests = 0;
  const reportedCosts: Array<number | null> = [];
  const embed = createNoteEmbedder({
    apiKey,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.href !== "https://openrouter.ai/api/v1/embeddings" || requests >= maxRequests)
        throw new Error("Unexpected evaluation request.");
      // Verify the existing experiment key before each paid batch, including BYOK spending.
      const preflight = await fetch("https://openrouter.ai/api/v1/key", {
        headers: { authorization: `Bearer ${apiKey}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!preflight.ok || !isEvaluationKeyWithinLimit(await preflight.json(), maxKeyLimitUsd))
        throw new Error(
          `Evaluation requires a non-resetting key capped at $${maxKeyLimitUsd}, including BYOK.`,
        );
      requests += 1;
      const response = await fetch(input, { ...init, redirect: "error" });
      const usage = z
        .object({ usage: z.object({ cost: z.number().finite().nonnegative() }) })
        .safeParse(
          await response
            .clone()
            .json()
            .catch(() => null),
        );
      reportedCosts.push(usage.success ? usage.data.usage.cost : null);
      return response;
    },
    onUsage: (count) => {
      tokens += count;
    },
  });
  const passageVectors = await embed(passages.map(({ text }) => text));
  const queryVectors = await embed(fixture.queries.map(({ text }) => encodeSearchQuery(text)));
  const similarity = (left: number[], right: number[]) => {
    let dot = 0,
      leftNorm = 0,
      rightNorm = 0;
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      dot += left[i] * right[i];
      leftNorm += left[i] * left[i];
      rightNorm += right[i] * right[i];
    }
    return dot / Math.sqrt(leftNorm * rightNorm);
  };
  const results = queries.map(({ text, kind, expected }, queryIndex) => {
    const ranked = passages
      .map(({ label, ordinal }, index) => ({
        label,
        ordinal,
        score: similarity(queryVectors[queryIndex], passageVectors[index]),
      }))
      .sort((a, b) => b.score - a.score);
    return { query: text, kind, expected, ...scoreSearchResults(ranked, expected) };
  });
  const factual = results.filter(({ kind }) => kind === "factual");
  console.log(
    JSON.stringify(
      {
        ...configuration,
        command: ["node scripts/evaluate-note-search.ts", ...args].join(" "),
        maxKeyLimitUsd,
        embeddings: "real OpenRouter embeddings",
        hitAt3: summarizeHitAt3(factual.map(({ expectedRank }) => expectedRank)),
        misses: factual.filter(({ expectedRank }) => expectedRank === null || expectedRank > 3),
        nearMiss: results.filter(({ kind }) => kind === "near-miss"),
        unrelated: results.filter(({ kind }) => kind === "unrelated"),
        providerReportedInputTokens: tokens,
        requests,
        providerReportedCostCredits: reportedCosts.every((cost) => cost !== null)
          ? reportedCosts.reduce<number>((sum, cost) => sum + (cost ?? 0), 0)
          : null,
        factual,
      },
      null,
      2,
    ),
  );
}
