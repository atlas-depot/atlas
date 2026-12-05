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

  it("reuses a legacy capture identifier and prefers a previously submitted request key", () => {
    const device = fakeStorage();
    const legacy = createNoteDraftStorage("alice", noteId, () => device);
    const recovered = createNoteDraftStorage("alice", "another-tab", () => device);
    legacy.write(null, { input, etag: null, creation: null });
    expect(recovered.read(null)?.record.captureKey).toBe(noteId);
    legacy.write(null, { input, etag: null, creation: { key: creationId, input } });
    expect(recovered.read(null)?.record.captureKey).toBe(creationId);
  });

  it("discovers only unlisted notes for the same account", () => {
    const device = fakeStorage();
    const drafts = createNoteDraftStorage("alice", "first", () => device);
    const inaccessible = createNoteDraftStorage("bob", "first", () => device);
    drafts.write(noteId, { input, etag: '"v1"', creation: null });
    drafts.write(null, { input, etag: null, creation: null });
    inaccessible.write(creationId, { input, etag: '"v1"', creation: null });
    expect(drafts.readUnlisted(new Set(), null)?.id).toBe(noteId);
    expect(drafts.readUnlisted(new Set([noteId]), null)).toBeNull();
    expect(drafts.readUnlisted(new Set(), noteId)).toBeNull();
  });

  it("replaces invalid JSON in its own slot with a valid working copy", () => {
    const device = fakeStorage();
    const drafts = createNoteDraftStorage("alice", "first", () => device);
    const record = { input, etag: '"v1"', creation: null };
    expect(drafts.write(noteId, record)).toBe(true);
    const slot = device.key(0);
    if (!slot) throw new Error("Expected a slot");
    device.setItem(slot, "{");
    expect(drafts.read(noteId)).toBeNull();
    expect(drafts.write(noteId, record)).toBe(true);
    expect(drafts.read(noteId)?.record).toMatchObject(record);
  });

  it("retires the old slot after transfer and preserves a copy rewritten in place", () => {
    const device = fakeStorage();
    const initial = createNoteDraftStorage("alice", "first", () => device);
    const reopened = createNoteDraftStorage("alice", "second", () => device);
    const record = { input, etag: '"v1"', creation: null };
    initial.write(noteId, record);
    const previous = reopened.read(noteId);
    if (!previous) throw new Error("Expected a recovered copy");
    reopened.write(noteId, record);
    reopened.retire(previous, { target: noteId });
    expect(device.length).toBe(1);
    const active = reopened.read(noteId);
    if (!active) throw new Error("Expected the current copy");
    reopened.retire(active, { target: noteId });
    expect(reopened.read(noteId)?.record).toMatchObject(record);
  });

  it("rejects revisionless writes to an existing note without replacing a recoverable copy", () => {
    const device = fakeStorage();
    const drafts = createNoteDraftStorage("alice", "first", () => device);
    expect(drafts.write(noteId, { input, etag: '"v1"', creation: null })).toBe(true);
    expect(drafts.write(noteId, { input, etag: null, creation: null })).toBe(false);
    expect(drafts.read(noteId)?.record.etag).toBe('"v1"');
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
