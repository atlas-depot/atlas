# Note search display evaluation

Replay the stored rankings with Node 26.13.0. The replay needs no credentials or network.

```sh
node scripts/evaluate-note-search.ts --replay-display
```

The [frozen #109 workspace](../../fixtures/search/semantic-evaluation.json) contains 30 synthetic
notes and 33 passages. Its SHA-256 is
`ac9c1c8084dc79a825243fbb420410cc0a2803ecfc4f5b7ac7cccd6cf32a9822`.
The [#109 archive](../issue-109/semantic-evaluation.json) retains three candidates per query from
OpenRouter Qwen3 Embedding 8B at 1,536 dimensions. It reserves factual positions 2, 6, 10, 14 and
18 and the second query in each negative class. Positions are one-based within each class.

The [local development](../../fixtures/search/search-display-development.json) and
[local holdout](../../fixtures/search/search-display-holdout.json) use new Turkish and English
questions with the same workspace. The [local archive](local-rankings.json) retains five raw
candidates per query, the normal search request limit. The replay verifies each query fixture
by hash and checks that the archive contains the same number of rankings. It pairs them by
position. The holdout was fixed before scoring the final rule. The tested display module SHA-256 was
`d32902ac233769c791cd1e214f8db719034aba2a8bcb134559efe40323d8a7c1`.

To reproduce the local ranking setup, use [llama.cpp b12892](https://github.com/ggml-org/llama.cpp/releases/tag/b12892)
with the [Qwen3 Embedding 8B Q4_K_M GGUF](https://huggingface.co/Qwen/Qwen3-Embedding-8B-GGUF/tree/69d0e58a13e463cd99a9b83e3f5fee7c10265fab)
whose SHA-256 is recorded with the ranks. Run `llama-server` on loopback with `--embedding --pooling last`.
Submit batches of eight plain projected passages and `encodeSearchQuery` inputs to `/v1/embeddings`.
Take the first 1,536 dimensions, cast to float32, normalize again for cosine, and rank each
query against all 33 passages. These are real local embeddings from quantized weights. The new
questions did not go through OpenRouter. The #109 replay separately measures the original
provider's stored scores.

## Results

A false match is any displayed result for an unsupported question. Hit@3 counts questions with
at least one labeled supporting passage among the first three displayed. The false-match counts
below are query counts. For #109 they cover only the top three retrieved passages. A false
match at rank four or five would be invisible in that archive. The local sets cover the top
five, matching the default search limit.

| Set                   | Rule                 |        Hit@3 | Unrelated false matches | Near-miss false matches |
| --------------------- | -------------------- | -----------: | ----------------------: | ----------------------: |
| #109 frozen benchmark | Show all candidates  | 20/20 (100%) |                     2/2 |                     3/3 |
| #109 frozen benchmark | Cosine at least 0.65 |  12/20 (60%) |                     0/2 |                     1/3 |
| #109 frozen benchmark | Display filter       | 20/20 (100%) |                     0/2 |                     0/3 |
| #109 original holdout | Show all candidates  |   5/5 (100%) |                     1/1 |                     1/1 |
| #109 original holdout | Cosine at least 0.65 |     0/5 (0%) |                     0/1 |                     1/1 |
| #109 original holdout | Display filter       |   5/5 (100%) |                     0/1 |                     0/1 |
| Local development     | Show all candidates  | 10/10 (100%) |                     3/3 |                     4/4 |
| Local development     | Cosine at least 0.65 |   6/10 (60%) |                     0/3 |                     3/4 |
| Local development     | Display filter       | 10/10 (100%) |                     0/3 |                     0/4 |
| Local holdout         | Show all candidates  | 10/10 (100%) |                     4/4 |                     4/4 |
| Local holdout         | Cosine at least 0.65 |   5/10 (50%) |                     0/4 |                     2/4 |
| Local holdout         | Display filter       | 10/10 (100%) |                     0/4 |                     1/4 |

The cosine-only comparison uses the first hundredth above the highest #109 calibration negative
(0.64551). The held-out projector pickup question scores 0.75101 for a note that records the
return day and omits the pickup hour. A threshold above 0.75101 would also lose every original
held-out factual hit. The five factual misses at 0.65 concern the Friday critique, November
spending limit, violin case storage, the lab receiving coastal water and the booklet paper size.
On the fresh holdout the same cutoff misses the accessibility review room, train bunk number,
instrument case storage, volunteer handbook size and coastal survey map storage.

The first text rule used a 0.30 floor with weekday, clock-time and price cues. A first revision
used the original projector holdout to address a lower-ranked time for the wrong subject, so the
#109 measurement is regression evidence. The next development run exposed three remaining false
matches (a geology question, a missing inspection room and a missing recorder voltage). The final
rule uses 0.35, the next 0.05 step above the highest unrelated development score (0.336), and
checks for explicit room and voltage details alongside the original evidence types. For questions requesting an explicit detail, lower-ranked passages must share a topic term.
Weekday-only searches rely on the weekday cue and semantic ranking. The rule keeps the order of the
passages it shows. The local holdout supplied the original figures before review. A later review identified a Turkish allocation question in that set, so its current replay is regression evidence.

The final filter missed zero factual questions in either the #109 or local holdout. The one
remaining false match asks how many hours the shoreline survey will take. The leading passage
states where and when the survey starts, with no duration. The rule checks a limited set of
explicit evidence types, so an unsupported question can still display results.

The review regressions exercise dotted Turkish clock times without a preceding "saat", prices
written with "dolar", and a pickup passage containing separate opening hours. Independent nursery, museum, and printer examples cover Turkish allocation questions and prices belonging to a different subject in the same passage. Replaying the
archived rankings after these fixes reproduced all four display rows above. Matching words
and times within a clause is a heuristic; it cannot establish which event every time describes.

## Application checks

- On `main` at `6d2f9d9`, the Chrome regression failed at the expected empty-result assertion.
  The completed-index response supplied two candidates and the UI rendered both.
  [Before](search-before.png) / [after](search-after.png).
- The production Chrome tests exercise the same completed-index scenario with intercepted
  responses. The 375 px keyboard flow shows empty results for the unrelated and projector queries
  and opens the correct Markdown range for the Friday critique. Existing tests exercise desktop
  source opening at 1280 px. The recovery regression checks pending and failed indexing with weak
  candidates, then checks a provider `503`, retry and query preservation.
- The real API browser test indexes two notes in PostgreSQL 17 with pgvector using synthetic
  embeddings. It opens the matching source and then observes raw HTTP candidates for both a koala
  question and a PostgreSQL room question. Both show an empty result at 375 px. The API reports
  `ready: 2, pending: 0, failed: 0`, and the leading passage for the room question is from the
  PostgreSQL note with a score above the display floor.
- The organizer's synthetic retrieval regression passes a 0.19 candidate through to the
  model-facing result and verifies its source is recorded before delivery. HTTP search and
  grounded chat consume the owner- and revision-checked rankings directly.

On the initial implementation, `pnpm check` passed. The root suite passed 699 tests, the organizer suite passed 168, and the
database suite passed 279. Chrome passed all 156 intercepted tests and all 15 real API tests.
