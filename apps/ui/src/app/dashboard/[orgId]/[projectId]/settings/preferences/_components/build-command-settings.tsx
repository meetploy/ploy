"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button } from "@/lib/components/button";
import { Checkbox } from "@/lib/components/checkbox";
import { Input } from "@/lib/components/input";
import { useApi } from "@/lib/fetch-client";

export function BuildCommandSettings({
	projectId,
	currentBuildCommand,
	currentBuildCommandInInstallBase,
}: {
	projectId: string;
	currentBuildCommand: string;
	currentBuildCommandInInstallBase: boolean;
}) {
	const api = useApi();
	const router = useRouter();
	const [buildCommand, setBuildCommand] = useState(currentBuildCommand);
	const [buildCommandInInstallBase, setBuildCommandInInstallBase] = useState(
		currentBuildCommandInInstallBase,
	);
	const [isSaving, setIsSaving] = useState(false);

	// Sync local state with props when they change (after successful save)
	useEffect(() => {
		setBuildCommand(currentBuildCommand);
	}, [currentBuildCommand]);

	useEffect(() => {
		setBuildCommandInInstallBase(currentBuildCommandInInstallBase);
	}, [currentBuildCommandInInstallBase]);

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
					buildCommandInInstallBase,
				},
			});
			// Refresh the page to get updated data from the server
			router.refresh();
		} catch (error) {
			console.error("Failed to update build command:", error);
		} finally {
			setIsSaving(false);
		}
	};

	const hasChanges =
		buildCommand !== currentBuildCommand ||
		buildCommandInInstallBase !== currentBuildCommandInInstallBase;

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

			<div className="flex items-center space-x-2">
				<Checkbox
					id="build-command-in-install-base"
					checked={buildCommandInInstallBase}
					onCheckedChange={(checked) =>
						setBuildCommandInInstallBase(checked as boolean)
					}
				/>
				<label
					htmlFor="build-command-in-install-base"
					className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
				>
					Run build command in Install Base Directory
				</label>
			</div>
			<p className="text-sm text-muted-foreground">
				When enabled, the build command will run in the Install Base Directory
				instead of the Base Directory. This is useful for monorepos where you
				want to run a build command from the root (e.g., &quot;pnpm turbo
				build&quot;).
			</p>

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
