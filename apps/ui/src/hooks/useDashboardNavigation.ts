"use client";

import { useParams } from "next/navigation";

import { useDashboardState } from "@/lib/dashboard-state";
import { buildDashboardUrl } from "@/lib/navigation-utils";

export function useDashboardNavigation() {
	const params = useParams();

	// Extract org and project IDs from URL params
	const orgId = typeof params.orgId === "string" ? params.orgId : null;
	const projectId =
		typeof params.projectId === "string" ? params.projectId : null;

	// Get the dashboard state with the route parameters
	const { selectedOrganization, selectedProject } = useDashboardState({
		selectedOrgId: orgId || undefined,
		selectedProjectId: projectId || undefined,
	});

	// Use the selected organization and project from state, fallback to path params
	const currentOrgId = selectedOrganization?.id || orgId;
	const currentProjectId = selectedProject?.id || projectId;

	// Helper function to build dashboard URLs
	const buildUrl = (subPath?: string) => {
		return buildDashboardUrl(currentOrgId, currentProjectId, subPath);
	};

	return {
		orgId: currentOrgId,
		projectId: currentProjectId,
		buildUrl,
		selectedOrganization,
		selectedProject,
	};
}
