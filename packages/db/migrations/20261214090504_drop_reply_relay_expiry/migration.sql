DROP INDEX "email_reply_relay_expires_at_idx";--> statement-breakpoint
ALTER TABLE "email_reply_relay" ALTER COLUMN "expires_at" DROP NOT NULL;