import { Menu } from "@base-ui/react/menu";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import type { EnhancedNote } from "./use-enhanced-note";

/** The Enhanced layer's entries in the note's "..." menu, shown in the Enhanced view only. */
export function EnhancedMenuItems({ model }: { model: EnhancedNote }) {
  if (!model.current) return null;
  return (
    <>
      <Menu.Item disabled={!model.canGenerate} onClick={() => model.setRegenerateOpen(true)}>
        <ArrowClockwiseIcon aria-hidden="true" />
        Regenerate...
      </Menu.Item>
      <Menu.Separator className="my-1 border-t border-border" />
    </>
  );
}
