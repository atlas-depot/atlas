import type { Block } from "@blocknote/core";
import { markdownParser } from "./markdown-ast";

type Table = Extract<Block, { type: "table" }>;
type Cell = Table["content"]["rows"][number]["cells"][number];

function label(cell: Cell) {
  return (Array.isArray(cell) ? cell : cell.content)
    .map((part) =>
      part.type === "text" ? part.text : part.content.map((text) => text.text).join(""),
    )
    .join("");
}

/**
 * read_open_note projects a table as pipe rows without a Markdown separator.
 * Repair that spelling only for a table target with the same shape. Never
 * let a permissive parser discard surplus cells or flatten a ragged edit.
 */
export function parseTableEdit(
  original: Table,
  markdown: string,
  parse: (value: string) => Block[],
): Block[] {
  const { rows, columnWidths } = original.content;
  const lines = markdown.trim().split(/\r?\n/);
  if (lines.length < 2 || !lines[0].includes("|")) return parse(markdown);
  const inferred = !/^\s*\|?\s*:?-+:?\s*\|/.test(lines[1]);
  if (inferred) {
    if (lines.length !== rows.length) return [];
    lines.splice(1, 0, Array<string>(columnWidths.length).fill("---").join(" | "));
  }
  const source = lines.join("\n");
  const { children } = markdownParser.parse(source);
  const table = children[0];
  if (children.length !== 1 || table.type !== "table") return [];
  const width = table.children[0].children.length;
  if (table.children.some((row) => row.children.length !== width)) return [];
  const blocks = parse(source);
  const next = blocks[0];
  if (blocks.length !== 1 || next.type !== "table") return [];
  if (
    next.content.rows.length !== table.children.length ||
    next.content.columnWidths.length !== width
  )
    return [];
  // A valid GFM replacement can explicitly add or remove rows and columns.
  if (rows.length !== next.content.rows.length || width !== columnWidths.length)
    return inferred ? [] : blocks;

  // A text-only update should not reset column widths, headers, links or
  // formatting in other cells. Merged cells cannot round-trip through GFM.
  for (const [r, row] of next.content.rows.entries()) {
    if (rows[r].cells.length !== width || row.cells.length !== width) return [];
    for (const [c, cell] of row.cells.entries()) {
      const old = rows[r].cells[c];
      if (Array.isArray(old) || Array.isArray(cell)) continue;
      if (label(old) === label(cell)) cell.content = old.content;
      cell.props = old.props;
    }
  }
  return [
    { ...next, props: original.props, content: { ...original.content, rows: next.content.rows } },
  ];
}
