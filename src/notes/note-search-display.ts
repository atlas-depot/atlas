// Scores are cosine similarity. The floor is calibrated on archived and local development cases.
export const minimumSearchDisplaySimilarity = 0.35;

function normalize(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ı", "i");
}

/** Build once per loaded note list. These are navigation shortcuts, never source evidence. */
export function createTitleSearch(notes: readonly { id: string; title: string }[]) {
  const titles = notes.map(({ id, title }) => ({ id, title, folded: normalize(title.trim()) }));
  return (query: string) => {
    const text = normalize(query.trim());
    if (!text) return [];
    const terms = text.split(/\s+/u);
    const exact: typeof titles = [];
    const prefixes: typeof titles = [];
    const other: typeof titles = [];
    for (const note of titles) {
      if (note.folded === text) exact.push(note);
      else if (prefixes.length < 5 && note.folded.startsWith(text)) prefixes.push(note);
      else if (other.length < 5 && terms.every((term) => note.folded.includes(term)))
        other.push(note);
      if (exact.length === 5) break;
    }
    return [...exact, ...prefixes, ...other].slice(0, 5);
  };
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
const dateQuestion = /\b(?:(?:what|which) (?:day|date)|hangi (?:gun|tarih)(?:de|te)?|ayin kaci)\b/;
const calendarDate =
  /\b(?:today|yesterday|tomorrow|bugun|yarin|dun|pazar)\b|\b\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}\b/;
const monthName =
  "(?:january|february|march|april|may|june|july|august|september|october|november|december|ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik)";
const monthAndDay = new RegExp(
  `\\b(?:\\d{1,2}\\s+${monthName}|${monthName}\\s+\\d{1,2}(?:st|nd|rd|th)?)\\b`,
);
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
  /\b(?:how much|what(?: is| was| are| were)?)\b.*\b(?:price|cost|fee)\b|\b(?:fiyati|ucreti)\b.*\b(?:ne kadar|kac)\b|\bne kadar (?:para|butce|odenek)\b/;
const priceSubjectBefore = /\b([a-z][a-z0-9]*)\s+(?:fiyati|ucreti|price|cost|fee)\b/;
const priceSubjectFillers = new Set(["a", "an", "the", "it", "its", "total"]);
const clauseBoundary = /[;\n]+|[.!?](?:\s+|$)|\b(?:but|whereas|however|ama|fakat|ancak)\b/u;
const moneyAmount =
  /\b(?:estimate|cost|costs|price|fee|budget|fiyati|ucreti|butce|odenek)\s*(?:(?:is|was|of)\s+|[:=]\s*)?\d|[$€£₺]\s*\d|\d[\d.,]*\s*(?:[$€£₺]|(?:tl|try|usd|eur|gbp|lira|avro|dolar|dollars?|euros?|pounds?)\b)/;

const roomQuestion = /\b(?:(?:which|what) room|hangi (?:oda|salon)(?:da|da\s+ki)?)\b/;
const roomLocation =
  /\b(?:room|oda|salon)\s+(?:[a-z]?\d+[a-z]?|[a-z])\b|\b(?:in|at) (?:the )?[\w -]+ (?:hall|auditorium)\b|\b(?:odasi|salonu)(?:nda)?\b/;
