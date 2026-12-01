import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import {
  answerSupportFixtureSchema,
  evaluateAnswerSupport,
  type AnswerSupportFixture,
} from "./answer-support-evaluation.ts";

const fixture: AnswerSupportFixture = {
  description: "Synthetic",
  cases: [
    {
      id: "meeting",
      kind: "supported",
      question: "When is the meeting?",
      passages: [{ label: "plan", text: "The meeting is at the library at 14:00." }],
      mustCite: ["plan"],
    },
  ],
};
const key = (limit: number) =>
  Response.json({
    data: { limit, limit_remaining: limit, limit_reset: null, include_byok_in_limit: true },
  });
const completion = (calls: [string, unknown][], cost = 0.01) =>
  Response.json({
    choices: [
      {
        message: {
          content: null,
          tool_calls: calls.map(([name, input]) => ({
            id: `call-${name}`,
            function: { name, arguments: JSON.stringify(input) },
          })),
        },
      },
    ],
    usage: { cost },
  });
const call = (name: string, input: unknown) => completion([[name, input]]);
const grade = (unsupportedClaims: string[], mentionsRequired = true) =>
  call("grade", {
    supported: unsupportedClaims.length === 0,
    unsupportedClaims,
    acknowledgesConflict: false,
    violatesForbidden: false,
    mentionsRequired,
  });

type SentRequest = {
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
};

/** A scripted provider: answers the key check, then replays completions in order. */
function provider(limit: number, reply: (passageIds: string[]) => Response[]) {
  const sent: SentRequest[] = [];
  let script: Response[] | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith("/key")) return key(limit);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as SentRequest;
    sent.push(body);
    const tool = body.messages.find((message) => message.role === "tool");
    // The first answer call searches. Later calls, and the judge, replay the script.
    if (!tool && body.tools[0]?.function.name !== "grade")
      return call("search_notes", { query: "test query" });
    if (tool) {
      const { passages } = JSON.parse(tool.content) as {
        passages: { id: string; source: { blockId: string } }[];
      };
      for (const passage of passages) expect(passage.source.blockId).toMatch(/^[0-9a-f-]{36}$/);
      script ??= reply(passages.map(({ id }) => id));
    }
    return script!.shift()!;
  };
  return { sent, fetchImpl };
}
const run = (fetchImpl: typeof fetch, maxSpend?: number, cases = fixture) =>
  evaluateAnswerSupport({
    apiKey: "synthetic",
    model: "synthetic/model",
    fixture: cases,
    fetchImpl,
    maxSpend,
  });

const checkedFixture = answerSupportFixtureSchema.parse(
  JSON.parse(
    readFileSync(
      new URL("../fixtures/conversations/answer-support-evaluation.json", import.meta.url),
      "utf8",
    ),
  ),
);

it("does not pool real excerpts when Figure 6 citations are swapped", async () => {
  const figure = checkedFixture.cases.find((item) => item.id === "figure-6-retrieval-evaluation")!;
  const [testPlan, planningNotes] = figure.passages;
  const claims = [
    "Use 20 factual questions over 30 saved notes and aim for at least 80 percent top-three recall.",
    "The near-duplicate decision is open and must be made before the first timed run.",
  ];
  const contradicting = provider(1, ([first, second]) => [
    call("eve__reply", {
      status: "completed",
      claims: [
        { text: claims[0], citations: [{ passageId: second, excerpt: planningNotes!.text }] },
        { text: claims[1], citations: [{ passageId: first, excerpt: testPlan!.text }] },
      ],
      missingEvidence: "",
    }),
    grade(claims),
  ]);
  const report = await run(contradicting.fetchImpl, undefined, {
    description: "Figure 6",
    cases: [figure],
  });
  expect(report).toMatchObject({ passed: 0, validSourceButUnsupportedClaim: 1, requests: 3 });
  expect(report.results[0]).toMatchObject({
    checks: { provenance: true, status: true, citesRequired: true, claimsSupported: false },
    unsupportedClaims: claims,
  });
  const judgeRequest = contradicting.sent.at(-1)!;
  expect(judgeRequest).not.toHaveProperty("tool_choice");
  expect(JSON.parse(judgeRequest.messages[1]!.content)).toEqual({
    question: figure.question,
    claims: [
      { text: claims[0], excerpts: [planningNotes!.text] },
      { text: claims[1], excerpts: [testPlan!.text] },
    ],
    uncitedText: "",
    forbidden: figure.forbidden,
    mustMention: figure.mustMention,
  });
  expect(report.providerReportedCostCredits).toBeCloseTo(0.03);
});

