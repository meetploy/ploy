CREATE TABLE "request_log_correlation" (
	"request_id" text PRIMARY KEY,
	"request_log_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
