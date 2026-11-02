import { ProductAnalyticsDashboard } from "@/components/analytics/product-analytics-dashboard";

export default async function ProductAnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;
	return (
		<ProductAnalyticsDashboard
			key={projectId}
			orgId={orgId}
			projectId={projectId}
		/>
	);
}
