import { describe, expect, it } from "vite-plus/test";
import { convertLegacyMarkdown, findLegacySourceBlock, type ParsedBlock } from "./legacy-markdown";

/** Stand-in for BlockNote's parser: one block per non-blank line, with sequential IDs. */
function linesAsBlocks() {
  let next = 0;
  return (markdown: string): ParsedBlock[] =>
    markdown
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => ({
        id: `b${next++}`,
        type: "paragraph",
        content: [{ type: "text", text: line, styles: {} }],
        children: [],
      }));
}

describe("legacy Markdown source ranges", () => {
  it("maps a cited offset to the list item it starts in, by position rather than text", () => {
    const source = "# 🧭 Plan\n\n- Same\n- Same\n- Same\n";
    const conversion = convertLegacyMarkdown(source, linesAsBlocks());
    const second = source.indexOf("- Same", source.indexOf("- Same") + 1);
    expect(
      findLegacySourceBlock(conversion, source, { startOffset: second, endOffset: source.length }),
    ).toBe("b2");
  });

  it("leaves a cited offset unmapped when one Markdown node yields several blocks", () => {
    const source = "Intro\n\n> one\n>\n> two";
    const conversion = convertLegacyMarkdown(source, linesAsBlocks());
    const two = source.indexOf("two");
    expect(findLegacySourceBlock(conversion, source, { startOffset: 0, endOffset: 5 })).toBe("b0");
    expect(
      findLegacySourceBlock(conversion, source, { startOffset: two, endOffset: two + 3 }),
    ).toBeUndefined();
  });

  it("keeps every line as plain text when the parser fails", () => {
    const source = "# Title\r\n\r\n- a\r\n- b\n";
    const conversion = convertLegacyMarkdown(source, () => {
      throw new Error("parser failure");
    });
    expect(conversion.blocks.map((block) => block.content)).toEqual([
      [{ type: "text", text: "# Title", styles: {} }],
      [{ type: "text", text: "- a\n- b", styles: {} }],
    ]);
    expect(
      findLegacySourceBlock(conversion, source, {
        startOffset: source.indexOf("- b"),
        endOffset: 20,
      }),
    ).toBe(conversion.blocks[1].id);
  });
});
