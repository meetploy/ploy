"use client";

import { useDashboardContext } from "@/lib/dashboard-context";

import { canManageOrganization } from "@meetploy/shared";

import type { ReactNode } from "react";

export function OrganizationManagerOnly({ children }: { children: ReactNode }) {
	const { selectedOrganization } = useDashboardContext();

	if (!canManageOrganization(selectedOrganization?.userRole)) {
		return (
			<p className="text-muted-foreground text-sm">
				Only organization owners and admins can change these settings.
			</p>
		);
	}

	return children;
}
