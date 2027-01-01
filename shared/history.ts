import { z } from "zod";
import { documentContentSchema } from "./document.ts";
import { noteContentSchema } from "./notes.ts";

export const historyLayerSchema = z.enum(["plain", "enhanced"]);
export const historyVersionSchema = z.strictObject({
  id: z.uuid(),
  title: noteContentSchema.shape.title,
  createdAt: z.iso.datetime(),
  kind: z.enum(["initial", "edit", "ai", "restore"]),
});
export const historyListSchema = z.strictObject({
  versions: z.array(historyVersionSchema).max(50),
});
export const historySnapshotSchema = historyVersionSchema.extend({
  content: documentContentSchema,
});
export type HistoryLayer = z.infer<typeof historyLayerSchema>;
export type HistoryVersion = z.infer<typeof historyVersionSchema>;
export type HistorySnapshot = z.infer<typeof historySnapshotSchema>;
