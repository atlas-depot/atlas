CREATE TABLE "note_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"note_id" uuid NOT NULL,
	"layer" text NOT NULL,
	"sequence" bigserial NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"content" jsonb NOT NULL,
	"based_on_revision" integer,
	"sources" jsonb,
	"generation" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "note_history_layer" CHECK (("note_history"."layer" = 'plain' AND "note_history"."based_on_revision" IS NULL) OR ("note_history"."layer" = 'enhanced' AND "note_history"."based_on_revision" IS NOT NULL AND "note_history"."sources" IS NOT NULL)),
	CONSTRAINT "note_history_kind" CHECK ("note_history"."kind" IN ('initial','edit','ai','restore'))
);
--> statement-breakpoint
ALTER TABLE "note_history" ADD CONSTRAINT "note_history_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_history_order_idx" ON "note_history" USING btree ("note_id","layer","sequence");
--> statement-breakpoint
-- Use the latest known state for notes saved before version history was enabled.
INSERT INTO "note_history" ("note_id", "layer", "kind", "title", "content", "created_at")
SELECT id, 'plain', 'initial', title, content, updated_at FROM notes;
--> statement-breakpoint
INSERT INTO "note_history" ("note_id", "layer", "kind", "title", "content", "based_on_revision", "sources", "generation", "created_at")
SELECT e.note_id, 'enhanced', CASE WHEN e.edited_at IS NULL THEN 'ai' ELSE 'edit' END,
       n.title, e.content, e.based_on_revision, e.sources, e.generation, coalesce(e.edited_at, e.created_at)
FROM note_enhancements e JOIN notes n ON n.id = e.note_id
ORDER BY e.note_id, e.version;
