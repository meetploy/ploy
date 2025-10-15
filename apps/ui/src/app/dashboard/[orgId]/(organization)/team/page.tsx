"use client";

import { Users } from "lucide-react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { useDashboardContext } from "@/lib/dashboard-context";

export default function OrganizationTeam() {
	const { selectedOrganization } = useDashboardContext();

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Team</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage team members for{" "}
							{selectedOrganization?.name || "your organization"}
						</p>
					</div>
				</div>

				<Card className="border-dashed">
					<CardHeader className="text-center py-12">
						<div className="flex h-16 w-16 items-center justify-center rounded-full bg-muted mx-auto mb-4">
							<Users className="h-8 w-8 text-muted-foreground" />
						</div>
						<CardTitle className="text-2xl">Coming Soon</CardTitle>
						<CardDescription className="text-base mt-2">
							Team management features are currently under development.
						</CardDescription>
					</CardHeader>
					<CardContent className="text-center pb-8">
						<p className="text-sm text-muted-foreground">
							Soon you&apos;ll be able to invite team members, manage roles, and
							collaborate on projects.
						</p>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
