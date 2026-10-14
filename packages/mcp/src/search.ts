import { OrganizationStatus, ProjectStatus } from "@meetploy/db";
import {
	getResourceDashboardPath,
	isDevAiSandboxProject,
} from "@meetploy/shared";

import type { db as dbType } from "@meetploy/db";
import type { SearchResourceKind } from "@meetploy/shared";

export interface SearchResourcesOptions {
	db: typeof dbType;
	/** Raw user query (name fragment or exact ID). */
	query: string;
	/** Organizations the caller may see. Results never leave this set. */
	organizationIds: string[];
	/** Organization the caller is currently viewing; its results rank first. */
	organizationId?: string | null;
	/** Max results per resource kind. */
	limitPerKind?: number;
}

export interface SearchResourceResult {
	kind: SearchResourceKind;
	id: string;
	name: string;
	description: string | null;
	organizationId: string;
	organizationName: string;
	projectId: string | null;
	projectName: string | null;
	/** Dashboard path that opens this resource. */
	path: string;
	matchedBy: "id" | "name";
}

const MAX_QUERY_LENGTH = 200;
const DEFAULT_LIMIT_PER_KIND = 5;
const GENERIC_WORDS = new Set([
	"the",
	"and",
	"for",
	"org",
	"organization",
	"project",
	"deployment",
	"database",
	"queue",
	"workflow",
	"cache",
	"state",
	"storage",
	"file",
	"domain",
]);

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function isCommitShaPrefix(value: string): boolean {
	return /^[0-9a-f]{7,40}$/i.test(value);
}

function bindingSummary(
	bindings: { project: { id: string; name: string } | null }[],
): { projectId: string | null; projectName: string | null; label: string } {
	const projects = bindings
		.map((binding) => binding.project)
		.filter((project): project is { id: string; name: string } => !!project);
	if (projects.length === 0) {
		return { projectId: null, projectName: null, label: "Not bound" };
	}
	const first = projects[0];
	const label =
		projects.length === 1
			? `Bound to ${first.name}`
			: `Bound to ${first.name} +${projects.length - 1}`;
	return { projectId: first.id, projectName: first.name, label };
}

