import { useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { findMarkdownTableDelimiterWarnings } from "./markdown-table-diagnostics";

export function TablePasteDialog({
  source,
  disabled,
  onCancel,
  onInsert,
}: {
  source: string;
  disabled: boolean;
  onCancel: () => void;
  onInsert: (markdown: string) => void;
}) {
  const [value, setValue] = useState(source);
  const warnings = findMarkdownTableDelimiterWarnings(value);
  const first = warnings[0];
  function insert() {
    const lines = value.split(/\r\n|[\r\n]/);
    for (const warning of warnings) lines[warning.line - 1] = warning.suggestedRow;
    onInsert(lines.join("\n"));
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/25" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 grid max-h-[90dvh] w-[min(32rem,92vw)] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg">
          <Dialog.Title className="text-base font-medium">Paste Markdown table</Dialog.Title>
          <Dialog.Description aria-live="polite" className="text-sm text-muted-foreground">
            {first ? "Line " + first.line + ". " + first.summary : "Ready to insert."}
          </Dialog.Description>
          <Textarea
            aria-label="Markdown source"
            spellCheck={false}
            className="max-h-[40dvh] min-h-24 font-mono text-sm"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close render={<Button type="button" variant="ghost" />}>Cancel</Dialog.Close>
            <Button type="button" disabled={disabled || !value.trim()} onClick={insert}>
              {first ? "Fix and insert" : "Insert"}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
