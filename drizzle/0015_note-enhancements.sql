CREATE TABLE "note_enhancements" (
	"note_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"content" jsonb NOT NULL,
	"based_on_revision" integer NOT NULL,
	"sources" jsonb NOT NULL,
	"generation" jsonb,
	"original" jsonb,
	"revision" integer DEFAULT 1 NOT NULL,
	"edited_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "note_enhancements_note_id_version_pk" PRIMARY KEY("note_id","version"),
	CONSTRAINT "note_enhancements_positive" CHECK ("note_enhancements"."version" > 0 AND "note_enhancements"."based_on_revision" > 0 AND "note_enhancements"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "note_enhancements" ADD CONSTRAINT "note_enhancements_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "note_enhancements_run_idx" ON "note_enhancements" USING btree ("run_id");