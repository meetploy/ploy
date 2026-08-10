ALTER TABLE "custom_domain" ALTER COLUMN "branch" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_domain" ADD COLUMN "redirect_to" text;--> statement-breakpoint
ALTER TABLE "custom_domain" ADD CONSTRAINT "custom_domain_branch_or_redirect" CHECK (("custom_domain"."branch" IS NOT NULL) != ("custom_domain"."redirect_to" IS NOT NULL));