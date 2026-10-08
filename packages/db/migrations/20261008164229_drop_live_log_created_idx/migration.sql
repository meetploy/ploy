-- On a populated live_log table, run this BEFORE deploying, outside a transaction:
-- CREATE INDEX CONCURRENTLY "live_log_retention_prebuilt_idx"
--   ON "live_log" ("deployment_id", "created_at");
-- The migration validates and renames that index; it never builds over existing logs.
-- If the concurrent build fails, drop the invalid prebuilt index concurrently and
-- repeat the command before deploying. Do not use IF NOT EXISTS to hide an invalid build.
-- Fresh installations may build directly only while the table has no heap pages.
DO $$
DECLARE
	prepared_index regclass := to_regclass('live_log_retention_prebuilt_idx');
	previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
	PERFORM set_config('lock_timeout', '2s', true);

	IF prepared_index IS NOT NULL THEN
		IF NOT EXISTS (
			SELECT 1
			FROM pg_index AS i
			JOIN pg_class AS c ON c.oid = i.indexrelid
			JOIN pg_am AS am ON am.oid = c.relam
			WHERE i.indexrelid = prepared_index
				AND i.indrelid = 'live_log'::regclass
				AND i.indisvalid AND i.indisready AND i.indislive
				AND NOT i.indisunique
				AND i.indnkeyatts = 2 AND i.indnatts = 2
				AND i.indexprs IS NULL AND i.indpred IS NULL
				AND am.amname = 'btree'
				AND pg_get_indexdef(i.indexrelid, 1, true) = 'deployment_id'
				AND pg_get_indexdef(i.indexrelid, 2, true) = 'created_at'
		) THEN
			RAISE EXCEPTION 'live_log_retention_prebuilt_idx must be a valid btree index on live_log (deployment_id, created_at); repair the concurrent build before deploying';
		END IF;
		ALTER INDEX "live_log_retention_prebuilt_idx" RENAME TO "live_log_deployment_id_created_at_idx";
	ELSIF pg_relation_size('live_log'::regclass) > 0 THEN
		RAISE EXCEPTION 'live_log is not physically empty: run the CREATE INDEX CONCURRENTLY command at the top of this migration before deploying';
	ELSE
		LOCK TABLE "live_log" IN SHARE MODE NOWAIT;
		IF pg_relation_size('live_log'::regclass) > 0 THEN
			RAISE EXCEPTION 'live_log received data: run the CREATE INDEX CONCURRENTLY command before deploying';
		END IF;
		CREATE INDEX "live_log_deployment_id_created_at_idx" ON "live_log" ("deployment_id", "created_at");
	END IF;

	-- Metadata-only work: fail promptly if a busy table prevents taking the lock.
	DROP INDEX "live_log_created_at_idx";
	PERFORM set_config('lock_timeout', previous_lock_timeout, true);
END $$;
