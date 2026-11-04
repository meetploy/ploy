import type { Pool, PoolClient } from "pg";

export type ResourceOwnerDatabaseClient = Pick<PoolClient, "query">;

/** Concrete platform rows only. No Source claims, issuer descriptor or provider credentials. */
export interface ResourceOwnerDatabaseSnapshot {
	organizationId: string;
	projectId: string;
	organizationStatus: string;
	projectStatus: string;
	deploymentId: string;
	deploymentStatus: string;
	primaryHost: string;
	policy: {
		revision: number;
		provider: string;
		sourceKind: string;
		templateName: string | null;
		templateSnapshotId: string | null;
		disabled: boolean;
		provenance: Record<string, unknown> | null;
	};
	membership: {
		userId: string;
		membershipId: string;
		membershipUpdatedAt: string;
		role: string;
	} | null;
	resources: {
		databaseBindings: {
			bindingId: string;
			bindingName: string;
			databaseId: string;
			ownerOrganizationId: string;
		}[];
		cacheBindings: {
			bindingId: string;
			bindingName: string;
			cacheId: string;
			ownerOrganizationId: string;
		}[];
		cronBindings: { bindingId: string; bindingName: string }[];
	};
}
const snapshotSql = `SELECT jsonb_build_object(
 'organizationId',p.organization_id,'projectId',p.id,'organizationStatus',o.status,'projectStatus',p.status,
 'deploymentId',d.id,'deploymentStatus',d.status,'primaryHost',COALESCE((SELECT cd.domain FROM custom_domain cd WHERE cd.project_id=p.id AND cd.branch=r.default_branch AND cd.verified=true AND cd.redirect_to IS NULL ORDER BY cd.created_at ASC LIMIT 1),CASE WHEN $4::text IS NOT NULL THEN p.deployment_url||'.'||$4::text ELSE NULL END),
 'policy',jsonb_build_object('revision',sp.revision,'provider',sp.provider,'sourceKind',sp.source_kind,'templateName',sp.template_name,'templateSnapshotId',sp.template_snapshot_id,'disabled',sp.disabled_at IS NOT NULL,'provenance',sp.provenance),
 'membership',CASE WHEN m.id IS NULL THEN NULL ELSE jsonb_build_object('userId',m.user_id,'membershipId',m.id,'membershipUpdatedAt',to_char(m.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'role',m.role) END,
 'resources',jsonb_build_object(
 'databaseBindings',COALESCE((SELECT jsonb_agg(jsonb_build_object('bindingId',b.id,'bindingName',b.binding_name,'databaseId',b.database_id,'ownerOrganizationId',r.organization_id) ORDER BY b.id COLLATE "C") FROM project_database_binding b JOIN database r ON r.id=b.database_id WHERE b.project_id=p.id),'[]'::jsonb),
 'cacheBindings',COALESCE((SELECT jsonb_agg(jsonb_build_object('bindingId',b.id,'bindingName',b.binding_name,'cacheId',b.cache_id,'ownerOrganizationId',r.organization_id) ORDER BY b.id COLLATE "C") FROM project_cache_binding b JOIN cache r ON r.id=b.cache_id WHERE b.project_id=p.id),'[]'::jsonb),
 'cronBindings',COALESCE((SELECT jsonb_agg(jsonb_build_object('bindingId',b.id,'bindingName',b.binding_name) ORDER BY b.id COLLATE "C") FROM project_cron_binding b WHERE b.project_id=p.id),'[]'::jsonb)
 )) AS snapshot
 FROM project p JOIN organization o ON o.id=p.organization_id
 JOIN sandbox_project_policy sp ON sp.project_id=p.id AND sp.organization_id=p.organization_id
 LEFT JOIN repository r ON r.id=p.repository_id
 JOIN deployment d ON d.project_id=p.id AND d.id=CASE
 WHEN r.id IS NULL THEN p.latest_deployment_id
 WHEN EXISTS(SELECT 1 FROM deployment dl WHERE dl.id=p.latest_deployment_id AND dl.project_id=p.id AND dl.branch=r.default_branch) THEN p.latest_deployment_id
 ELSE (SELECT df.id FROM deployment df WHERE df.project_id=p.id AND df.branch=r.default_branch AND df.status='success' ORDER BY df.created_at DESC LIMIT 1) END
 LEFT JOIN user_organization m ON m.organization_id=p.organization_id AND m.id=COALESCE($3,sp.provenance #>> '{executionResourceOwnerGrant,approvedBy,membershipId}')
 WHERE p.organization_id=$1 AND p.id=$2`;
/** Mirrors the production resolver's default-branch selection, including deliberate rollback. */
export async function readResourceOwnerDatabaseSnapshot(
	client: Pick<Pool | PoolClient, "query">,
	scope: { organizationId: string; projectId: string },
	membershipId: string | null = null,
): Promise<ResourceOwnerDatabaseSnapshot | null> {
	const query = {
		text: snapshotSql,
		values: [
			scope.organizationId,
			scope.projectId,
			membershipId,
			process.env.CUSTOM_DOMAIN?.trim() || null,
		],
		query_timeout: 5000,
	};
	const result = await client.query<{
		snapshot: ResourceOwnerDatabaseSnapshot;
	}>(query);
	return result.rows.length === 1 ? result.rows[0].snapshot : null;
}
