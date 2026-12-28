"use client";

import Link from "next/link";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { Button } from "@meetploy/storybook";

/**
 * Organizations without a subscription (for example a second organization
 * created by a member of a paid team) cannot create anything until one starts.
 */
export function InactiveOrganizationBanner() {
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const orgId = selectedOrganization?.id ?? "";
	const { data } = api.useQuery(
		"get",
		"/billing/{orgId}",
		{ params: { path: { orgId } } },
		{ enabled: !!orgId },
	);

	if (!orgId || !data || data.billing.active) {
		return null;
	}

	return (
		<div className="bg-yellow-50 border border-yellow-200 px-4 py-3 dark:bg-yellow-900/20 dark:border-yellow-800">
			<div className="flex items-center justify-between gap-4">
				<p className="text-sm text-yellow-800 dark:text-yellow-200">
					<strong>This organization has no subscription.</strong> Start one to
					create projects and resources.
				</p>
				<Button
					variant="outline"
					size="sm"
					render={<Link href={`/dashboard/${orgId}/settings/billing`} />}
					className="shrink-0 border-yellow-300 text-yellow-800 hover:bg-yellow-100 dark:border-yellow-700 dark:text-yellow-200 dark:hover:bg-yellow-800/30"
				>
					Go to billing
				</Button>
			</div>
		</div>
	);
}
