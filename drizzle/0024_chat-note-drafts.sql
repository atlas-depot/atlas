ALTER TABLE "conversation_messages" ADD COLUMN "note_draft" jsonb;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD COLUMN "draft_save_hash" text;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_draft_valid" CHECK (("conversation_messages"."note_draft" IS NULL AND "conversation_messages"."draft_save_hash" IS NULL) OR
        ("conversation_messages"."role" = 'assistant' AND (
          ("conversation_messages"."note_draft"->>'status' IS NOT DISTINCT FROM 'draft' AND "conversation_messages"."draft_save_hash" IS NULL) OR
          ("conversation_messages"."note_draft"->>'status' IS NOT DISTINCT FROM 'saved' AND "conversation_messages"."draft_save_hash" IS NOT NULL)
        )));