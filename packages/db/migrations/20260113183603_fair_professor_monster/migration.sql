CREATE TABLE "whitelist" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"email" text NOT NULL,
	CONSTRAINT "whitelist_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE INDEX "whitelist_email_idx" ON "whitelist" USING btree ("email");