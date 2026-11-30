ALTER TABLE "conversation_messages" ADD COLUMN "claim_citations" jsonb;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_claim_citations_role_valid" CHECK ("conversation_messages"."claim_citations" IS NULL OR "conversation_messages"."role" = 'assistant');
