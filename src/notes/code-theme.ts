import { createCodeBlockSpec } from "@blocknote/core";
import { SyntaxHighlightingExtension } from "@blocknote/core/extensions";
import { bundledLanguagesInfo, bundledLanguages } from "shiki/langs";

/** Catalog metadata is available immediately; grammar modules remain lazy imports. */
export const codeLanguageChoices = [
  { id: "text", name: "Plain text", aliases: ["txt", "plaintext"] },
  ...bundledLanguagesInfo.map(({ id, name, aliases }) => ({
    id,
    name,
    aliases: aliases ? [...aliases] : [],
  })),
];

// Keep plain text explicit: an existing unlabelled snippet must not gain a language.
export const noteCodeBlock = createCodeBlockSpec({
  defaultLanguage: "text",
  indentLineWithTab: true,
  supportedLanguages: Object.fromEntries(
    codeLanguageChoices.map(({ id, name, aliases }) => [id, { name, aliases }]),
  ),
});

export async function createNoteCodeHighlighter() {
  const [
    { createBundledHighlighter },
    { createJavaScriptRegexEngine },
    { default: latte },
    { default: mocha },
  ] = await Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    import("shiki/themes/catppuccin-latte.mjs"),
    import("shiki/themes/catppuccin-mocha.mjs"),
  ]);
  const createHighlighter = createBundledHighlighter({
    langs: bundledLanguages,
    themes: {},
    engine: () => createJavaScriptRegexEngine(),
  });
  // BlockNote detects dual palettes by looking for "light" and "dark" in the theme names.
  return createHighlighter({
    themes: [
      {
        ...latte,
        name: "catppuccin-latte-light",
        // Darken only the Latte tokens below 4.5:1 on the #f6f6f6 code surface.
        colorReplacements: {
          "#04a5e5": "#0378a7",
          "#179299": "#147c82",
          "#209fb5": "#197a8b",
          "#40a02b": "#338022",
          "#7287fd": "#5969c5",
          "#7c7f93": "#6d7081",
          "#dc8a78": "#9c6255",
          "#dd7878": "#a65a5a",
          "#df8e1d": "#9c6314",
          "#e64553": "#ca3d49",
          "#ea76cb": "#a65490",
          "#fe640b": "#c14c08",
        },
      },
      { ...mocha, name: "catppuccin-mocha-dark" },
    ],
    langs: [],
  });
}

export const noteSyntaxHighlighting = SyntaxHighlightingExtension({
  createHighlighter: createNoteCodeHighlighter,
});
