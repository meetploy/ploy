import { RequestLogSettings } from "@/components/settings/request-log-settings";

export default async function RequestLogsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	return (
		<div className="flex-1 space-y-4 pt-6">
			<h2 className="text-3xl font-bold tracking-tight">Request Logs</h2>
			<RequestLogSettings projectId={projectId} />
		</div>
	);
}
