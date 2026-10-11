import { GitBranch, Github } from "lucide-react";

import { getProviderLabel, isPloyRepository } from "@meetploy/shared";
import { Badge } from "@meetploy/storybook";

import type { ProviderRepositoryLike } from "@meetploy/shared";

export function RepositoryProviderBadge({
	repository,
}: {
	repository: ProviderRepositoryLike | null | undefined;
}) {
	const Icon = isPloyRepository(repository) ? GitBranch : Github;
	return (
		<Badge variant="outline" className="gap-1">
			<Icon className="h-3 w-3" />
			{getProviderLabel(repository)}
		</Badge>
	);
}
