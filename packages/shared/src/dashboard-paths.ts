export const SEARCH_RESOURCE_KINDS = [
	"organization",
	"project",
	"deployment",
	"database",
	"queue",
	"workflow",
	"cache",
	"state",
	"file_storage",
	"domain",
	"custom_domain",
] as const;

export type SearchResourceKind = (typeof SEARCH_RESOURCE_KINDS)[number];

export interface SearchResourceRef {
	kind: SearchResourceKind;
	id: string;
	organizationId: string;
	projectId?: string | null;
}

const ORG_RESOURCE_PAGES: Partial<
	Record<SearchResourceKind, { page: string; param: string }>
> = {
	database: { page: "databases", param: "db" },
	queue: { page: "queues", param: "queue" },
	workflow: { page: "workflows", param: "workflow" },
	cache: { page: "cache", param: "cache" },
	state: { page: "state", param: "state" },
	file_storage: { page: "file-storage", param: "fs" },
};

/**
 * Dashboard path for a searchable resource. Mirrors the query-param conventions
 * of the organization-level resource pages (`?db=`, `?queue=`, ...).
 */
export function getResourceDashboardPath(ref: SearchResourceRef): string {
	const orgBase = `/dashboard/${ref.organizationId}`;
	switch (ref.kind) {
		case "organization":
			return `${orgBase}/overview`;
		case "project":
			return `${orgBase}/${ref.id}`;
		case "deployment":
			return ref.projectId
				? `${orgBase}/${ref.projectId}/deployments/${ref.id}`
				: `${orgBase}/deployments`;
		case "domain":
			return `${orgBase}/domains/${ref.id}/dns`;
		case "custom_domain":
			return ref.projectId
				? `${orgBase}/${ref.projectId}/settings/domains`
				: `${orgBase}/domains`;
		default: {
			const page = ORG_RESOURCE_PAGES[ref.kind];
			if (!page) {
				return orgBase;
			}
			return `${orgBase}/${page.page}?${page.param}=${encodeURIComponent(ref.id)}`;
		}
	}
}
