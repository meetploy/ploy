"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	DEFAULT_DEPLOY_SKIP_MARKERS,
	validateDeploySkipMarkers,
	validateIgnoredBranchesPattern,
} from "@meetploy/shared";
import { Button, Input, Label, Textarea } from "@meetploy/storybook";

function parseMarkers(value: string): string[] {
	return Array.from(
		new Set(
			value
				.split("\n")
				.map((marker) => marker.trim())
				.filter(Boolean),
		),
	);
}

export function DeployRulesSettings({
	projectId,
	currentIgnoredBranches,
	currentSkipMarkers,
}: {
	projectId: string;
	currentIgnoredBranches: string;
	currentSkipMarkers: string[];
}) {
	const api = useApi();
	const router = useRouter();
	const [ignoredBranches, setIgnoredBranches] = useState(
		currentIgnoredBranches,
	);
	const [skipMarkers, setSkipMarkers] = useState(currentSkipMarkers.join("\n"));
	const updateMutation = api.useMutation(
		"patch",
		"/projects/{id}/deploy-rules",
	);

	const pattern = ignoredBranches.trim();
	const markers = parseMarkers(skipMarkers);
	const validationError =
		(pattern ? validateIgnoredBranchesPattern(pattern) : null) ??
		validateDeploySkipMarkers(markers);
	const hasChanges =
		pattern !== currentIgnoredBranches ||
		markers.join("\n") !== currentSkipMarkers.join("\n");

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (validationError) {
			toast.error(validationError);
			return;
		}
		try {
			await updateMutation.mutateAsync({
				params: { path: { id: projectId } },
				body: {
					ignoredBranches: pattern || null,
					skipMarkers: markers,
				},
			});
			toast.success("Deploy rules updated");
			router.refresh();
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update deploy rules",
			);
		}
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-6">
			<div className="space-y-2">
				<Label htmlFor="ignored-branches">Ignored branches</Label>
				<p className="text-muted-foreground text-sm">
					Pushes to branches matching this regular expression are not deployed.
				</p>
				<Input
					id="ignored-branches"
					value={ignoredBranches}
					onChange={(e) => {
						setIgnoredBranches(e.target.value);
					}}
					placeholder="^(assets|dependabot)/"
					className="max-w-md font-mono"
					disabled={updateMutation.isPending}
				/>
				{pattern && validationError ? (
					<p className="text-destructive text-sm">{validationError}</p>
				) : null}
			</div>

			<div className="space-y-2">
				<Label htmlFor="skip-markers">Skip markers</Label>
				<p className="text-muted-foreground text-sm">
					A push is not deployed when its commit message contains one of these
					markers, one per line. These always apply:{" "}
					{DEFAULT_DEPLOY_SKIP_MARKERS.map((marker, index) => (
						<span key={marker}>
							{index > 0 ? ", " : null}
							<code className="rounded bg-muted px-1 py-0.5">{marker}</code>
						</span>
					))}
					.
				</p>
				<Textarea
					id="skip-markers"
					value={skipMarkers}
					onChange={(e) => {
						setSkipMarkers(e.target.value);
					}}
					placeholder="[no deploy]"
					rows={3}
					className="max-w-md font-mono"
					disabled={updateMutation.isPending}
				/>
			</div>

			<p className="text-muted-foreground text-sm">
				Rules can also be set in ploy.yaml under{" "}
				<code className="rounded bg-muted px-1 py-0.5">deploy</code>; both
				apply. Redeploying from the dashboard ignores these rules.
			</p>

			<Button type="submit" disabled={!hasChanges || updateMutation.isPending}>
				{updateMutation.isPending ? "Saving..." : "Save"}
			</Button>
		</form>
	);
}
