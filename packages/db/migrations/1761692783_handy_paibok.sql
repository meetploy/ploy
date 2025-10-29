ALTER TABLE "project" ADD COLUMN "base_directory" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "install_base" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "build_command" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "build_command_in_install_base" boolean DEFAULT false NOT NULL;