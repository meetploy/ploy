"use client";

import { useState } from "react";

import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { useApi } from "@/lib/fetch-client";

export function BuildCommandSettings({
	projectId,
	currentBuildCommand,
}: {
	projectId: string;
	currentBuildCommand: string;
}) {
	const api = useApi();
	const [buildCommand, setBuildCommand] = useState(currentBuildCommand);
	const [isSaving, setIsSaving] = useState(false);

	const updateMutation = api.useMutation(
		"patch",
		"/projects/{id}/build-command",
	);

	const handleSave = async () => {
		setIsSaving(true);

		try {
			await updateMutation.mutateAsync({
				params: {
					path: {
						id: projectId,
					},
				},
				body: {
					buildCommand: buildCommand.trim() || undefined,
				},
			});
		} catch (error) {
			console.error("Failed to update build command:", error);
		} finally {
			setIsSaving(false);
		}
	};

	const hasChanges = buildCommand !== currentBuildCommand;

	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<label htmlFor="build-command" className="text-sm font-medium">
					Build Command
				</label>
				<p className="text-sm text-muted-foreground">
					Custom build command. Leave empty to use the default &quot;next
					build&quot; command.
				</p>
				<Input
					id="build-command"
					type="text"
					value={buildCommand}
					onChange={(e) => setBuildCommand(e.target.value)}
					placeholder="e.g., pnpm turbo build"
					className="max-w-md"
				/>
			</div>

			<div className="flex gap-2">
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
					Unsaved changes. Click &quot;Save&quot; to update the build command.
				</p>
			)}
		</div>
	);
}
