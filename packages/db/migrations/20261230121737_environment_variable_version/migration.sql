-- A project can hold the same name twice, from before the index below. Check
-- before this is deployed, since the API migrates when it starts. The query
-- reads no values and must return no rows:
--   SELECT "project_id", min("key") AS "key", array_agg("id" ORDER BY "id") AS "ids" FROM "environment_variable" GROUP BY "project_id", md5("key") HAVING count(*) > 1;
-- The owner of the project has to decide which row to keep. The migration stops
-- with an error, and changes nothing, while there are any.
--
-- This one does not stop the migration. Workers get Ploy's own value instead of
-- the variables it lists, so tell the owners before this is deployed:
--   SELECT "project_id", "id" FROM "environment_variable" WHERE "key" = 'PLOY_CONFIG_VERSIONS';
--
-- The lock keeps a running API from adding a duplicate after the check.
LOCK TABLE "environment_variable" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$ BEGIN
	IF EXISTS (SELECT FROM "environment_variable" GROUP BY "project_id", md5("key") HAVING count(*) > 1) THEN
		RAISE EXCEPTION 'Some projects store an environment variable name more than once. Nothing was changed. Find them with the query in this migration, let their owners remove the extra rows, then migrate again.';
	END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "environment_variable" ADD COLUMN "version" text;--> statement-breakpoint
CREATE UNIQUE INDEX "environment_variable_project_id_key_idx" ON "environment_variable" ("project_id",md5("key"));--> statement-breakpoint
-- In the database, so that an older API, a rolled back one and plain SQL cannot
-- leave a version on a value it was not issued for.
CREATE FUNCTION "environment_variable_set_version"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
	NEW."version" := gen_random_uuid()::text;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "environment_variable_set_version" BEFORE INSERT OR UPDATE ON "environment_variable" FOR EACH ROW EXECUTE FUNCTION "environment_variable_set_version"();