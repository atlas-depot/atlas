CREATE TABLE "note_embeddings" (
	"note_id" uuid NOT NULL,
	"input_hash" text NOT NULL,
	"embedding" vector(1536) NOT NULL,
	CONSTRAINT "note_embeddings_note_id_input_hash_pk" PRIMARY KEY("note_id","input_hash")
);
--> statement-breakpoint
ALTER TABLE "note_passages" ALTER COLUMN "embedding" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "note_passages" ADD COLUMN "input_hash" text;--> statement-breakpoint
ALTER TABLE "note_embeddings" ADD CONSTRAINT "note_embeddings_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_passages" ADD CONSTRAINT "note_passages_embedding_fk" FOREIGN KEY ("note_id","input_hash") REFERENCES "public"."note_embeddings"("note_id","input_hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_passages" ADD CONSTRAINT "note_passages_one_embedding" CHECK (("note_passages"."embedding" IS NULL) <> ("note_passages"."input_hash" IS NULL));