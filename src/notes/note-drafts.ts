import { z } from "zod";
import { ifMatchSchema } from "../../shared/http";
import { createNoteKeySchema, createNoteSchema, noteIdSchema } from "../../shared/notes";

const creationSchema = z.strictObject({
  key: createNoteKeySchema,
  input: createNoteSchema,
});

const draftSchema = z.strictObject({
  input: createNoteSchema,
  etag: ifMatchSchema.nullable(),
  creation: creationSchema.nullable(),
  captureKey: createNoteKeySchema.optional(),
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

function parseDraft(content: string): RecordDraft | undefined {
  try {
    const result = draftSchema.safeParse(JSON.parse(content));
    return result.success ? result.data : undefined;
  } catch {
    // A corrupted slot cannot be recovered, but it can still be replaced.
    return undefined;
  }
}

function hasExpectedRevision(target: Target, { etag, creation }: DraftInput) {
  return target === null ? etag === null : etag !== null && creation === null;
}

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
  function readSlot(
    storage: StorageAccess,
    key: string,
    target: Target,
  ): RecoveredNoteDraft | null {
    const content = storage.getItem(key);
    if (content === null) return null;
    const record = parseDraft(content);
    if (!record || !hasExpectedRevision(target, record)) return null;
    if (target === null && !record.captureKey) {
      // Legacy slots used a UUID per capture. Reuse it when no POST has started.
      const legacyKey = createNoteKeySchema.safeParse(key.slice(prefix(null).length));
      record.captureKey = record.creation?.key ?? (legacyKey.success ? legacyKey.data : undefined);
    }
    return { key, content, record };
  }

  return {
    reserveNewSlot() {
      // A recovered replacement can coexist with a different new note started offline.
      newSlot = crypto.randomUUID();
    },
    readOwned(target: Target) {
      try {
        return readSlot(access(), keyFor(target), target);
      } catch {
        return null;
      }
    },
    read(target: Target, { skipOwned = false } = {}): RecoveredNoteDraft | null {
      try {
        const storage = access();
        let newest: RecoveredNoteDraft | null = null;
        for (let index = 0; index < storage.length; index++) {
          const key = storage.key(index);
          if (!key?.startsWith(prefix(target)) || (skipOwned && key === keyFor(target))) continue;
          const local = readSlot(storage, key, target);
          if (!local) continue;
          if (key === keyFor(target)) return local;
          if (!newest || local.record.touched > newest.record.touched) newest = local;
        }
        return newest;
      } catch {
        // Browser policy can disable storage, including reads.
        return null;
      }
    },
    readUnlisted(knownIds: ReadonlySet<string>, activeId: Target) {
      try {
        const storage = access();
        let newest: { id: string; draft: RecoveredNoteDraft } | null = null;
        for (let index = 0; index < storage.length; index++) {
          const key = storage.key(index);
          if (!key?.startsWith(scope)) continue;
          const target = noteIdSchema.safeParse(key.slice(scope.length).split(":", 1)[0]);
          if (!target.success || target.data === activeId || knownIds.has(target.data)) continue;
          const local = readSlot(storage, key, target.data);
          if (local && (!newest || local.record.touched > newest.draft.record.touched)) {
            newest = { id: target.data, draft: local };
          }
        }
        return newest;
      } catch {
        return null;
      }
    },
    write(target: Target, draft: DraftInput) {
      if (!hasExpectedRevision(target, draft)) return false;
      try {
        const storage = access();
        const key = keyFor(target);
        const prior = storage.getItem(key);
        const next: RecordDraft = { ...draft, touched: Date.now() };
        const existing = prior ? parseDraft(prior) : undefined;
        // Effect re-runs for request status alone should not reorder drafts.
        if (existing && prior === JSON.stringify({ ...next, touched: existing.touched }))
          return true;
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
    retire(draft: RecoveredNoteDraft, replacement?: { target: Target }) {
      if (!draft.key.startsWith(scope) || (replacement && draft.key === keyFor(replacement.target)))
        return;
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
