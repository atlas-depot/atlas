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
