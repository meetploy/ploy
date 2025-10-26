import { Crown } from "lucide-react";
import Link from "next/link";

import { Alert, AlertDescription, AlertTitle } from "@/lib/components/alert";
import { Button } from "@/lib/components/button";

interface ProPlanRequiredCardProps {
	orgId: string;
	feature?: string;
	description?: string;
}

export function ProPlanRequiredCard({
	orgId,
	feature = "This feature",
	description,
}: ProPlanRequiredCardProps) {
	const defaultDescription = `${feature} is available on the Pro plan. Upgrade your organization to unlock this feature.`;

	return (
		<Alert>
			<Crown className="h-4 w-4" />
			<AlertTitle>Pro Plan Required</AlertTitle>
			<AlertDescription className="space-y-3">
				<p>{description || defaultDescription}</p>
				<Button asChild size="sm" variant="default">
					<Link href={`/dashboard/${orgId}/settings/billing`}>
						Upgrade to Pro
					</Link>
				</Button>
			</AlertDescription>
		</Alert>
	);
}
