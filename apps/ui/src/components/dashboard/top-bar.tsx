"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { Button } from "@meetploy/storybook";

import { CommandPalette } from "./command-palette/command-palette";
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
	const params = useParams();

	// Check if we're on a project page by checking if projectId param exists
	const isProjectPage = !!params.projectId;

	return (
		<header className="sticky md:top-0 top-13 z-40 flex min-h-16 flex-shrink-0 flex-wrap items-center gap-2 border-b border-border bg-background px-4 py-2 sm:px-6">
			{isProjectPage && selectedOrganization && (
				<Button
					variant="ghost"
					size="sm"
					className="shrink-0"
					render={
						<Link
							prefetch={true}
							href={`/dashboard/${selectedOrganization.id}/overview`}
						/>
					}
				>
					<ArrowLeft className="h-4 w-4 mr-2" />
					<span className="hidden sm:inline">Back to Organization</span>
					<span className="sm:hidden">Back</span>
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
			<div className="order-last flex w-full items-center sm:order-none sm:ml-auto sm:w-auto sm:flex-1 sm:justify-center">
				<CommandPalette className="sm:max-w-md lg:max-w-lg" />
			</div>
		</header>
	);
}
