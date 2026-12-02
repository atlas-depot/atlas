// Scores are cosine similarity. The floor is calibrated on archived and local development cases.
const minimumSimilarity = 0.35;

function normalize(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ı", "i");
}

const weekdays = [
  /\b(?:monday|pazartesi(?:leri|ye|de|den)?)\b/,
  /\b(?:tuesday|sali(?:lari|ya|da|dan)?)\b/,
  /\b(?:wednesday|carsamba(?:lari|ya|da|dan)?)\b/,
  /\b(?:thursday|persembe(?:leri|ye|de|den)?)\b/,
  /\b(?:friday|cuma(?:lari|ya|da|dan)?)\b/,
  /\b(?:saturday|cumartesi(?:leri|ye|de|den)?)\b/,
  /\b(?:sunday|pazar gunu|pazar gunleri|pazarlari)\b/,
];
const clockQuestion = /\b(?:what time|at which time|kacta|saat kac(?:ta)?)\b/;
const clockTime =
  /\b(?:[01]?\d|2[0-3])(?::[0-5]\d\b|\.[0-5]\d['’](?:te|ta|de|da)\b)|\bsaat\s+(?:[01]?\d|2[0-3])(?:\.[0-5]\d)?\b|\b(?:1[0-2]|[1-9])\s*(?:a\.?m|p\.?m)\b|\b(?:noon|midnight|midday|ogle|gece yarisi)\b/;

const genericQuestionTerms = new Set([
  "are",
  "can",
  "could",
  "does",
  "for",
  "from",
  "has",
  "have",
  "how",
  "shall",
  "should",
  "the",
  "there",
  "this",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "will",
  "would",
  "place",
  "take",
  "hangi",
  "icin",
  "ile",
  "kadar",
  "nerede",
  "olacak",
  "olan",
  "zaman",
]);
const priceQuestion =
  /\b(?:how much|what(?: is| was| are| were)?)\b.*\b(?:price|cost|fee)\b|\b(?:fiyati|ucreti)\b.*\b(?:ne kadar|kac)\b/;
const priceSubjectBefore = /\b([a-z][a-z0-9]*)\s+(?:fiyati|ucreti|price|cost|fee)\b/;
const priceSubjectFillers = new Set(["a", "an", "the", "it", "its", "total"]);
const moneyAmount =
  /[$€£₺]\s*\d|\d[\d.,]*\s*(?:[$€£₺]|(?:tl|try|usd|eur|gbp|lira|avro|dolar|dollars?|euros?|pounds?)\b)/;

const roomQuestion = /\b(?:(?:which|what) room|hangi (?:oda|salon)(?:da|da\s+ki)?)\b/;
const roomLocation =
  /\b(?:room|oda|salon)\s+(?:[a-z]?\d+[a-z]?|[a-z])\b|\b(?:in|at) (?:the )?[\w -]+ (?:hall|auditorium)\b|\b(?:odasi|salonu)(?:nda)?\b/;
const voltageQuestion = /\b(?:(?:what|which)\b.*\bvoltage|kac volt|gerilimi (?:ne|kac))\b/;
const voltageAmount = /\b\d+(?:[.,]\d+)?\s*(?:mv|kv|v|volts?)\b/;

/** Screen ranked passages for note search display. Keep the retrieval order for those shown. */
export function selectSearchResults<T extends { score: number; text: string }>(
  query: string,
  candidates: readonly T[],
): T[] {
  const normalizedQuery = normalize(query);
  const requestedDays = weekdays.filter((day) => day.test(normalizedQuery));
  const evidencePatterns = [
    [clockQuestion, clockTime],
    [priceQuestion, moneyAmount],
    [roomQuestion, roomLocation],
    [voltageQuestion, voltageAmount],
  ].filter(([question]) => question.test(normalizedQuery));
  const asksPrice = priceQuestion.test(normalizedQuery);
  const priceSubject = asksPrice ? priceSubjectBefore.exec(normalizedQuery)?.[1] : undefined;
  const priceSubjectPattern =
    priceSubject && !priceSubjectFillers.has(priceSubject)
      ? new RegExp(`\\b${priceSubject}(?:s|es|ler|lar|i|in|nin)?\\b`)
      : null;

  if (!requestedDays.length && !evidencePatterns.length) {
    return candidates.filter(({ score }) => score >= minimumSimilarity);
  }

  const topicText = [...requestedDays, ...evidencePatterns.map(([question]) => question)].reduce(
    (text, phrase) => text.replace(phrase, " "),
    normalizedQuery,
  );
  const asksTime = clockQuestion.test(normalizedQuery);
  // A pickup location can have its own hours. Match the event before the location qualifier.
  const eventText = asksTime ? topicText.split(/\bfrom (?:the )?/u, 1)[0] : topicText;
  const topicTerms = (eventText.match(/[a-z]{3,}/g) ?? []).filter(
    (term) => !genericQuestionTerms.has(term),
  );

  return candidates.filter(({ score, text }, index) => {
    if (score < minimumSimilarity) return false;
    const passage = normalize(text);
    if (requestedDays.length && !requestedDays.some((day) => day.test(passage))) return false;
    if (evidencePatterns.some(([, evidence]) => !evidence.test(passage))) return false;
    if (priceSubjectPattern && !priceSubjectPattern.test(passage)) return false;
    if (asksTime && topicTerms.length) {
      const clauses = passage.split(/[.!?;](?:\s+|$)|\n+/u);
      const related = clauses.filter((clause) => {
        const words = new Set(clause.match(/[a-z]{3,}/g));
        return topicTerms.some((term) => words.has(term));
      });
      if (related.length && !related.some((clause) => clockTime.test(clause))) return false;
    }
    if (index === 0 || !topicTerms.length) return true;

    // A lower-ranked passage can contain the requested detail for a different subject.
    const passageTerms = new Set(passage.match(/[a-z]{3,}/g));
    return topicTerms.some((term) => passageTerms.has(term));
  });
}
