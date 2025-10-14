"use client";

import { useState } from "react";

import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { useApi } from "@/lib/fetch-client";

export function DefaultBranchSettings({
	repositoryId,
	currentDefaultBranch,
}: {
	repositoryId: string;
	currentDefaultBranch: string;
}) {
	const api = useApi();
	const [defaultBranch, setDefaultBranch] = useState(currentDefaultBranch);
	const [isSaving, setIsSaving] = useState(false);

	const updateMutation = api.useMutation(
		"patch",
		"/repositories/{repositoryId}/default-branch",
	);

	const handleSave = async () => {
		if (!defaultBranch.trim()) {
			return;
		}

		setIsSaving(true);

		try {
			await updateMutation.mutateAsync({
				params: {
					path: {
						repositoryId,
					},
				},
				body: {
					defaultBranch: defaultBranch.trim(),
				},
			});
		} catch (error) {
			console.error("Failed to update default branch:", error);
		} finally {
			setIsSaving(false);
		}
	};

	const hasChanges = defaultBranch !== currentDefaultBranch;

	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<label htmlFor="default-branch" className="text-sm font-medium">
					Default Branch
				</label>
				<p className="text-sm text-muted-foreground">
					The branch that will be used for deployments by default. This is
					typically &quot;main&quot; or &quot;master&quot;.
				</p>
				<div className="flex gap-2">
					<Input
						id="default-branch"
						type="text"
						value={defaultBranch}
						onChange={(e) => setDefaultBranch(e.target.value)}
						placeholder="main"
						className="max-w-md"
					/>
					<Button
						onClick={handleSave}
						disabled={!hasChanges || isSaving}
						variant="default"
					>
						{isSaving ? "Saving..." : "Save"}
					</Button>
				</div>
				{hasChanges && (
					<p className="text-sm text-muted-foreground">
						Unsaved changes. Click &quot;Save&quot; to update the default
						branch.
					</p>
				)}
			</div>
		</div>
	);
}
