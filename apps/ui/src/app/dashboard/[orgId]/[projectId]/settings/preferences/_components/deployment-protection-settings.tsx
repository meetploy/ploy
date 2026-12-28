"use client";

import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import { Button, Label, RadioGroup, RadioGroupItem } from "@meetploy/storybook";

type DeploymentProtection = "none" | "previews" | "all";

const OPTIONS: {
	value: DeploymentProtection;
	label: string;
	description: string;
}[] = [
	{
		value: "none",
		label: "Public",
		description: "Every deployment URL is open to anyone who has the link.",
	},
	{
		value: "previews",
		label: "Private previews",
		description:
			"Branch and commit URLs require signing in with Ploy. The production URL and domains stay public.",
	},
	{
		value: "all",
		label: "Private",
		description:
			"Every URL, including production and custom domains, requires signing in with Ploy. Service bindings from your other projects keep working.",
	},
];

interface DeploymentProtectionSettingsProps {
	projectId: string;
	currentProtection: DeploymentProtection;
}

export function DeploymentProtectionSettings({
	projectId,
	currentProtection,
}: DeploymentProtectionSettingsProps) {
	const [protection, setProtection] =
		useState<DeploymentProtection>(currentProtection);
	const [saved, setSaved] = useState<DeploymentProtection>(currentProtection);

	const api = useApi();
	const mutation = api.useMutation(
		"patch",
		"/projects/{id}/deployment-protection",
	);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();

		try {
			await mutation.mutateAsync({
				params: { path: { id: projectId } },
				body: { deploymentProtection: protection },
			});
			setSaved(protection);
			toast.success("Deployment protection updated");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update deployment protection",
			);
		}
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<RadioGroup
				value={protection}
				onValueChange={(value) => {
					setProtection(value as DeploymentProtection);
				}}
			>
				{OPTIONS.map((option) => (
					<div key={option.value} className="flex items-start space-x-2">
						<RadioGroupItem
							value={option.value}
							id={`deployment-protection-${option.value}`}
						/>
						<div className="grid gap-1.5 leading-none">
							<Label
								htmlFor={`deployment-protection-${option.value}`}
								className="cursor-pointer font-medium"
							>
								{option.label}
							</Label>
							<p className="text-muted-foreground text-sm">
								{option.description}
							</p>
						</div>
					</div>
				))}
			</RadioGroup>
			<p className="text-muted-foreground text-sm">
				Any member of this organization can sign in to a private deployment.
			</p>
			<Button
				type="submit"
				disabled={mutation.isPending || protection === saved}
			>
				{mutation.isPending ? "Saving..." : "Save"}
			</Button>
		</form>
	);
}
