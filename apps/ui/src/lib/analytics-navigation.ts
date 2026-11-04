export const PROJECT_ANALYTICS_VIEWS = ["traffic", "web", "product"] as const;

export type ProjectAnalyticsView = (typeof PROJECT_ANALYTICS_VIEWS)[number];

type SearchParamsRecord = Record<string, string | string[] | undefined>;

export function parseProjectAnalyticsView(
	value: string | null | undefined,
): ProjectAnalyticsView {
	return PROJECT_ANALYTICS_VIEWS.find((view) => view === value) ?? "traffic";
}

export function projectAnalyticsHref(
	orgId: string,
	projectId: string,
	view: ProjectAnalyticsView = "traffic",
	productView?: string,
): string {
	const base = `/dashboard/${orgId}/${projectId}/analytics`;
	if (view === "traffic") {
		return base;
	}
	const search = new URLSearchParams({ view });
	if (view === "product" && productView) {
		search.set("productView", productView);
	}
	return `${base}?${search}`;
}

export function legacyProductAnalyticsHref(
	orgId: string,
	projectId: string,
	params: SearchParamsRecord,
): string {
	const first = (raw: string | string[] | undefined) =>
		Array.isArray(raw) ? raw[0] : raw;
	const search = new URLSearchParams({ view: "product" });
	const productView = first(params.view) ?? first(params.productView);
	if (productView) {
		search.set("productView", productView);
	}
	for (const [key, raw] of Object.entries(params)) {
		const value = first(raw);
		if (value !== undefined && key !== "view" && key !== "productView") {
			search.set(key, value);
		}
	}
	return `/dashboard/${orgId}/${projectId}/analytics?${search}`;
}

export function organizationAnalyticsHref(
	orgId: string,
	product = false,
): string {
	return `/dashboard/${orgId}/analytics${product ? "?view=product" : ""}`;
}
