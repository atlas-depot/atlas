import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { selectSearchResults } from "../src/notes/note-search-display.ts";
import {
  scoreSearchResults,
  summarizeHitAt3,
  type PassageIdentity,
} from "./note-search-evaluation.ts";

const scoredPassageSchema = z.object({
  label: z.string(),
  ordinal: z.number().int(),
  score: z.number().finite(),
  rank: z.number().int(),
});
const resultSchema = z.object({
  query: z.string(),
  expected: z.array(scoredPassageSchema.pick({ label: true, ordinal: true })),
  top: z.array(scoredPassageSchema).length(3),
});
const replaySchema = z.object({
  fixtureSha256: z.string(),
  fingerprint: z.string(),
  factual: z.array(resultSchema),
  unrelated: z.array(resultSchema),
  nearMiss: z.array(resultSchema),
});
const localReplaySchema = z.object({
  model: z.string(),
  engine: z.string(),
  workspaceSha256: z.string(),
  encodingProfile: z.string(),
  sets: z.record(
    z.enum(["development", "holdout"]),
    z.object({
      querySha256: z.string(),
      rankings: z.array(
        z.array(z.tuple([z.string(), z.number().int(), z.number().finite()])).length(5),
      ),
    }),
  ),
});
const localQuerySchema = z.array(
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("factual"),
      text: z.string(),
      expected: z.array(scoredPassageSchema.pick({ label: true, ordinal: true })).min(1),
    }),
    z.object({ kind: z.enum(["near-miss", "unrelated"]), text: z.string() }),
  ]),
);

type ReplayCase = Omit<z.infer<typeof resultSchema>, "top"> & {
  kind: "factual" | "nearMiss" | "unrelated";
  candidates: (PassageIdentity & { score: number; text: string })[];
};

