import { markdownParser } from "./markdown-ast";

const supportedNodes = new Set([
  "root",
  "paragraph",
  "heading",
  "text",
  "emphasis",
  "strong",
  "delete",
  "inlineCode",
  "code",
  "blockquote",
  "list",
  "listItem",
  "break",
  "thematicBreak",
  "link",
  "table",
  "tableRow",
  "tableCell",
]);

function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable);
  if (value === null || typeof value !== "object") return value;
  const node = value as Record<string, unknown>;
  if (typeof node.type !== "string" || !supportedNodes.has(node.type)) {
    throw new Error("Unsupported Markdown node");
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key]) =>
          key !== "position" &&
          !(key === "spread" && (node.type === "list" || node.type === "listItem")),
      )
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, comparable(child)]),
  );
}

/** Generated text may change Markdown spelling, but not its supported content. Only then does
 * a draft convert to blocks on open; otherwise it keeps its string until edited, like a note.
 */
export function canImportGeneratedMarkdown(source: string, roundtrip: string): boolean {
  try {
    // Positions and list spacing describe source layout. Every other AST field,
    // including code, link titles/targets and table alignment, must survive.
    return (
      JSON.stringify(comparable(markdownParser.parse(source))) ===
      JSON.stringify(comparable(markdownParser.parse(roundtrip)))
    );
  } catch {
    return false;
  }
}