// Common English location phrases and Turkish locative endings in weekday/where questions.
const placeCue =
  /\b(?:in|inside|outside|near|at)\s+(?!(?:noon|midnight|midday|\d|the (?:morning|afternoon|evening))\b)[a-z]|\b[a-z]+(?:nde|nda|['’][dt][ae])\b|\b(?:kutuphane|salon|oda|ofis|atolye|merkez|kampus|bina)(?:[dt][ae])\b|\b[a-z]\d+\b/;
const voltageQuestion = /\b(?:(?:what|which)\b.*\bvoltage|kac volt|gerilimi (?:ne|kac))\b/;
const voltageAmount = /\b\d+(?:[.,]\d+)?\s*(?:mv|kv|v|volts?)\b/;

/**
 * Screen ranked passages for note search display. Keep the retrieval order for those shown.
 * A passage that contains a query term is always shown; the similarity floor and the
 * evidence heuristics below only screen passages found by meaning alone.
 */
export function selectSearchResults<
  T extends { score: number | null; text: string; match: "lexical" | "semantic" | "both" },
>(query: string, candidates: readonly T[]): T[] {
  const normalizedQuery = normalize(query);
  const requestedDays = weekdays.filter((day) => day.test(normalizedQuery));
  const asksDate = dateQuestion.test(normalizedQuery);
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

  if (!asksDate && !requestedDays.length && !evidencePatterns.length) {
    return candidates.filter(
      ({ score, match }) =>
        match !== "semantic" || (score !== null && score >= minimumSearchDisplaySimilarity),
    );
  }

  const topicText = [
    dateQuestion,
    ...requestedDays,
    ...evidencePatterns.map(([question]) => question),
  ].reduce((text, phrase) => text.replace(phrase, " "), normalizedQuery);
  const asksTime = clockQuestion.test(normalizedQuery);
  // A pickup location can have its own hours. Match the event before the location qualifier.
  const eventText = asksTime ? topicText.split(/\bfrom (?:the )?/u, 1)[0] : topicText;
  const topicTerms = (eventText.match(/[a-z]{3,}/g) ?? []).filter(
    (term) => !genericQuestionTerms.has(term),
  );

  return candidates.filter(({ score, text, match }, index) => {
    if (match !== "semantic") return true;
    if (score === null || score < minimumSearchDisplaySimilarity) return false;
    const passage = normalize(text);
    if (
      asksDate &&
      !calendarDate.test(passage) &&
      !monthAndDay.test(passage) &&
      !weekdays.some((day) => day.test(passage))
    )
      return false;
    if (requestedDays.length && !requestedDays.some((day) => day.test(passage))) return false;
    if (evidencePatterns.some(([, evidence]) => !evidence.test(passage))) return false;
    if (
      priceSubjectPattern &&
      !passage
        .split(clauseBoundary)
        .some((clause) => priceSubjectPattern.test(clause) && moneyAmount.test(clause))
    )
      return false;
    if (asksTime && topicTerms.length) {
      const clauses = passage.split(clauseBoundary);
      return clauses.some((clause) => {
        if (!clockTime.test(clause)) return false;
        const words = new Set(clause.match(/[a-z]{3,}/g));
        return (
          topicTerms.some((term) => words.has(term)) ||
          requestedDays.some((day) => day.test(clause))
        );
      });
    }
    if (requestedDays.length && !evidencePatterns.length && !asksDate) {
      const asksPlace = /\b(?:where|nerede)\b/.test(normalizedQuery);
      // Let the semantic ranking carry weekday paraphrases. A time alone cannot answer "where".
      return !asksPlace || !clockTime.test(passage) || placeCue.test(passage);
    }
    if (index === 0 || !topicTerms.length) return true;

    // A lower-ranked passage can contain the requested detail for a different subject.
    const passageTerms = new Set(passage.match(/[a-z]{3,}/g));
    return topicTerms.some((term) => passageTerms.has(term));
  });
}

const criteriaQuestion =
  /\b(?:(?:check|verify|test|determine|tell|know|assess|evaluate|measure) (?:whether|if)|success criteria|success threshold|basari (?:olcutu|kriteri|esigi))\b/;
const measurableThreshold =
  /\d\s*%|%\s*\d|\b\d+(?:\.\d+)?\s*(?:percent|per cent)\b|\b(?:at least|at most|fewer than|more than|less than|en az|en fazla|yuzde)\s+\d/;

type DisplayPassage = {
  source: { noteId: string; headingPath?: readonly string[] };
  text: string;
  match?: string;
  score?: number | null;
};

// Both a procedure and its objective may repeat the same target. A named
// goal is a stronger signal only for close semantic hits in the same note.
function isGoal(passage: DisplayPassage) {
  const section = normalize(passage.source.headingPath?.at(-1) ?? "");
  return /\b(?:objectives?|goals?|targets?|criteria|hedefler|hedef|amac|basari kriterleri)\b/.test(
    section,
  );
}

function preferCriterion<T extends DisplayPassage>(passages: T[], terms: Set<string>) {
  const lead = passages[0];
  if (lead.match !== "semantic" || lead.score == null) return;
  const hasThreshold = measurableThreshold.test(normalize(lead.text));
  if (hasThreshold && isGoal(lead)) return;
  let preferred = 0;
  for (let i = 1; i < passages.length; i++) {
    const candidate = passages[i];
    if (candidate.match !== "semantic") break;
    if (candidate.score == null || candidate.score < lead.score - 0.05) continue;
    const text = normalize(candidate.text);
    if (
      !measurableThreshold.test(text) ||
      !text.match(/[a-z]{3,}/g)?.some((word) => terms.has(word))
    )
      continue;
    if (isGoal(candidate)) {
      preferred = i;
      break;
    }
    if (!hasThreshold && !preferred) preferred = i;
  }
  if (preferred) passages.unshift(...passages.splice(preferred, 1));
}

/** Keep the highest-ranked occurrence of each visible passage within its note. */
export function groupSearchResults<T extends DisplayPassage>(candidates: readonly T[], query = "") {
  const groups = new Map<string, Map<string, T>>();
  for (const candidate of candidates) {
    const { noteId } = candidate.source;
    let passages = groups.get(noteId);
    if (!passages) {
      passages = new Map<string, T>();
      groups.set(noteId, passages);
    }
    const text = candidate.text.trim().replace(/\s+/gu, " ");
    if (!passages.has(text)) passages.set(text, candidate);
  }
  const question = normalize(query);
  const terms =
    criteriaQuestion.test(question) &&
    !/\b(?:steps?|procedure|method|instructions?|adimlar|yontem)\b/.test(question)
      ? new Set(
          question
            .replace(criteriaQuestion, " ")
            .match(/[a-z]{3,}/g)
            ?.filter((word) => word !== "use" && !genericQuestionTerms.has(word)),
        )
      : null;
  return Array.from(groups, ([noteId, unique]) => {
    const passages = Array.from(unique.values());
    if (terms?.size && passages.length > 1) preferCriterion(passages, terms);
    return { noteId, passages };
  });
}
