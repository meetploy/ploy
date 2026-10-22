"use client";

import { GitBranch, Loader2 } from "lucide-react";

import { useApi } from "@/lib/fetch-client";

import { Badge, cn } from "@meetploy/storybook";

export interface PloyRepositoryOption {
	id: string;
	name: string;
	defaultBranch: string;
	connected: boolean;
}

interface PloyRepositoryPickerProps {
	organizationId: string;
	selectedId: string | null;
	onSelect: (repository: PloyRepositoryOption) => void;
	disabled?: boolean;
}

export function PloyRepositoryPicker({
	organizationId,
	selectedId,
	onSelect,
	disabled,
}: PloyRepositoryPickerProps) {
	const api = useApi();
	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/repositories",
		{
			params: {
				path: { orgId: organizationId },
				query: { provider: "ploy" },
			},
		},
	);

	if (isLoading) {
		return (
			<div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" />
				Loading repositories…
			</div>
		);
	}

	const repositories = data?.repositories ?? [];
	if (repositories.length === 0) {
		return (
			<p className="py-4 text-sm text-muted-foreground">
				This organization has no Ploy Git repositories yet.
			</p>
		);
	}

	return (
		<div className="space-y-2">
			{repositories.map((repository) => (
				<button
					key={repository.id}
					type="button"
					disabled={disabled}
					onClick={() => {
						onSelect(repository);
					}}
					className={cn(
						"flex w-full items-center justify-between rounded-md border p-3 text-left text-sm transition-colors hover:bg-accent",
						selectedId === repository.id && "border-primary bg-accent",
					)}
				>
					<span className="flex items-center gap-2">
						<GitBranch className="h-4 w-4 text-muted-foreground" />
						<span className="font-medium">{repository.name}</span>
						<span className="text-xs text-muted-foreground">
							{repository.defaultBranch}
						</span>
					</span>
					{repository.connected ? (
						<Badge variant="secondary">In use</Badge>
					) : null}
				</button>
			))}
		</div>
	);
}
