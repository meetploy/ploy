"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { Button } from "@/lib/components/button";

import { ProjectSwitcher } from "./project-switcher";

import type { Organization, Project } from "@/lib/types";

interface TopBarProps {
	projects: Project[];
	selectedProject: Project | null;
	onSelectProject: (project: Project | null) => void;
	selectedOrganization: Organization | null;
	onProjectCreated: (project: Project) => void;
}

export function TopBar({
	projects,
	selectedProject,
	onSelectProject,
	selectedOrganization,
	onProjectCreated,
}: TopBarProps) {
	const pathname = usePathname();

	// Check if we're on a project page (has both orgId and projectId in path)
	// Exclude organization-level routes like /dashboard/[orgId]/overview or /dashboard/[orgId]/team
	const isProjectPage =
		pathname.match(/^\/dashboard\/[^\/]+\/[^\/]+/) &&
		!pathname.match(/^\/dashboard\/[^\/]+\/(overview|team)/);

	return (
		<header className="sticky md:top-0 top-13 z-40 flex h-16 flex-shrink-0 items-center gap-2 border-b border-border bg-background px-4 sm:px-6">
			{isProjectPage && selectedOrganization && (
				<Button variant="ghost" size="sm" asChild>
					<Link href={`/dashboard/${selectedOrganization.id}/overview`}>
						<ArrowLeft className="h-4 w-4 mr-2" />
						Back to Overview
					</Link>
				</Button>
			)}
			{isProjectPage && selectedOrganization && (
				<ProjectSwitcher
					projects={projects}
					selectedProject={selectedProject}
					onSelectProject={onSelectProject}
					currentOrganization={selectedOrganization}
					onProjectCreated={onProjectCreated}
				/>
			)}
			<div className="ml-auto" />
		</header>
	);
}
