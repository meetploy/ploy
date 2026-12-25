CREATE TABLE "preview_notice_dismissal" (
	"project_id" text COLLATE "C",
	"user_id" text COLLATE "C",
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "preview_notice_dismissal_pkey" PRIMARY KEY("project_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "preview_notice_dismissal_user_id_idx" ON "preview_notice_dismissal" ("user_id");--> statement-breakpoint
ALTER TABLE "preview_notice_dismissal" ADD CONSTRAINT "preview_notice_dismissal_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "preview_notice_dismissal" ADD CONSTRAINT "preview_notice_dismissal_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;