"use client";

import { Info } from "lucide-react";
import Link from "next/link";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { Alert, AlertDescription } from "@meetploy/storybook";

import type { ReactNode } from "react";

/** Why newer entries are missing. Nothing for a project with full logs. */
export function RequestLogsOffNotice({ children }: { children: ReactNode }) {
	const { selectedProject, selectedOrganization } = useDashboardContext();
	const off = selectedProject?.requestLogs === "off";
	const setting = useApi().useQuery(
		"get",
		"/projects/{id}/request-log-setting",
		{ params: { path: { id: selectedProject?.id ?? "" } } },
		{ enabled: off },
	);
	if (!off) {
		return null;
	}
	const since = setting.data?.changes[0]?.createdAt;
	return (
		<Alert role="note">
			<Info className="h-4 w-4" />
			<AlertDescription>
				<p>
					Request logs are off for this project
					{since && ` since ${new Date(since).toLocaleString()}`}. {children}{" "}
					<Link
						href={`/dashboard/${selectedOrganization?.id}/${selectedProject.id}/settings/request-logs`}
						className="underline"
					>
						View setting
					</Link>
				</p>
			</AlertDescription>
		</Alert>
	);
}
