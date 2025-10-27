import { Suspense } from "react";

import { CustomDomainsSettingsRsc } from "@/app/dashboard/[orgId]/[projectId]/settings/preferences/_components/custom-domains-rsc";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export default async function CustomDomainsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Custom Domains</h2>
				</div>
				<div className="space-y-6">
					<Card>
						<CardHeader>
							<CardTitle>Custom Domains</CardTitle>
							<CardDescription>
								Add custom domains to serve your project from your own domain
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Suspense fallback={<div>Loading...</div>}>
								<CustomDomainsSettingsRsc projectId={projectId} orgId={orgId} />
							</Suspense>
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
