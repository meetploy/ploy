import { OrganizationProductAnalytics } from "@/components/analytics/organization-product-analytics";

export default async function OrganizationProductAnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string }>;
}) {
	const { orgId } = await params;
	return <OrganizationProductAnalytics key={orgId} orgId={orgId} />;
}
