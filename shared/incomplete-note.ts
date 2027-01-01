// Only intercept explicit requests for an incomplete note. An instruction to
// generate, research or organize content still belongs to the normal AI path.
export function incompleteNoteRequest(text: string): { title: string; content: string } | null {
  const request = text.trim();
  const match =
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:create|make|write|draft|add|start)\s+(?:me\s+)?(?:(?:a|an)\s+)?(?:(?:new|blank|empty)\s+)?note\b/i.exec(
      request,
    );
  if (!match) return null;
  const rest = request.slice(match[0].length).trim();
  if (/^[.!?]*$/.test(rest)) return { title: "", content: "" };
  const titlePrefix = /^(?:titled|called|named|with (?:the )?title)\b\s*:?/i.exec(rest);
  if (titlePrefix) {
    const title = rest
      .slice(titlePrefix[0].length)
      .trim()
      .replace(/[.!?]$/, "")
      .trim();
    if (
      title.length > 256 ||
      /[:;\n\r]|[.!?]\s|\s[-–]\s|\b(?:including|containing|that says|with|and (?:add|include|write|list|describe|put))\b/i.test(
        title,
      )
    )
      return null;
    return { title: unquote(title), content: "" };
  }
  const prefix =
    /^(?:with\s+)?(?:(?:(?:this|the|only)\s+)?(?:content|body|text)(?:\s+only)?\s*[:=]|(?:saying|that says)\b\s*:?)/i.exec(
      rest,
    );
  if (!prefix) return null;
  const content = rest
    .slice(prefix[0].length)
    .trim()
    .replace(
      /\s(?:I (?:have not|haven't) (?:chosen|provided|decided on) a title|no title(?: yet)?|leave the title blank)[.!]?$/i,
      "",
    )
    .trim();
  if (/(?:^|\s)(?:title\s*[:=]|(?:titled|called|named)\s)/i.test(content)) return null;
  return { title: "", content: unquote(content) };
}

function unquote(value: string) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("“") && value.endsWith("”")) ||
    (value.startsWith("'") && value.endsWith("'"))
  )
    return value.slice(1, -1).trim();
  return value;
}
