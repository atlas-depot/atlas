import { markdownParser } from "./markdown-ast";
import { noteLinkSchema } from "../../shared/document";

type SourceRange = { start: number; end: number };

type MarkdownNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
  value?: string;
  url?: string;
  title?: string | null;
};

type InlineItem = { type: string; text?: string; content?: unknown };

/** The fields of a parsed BlockNote block that conversion reads or rewrites. */
export type ParsedBlock = {
  id: string;
  type: string;
  props?: unknown;
  content?: unknown;
  children: ParsedBlock[];
};

/** Top-level blocks of a converted note and the UTF-16 source range each one came from. */
export type LegacyMarkdownConversion = {
  blocks: ParsedBlock[];
  ranges: (SourceRange | null)[];
};

type Literal = SourceRange & { text: string; code: boolean };

function offsets(node: MarkdownNode): SourceRange | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return typeof start === "number" && typeof end === "number" && end > start
    ? { start, end }
    : null;
}

// BlockNote's line patterns stop at a carriage return, which turns CRLF list items into text.
const lineFeeds = (text: string) => text.replace(/\r\n?/g, "\n");

/** Continuation lines of an inline construct carry their container's indentation and quote markers. */
function inlineSourceText(source: string, range: SourceRange, quoteDepth: number) {
  const marker = new RegExp(`^[ \\t]*(?:>[ \\t]?){0,${quoteDepth}}[ \\t]*`);
  return lineFeeds(source.slice(range.start, range.end))
    .split("\n")
    .map((line, index) => (index === 0 ? line : line.replace(marker, "")))
    .join("\n");
}

/**
 * BlockNote's own Markdown parser drops these constructs or part of their text: raw HTML and
 * comments, images (no media blocks are enabled), link titles, links without text or with a
 * destination the note schema rejects, and the content of indented code. Each one is kept as
 * its literal source text instead.
 */
function literalFor(node: MarkdownNode, source: string, quoteDepth: number): Literal | null {
  const range = offsets(node);
  if (!range) return null;
  if (node.type === "html") return { ...range, text: lineFeeds(node.value ?? ""), code: false };
  if (node.type === "code") {
    let start = range.start;
    while (source[start] === " " || source[start] === "\t") start++;
    if (source.startsWith("```", start) || source.startsWith("~~~", start)) return null;
    return { start, end: range.end, text: lineFeeds(node.value ?? ""), code: true };
  }
  const unsupportedLink =
    node.type === "link" &&
    (Boolean(node.title) ||
      !node.children?.length ||
      !noteLinkSchema.safeParse(node.url ?? "").success);
  if (node.type === "image" || unsupportedLink)
    return { ...range, text: inlineSourceText(source, range, quoteDepth), code: false };
  return null;
}

function collectLiterals(node: MarkdownNode, source: string, quoteDepth: number, found: Literal[]) {
  const literal = literalFor(node, source, quoteDepth);
  if (literal) {
    found.push(literal);
    return;
  }
  const depth = quoteDepth + (node.type === "blockquote" ? 1 : 0);
  for (const child of node.children ?? []) collectLiterals(child, source, depth, found);
}

/** Private-use characters absent from the note delimit placeholders that BlockNote keeps as text. */
function placeholderMarkers(source: string) {
  for (let code = 0xe000; code < 0xf8ff; code += 2) {
    const open = String.fromCharCode(code);
    const close = String.fromCharCode(code + 1);
    if (!source.includes(open) && !source.includes(close)) return { open, close };
  }
  return null;
}

function replaceInText(text: string, pattern: RegExp, literals: Literal[], used: number[]) {
  return text.replace(pattern, (_, index: string) => {
    used[Number(index)]++;
    return literals[Number(index)].text;
  });
}

function restoreInline(
  content: unknown,
  pattern: RegExp,
  literals: Literal[],
  used: number[],
  prose: boolean,
): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((item: InlineItem) => {
    if (item.type === "text" && typeof item.text === "string") {
      // BlockNote turns each line break into "<br>\n" and the DOM parser keeps that newline as
      // a space at the start of the next line. Markdown never keeps such a space in prose.
      const text = prose ? item.text.replace(/\n /g, "\n") : item.text;
      return { ...item, text: replaceInText(text, pattern, literals, used) };
    }
    if (item.type === "link")
      return { ...item, content: restoreInline(item.content, pattern, literals, used, prose) };
    return item;
  });
}

