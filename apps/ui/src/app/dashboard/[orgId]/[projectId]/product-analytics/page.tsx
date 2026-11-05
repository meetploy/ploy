import { redirect } from "next/navigation";

import { legacyProductAnalyticsHref } from "@/lib/analytics-navigation";

export default async function ProductAnalyticsPage({
	params,
	searchParams,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { orgId, projectId } = await params;
	redirect(legacyProductAnalyticsHref(orgId, projectId, await searchParams));
}
