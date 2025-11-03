"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { useApi } from "@/lib/fetch-client";

interface ProjectNameSettingsProps {
	projectId: string;
	currentName: string;
}

export function ProjectNameSettings({
	projectId,
	currentName,
}: ProjectNameSettingsProps) {
	const [name, setName] = useState(currentName);
	const router = useRouter();

	const api = useApi();
	const updateProjectMutation = api.useMutation("patch", "/projects/{id}");

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();

		if (!name.trim()) {
			toast.error("Project name cannot be empty");
			return;
		}

		if (name.length < 1 || name.length > 255) {
			toast.error("Project name must be between 1 and 255 characters");
			return;
		}

		try {
			await updateProjectMutation.mutateAsync({
				params: {
					path: {
						id: projectId,
					},
				},
				body: {
					name: name.trim(),
				},
			});

			toast.success("Project name updated successfully");
			router.refresh();
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update project name",
			);
		}
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<div className="space-y-2">
				<Label htmlFor="projectName">Project Name</Label>
				<div className="flex flex-col gap-2">
					<Input
						id="projectName"
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder="My Project"
						className="flex-1"
						disabled={updateProjectMutation.isPending}
					/>
					<p className="text-muted-foreground text-xs">
						The display name for your project. This will be shown throughout the
						dashboard.
					</p>
				</div>
			</div>

			<Button type="submit" disabled={updateProjectMutation.isPending}>
				{updateProjectMutation.isPending
					? "Updating..."
					: "Update Project Name"}
			</Button>
		</form>
	);
}
