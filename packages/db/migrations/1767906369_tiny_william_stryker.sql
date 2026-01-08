CREATE TYPE "public"."billing_invoice_status" AS ENUM('pending', 'created', 'paid', 'failed');--> statement-breakpoint
CREATE TABLE "billing_invoice" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"billing_period_start" timestamp NOT NULL,
	"billing_period_end" timestamp NOT NULL,
	"status" "billing_invoice_status" DEFAULT 'pending' NOT NULL,
	"storage_bytes" bigint DEFAULT 0 NOT NULL,
	"storage_amount" text DEFAULT '0' NOT NULL,
	"request_logs_count" integer DEFAULT 0 NOT NULL,
	"request_logs_amount" text DEFAULT '0' NOT NULL,
	"live_logs_count" integer DEFAULT 0 NOT NULL,
	"live_logs_amount" text DEFAULT '0' NOT NULL,
	"d1_rows_read" integer DEFAULT 0 NOT NULL,
	"d1_rows_written" integer DEFAULT 0 NOT NULL,
	"d1_amount" text DEFAULT '0' NOT NULL,
	"total_amount" text DEFAULT '0' NOT NULL,
	"stripe_invoice_id" text,
	"error_message" text
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "billing_invoice" ADD CONSTRAINT "billing_invoice_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_invoice_organization_id_idx" ON "billing_invoice" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "billing_invoice_billing_period_idx" ON "billing_invoice" USING btree ("organization_id","billing_period_start");--> statement-breakpoint
CREATE INDEX "billing_invoice_status_idx" ON "billing_invoice" USING btree ("status");--> statement-breakpoint
CREATE INDEX "billing_invoice_stripe_invoice_id_idx" ON "billing_invoice" USING btree ("stripe_invoice_id");