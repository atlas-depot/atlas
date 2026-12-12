CREATE TABLE "conversation_note_edits" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"note_id" uuid NOT NULL,
	"base_version" text NOT NULL,
	"operations" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"accepted" integer DEFAULT 0 NOT NULL,
	"rejected" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_note_edits_status_valid" CHECK ("conversation_note_edits"."status" IN ('pending', 'applied', 'dismissed')),
	CONSTRAINT "conversation_note_edits_counts_valid" CHECK ("conversation_note_edits"."accepted" >= 0 AND "conversation_note_edits"."rejected" >= 0 AND "conversation_note_edits"."accepted" + "conversation_note_edits"."rejected" <= 20 AND ("conversation_note_edits"."status" = 'applied') = ("conversation_note_edits"."accepted" > 0) AND ("conversation_note_edits"."status" <> 'pending' OR "conversation_note_edits"."rejected" = 0))
);
--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD COLUMN "selection_block_ids" jsonb;--> statement-breakpoint
ALTER TABLE "conversation_note_edits" ADD CONSTRAINT "conversation_note_edits_message_parent_fk" FOREIGN KEY ("conversation_id","message_id") REFERENCES "public"."conversation_messages"("conversation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_note_edits_note_idx" ON "conversation_note_edits" USING btree ("note_id");--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_selection_valid" CHECK ("conversation_messages"."selection_block_ids" IS NULL OR ("conversation_messages"."role" = 'user' AND "conversation_messages"."focus_note_id" IS NOT NULL));