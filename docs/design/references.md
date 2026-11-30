# Design references for team discussion

## Atlas product design

The [Atlas product board in Paper](https://app.paper.design/file/01KXK0XNVD1Y72XF901W37RPS8/1-0) is the reference for the next UI pass. It covers light and dark variants of Today, Capture, Chat, Search, and the other product areas. The Chat frames establish the left product navigation, central conversation, and right sources pane. Use the board to map those surfaces to the features Atlas supports.

## Current draft review and chat

The current draft review uses one editing surface. On wide screens, the submitted original and editable draft appear side by side. Narrow screens switch between the same two panes and preserve edits and scroll position. Model, generation time, and expiry appear under Details. Save as new note is the primary action. Discard requires confirmation.

Chat uses a white surface, slate rail, linen message and composer surfaces, and near-black primary text and controls in light mode. The chat tokens in `src/notes/chat-shell.css` keep these roles shared across the side panel and full-screen chat. Use the same neutral hierarchy in dark mode.

The remaining references are historical inputs for future visual decisions.

## Preserved artifacts

The prototype files were removed from the working tree. They remain in Git history at commit `3a1a6f3`.

| Artifact | Historical status |
| --- | --- |
| [Today slice](https://github.com/atlas-depot/atlas/blob/3a1a6f3/docs/prototypes/atlas-today-slice/index.html) | Rejected execution; retained to understand failure modes |
| [UI system](https://github.com/atlas-depot/atlas/blob/3a1a6f3/docs/prototypes/atlas-ui-system/index.html) | Rejected exploration; screenshots in Git history |
| [Today redesign v2](https://github.com/atlas-depot/atlas/blob/3a1a6f3/docs/prototypes/atlas-today-redesign-v2/index.html) | Historical exploration, not production guidance |
| [App v3](https://github.com/atlas-depot/atlas/blob/3a1a6f3/docs/prototypes/atlas-app-v3/index.html) | Historical exploration, not production guidance |

Do not copy fixed widths, colors, custom components, or icon code from these prototypes into production by default. Current product constraints live in [product.md](../product.md).

## Earlier directions

Quiet Ledger Desk, Editorial Memory Workspace, Precision Console, and the later warm-minimalism variations are options to discuss, not a required screen composition. Compare the same real task across directions before choosing. Include long content, mobile width, keyboard use, loading, empty, and failure states.

## Source provenance

The previous audit dated July 2026 cited the following sources. This list preserves provenance; it is not a fresh usability study or endorsement of every old interpretation.

- [Vercel interface guidelines](https://vercel.com/design/guidelines) and [Geist](https://vercel.com/geist/introduction): interaction and layout consistency.
- [Linear method](https://linear.app/method/introduction), [design process](https://linear.app/method/manage-design-projects), and [quality](https://linear.app/quality): focused workflows and narrowing alternatives.
- [OpenAI brand](https://openai.com/brand/) and [ChatGPT](https://chatgpt.com/): hierarchy and conversational surfaces.
- [Notion](https://www.notion.com/product) and [Calendar](https://www.notion.com/product/calendar): editable knowledge and time context.
- [Superhuman](https://superhuman.com/products/mail): triage and follow-up.
- [Obsidian graph](https://obsidian.md/help/plugins/graph): inspectable relationships.
- [NN/g heuristics](https://www.nngroup.com/articles/ten-usability-heuristics/) and [minimalist design](https://www.nngroup.com/articles/aesthetic-minimalist-design/): status, recovery, and information restraint.
- [WIRED on Cursor](https://www.wired.com/story/cursor-launches-pro-design-tools-figma): secondary reporting on design tooling, not an Atlas requirement.

The full [old reference audit](https://github.com/atlas-depot/atlas/blob/3a1a6f3/docs/design/atlas-ui-reference-audit.md) and [old token exploration](https://github.com/atlas-depot/atlas/blob/3a1a6f3/docs/design/atlas-design-tokens.md) remain in Git history. Bring alternatives to the team before turning one into components or a token contract.
