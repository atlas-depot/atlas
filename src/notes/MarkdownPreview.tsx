import { lazy, Suspense } from "react";

// react-markdown and remark-gfm load in their own chunk, only once a preview is shown.
const MarkdownRenderer = lazy(() => import("./MarkdownRenderer"));

export function MarkdownPreview({
  content,
  onOpenNoteLink,
  landmark,
}: {
  content: string;
  onOpenNoteLink?: (noteId: string) => void;
  landmark?: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <MarkdownRenderer content={content} onOpenNoteLink={onOpenNoteLink} landmark={landmark} />
    </Suspense>
  );
}
