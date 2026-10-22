CREATE TYPE "build_machine_type" AS ENUM('small', 'default', 'large', 'xlarge');--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "build_machine_type" "build_machine_type";