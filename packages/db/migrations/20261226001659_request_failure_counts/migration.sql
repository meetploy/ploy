ALTER TABLE "request_counter_batch" ADD COLUMN "platform_dependency_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_batch" ADD COLUMN "platform_runtime_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_batch" ADD COLUMN "application_input_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_batch" ADD COLUMN "application_exception_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_batch" ADD COLUMN "application_response_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_batch" ADD COLUMN "unknown_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD COLUMN "platform_dependency_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD COLUMN "platform_runtime_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD COLUMN "application_input_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD COLUMN "application_exception_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD COLUMN "application_response_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "request_counter_hourly" ADD COLUMN "unknown_failures" bigint DEFAULT 0 NOT NULL;