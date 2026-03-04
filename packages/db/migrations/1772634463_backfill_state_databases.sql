INSERT INTO "database" (id, created_at, updated_at, name, organization_id, region)
SELECT id, created_at, updated_at, name, organization_id, 'us-central1'
FROM state
ON CONFLICT (id) DO NOTHING;
