import { describe, expect, it } from "vite-plus/test";
import { reviewActionFor, reviewShortcuts } from "./review-shortcuts";

type Modifiers = Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>>;
const press = (key: string, code: string, modifiers: Modifiers = {}) => ({
  key,
  code,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...modifiers,
});
const apple = { metaKey: true, altKey: true };
const other = { ctrlKey: true, shiftKey: true };

describe("review shortcuts", () => {
  it("bind Command+Option on Apple platforms and Ctrl+Shift elsewhere", () => {
    const keymap = (platform: boolean) =>
      (["previous", "next", "accept", "reject"] as const).map(
        (action) => reviewShortcuts(platform)[action].keymap,
      );
    expect(keymap(true)).toEqual(["Mod-Alt-,", "Mod-Alt-.", "Mod-Alt-Enter", "Mod-Alt-Backspace"]);
    expect(keymap(false)).toEqual([
      "Mod-Shift-,",
      "Mod-Shift-.",
      "Mod-Shift-Enter",
      "Mod-Shift-Backspace",
    ]);
  });

  it("match the physical key when a modifier changes the character", () => {
    expect(reviewActionFor(press("≤", "Comma", apple), true)).toBe("previous");
    expect(reviewActionFor(press(">", "Period", other), false)).toBe("next");
  });

  it("take only their exact combinations, leaving Enter, Shift+Enter and AltGr alone", () => {
    for (const platform of [true, false]) {
      expect(reviewActionFor(press("Enter", "Enter"), platform)).toBeNull();
      expect(reviewActionFor(press("Enter", "Enter", { shiftKey: true }), platform)).toBeNull();
      expect(reviewActionFor(press("Enter", "Enter", { ctrlKey: true }), platform)).toBeNull();
      expect(reviewActionFor(press("Enter", "Enter", { metaKey: true }), platform)).toBeNull();
    }
    // Windows reports AltGr as Ctrl+Alt.
    expect(
      reviewActionFor(press(".", "Period", { ctrlKey: true, altKey: true }), false),
    ).toBeNull();
    expect(reviewActionFor(press("Enter", "Enter", { ...other, altKey: true }), false)).toBeNull();
    expect(reviewActionFor(press("Enter", "Enter", { ...apple, shiftKey: true }), true)).toBeNull();
  });
});
