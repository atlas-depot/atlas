-- Lexical note search. Postgres derives the terms from the title and every inline text run,
-- so a note is searchable by word the moment its revision commits, before any embedding job.
-- The column is deliberately not declared in the Drizzle schema: ordinary note reads never
-- load it, and only server/db/note-search.ts queries it.
ALTER TABLE "notes" ADD COLUMN "search_vector" tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('simple'::regconfig, "title"), 'A') ||
  to_tsvector('simple'::regconfig,
    CASE jsonb_typeof("content")
      WHEN 'string' THEN "content" #>> '{}'
      ELSE jsonb_path_query_array("content", 'strict $.**.text')::text
    END)
) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX "notes_search_vector_idx" ON "notes" USING gin ("search_vector");