export async function searchResources(
	options: SearchResourcesOptions,
): Promise<SearchResourceResult[]> {
	const {
		db: database,
		organizationIds,
		organizationId,
		limitPerKind = DEFAULT_LIMIT_PER_KIND,
	} = options;
	const query = options.query.trim().slice(0, MAX_QUERY_LENGTH);
	if (!query || organizationIds.length === 0) {
		return [];
	}

	// Match the whole phrase, and for multi-word queries also each distinctive
	// word, so "orders database" still finds a database named "orders-db".
	const words = query
		.split(/\s+/)
		.filter(
			(word) => word.length >= 3 && !GENERIC_WORDS.has(word.toLowerCase()),
		);
	const patterns = [
		`%${escapeLike(query)}%`,
		...(words.length > 1 || (words.length === 1 && words[0] !== query)
			? words.map((word) => `%${escapeLike(word)}%`)
			: []),
	];
	const nameMatches = <K extends string>(column: K) =>
		patterns.map((value) => ({ [column]: { ilike: value } })) as Record<
			K,
			{ ilike: string }
		>[];
	const inOrgs = { in: organizationIds };
	const orgColumns = { id: true, name: true } as const;
	const projectColumns = { id: true, name: true } as const;
	const boundProjects = {
		bindings: {
			columns: { id: true },
			with: { project: { columns: projectColumns } },
			limit: 5,
		},
	} as const;

	const [
		organizations,
		projects,
		databases,
		queues,
		workflows,
		caches,
		states,
		fileStorages,
		orgDomains,
		customDomains,
		deployments,
	] = await Promise.all([
		database.query.organization.findMany({
			where: {
				id: inOrgs,
				status: { ne: OrganizationStatus.DELETED },
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, plan: true },
			limit: limitPerKind,
		}),
		database.query.project.findMany({
			where: {
				organizationId: inOrgs,
				status: { ne: ProjectStatus.DELETED },
				OR: [
					{ id: query },
					...nameMatches("name"),
					...nameMatches("deploymentUrl"),
				],
			},
			columns: {
				id: true,
				name: true,
				organizationId: true,
				deploymentUrl: true,
				kind: true,
			},
			with: { organization: { columns: orgColumns } },
			orderBy: { updatedAt: "desc" },
			limit: limitPerKind + 1,
		}),
		database.query.database.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, organizationId: true, region: true },
			with: { organization: { columns: orgColumns }, ...boundProjects },
			limit: limitPerKind,
		}),
		database.query.queue.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, organizationId: true },
			with: { organization: { columns: orgColumns }, ...boundProjects },
			limit: limitPerKind,
		}),
		database.query.workflow.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, organizationId: true },
			with: { organization: { columns: orgColumns }, ...boundProjects },
			limit: limitPerKind,
		}),
		database.query.cache.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, organizationId: true },
			with: { organization: { columns: orgColumns }, ...boundProjects },
			limit: limitPerKind,
		}),
		database.query.state.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, organizationId: true },
			with: { organization: { columns: orgColumns }, ...boundProjects },
			limit: limitPerKind,
		}),
		database.query.fileStorage.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("name")],
			},
			columns: { id: true, name: true, organizationId: true },
			with: { organization: { columns: orgColumns }, ...boundProjects },
			limit: limitPerKind,
		}),
		database.query.organizationDomain.findMany({
			where: {
				organizationId: inOrgs,
				OR: [{ id: query }, ...nameMatches("domain")],
			},
			columns: {
				id: true,
				domain: true,
				organizationId: true,
				verificationStatus: true,
			},
			with: { organization: { columns: orgColumns } },
			limit: limitPerKind,
		}),
		database.query.customDomain.findMany({
			where: {
				OR: [{ id: query }, ...nameMatches("domain")],
				project: {
					organizationId: inOrgs,
					status: { ne: ProjectStatus.DELETED },
				},
			},
			columns: { id: true, domain: true, projectId: true, verified: true },
			with: {
				project: {
					columns: { id: true, name: true, organizationId: true },
					with: { organization: { columns: orgColumns } },
				},
			},
			limit: limitPerKind,
		}),
		database.query.deployment.findMany({
			where: {
				OR: [
					{ id: query },
					...(isCommitShaPrefix(query)
						? [{ commitSha: { like: `${query.toLowerCase()}%` } }]
						: []),
				],
				project: {
					organizationId: inOrgs,
					status: { ne: ProjectStatus.DELETED },
				},
			},
			columns: {
				id: true,
				projectId: true,
				commitSha: true,
				commitMessage: true,
				branch: true,
				status: true,
			},
			with: {
				project: {
					columns: { id: true, name: true, organizationId: true },
					with: { organization: { columns: orgColumns } },
				},
			},
			orderBy: { createdAt: "desc" },
			limit: limitPerKind,
		}),
	]);

	const results: SearchResourceResult[] = [];
	const matchedBy = (id: string): "id" | "name" =>
		id === query ? "id" : "name";

	for (const org of organizations) {
		results.push({
			kind: "organization",
			id: org.id,
			name: org.name,
			description: `Organization · ${org.plan} plan`,
			organizationId: org.id,
			organizationName: org.name,
			projectId: null,
			projectName: null,
			path: getResourceDashboardPath({
				kind: "organization",
				id: org.id,
				organizationId: org.id,
			}),
			matchedBy: matchedBy(org.id),
		});
	}

	for (const project of projects) {
		if (isDevAiSandboxProject(project) || !project.organization) {
			continue;
		}
		results.push({
			kind: "project",
			id: project.id,
			name: project.name,
			description: project.deploymentUrl,
			organizationId: project.organizationId,
			organizationName: project.organization.name,
			projectId: project.id,
			projectName: project.name,
			path: getResourceDashboardPath({
				kind: "project",
				id: project.id,
				organizationId: project.organizationId,
			}),
			matchedBy: matchedBy(project.id),
		});
	}

	const orgResources: {
		kind: SearchResourceKind;
		rows: {
			id: string;
			name: string;
			organizationId: string;
			region?: string;
			organization: { id: string; name: string } | null;
			bindings: { project: { id: string; name: string } | null }[];
		}[];
	}[] = [
		{ kind: "database", rows: databases },
		{ kind: "queue", rows: queues },
		{ kind: "workflow", rows: workflows },
		{ kind: "cache", rows: caches },
		{ kind: "state", rows: states },
		{ kind: "file_storage", rows: fileStorages },
	];

	for (const { kind, rows } of orgResources) {
		for (const row of rows) {
			if (!row.organization) {
				continue;
			}
			const bound = bindingSummary(row.bindings);
			results.push({
				kind,
				id: row.id,
				name: row.name,
				description: row.region
					? `${bound.label} · ${row.region}`
					: bound.label,
				organizationId: row.organizationId,
				organizationName: row.organization.name,
				projectId: bound.projectId,
				projectName: bound.projectName,
				path: getResourceDashboardPath({
					kind,
					id: row.id,
					organizationId: row.organizationId,
				}),
				matchedBy: matchedBy(row.id),
			});
		}
	}

	for (const domain of orgDomains) {
		if (!domain.organization) {
			continue;
		}
		results.push({
			kind: "domain",
			id: domain.id,
			name: domain.domain,
			description: `Organization domain · ${domain.verificationStatus}`,
			organizationId: domain.organizationId,
			organizationName: domain.organization.name,
			projectId: null,
			projectName: null,
			path: getResourceDashboardPath({
				kind: "domain",
				id: domain.id,
				organizationId: domain.organizationId,
			}),
			matchedBy: matchedBy(domain.id),
		});
	}

	for (const domain of customDomains) {
		if (!domain.project?.organization) {
			continue;
		}
		results.push({
			kind: "custom_domain",
			id: domain.id,
			name: domain.domain,
			description: `${domain.project.name} · ${domain.verified ? "verified" : "pending verification"}`,
			organizationId: domain.project.organizationId,
			organizationName: domain.project.organization.name,
			projectId: domain.projectId,
			projectName: domain.project.name,
			path: getResourceDashboardPath({
				kind: "custom_domain",
				id: domain.id,
				organizationId: domain.project.organizationId,
				projectId: domain.projectId,
			}),
			matchedBy: matchedBy(domain.id),
		});
	}

	for (const deployment of deployments) {
		if (!deployment.project?.organization) {
			continue;
		}
		const shortSha = deployment.commitSha.slice(0, 7);
		results.push({
			kind: "deployment",
			id: deployment.id,
			name: deployment.commitMessage?.split("\n")[0] || shortSha,
			description: `${deployment.project.name} · ${deployment.branch} · ${shortSha} · ${deployment.status}`,
			organizationId: deployment.project.organizationId,
			organizationName: deployment.project.organization.name,
			projectId: deployment.projectId,
			projectName: deployment.project.name,
			path: getResourceDashboardPath({
				kind: "deployment",
				id: deployment.id,
				organizationId: deployment.project.organizationId,
				projectId: deployment.projectId,
			}),
			matchedBy: matchedBy(deployment.id),
		});
	}

	const lowerQuery = query.toLowerCase();
	const rank = (result: SearchResourceResult): number => {
		let score = 0;
		if (result.matchedBy === "id") {
			score -= 1000;
		}
		if (organizationId && result.organizationId === organizationId) {
			score -= 100;
		}
		const lowerName = result.name.toLowerCase();
		if (lowerName === lowerQuery) {
			score -= 50;
		} else if (lowerName.startsWith(lowerQuery)) {
			score -= 25;
		} else if (lowerName.includes(lowerQuery)) {
			score -= 10;
		}
		return score;
	};

	return results.sort((a, b) => rank(a) - rank(b));
}
