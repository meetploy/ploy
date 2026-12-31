ALTER TABLE "invite_code_usage" DROP CONSTRAINT "invite_code_usage_user_id_user_id_fk";--> statement-breakpoint
ALTER TABLE "invite_code_usage" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "invite_code_usage" ADD CONSTRAINT "invite_code_usage_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;