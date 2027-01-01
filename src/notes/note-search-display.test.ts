import { expect, it } from "vite-plus/test";
import {
  createTitleSearch,
  groupSearchResults,
  selectSearchResults,
} from "./note-search-display.ts";

it.each([
  ["Fidan dikimine ne kadar ödenek ayrıldı?", "Fidan dikimine baharda başlanacak.", false],
  ["Müze gezisine ne kadar para ayırdık?", "Müze gezisine 750 lira ayırdık.", true],
  ["What was the printer cost?", "The printer needs cleaning; the toner fee was $250.", false],
  ["What was the printer cost?", "The toner is on order; the printer cost was $250.", true],
  [
    "What time will the projector be picked up from the media lab?",
    "The media lab closes at 17:00.",
    false,
  ],
  [
    "What time is the projector pickup?",
    "Mina will pick up the projector on Wednesday, but the media lab closes at 17:00.",
    false,
  ],
  ["What was the roof cost?", "The roof estimate is 4000.", true],
  ["What was the roof cost?", "The roof needs 4000 tiles.", false],
  ["What day is the roof inspection?", "The roof inspection needs a ladder.", false],
  ["What day is the roof inspection?", "The roof inspection is on Tuesday.", true],
  ["Bakım hangi gün?", "Bakım 14 Mart günü.", true],
  ["What date is the meeting?", "Meeting is on December 2nd.", true],
  ["Where is the Friday review?", "The review takes place on Monday.", false],
  ["Where is the Friday review?", "Friday review is in the studio.", true],
  ["Which room hosts the seminar?", "The seminar takes place in room 302.", true],
  ["Which room hosts the seminar?", "The seminar is on campus.", false],
  ["What voltage does the recorder need?", "The recorder needs 24 V.", true],
  ["What voltage does the recorder need?", "The recorder needs 2 batteries.", false],
  ["Kurulum toplantısı saat kaçta başlayacak?", "Kurulum toplantısı 14.00’te başlayacak.", true],
  ["What time is the projector pickup?", "The projector pickup fee is $14.00.", false],
  ["Stüdyo ücreti ne kadar?", "Stüdyo ücreti 500 dolar.", true],
  [
    "What time will the projector be picked up from the media lab?",
    "Mina will pick up the projector on Wednesday. The media lab closes at 17:00.",
    false,
  ],
  [
    "What time is the projector pickup?",
    "The media lab closes early. Mina will pick up the projector at 17:00.",
    true,
  ],
] as const)("screens the explicit detail in %s", (query, text, expected) => {
  expect(
    selectSearchResults(query, [{ text, score: 0.9, match: "semantic" as const }]),
  ).toHaveLength(expected ? 1 : 0);
});

it.each(["roof maintenance", "What time is the roof inspection?"])(
  "applies the inclusive calibrated score floor for %s",
  (query) => {
    const text = "The roof inspection is at 17:00.";
    const candidates = [0.35, 0.349].map((score) => ({ text, score, match: "semantic" as const }));
    expect(selectSearchResults(query, candidates)).toEqual([candidates[0]]);
  },
);

it("shows a weekday location paraphrase below a higher-scoring passage with no location", () => {
  const lunch = { text: "Lunch is on Friday at noon.", score: 0.7, match: "semantic" as const };
  const review = {
    text: "The design review is on Friday at 09:30 in room B12.",
    score: 0.546,
    match: "semantic" as const,
  };
  expect(selectSearchResults("Where is the Friday critique?", [lunch, review])).toEqual([review]);
});

it("keeps identical passages from other notes and groups only by note ID in rank order", () => {
  const first = { source: { noteId: "a", blockId: "1" }, text: "Review notes" };
  const other = { source: { noteId: "b", blockId: "1" }, text: "Review notes" };
  const duplicate = { source: { noteId: "a", blockId: "2" }, text: " Review  notes " };
  const second = { source: { noteId: "a", blockId: "3" }, text: "Confirm owners" };
  expect(groupSearchResults([first, other, duplicate, second])).toEqual([
    { noteId: "a", passages: [first, second] },
    { noteId: "b", passages: [other] },
  ]);
});

const verification = "How will we check whether answers use the right notes?";
const procedure = {
  source: { noteId: "plan", blockId: "a" },
  match: "semantic",
  score: 0.699619,
  text: "Use 30 saved notes and 20 factual questions. Assign an expected passage to each question. Check whether a relevant note appears in the top three for each question. Include source links to the expected passages in answers.",
};
const criterion = {
  source: { noteId: "plan", blockId: "b" },
  match: "semantic",
  score: 0.670721,
  text: "Check whether a relevant note appears in the top three for at least 80 percent of 20 factual questions across 30 saved notes.",
};

it("leads with the matching threshold without reordering notes or losing the block target", () => {
  const other = { ...procedure, source: { noteId: "other", blockId: "c" } };
  expect(groupSearchResults([other, procedure, criterion], verification)).toEqual([
    { noteId: "other", passages: [other] },
    { noteId: "plan", passages: [criterion, procedure] },
  ]);
});

it.each([
  ["What steps should we take to check whether answers use the right notes?", procedure, criterion],
  ["How will we check the notes?", procedure, criterion],
  [verification, { ...procedure, match: "both" }, criterion],
  [verification, procedure, { ...criterion, score: 0.55 }],
  [verification, procedure, { ...criterion, text: "At least 80 percent of the budget." }],
  [verification, procedure, { ...criterion, text: "Use 30 notes." }],
])("preserves stronger or procedural results for %s", (query, first, second) => {
  expect(groupSearchResults([first, second], query)[0].passages).toEqual([first, second]);
});

it("prioritizes exact titles, then prefixes, folding accents and Turkish i", () => {
  const titles = [
    "Bir İzmir turu",
    "İZMİR 1",
    "İzmir",
    "İzmir 2",
    "İzmir 3",
    "İzmir 4",
    "Yaz Planı",
  ];
  const search = createTitleSearch(titles.map((title) => ({ id: title, title })));
  expect(search(" izmir ").map(({ title }) => title)).toEqual([
    "İzmir",
    "İZMİR 1",
    "İzmir 2",
    "İzmir 3",
    "İzmir 4",
  ]);
  expect(search("planı yaz")[0]?.title).toBe("Yaz Planı");
  expect(search("  ")).toEqual([]);
});

it("prefers a nearby target over a method repeating the same threshold for verification", () => {
  const method = {
    ...procedure,
    source: { ...procedure.source, headingPath: ["Audit", "Method"] },
    score: 0.6526,
    text: "Run nightly checks. Record whether 95% of deliveries arrived on time.",
  };
  const goal = {
    ...criterion,
    source: { ...criterion.source, headingPath: ["Audit", "Success criteria"] },
    score: 0.6395,
    text: "At least 95% of deliveries must arrive on time.",
  };
  const query = "How do we check whether deliveries are on time?";
  expect(groupSearchResults([method, goal], query)[0].passages).toEqual([goal, method]);
  for (const other of [
    { ...goal, score: 0.5 },
    { ...goal, text: "95% of calls." },
    { ...goal, source: { ...goal.source, headingPath: ["Results"] } },
  ]) {
    expect(groupSearchResults([method, other], query)[0].passages).toEqual([method, other]);
  }
  expect(
    groupSearchResults([method, goal], "What steps check whether deliveries are on time?")[0]
      .passages,
  ).toEqual([method, goal]);
});
