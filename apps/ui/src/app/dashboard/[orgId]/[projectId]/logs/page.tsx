"use client";

import { useParams } from "next/navigation";

import { ProjectLogs } from "@/components/project-logs";

export default function LogsPage() {
	const params = useParams();
	const projectId = params.projectId as string;

	return (
		<div className="space-y-6">
			<h1 className="text-2xl font-bold">Logs</h1>
			<ProjectLogs projectId={projectId} />
		</div>
	);
}