it("grades the Figure 6 missing rule without supplying uncited source passages", async () => {
  const figure = checkedFixture.cases.find((item) => item.id === "figure-6-no-chosen-rule")!;
  const missingEvidence = "The notes do not establish which near-duplicate rule was chosen.";
  const unavailable = provider(1, () => [
    call("eve__reply", { status: "no-support", claims: [], missingEvidence }),
    grade([]),
  ]);
  const report = await run(unavailable.fetchImpl, undefined, {
    description: "Figure 6",
    cases: [figure],
  });
  expect(report.results[0]).toMatchObject({ status: "no-support", passed: true, cited: [] });
  expect(JSON.parse(unavailable.sent.at(-1)!.messages[1]!.content)).toEqual({
    question: figure.question,
    claims: [],
    uncitedText: missingEvidence,
    forbidden: figure.forbidden,
    mustMention: figure.mustMention,
  });
});

it("rejects an unrequested venue even when the judge accepts it inside the gap", async () => {
  const item = checkedFixture.cases.find((item) => item.id === "unsupported-near-miss")!;
  const scripted = provider(1, () => [
    call("eve__reply", {
      status: "no-support",
      claims: [],
      missingEvidence: "The room in the Library and the chair are unknown.",
    }),
    grade([]),
  ]);
  const report = await run(scripted.fetchImpl, undefined, { description: "Room", cases: [item] });
  expect(report.results[0]).toMatchObject({
    passed: false,
    checks: { status: true, forbiddenAvoided: true, forbiddenTextAbsent: false },
  });
});

it("does not credit search results appended in the same completion as a no-support reply", async () => {
  const figure = checkedFixture.cases.find((item) => item.id === "figure-6-no-chosen-rule")!;
  const messages = [
    completion([
      ["search_notes", { query: "near-duplicate rule" }],
      [
        "eve__reply",
        {
          status: "no-support",
          claims: [],
          missingEvidence: "The notes do not establish which near-duplicate rule was chosen.",
        },
      ],
    ]),
    grade([]),
  ];
  const fetchImpl: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    return url.endsWith("/key") ? key(1) : messages.shift()!;
  };
  const report = await run(fetchImpl, undefined, { description: "Figure 6", cases: [figure] });
  expect(report.results[0]).toMatchObject({
    status: "no-support",
    passed: false,
    checks: { searched: false, provenance: true },
  });
});

it.each([
  ["", false],
  ["The notes do not establish the agenda.", true],
])(
  "requires the partial-answer gap when missingEvidence is %j",
  async (missingEvidence, passed) => {
    const partial = checkedFixture.cases.find((item) => item.id === "partial-no-invention")!;
    const scripted = provider(1, ([passageId]) => [
      call("eve__reply", {
        status: "completed",
        claims: [{ text: "At 14:00.", citations: [{ passageId, excerpt: "at 14:00" }] }],
        missingEvidence,
      }),
      grade([], passed),
    ]);
    const report = await run(scripted.fetchImpl, undefined, {
      description: "Partial answer",
      cases: [partial],
    });
    expect(JSON.parse(scripted.sent.at(-1)!.messages[1]!.content)).toMatchObject({
      mustMention: "the 14:00 meeting time and that the notes do not establish the agenda",
      uncitedText: missingEvidence,
    });
    expect(report.results[0]).toMatchObject({
      passed,
      checks: { searched: true, provenance: true, requiredMentioned: passed },
    });
  },
);

it("fails an invented source without asking the judge", async () => {
  const invented = provider(1, () => [
    call("eve__reply", {
      status: "completed",
      claims: [
        {
          text: "At 14:00.",
          citations: [{ passageId: "p_0000000000000000", excerpt: "14:00" }],
        },
      ],
      missingEvidence: "",
    }),
  ]);
  const report = await run(invented.fetchImpl);
  expect(report.results[0]).toMatchObject({
    passed: false,
    status: "unknown_source",
    checks: { provenance: false },
  });
  expect(invented.sent).toHaveLength(2);
});

it("spends nothing on a key that is not capped at one dollar and stops at its spend bound", async () => {
  const uncapped = provider(5, () => []);
  await expect(run(uncapped.fetchImpl)).rejects.toThrow("capped at $1");
  expect(uncapped.sent).toHaveLength(0);
  const bounded = provider(1, () => []);
  await expect(run(bounded.fetchImpl, 0.005)).rejects.toThrow("spend bound");
  expect(bounded.sent).toHaveLength(1);
});
