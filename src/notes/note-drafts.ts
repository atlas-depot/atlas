import { z } from "zod";
import { ifMatchSchema } from "../../shared/http";
import { createNoteKeySchema, createNoteSchema } from "../../shared/notes";

const creationSchema = z.strictObject({
  key: createNoteKeySchema,
  input: createNoteSchema,
});

const draftSchema = z.strictObject({
  input: createNoteSchema,
  etag: ifMatchSchema.nullable(),
  creation: creationSchema.nullable(),
  touched: z.number().nonnegative(),
});

export type PendingNoteCreation = z.infer<typeof creationSchema>;
type RecordDraft = z.infer<typeof draftSchema>;
type DraftInput = Omit<RecordDraft, "touched">;
type Target = string | null;
type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export type RecoveredNoteDraft = {
  key: string;
  content: string;
  record: RecordDraft;
};

/** One local slot per editor and note keeps two tabs' working copies independent. */
export function createNoteDraftStorage(
  ownerId: string,
  writerId: string,
  access: () => StorageAccess = () => window.localStorage,
) {
  const scope = `atlas.notes-draft.v1:${encodeURIComponent(ownerId)}:`;
  const prefix = (target: Target) => `${scope}${encodeURIComponent(target ?? "new")}:`;
  let newSlot = writerId;
  const keyFor = (target: Target) => `${prefix(target)}${target === null ? newSlot : writerId}`;
  return {
    reserveNewSlot() {
      // A recovered replacement can coexist with a different new note started offline.
      newSlot = crypto.randomUUID();
    },
    read(target: Target): RecoveredNoteDraft | null {
      try {
        const storage = access();
        let newest: RecoveredNoteDraft | null = null;
        for (let index = 0; index < storage.length; index++) {
          const key = storage.key(index);
          if (!key?.startsWith(prefix(target))) continue;
          const content = storage.getItem(key);
          if (content === null) continue;
          let record: RecordDraft | undefined;
          try {
            const result = draftSchema.safeParse(JSON.parse(content));
            if (result.success) record = result.data;
          } catch {
            // A malformed entry must not prevent recovery of another copy.
          }
          if (!record || (target ? !record.etag || record.creation : record.etag)) continue;
          if (key === keyFor(target)) return { key, content, record };
          if (!newest || record.touched > newest.record.touched) newest = { key, content, record };
        }
        return newest;
      } catch {
        // Browser policy can disable storage, including reads.
        return null;
      }
    },
    write(target: Target, draft: DraftInput) {
      try {
        const storage = access();
        const key = keyFor(target);
        const prior = storage.getItem(key);
        const next: RecordDraft = { ...draft, touched: Date.now() };
        if (prior) {
          const existing = draftSchema.safeParse(JSON.parse(prior));
          if (existing.success) {
            // Effect re-runs for request status alone should not reorder drafts.
            if (prior === JSON.stringify({ ...next, touched: existing.data.touched })) return true;
          }
        }
        storage.setItem(key, JSON.stringify(next));
        return true;
      } catch {
        return false;
      }
    },
    clear(target: Target) {
      try {
        access().removeItem(keyFor(target));
      } catch {
        // Writes remain usable when local persistence is unavailable.
      }
    },
    retire(draft: RecoveredNoteDraft) {
      if (!draft.key.startsWith(scope)) return;
      try {
        const storage = access();
        // Recovered copies may still belong to another live tab.
        if (storage.getItem(draft.key) === draft.content) storage.removeItem(draft.key);
      } catch {
        // Never treat failed local cleanup as a failed server save.
      }
    },
  };
}
