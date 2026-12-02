import { expect, it } from "vite-plus/test";
import { selectSearchResults } from "./note-search-display.ts";

it.each([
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
  expect(selectSearchResults(query, [{ text, score: 0.9 }])).toHaveLength(expected ? 1 : 0);
});
