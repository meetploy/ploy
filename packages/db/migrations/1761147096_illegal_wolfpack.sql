CREATE TABLE "invite_code" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"code" text NOT NULL,
	"description" text,
	CONSTRAINT "invite_code_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "invite_code_usage" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"invite_code_id" text NOT NULL,
	"user_id" text NOT NULL,
	"used_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "invite_code_usage" ADD CONSTRAINT "invite_code_usage_invite_code_id_invite_code_id_fk" FOREIGN KEY ("invite_code_id") REFERENCES "public"."invite_code"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_code_usage" ADD CONSTRAINT "invite_code_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invite_code_code_idx" ON "invite_code" USING btree ("code");--> statement-breakpoint
CREATE INDEX "invite_code_usage_invite_code_id_idx" ON "invite_code_usage" USING btree ("invite_code_id");--> statement-breakpoint
CREATE INDEX "invite_code_usage_user_id_idx" ON "invite_code_usage" USING btree ("user_id");