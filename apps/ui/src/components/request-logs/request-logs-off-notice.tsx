"use client";

import { Info } from "lucide-react";
import Link from "next/link";

import { useDashboardNavigation } from "@/hooks/useDashboardNavigation";
import { useDashboardContext } from "@/lib/dashboard-context";

import { Alert, AlertDescription } from "@meetploy/storybook";

import type { ReactNode } from "react";

/** What a value says that is not stored while request logs are off. */
export const OFF_FOR_PROJECT = "Off for this project";

/** Why numbers or times are missing. Nothing for a project with full logs. */
export function RequestLogsOffNotice({ children }: { children: ReactNode }) {
	const { selectedProject } = useDashboardContext();
	const { buildUrl } = useDashboardNavigation();
	if (selectedProject?.requestLogs !== "off") {
		return null;
	}
	return (
		<Alert role="note">
			<Info className="h-4 w-4" />
			<AlertDescription>
				<p>
					Request logs are off for this project. {children}{" "}
					<Link href={buildUrl("settings/request-logs")} className="underline">
						View setting
					</Link>
				</p>
			</AlertDescription>
		</Alert>
	);
}

const MAX_NAMES = 5;

/** Which projects an organization's numbers leave out. */
export function ProjectsWithLogsOffNotice({
	projects,
	children,
}: {
	projects: { id: string; name: string }[];
	children: ReactNode;
}) {
	if (projects.length === 0) {
		return null;
	}
	const more = projects.length - MAX_NAMES;
	return (
		<Alert role="note">
			<Info className="h-4 w-4" />
			<AlertDescription>
				<p>
					Request logs are off for{" "}
					{projects
						.slice(0, MAX_NAMES)
						.map((project) => project.name)
						.join(", ")}
					{more > 0 && ` and ${more.toLocaleString()} more`}. {children}
				</p>
			</AlertDescription>
		</Alert>
	);
}
