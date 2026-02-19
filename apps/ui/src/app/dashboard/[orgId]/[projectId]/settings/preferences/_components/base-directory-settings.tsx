"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { useApi } from "@/lib/fetch-client";

import { Button, Input } from "@meetploy/storybook";

export function BaseDirectorySettings({
	projectId,
	currentBaseDirectory,
	currentInstallBase,
	currentOutputDirectory,
}: {
	projectId: string;
	currentBaseDirectory: string;
	currentInstallBase: string;
	currentOutputDirectory: string;
}) {
	const api = useApi();
	const router = useRouter();
	const [baseDirectory, setBaseDirectory] = useState(currentBaseDirectory);
	const [installBase, setInstallBase] = useState(currentInstallBase);
	const [outputDirectory, setOutputDirectory] = useState(
		currentOutputDirectory,
	);
	const [isSaving, setIsSaving] = useState(false);

	// Sync local state with props when they change (after successful save)
	useEffect(() => {
		setBaseDirectory(currentBaseDirectory);
	}, [currentBaseDirectory]);

	useEffect(() => {
		setInstallBase(currentInstallBase);
	}, [currentInstallBase]);

	useEffect(() => {
		setOutputDirectory(currentOutputDirectory);
	}, [currentOutputDirectory]);

	const updateMutation = api.useMutation(
		"patch",
		"/projects/{id}/base-directories",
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
					baseDirectory: baseDirectory.trim() || undefined,
					installBase: installBase.trim() || undefined,
					outputDirectory: outputDirectory.trim() || undefined,
				},
			});
			// Refresh the page to get updated data from the server
			router.refresh();
		} catch (error) {
			console.error("Failed to update base directories:", error);
		} finally {
			setIsSaving(false);
		}
	};

	const hasChanges =
		baseDirectory !== currentBaseDirectory ||
		installBase !== currentInstallBase ||
		outputDirectory !== currentOutputDirectory;

	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<label htmlFor="base-directory" className="text-sm font-medium">
					Base Directory
				</label>
				<p className="text-sm text-muted-foreground">
					The directory where the build command will be executed. Leave empty to
					use the repository root.
				</p>
				<Input
					id="base-directory"
					type="text"
					value={baseDirectory}
					onChange={(e) => {
						setBaseDirectory(e.target.value);
					}}
					placeholder="e.g., apps/web"
					className="max-w-md"
				/>
			</div>

			<div className="space-y-2">
				<label htmlFor="install-base" className="text-sm font-medium">
					Install Base Directory
				</label>
				<p className="text-sm text-muted-foreground">
					The directory where dependencies will be installed. Leave empty to use
					the same as base directory (or repository root for monorepos). Use "."
					to configure the root path (if you have a single lock file in the repo
					root).
				</p>
				<Input
					id="install-base"
					type="text"
					value={installBase}
					onChange={(e) => {
						setInstallBase(e.target.value);
					}}
					placeholder="e.g., apps/web"
					className="max-w-md"
				/>
			</div>

			<div className="space-y-2">
				<label htmlFor="output-directory" className="text-sm font-medium">
					Output Directory
				</label>
				<p className="text-sm text-muted-foreground">
					The directory where build output will be generated. Leave empty to use
					the default "out" directory.
				</p>
				<Input
					id="output-directory"
					type="text"
					value={outputDirectory}
					onChange={(e) => {
						setOutputDirectory(e.target.value);
					}}
					placeholder="out"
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
					Unsaved changes. Click &quot;Save&quot; to update the base
					directories.
				</p>
			)}
		</div>
	);
}
