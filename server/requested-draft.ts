import { chatNoteDraftInputSchema, type ChatNoteDraftInput } from "../shared/chat-drafts.ts";

// Only the user's own single, unsteered instruction can name the initial proposal.
// Never parse the rendered prompt, which can contain quoted history and note text.
export function requestedDraft(
  inputs: readonly { text: string; steer: boolean }[],
): ((draft: ChatNoteDraftInput) => ChatNoteDraftInput) | undefined {
  const [input] = inputs;
  if (!input || input.steer || inputs.length !== 1) return;
  const match =
    /^(?:please +)?create a (?:new )?note titled +(?:"([^"]+)" *|“([^”]+)” *|([^ :"“”][^:"“”]*)): +(\S.*)$/i.exec(
      input.text.trim(),
    );
  if (!match || /[\r\n]/.test(input.text.trim())) return;
  const title = (match[1] ?? match[2] ?? match[3])?.trim();
  const body = match[4]?.trim();
  // A second unquoted colon makes the end of the requested title ambiguous.
  if (!title || !body || (match[3] && body.includes(":"))) return;
  return (draft) => {
    // Restore a literal sentence if the model only changed casing, a terminal
    // mark or a checklist marker. Keep substantive generation and rich content.
    const plain = draft.markdown.trim().replace(/^[-*] +(\[ \] +)?/, "");
    const comparable = (text: string) => text.replace(/[.!?]$/, "").toLowerCase();
    const markdown =
      /^[a-z][a-z ',-]*[.!?]?$/i.test(body) && comparable(plain) === comparable(body)
        ? body.charAt(0).toUpperCase() + body.slice(1)
        : draft.markdown;
    const proposed = chatNoteDraftInputSchema.safeParse({ title, markdown });
    return proposed.success ? proposed.data : draft;
  };
}

// Inspect the current instruction only. History, selected blocks and targeted
// edits must not switch the reply contract for a whole conversation.
export function wantsSeparateDraft(
  inputs: readonly {
    text: string;
    focusNoteId: string | null;
    selectionBlockIds: string[] | null;
  }[],
): boolean {
  const [input] = inputs;
  if (inputs.length !== 1 || !input || input.selectionBlockIds?.length) return false;
  const request = input.text.trim();
  if (
    /\b(?:in[- ]place|overwrite|replace|update (?:this|the) note|without (?:a )?draft)\b/i.test(
      request,
    )
  )
    return false;
  if (/^(?:please +)?create a (?:separate |new )*note titled +\S/i.test(request)) return true;
  return (
    !!input.focusNoteId &&
    /^(?:please +)?organi[sz]e (?:this|the (?:open|current)) note into +\S/i.test(request)
  );
}
