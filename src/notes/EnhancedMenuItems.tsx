import { Menu } from "@base-ui/react/menu";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ClockCounterClockwise";
import { formatNoteTimestamp } from "./note-metadata";
import type { EnhancedNote } from "./use-enhanced-note";

/** The Enhanced layer's entries in the note's "..." menu, shown in the Enhanced view only. */
export function EnhancedMenuItems({ model }: { model: EnhancedNote }) {
  const previous = model.versions.filter((item) => item.version !== model.current?.version);
  if (!model.current) return null;
  return (
    <>
      <Menu.Item disabled={!model.canGenerate} onClick={() => model.setRegenerateOpen(true)}>
        <ArrowClockwiseIcon aria-hidden="true" />
        Regenerate...
      </Menu.Item>
      {previous.length > 0 && (
        <Menu.SubmenuRoot>
          <Menu.SubmenuTrigger>
            <ClockCounterClockwiseIcon aria-hidden="true" />
            Previous versions
            <CaretRightIcon aria-hidden="true" className="note-actions-caret" />
          </Menu.SubmenuTrigger>
          <Menu.Portal>
            <Menu.Positioner align="start" sideOffset={4} className="z-50">
              <Menu.Popup className="note-actions-menu">
                {previous.map((item) => (
                  <Menu.Item
                    key={item.version}
                    onClick={() => void model.openVersion(item.version)}
                  >
                    {`Version ${item.version} · ${formatNoteTimestamp(item.createdAt)}${item.editedAt ? " · edited" : ""}`}
                  </Menu.Item>
                ))}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.SubmenuRoot>
      )}
      <Menu.Separator className="my-1 border-t border-border" />
    </>
  );
}
