import type { NoteEditorInstance } from "./editor-schema";
import { findMarkdownTableDelimiterWarnings } from "./markdown-table-diagnostics";

// Only offer a conversion for plain, complete rows. Never replace formatted
// text, nested blocks or code. Keep cell contents literal, including markup.
export function typedTable(blocks: NoteEditorInstance["document"]) {
  const lines = blocks.map((block) => {
    if (block.type !== "paragraph" || block.children.length || block.content.length !== 1) return;
    const run = block.content[0];
    if (run.type !== "text" || Object.keys(run.styles).length) return;
    const line = run.text.trim();
    if (/^\|[^\\\n]+\|$/.test(line)) return line;
  });
  for (let i = 0; i + 2 < lines.length; i++) {
    const header = lines[i];
    const delimiter = lines[i + 1];
    if (!header || !delimiter || !/^\|(?: *-+ *\|)+$/.test(delimiter)) continue;
    const cells = (s: string) =>
      s
        .slice(1, -1)
        .split("|")
        .map((x) => x.trim());
    const columns = cells(header).length;
    if (columns < 2 || columns > 50 || cells(delimiter).length > columns) continue;
    let end = i + 2;
    while (lines[end]) end++;
    if (end === i + 2 || end - i > 101) continue;
    const rows = [header, ...lines.slice(i + 2, end)].map((s) => ({ cells: cells(s!) }));
    if (rows.some((row) => row.cells.length !== columns)) continue;
    const warning =
      cells(delimiter).length < columns
        ? findMarkdownTableDelimiterWarnings([header, delimiter].join("\n"))[0]?.summary
        : undefined;
    if (!warning && cells(delimiter).length < columns) continue;
    return { ids: blocks.slice(i, end).map((b) => b.id), rows, warning };
  }
}
