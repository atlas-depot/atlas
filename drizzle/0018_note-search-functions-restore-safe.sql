-- pg_dump scripts and pg_restore run with an empty search_path, and migration 0015 left these
-- functions calling each other by bare name. Restoring "notes" therefore failed: planning its
-- generated column tries to inline note_search_text and parses its body, whose call to
-- note_block_text no longer resolved. Copying rows would then fail the same way inside the
-- plpgsql functions. Built-ins resolve through pg_catalog under any search_path, so only the
-- calls between these functions need a schema. Qualifying them avoids a SET search_path clause,
-- which would switch a setting on every call of the recursive functions. The text each function
-- returns is unchanged, so stored search vectors stay valid without a rewrite.
CREATE OR REPLACE FUNCTION public.note_inline_text(value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
BEGIN
  IF jsonb_typeof(value) = 'array' THEN
    RETURN coalesce((SELECT string_agg(public.note_inline_text(item), '' ORDER BY ordinality)
      FROM jsonb_array_elements(value) WITH ORDINALITY AS element(item, ordinality)), '');
  END IF;
  IF jsonb_typeof(value) IS DISTINCT FROM 'object' THEN RETURN ''; END IF;
  IF value->>'type' = 'text' AND jsonb_typeof(value->'text') = 'string' THEN
    RETURN value->>'text';
  END IF;
  IF value->>'type' = 'link' AND jsonb_typeof(value->'href') = 'string' THEN
    -- The destination is searchable but must not merge with its visible label.
    RETURN E'\n' || (value->>'href') || E'\n' || public.note_inline_text(value->'content');
  END IF;
  RETURN public.note_inline_text(value->'content');
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.note_block_text(block jsonb) RETURNS text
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
              THEN public.note_inline_text(cell->'content')
              ELSE public.note_inline_text(cell) END || E'\n';
          END LOOP;
        END IF;
      END LOOP;
    END IF;
  ELSE
    parts := public.note_inline_text(block->'content');
  END IF;
  IF jsonb_typeof(block->'children') = 'array' THEN
    FOR child IN SELECT value FROM jsonb_array_elements(block->'children') LOOP
      parts := parts || E'\n' || public.note_block_text(child);
    END LOOP;
  END IF;
  RETURN parts;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.note_search_text(content jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE jsonb_typeof(content)
    WHEN 'string' THEN content #>> '{}'
    ELSE coalesce((SELECT string_agg(public.note_block_text(block) || E'\n', '' ORDER BY ordinality)
      FROM jsonb_array_elements(CASE jsonb_typeof(content->'blocks')
        WHEN 'array' THEN content->'blocks' ELSE '[]'::jsonb END)
        WITH ORDINALITY AS element(block, ordinality)), '')
  END
$$;
