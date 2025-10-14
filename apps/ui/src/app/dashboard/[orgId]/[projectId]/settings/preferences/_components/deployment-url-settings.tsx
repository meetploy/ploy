"use client";

import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";

interface DeploymentUrlSettingsProps {
	projectId: string;
	currentDeploymentUrl: string | null;
	domain: string;
}

export function DeploymentUrlSettings({
	projectId,
	currentDeploymentUrl,
	domain,
}: DeploymentUrlSettingsProps) {
	const [deploymentUrl, setDeploymentUrl] = useState(
		currentDeploymentUrl || "",
	);
	const [isLoading, setIsLoading] = useState(false);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();

		if (!deploymentUrl.trim()) {
			toast.error("Deployment URL cannot be empty");
			return;
		}

		// Validate the deployment URL format
		if (!/^[a-z0-9-]+$/.test(deploymentUrl)) {
			toast.error(
				"Deployment URL must contain only lowercase letters, numbers, and hyphens",
			);
			return;
		}

		if (deploymentUrl.length < 3 || deploymentUrl.length > 63) {
			toast.error("Deployment URL must be between 3 and 63 characters");
			return;
		}

		setIsLoading(true);

		try {
			const response = await fetch(`/api/v1/projects/${projectId}`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					deploymentUrl: deploymentUrl,
				}),
			});

			if (!response.ok) {
				const error = await response.json();
				throw new Error(error.message || "Failed to update deployment URL");
			}

			toast.success("Deployment URL updated successfully");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update deployment URL",
			);
		} finally {
			setIsLoading(false);
		}
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<div className="space-y-2">
				<Label htmlFor="deploymentUrl">Deployment URL</Label>
				<div className="flex flex-col gap-2">
					<div className="flex items-center gap-2">
						<Input
							id="deploymentUrl"
							value={deploymentUrl}
							onChange={(e) => setDeploymentUrl(e.target.value.toLowerCase())}
							placeholder="my-project-123"
							className="flex-1 font-mono"
							disabled={isLoading}
						/>
						<span className="text-muted-foreground text-sm">.{domain}</span>
					</div>
					<p className="text-muted-foreground text-xs">
						This is the base URL for all deployments. Each deployment will use
						this base URL with its commit SHA appended (e.g.,{" "}
						<code className="rounded bg-muted px-1 py-0.5">
							{deploymentUrl || "my-project-123"}-abc1234
						</code>
						)
					</p>
				</div>
			</div>

			<Button type="submit" disabled={isLoading}>
				{isLoading ? "Updating..." : "Update Deployment URL"}
			</Button>
		</form>
	);
}
