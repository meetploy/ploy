"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { toast } from "@/lib/components/use-toast";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

export default function PreferencesPage() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const [organizationName, setOrganizationName] = useState(
		selectedOrganization?.name || "",
	);

	const updateOrgMutation = api.useMutation("patch", "/organization/{id}");

	const handleSave = async () => {
		if (!selectedOrganization?.id) {
			return;
		}

		if (!organizationName.trim()) {
			toast.error("Organization name cannot be empty");
			return;
		}

		try {
			await updateOrgMutation.mutateAsync({
				params: {
					path: {
						id: selectedOrganization.id,
					},
				},
				body: {
					name: organizationName.trim(),
				},
			});

			toast.success("Organization preferences updated successfully");
		} catch (error) {
			toast.error("Failed to update organization preferences");
			console.error("Failed to update organization:", error);
		}
	};

	const hasChanges = organizationName !== selectedOrganization?.name;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Preferences</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage your organization settings
						</p>
					</div>
				</div>

				<div className="grid gap-6">
					<Card>
						<CardHeader>
							<CardTitle>Organization Name</CardTitle>
							<CardDescription className="mt-1">
								Update your organization name
							</CardDescription>
						</CardHeader>
						<CardContent>
							<div className="space-y-4">
								<div className="space-y-2">
									<Label htmlFor="org-name">Name</Label>
									<Input
										id="org-name"
										value={organizationName}
										onChange={(e) => setOrganizationName(e.target.value)}
										placeholder="Enter organization name"
										maxLength={255}
									/>
								</div>
								<Button
									onClick={handleSave}
									disabled={updateOrgMutation.isPending || !hasChanges}
								>
									{updateOrgMutation.isPending && (
										<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									)}
									Save Changes
								</Button>
							</div>
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
