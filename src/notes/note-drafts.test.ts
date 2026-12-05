import { describe, expect, it } from "vite-plus/test";
import { createNoteDraftStorage } from "./note-drafts";

function fakeStorage() {
  const records = new Map<string, string>();
  return {
    get length() {
      return records.size;
    },
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key),
    key: (index: number) => [...records.keys()][index] ?? null,
  };
}

const noteId = "fa100001-1234-4000-8000-000000000001";
const creationId = "fa100001-1234-4000-8000-000000000002";
const input = { title: "Working draft", createdAt: "2026-10-28T09:00:00.000Z", content: "" };

describe("local note drafts", () => {
  it("recovers the original creation request alongside newer edits only for its owner", () => {
    const device = fakeStorage();
    const alice = createNoteDraftStorage("alice", "first", () => device);
    const pending = {
      input: { ...input, content: "Edits made after POST" },
      etag: null,
      creation: { key: creationId, input },
    };
    expect(alice.write(null, pending)).toBe(true);
    const reopened = createNoteDraftStorage("alice", "reloaded", () => device);
    expect(reopened.read(null)?.record).toMatchObject(pending);
    expect(reopened.read(noteId)).toBeNull();
    expect(createNoteDraftStorage("bob", "first", () => device).read(null)).toBeNull();
  });

  it("preserves edits from another tab when acknowledging an older recovered copy", () => {
    const device = fakeStorage();
    const original = createNoteDraftStorage("alice", "first", () => device);
    const recovered = createNoteDraftStorage("alice", "second", () => device);
    original.write(noteId, { input, etag: '"v1"', creation: null });
    const copy = recovered.read(noteId);
    expect(copy?.record.etag).toBe('"v1"');
    expect(copy).not.toBeNull();
    if (!copy) throw new Error("Expected a recoverable draft");
    original.write(noteId, {
      input: { ...input, content: "New change" },
      etag: '"v1"',
      creation: null,
    });
    recovered.write(noteId, {
      input: { ...input, content: "Different change" },
      etag: '"v1"',
      creation: null,
    });
    recovered.retire(copy);
    expect(recovered.read(noteId)?.record.input.content).toBe("Different change");
    recovered.clear(noteId);
    expect(original.read(noteId)?.record.input.content).toBe("New change");
  });

  it("keeps an unsynced new note while reserving a different recovered copy", () => {
    const device = fakeStorage();
    const drafts = createNoteDraftStorage("alice", "first", () => device);
    expect(drafts.write(null, { input, etag: null, creation: null })).toBe(true);
    drafts.reserveNewSlot();
    expect(
      drafts.write(null, {
        input: { ...input, content: "Recovered replacement" },
        etag: null,
        creation: null,
      }),
    ).toBe(true);
    expect(drafts.read(null)?.record.input.content).toBe("Recovered replacement");
    drafts.clear(null);
    expect(drafts.read(null)?.record.input).toEqual(input);
  });

  it("reports failed browser storage so navigation can retain its discard safeguard", () => {
    const denied = createNoteDraftStorage("alice", "first", () => {
      throw new Error("Storage denied");
    });
    expect(denied.write(noteId, { input, etag: '"v1"', creation: null })).toBe(false);
    expect(denied.read(noteId)).toBeNull();
    expect(() => denied.clear(noteId)).not.toThrow();
  });
});
