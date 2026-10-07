-- No-op: drizzle-kit v1 normalizes column references in index WHERE clauses and
-- CHECK constraints (unqualified instead of table-qualified). The resulting
-- expressions are identical in Postgres, so this migration only records the
-- normalized form in the snapshot instead of rebuilding indexes.
SELECT 1;