function restoreBlock(
  block: ParsedBlock,
  pattern: RegExp,
  literals: Literal[],
  used: number[],
): ParsedBlock {
  const children = block.children.map((child) => restoreBlock(child, pattern, literals, used));
  const content = block.content as { type?: string; rows?: { cells: unknown[] }[] } | undefined;
  if (Array.isArray(content) && block.type === "paragraph" && content.length === 1) {
    const only = content[0] as InlineItem;
    const match =
      typeof only.text === "string"
        ? new RegExp(`^${pattern.source}$`).exec(only.text.trim())
        : null;
    const literal = match ? literals[Number(match[1])] : undefined;
    if (match && literal?.code) {
      used[Number(match[1])]++;
      return {
        ...block,
        type: "codeBlock",
        props: { language: "" },
        content: [{ type: "text", text: literal.text, styles: {} }],
        children,
      };
    }
  }
  if (content && !Array.isArray(content) && content.type === "tableContent" && content.rows) {
    const rows = content.rows.map((row) => ({
      ...row,
      cells: row.cells.map((cell) =>
        Array.isArray(cell)
          ? restoreInline(cell, pattern, literals, used, true)
          : {
              ...(cell as object),
              content: restoreInline(
                (cell as { content?: unknown }).content,
                pattern,
                literals,
                used,
                true,
              ),
            },
      ),
    }));
    return { ...block, content: { ...content, rows }, children };
  }
  const prose = block.type !== "codeBlock";
  return {
    ...block,
    content: restoreInline(block.content, pattern, literals, used, prose),
    children,
  };
}

const paragraph = (text: string): ParsedBlock => ({
  id: crypto.randomUUID(),
  type: "paragraph",
  props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
  content: text ? [{ type: "text", text, styles: {} }] : [],
  children: [],
});

/** Last resort: every run of non-blank lines becomes one plain paragraph. */
function plainParagraphs(source: string): LegacyMarkdownConversion {
  const runs = [...source.matchAll(/[^\r\n]*\S[^\r\n]*(?:\r?\n[^\r\n]*\S[^\r\n]*)*/g)];
  if (runs.length === 0) return { blocks: [paragraph("")], ranges: [null] };
  return {
    blocks: runs.map((run) => paragraph(lineFeeds(run[0]))),
    ranges: runs.map((run) => ({ start: run.index, end: run.index + run[0].length })),
  };
}

/**
 * Convert a legacy Markdown note to rich blocks without losing text. Each top-level Markdown
 * node is parsed on its own, so every resulting top-level block keeps the source range that
 * produced it. Text that cannot be represented stays in place as plain characters.
 */
export function convertLegacyMarkdown(
  source: string,
  parse: (markdown: string) => ParsedBlock[],
): LegacyMarkdownConversion {
  const markers = placeholderMarkers(source);
  if (!markers) return plainParagraphs(source);
  const { open, close } = markers;
  const pattern = new RegExp(`${open}(\\d+)${close}`, "g");
  try {
    const root = markdownParser.parse(source) as MarkdownNode;
    const literals: Literal[] = [];
    collectLiterals(root, source, 0, literals);
    literals.sort((left, right) => left.start - right.start);
    const used = literals.map(() => 0);
    const blocks: ParsedBlock[] = [];
    const ranges: (SourceRange | null)[] = [];
    let next = 0;
    for (const node of root.children ?? []) {
      const range = offsets(node);
      if (!range) throw new Error("Markdown node without a source range");
      let markdown = "";
      let cursor = range.start;
      for (; next < literals.length && literals[next].start < range.end; next++) {
        markdown += `${source.slice(cursor, literals[next].start)}${open}${next}${close}`;
        cursor = literals[next].end;
      }
      markdown += source.slice(cursor, range.end);
      const parsed = parse(lineFeeds(markdown)).map((block) =>
        restoreBlock(block, pattern, literals, used),
      );
      // A list item is the smallest unit a passage cites; other nodes map only as one block.
      const items = node.type === "list" ? (node.children ?? []).map(offsets) : [];
      blocks.push(...parsed);
      ranges.push(
        ...parsed.map((_, index) =>
          items.length === parsed.length ? items[index] : parsed.length === 1 ? range : null,
        ),
      );
    }
    const serialized = JSON.stringify(blocks);
    // Every placeholder must come back exactly once, or the plain fallback keeps the text.
    if (
      blocks.length === 0 ||
      used.some((count) => count !== 1) ||
      serialized.includes(open) ||
      serialized.includes(close)
    )
      return plainParagraphs(source);
    return { blocks, ranges };
  } catch {
    return plainParagraphs(source);
  }
}

/** Find the top-level block whose source range contains the start of a cited UTF-16 range. */
export function findLegacySourceBlock(
  conversion: LegacyMarkdownConversion,
  source: string,
  range: { startOffset: number; endOffset: number },
): string | undefined {
  const { startOffset, endOffset } = range;
  if (
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    startOffset < 0 ||
    endOffset <= startOffset ||
    endOffset > source.length
  )
    return undefined;
  const index = conversion.ranges.findIndex(
    (candidate) =>
      candidate !== null && candidate.start <= startOffset && startOffset < candidate.end,
  );
  return index < 0 ? undefined : conversion.blocks[index].id || undefined;
}
