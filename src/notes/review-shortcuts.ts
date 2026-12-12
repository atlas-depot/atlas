/**
 * Keyboard shortcuts for reviewing proposed note changes.
 *
 * macOS: Command+Option with comma, period, Return and Delete. Windows and Linux: Ctrl+Shift with
 * the same keys. Checked against the keymaps shipped in BlockNote 0.57, tiptap 3 and ProseMirror
 * (none binds these), Chrome's published shortcuts, and the GNOME, Windows and macOS defaults.
 * Arrow keys are avoided: every two-modifier arrow combination is taken somewhere, by text
 * selection, BlockNote's block moves, workspace switching, display rotation or Chrome's focus
 * cycling. Ctrl+Alt is avoided off macOS because Windows reads it as AltGr and X11 reserves
 * Ctrl+Alt+Backspace.
 */
export type ReviewAction = "previous" | "next" | "accept" | "reject";

type Shortcut = {
  /** ProseMirror keymap name. */
  keymap: string;
  label: string;
  ariaKeys: string;
};

export type ReviewShortcuts = {
  apple: boolean;
  /** One hint for both step keys. */
  stepLabel: string;
} & Record<ReviewAction, Shortcut>;

const keys: Record<ReviewAction, { name: string; apple: string; other: string; code: string[] }> = {
  previous: { name: ",", apple: ",", other: ",", code: ["Comma"] },
  next: { name: ".", apple: ".", other: ".", code: ["Period"] },
  accept: { name: "Enter", apple: "↵", other: "Enter", code: ["Enter", "NumpadEnter"] },
  reject: { name: "Backspace", apple: "⌫", other: "Backspace", code: ["Backspace"] },
};

export function reviewShortcuts(apple: boolean): ReviewShortcuts {
  const shortcut = (action: ReviewAction): Shortcut => {
    const key = keys[action];
    return apple
      ? { keymap: `Mod-Alt-${key.name}`, label: `⌘⌥${key.apple}`, ariaKeys: `Meta+Alt+${key.name}` }
      : {
          keymap: `Mod-Shift-${key.name}`,
          label: `Ctrl+Shift+${key.other}`,
          ariaKeys: `Control+Shift+${key.name}`,
        };
  };
  return {
    apple,
    stepLabel: apple ? "⌘⌥ , ." : "Ctrl+Shift , .",
    previous: shortcut("previous"),
    next: shortcut("next"),
    accept: shortcut("accept"),
    reject: shortcut("reject"),
  };
}

type KeyEventLike = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>;

/**
 * The review action a keydown asks for, for surfaces outside the editor's own keymap. With
 * Shift or Option held the key reports another character ("<", "≤"), so the physical key counts
 * too, as ProseMirror's keymap falls back to it.
 */
export function reviewActionFor(event: KeyEventLike, apple: boolean): ReviewAction | null {
  const modifiers = apple
    ? event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
  if (!modifiers) return null;
  const actions = Object.keys(keys) as ReviewAction[];
  return (
    actions.find(
      (action) => keys[action].name === event.key || keys[action].code.includes(event.code),
    ) ?? null
  );
}
