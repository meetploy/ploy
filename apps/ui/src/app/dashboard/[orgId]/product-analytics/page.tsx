import { redirect } from "next/navigation";

import { organizationAnalyticsHref } from "@/lib/analytics-navigation";

export default async function OrganizationProductAnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string }>;
}) {
	const { orgId } = await params;
	redirect(organizationAnalyticsHref(orgId, true));
}
