"use client";

import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/lib/components/button";
import { Label } from "@/lib/components/label";
import { RadioGroup, RadioGroupItem } from "@/lib/components/radio-group";
import { useApi } from "@/lib/fetch-client";

interface ProjectKindSettingsProps {
	projectId: string;
	currentKind: "static" | "dynamic";
}

export function ProjectKindSettings({
	projectId,
	currentKind,
}: ProjectKindSettingsProps) {
	const [kind, setKind] = useState<"static" | "dynamic">(currentKind);

	const api = useApi();
	const updateProjectKindMutation = api.useMutation(
		"patch",
		"/projects/{id}/kind",
	);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();

		try {
			await updateProjectKindMutation.mutateAsync({
				params: {
					path: {
						id: projectId,
					},
				},
				body: {
					kind: kind,
				},
			});

			toast.success("Project kind updated successfully");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update project kind",
			);
		}
	};

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			<div className="space-y-3">
				<Label>Project Kind</Label>
				<RadioGroup
					value={kind}
					onValueChange={(v) => setKind(v as typeof kind)}
				>
					<div className="flex items-start space-x-2">
						<RadioGroupItem value="static" id="static" />
						<div className="grid gap-1.5 leading-none">
							<Label htmlFor="static" className="font-medium cursor-pointer">
								Static
							</Label>
							<p className="text-muted-foreground text-sm">
								For static sites (HTML, CSS, JS). Files are served directly
								without server-side processing.
							</p>
						</div>
					</div>
					<div className="flex items-start space-x-2">
						<RadioGroupItem value="dynamic" id="dynamic" />
						<div className="grid gap-1.5 leading-none">
							<Label htmlFor="dynamic" className="font-medium cursor-pointer">
								Dynamic
							</Label>
							<p className="text-muted-foreground text-sm">
								For dynamic applications (Next.js, etc). Supports server-side
								rendering and API routes.
							</p>
						</div>
					</div>
				</RadioGroup>
			</div>

			<Button
				type="submit"
				disabled={updateProjectKindMutation.isPending || kind === currentKind}
			>
				{updateProjectKindMutation.isPending
					? "Updating..."
					: "Update Project Kind"}
			</Button>
		</form>
	);
}
