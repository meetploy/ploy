ALTER TABLE "project_auth_binding" ADD COLUMN "session_update_age" integer DEFAULT 86400 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "session_max_lifetime" integer;--> statement-breakpoint
ALTER TABLE "project_auth_binding" ADD COLUMN "session_cookie_cache_max_age" integer DEFAULT 0 NOT NULL;