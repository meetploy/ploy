CREATE TABLE "request_counter_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"deployment_id" text COLLATE "C" NOT NULL,
	"organization_id" text COLLATE "C" NOT NULL,
	"period_start" timestamp NOT NULL,
	"kind" text NOT NULL,
	"requests" bigint NOT NULL,
	"cpu_time_ns" bigint NOT NULL,
	"request_bytes" bigint NOT NULL,
	"response_bytes" bigint NOT NULL,
	"informational_responses" bigint NOT NULL,
	"success_responses" bigint NOT NULL,
	"redirect_responses" bigint NOT NULL,
	"client_error_responses" bigint NOT NULL,
	"server_error_responses" bigint NOT NULL,
	"other_responses" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_counter_drain" (
	"id" text PRIMARY KEY
);
--> statement-breakpoint
CREATE TABLE "request_counter_hourly" (
	"deployment_id" text COLLATE "C",
	"period_start" timestamp,
	"kind" text,
	"requests" bigint NOT NULL,
	"cpu_time_ns" bigint NOT NULL,
	"request_bytes" bigint NOT NULL,
	"response_bytes" bigint NOT NULL,
	"informational_responses" bigint NOT NULL,
	"success_responses" bigint NOT NULL,
	"redirect_responses" bigint NOT NULL,
	"client_error_responses" bigint NOT NULL,
	"server_error_responses" bigint NOT NULL,
	"other_responses" bigint NOT NULL,
	CONSTRAINT "request_counter_hourly_pkey" PRIMARY KEY("deployment_id","period_start","kind")
);
--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD CONSTRAINT "request_counter_hourly_deployment_id_deployment_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployment"("id") ON DELETE CASCADE;