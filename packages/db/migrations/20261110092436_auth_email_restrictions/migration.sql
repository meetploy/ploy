CREATE TABLE "system_setting" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"enabled" boolean NOT NULL,
	"value" text
);
--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "allow_plus_addresses" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "block_disposable_emails" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- Seed the blocked registration domains with DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS.
INSERT INTO "system_setting" ("id", "enabled", "value") VALUES ('auth_blocked_email_domains', true, '["10minutemail.com","10minutemail.net","1secmail.com","1secmail.net","1secmail.org","33mail.com","burnermail.io","discard.email","dispostable.com","duck.com","emailondeck.com","fakeinbox.com","getairmail.com","getnada.com","grr.la","guerrillamail.biz","guerrillamail.com","guerrillamail.de","guerrillamail.info","guerrillamail.net","guerrillamail.org","guerrillamailblock.com","harakirimail.com","inboxkitten.com","mailcatch.com","maildrop.cc","mailinator.com","mailnesia.com","mailpoof.com","mailsac.com","mintemail.com","moakt.com","mohmal.com","mytemp.email","sharklasers.com","spamgourmet.com","temp-mail.io","temp-mail.org","tempmailo.com","tempr.email","throwawaymail.com","tmpmail.org","trashmail.com","trashmail.de","yopmail.com","yopmail.fr","yopmail.net"]') ON CONFLICT ("id") DO NOTHING;