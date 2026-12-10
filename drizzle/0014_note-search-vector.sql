-- Lexical note search. Postgres derives the terms from the title and the note's plain text, so a
-- note is searchable by word the moment its revision commits, before any embedding job.
-- note_search_text mirrors noteContentPlainText in shared/document.ts: inline runs of one block
-- join without a separator, so a word split across styled spans ("At" + bold "las") stays whole.
-- The column is deliberately not declared in the Drizzle schema: ordinary note reads never
-- load it, and only server/db/note-search.ts queries it.
CREATE FUNCTION note_inline_text(value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
BEGIN
  IF jsonb_typeof(value) = 'array' THEN
    RETURN coalesce((SELECT string_agg(note_inline_text(item), '' ORDER BY ordinality)
      FROM jsonb_array_elements(value) WITH ORDINALITY AS element(item, ordinality)), '');
  END IF;
  IF jsonb_typeof(value) IS DISTINCT FROM 'object' THEN RETURN ''; END IF;
  IF value->>'type' = 'text' AND jsonb_typeof(value->'text') = 'string' THEN
    RETURN value->>'text';
  END IF;
  IF value->>'type' = 'link' AND jsonb_typeof(value->'href') = 'string' THEN
    -- The destination is searchable but must not merge with its visible label.
    RETURN E'\n' || (value->>'href') || E'\n' || note_inline_text(value->'content');
  END IF;
  RETURN note_inline_text(value->'content');
END
$$;--> statement-breakpoint
CREATE FUNCTION note_block_text(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  parts text := '';
  row_value jsonb;
  cell jsonb;
  child jsonb;
BEGIN
  IF jsonb_typeof(block) IS DISTINCT FROM 'object' THEN RETURN ''; END IF;
  IF block->>'type' = 'table' THEN
    IF jsonb_typeof(block->'content'->'rows') = 'array' THEN
      FOR row_value IN SELECT value FROM jsonb_array_elements(block->'content'->'rows') LOOP
        IF jsonb_typeof(row_value->'cells') = 'array' THEN
          FOR cell IN SELECT value FROM jsonb_array_elements(row_value->'cells') LOOP
            -- A structured cell wraps inline content; a compact cell is the inline array.
            parts := parts || CASE WHEN jsonb_typeof(cell) = 'object'
              THEN note_inline_text(cell->'content') ELSE note_inline_text(cell) END || E'\n';
          END LOOP;
        END IF;
      END LOOP;
    END IF;
  ELSE
    parts := note_inline_text(block->'content');
  END IF;
  IF jsonb_typeof(block->'children') = 'array' THEN
    FOR child IN SELECT value FROM jsonb_array_elements(block->'children') LOOP
      parts := parts || E'\n' || note_block_text(child);
    END LOOP;
  END IF;
  RETURN parts;
END
$$;--> statement-breakpoint
CREATE FUNCTION note_search_text(content jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(content)
    WHEN 'string' THEN content #>> '{}'
    ELSE coalesce((SELECT string_agg(note_block_text(block) || E'\n', '' ORDER BY ordinality)
      FROM jsonb_array_elements(CASE jsonb_typeof(content->'blocks')
        WHEN 'array' THEN content->'blocks' ELSE '[]'::jsonb END)
        WITH ORDINALITY AS element(block, ordinality)), '')
  END
$$;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "search_vector" tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('simple'::regconfig, "title"), 'A') ||
  to_tsvector('simple'::regconfig, note_search_text("content"))
) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX "notes_search_vector_idx" ON "notes" USING gin ("search_vector");
