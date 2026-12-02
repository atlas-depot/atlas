import { z } from "zod";

const defaultKeyLimitUsd = 1;
const maximumKeyLimitUsd = 5;
const keyLimitOption = "--max-key-limit-usd=";
const keyBudgetSchema = z.object({
  data: z.object({
    limit: z.number().positive(),
    limit_remaining: z.number().positive(),
    limit_reset: z.null(),
    include_byok_in_limit: z.literal(true),
  }),
});

export function parseEvaluationOptions(
  args: string[],
):
  | { checkFixture: true }
  | { checkFixture: false; replayDisplay: true }
  | { checkFixture: false; replayDisplay?: false; maxKeyLimitUsd: number } {
  if (args.length === 0) return { checkFixture: false, maxKeyLimitUsd: defaultKeyLimitUsd };
  if (args.length === 1) {
    const [arg] = args;
    if (arg === "--check-fixture") return { checkFixture: true };
    if (arg === "--replay-display") return { checkFixture: false, replayDisplay: true };
    if (arg.startsWith(keyLimitOption)) {
      const value = arg.slice(keyLimitOption.length);
      const limit = Number(value);
      if (/^\d+(?:\.\d{1,2})?$/.test(value) && limit > 0 && limit <= maximumKeyLimitUsd)
        return { checkFixture: false, maxKeyLimitUsd: limit };
    }
  }
  throw new Error(
    "Usage: node scripts/evaluate-note-search.ts [--check-fixture | --replay-display | --max-key-limit-usd=<0.01-5>]",
  );
}

export function isEvaluationKeyWithinLimit(metadata: unknown, maxKeyLimitUsd: number) {
  const parsed = keyBudgetSchema.safeParse(metadata);
  return parsed.success && parsed.data.data.limit <= maxKeyLimitUsd;
}

export type PassageIdentity = { label: string; ordinal: number };

export function scoreSearchResults(
  ranked: Array<PassageIdentity & { score: number }>,
  expected: PassageIdentity[],
) {
  const index = ranked.findIndex((candidate) =>
    expected.some(
      ({ label, ordinal }) => candidate.label === label && candidate.ordinal === ordinal,
    ),
  );
  return {
    expectedRank: index === -1 ? null : index + 1,
    top: ranked.slice(0, 3).map((passage, position) => ({ ...passage, rank: position + 1 })),
  };
}

export function summarizeHitAt3(expectedRanks: Array<number | null>) {
  const hits = expectedRanks.filter((rank) => rank !== null && rank <= 3).length;
  return {
    hits,
    total: expectedRanks.length,
    fraction: `${hits}/${expectedRanks.length}`,
    percentage: (100 * hits) / expectedRanks.length,
  };
}
