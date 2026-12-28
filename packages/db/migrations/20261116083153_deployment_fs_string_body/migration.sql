-- Existing deployments keep File Storage's string get() body until they are
-- redeployed; new deployments default to the stream body. Both statements
-- only touch the catalog (a constant default does not rewrite the table).
ALTER TABLE "deployment" ADD COLUMN "fs_string_body" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "deployment" ALTER COLUMN "fs_string_body" SET DEFAULT false;