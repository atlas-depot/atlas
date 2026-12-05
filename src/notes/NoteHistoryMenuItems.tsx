import { Menu } from "@base-ui/react/menu";
import { ArrowUUpLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowUUpLeft";
import { ArrowUUpRightIcon } from "@phosphor-icons/react/dist/csr/ArrowUUpRight";
import type { NoteEditorHistory } from "./BlockNoteEditor";

export type { NoteEditorHistory } from "./BlockNoteEditor";

export function NoteHistoryMenuItems({
  history,
  disabled = false,
  separator = true,
}: {
  history: NoteEditorHistory | null;
  disabled?: boolean;
  separator?: boolean;
}) {
  return (
    <>
      <Menu.Item disabled={disabled || !history?.undo} onClick={history?.undo ?? undefined}>
        <ArrowUUpLeftIcon aria-hidden="true" />
        Undo
      </Menu.Item>
      <Menu.Item disabled={disabled || !history?.redo} onClick={history?.redo ?? undefined}>
        <ArrowUUpRightIcon aria-hidden="true" />
        Redo
      </Menu.Item>
      {separator && <Menu.Separator className="my-1 border-t border-border" />}
    </>
  );
}