export async function replaySearchDisplay(
  fixtureSha256: string,
  fingerprint: string,
  passages: (PassageIdentity & { text: string })[],
  queries: {
    kind: "factual" | "near-miss" | "unrelated";
    text: string;
    expected: PassageIdentity[];
  }[],
) {
  const evidence = replaySchema.parse(
    JSON.parse(
      await readFile(
        new URL("../evidence/issue-109/semantic-evaluation.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  if (evidence.fixtureSha256 !== fixtureSha256 || evidence.fingerprint !== fingerprint) {
    throw new Error("Stored rankings do not match the frozen fixture and retrieval configuration.");
  }

  function withText(ranking: (PassageIdentity & { score: number })[]) {
    return ranking.map(({ label, ordinal, score }) => {
      const passage = passages.find((item) => item.label === label && item.ordinal === ordinal);
      if (!passage) throw new Error(`Unknown stored passage ${label}/${ordinal}.`);
      return { ...passage, score };
    });
  }

  // Reserve positions before calibration: every fourth factual query starting at 2,
  // and the second query of each negative class. Positions are one-based within each class.
  const cases = (["factual", "nearMiss", "unrelated"] as const).flatMap((kind) =>
    evidence[kind].map((entry, index) => {
      const query = queries.find(
        ({ text, kind: queryKind }) =>
          text === entry.query && queryKind === (kind === "nearMiss" ? "near-miss" : kind),
      );
      if (!query || JSON.stringify(query.expected) !== JSON.stringify(entry.expected)) {
        throw new Error(`Stored labels do not match the fixture for "${entry.query}".`);
      }
      return {
        ...entry,
        kind,
        heldOut: kind === "factual" ? index % 4 === 1 : index === 1,
        candidates: withText(entry.top),
      };
    }),
  );
  if (
    new Set(cases.map(({ query }) => query)).size !== queries.length ||
    cases.length !== queries.length
  ) {
    throw new Error("Stored rankings must cover each frozen query exactly once.");
  }
  const calibration = cases.filter(({ heldOut }) => !heldOut);
  const heldOut = cases.filter(({ heldOut }) => heldOut);
  const cutoff =
    Math.ceil(
      100 *
        Math.max(
          ...calibration.filter(({ kind }) => kind !== "factual").map(({ top }) => top[0].score),
        ),
    ) / 100;
  const highestUnrelatedScore = Math.max(
    ...calibration.filter(({ kind }) => kind === "unrelated").map(({ top }) => top[0].score),
  );
  const lowestSupportingScore = Math.min(
    ...calibration
      .filter(({ kind }) => kind === "factual")
      .map(({ candidates, expected }) =>
        Math.max(
          ...candidates
            .filter((candidate) =>
              expected.some(
                ({ label, ordinal }) => candidate.label === label && candidate.ordinal === ordinal,
              ),
            )
            .map(({ score }) => score),
        ),
      ),
  );

  function summarize(
    examples: ReplayCase[],
    select: (entry: ReplayCase) => ReplayCase["candidates"],
  ) {
    const results = examples.map((entry) => {
      const shown = select(entry);
      return {
        query: entry.query,
        kind: entry.kind,
        rawCandidates: entry.candidates.length,
        shown: shown.map(({ label, ordinal }) => ({ label, ordinal })),
        expectedRank: scoreSearchResults(shown, entry.expected).expectedRank,
      };
    });
    const factual = results.filter(({ kind }) => kind === "factual");
    return {
      hitAt3: summarizeHitAt3(factual.map(({ expectedRank }) => expectedRank)),
      missedFactual: factual
        .filter(({ expectedRank }) => expectedRank === null || expectedRank > 3)
        .map(({ query }) => query),
      falseMatches: results.filter(({ kind, shown }) => kind !== "factual" && shown.length > 0),
    };
  }

  function compare(examples: ReplayCase[]) {
    return {
      current: summarize(examples, ({ candidates }) => candidates),
      cosineOnly: summarize(examples, ({ candidates }) =>
        candidates.filter(({ score }) => score >= cutoff),
      ),
      display: summarize(examples, ({ query, candidates }) =>
        // The archived cases are semantic rankings, so they take the semantic display rules.
        selectSearchResults(
          query,
          candidates.map((candidate) => ({ ...candidate, match: "semantic" as const })),
        ),
      ),
    };
  }

  const local = localReplaySchema.parse(
    JSON.parse(
      await readFile(new URL("../evidence/issue-114/local-rankings.json", import.meta.url), "utf8"),
    ),
  );
  if (local.workspaceSha256 !== fixtureSha256 || local.encodingProfile !== fingerprint) {
    throw new Error("Local rankings do not match the frozen workspace and encoding profile.");
  }
  const seenQueries = new Set(queries.map(({ text }) => text));
  async function compareLocal(set: keyof typeof local.sets) {
    const { querySha256, rankings } = local.sets[set];
    const raw = await readFile(
      new URL(`../fixtures/search/search-display-${set}.json`, import.meta.url),
    );
    const localQueries = localQuerySchema.parse(JSON.parse(raw.toString("utf8")));
    if (
      createHash("sha256").update(raw).digest("hex") !== querySha256 ||
      localQueries.length !== rankings.length
    ) {
      throw new Error(`Local rankings do not match the frozen ${set} queries.`);
    }
    const replay = localQueries.map((query, index) => {
      if (seenQueries.has(query.text)) throw new Error(`Repeated local query: "${query.text}".`);
      seenQueries.add(query.text);
      return {
        query: query.text,
        kind: query.kind === "near-miss" ? ("nearMiss" as const) : query.kind,
        expected: query.kind === "factual" ? query.expected : [],
        candidates: withText(
          rankings[index].map(([label, ordinal, score]) => ({ label, ordinal, score })),
        ),
      };
    });
    return { querySha256, ...compare(replay) };
  }
  const localDevelopment = await compareLocal("development");
  const localHoldout = await compareLocal("holdout");

  return {
    cutoff,
    calibrationScores: { highestUnrelatedScore, lowestSupportingScore },
    heldOutQueries: heldOut.map(({ query, kind }) => ({ query, kind })),
    calibration: compare(calibration),
    heldOut: compare(heldOut),
    full: compare(cases),
    local: {
      model: local.model,
      engine: local.engine,
      development: localDevelopment,
      holdout: localHoldout,
    },
  };
}
