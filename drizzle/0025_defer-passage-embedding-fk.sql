-- Deleting a note cascades to embeddings and to passages via note_indexes.
-- Either path can run first. A surviving passage must still have a vector at commit.
ALTER TABLE "note_passages" ALTER CONSTRAINT "note_passages_embedding_fk" DEFERRABLE INITIALLY DEFERRED;
