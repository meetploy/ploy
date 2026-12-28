import { fetchServerData } from "@/lib/server-api";

import { SandboxesNotConfigured } from "./_components/sandboxes-not-configured";
import {
	SandboxesPageClient,
	type Sandbox,
} from "./_components/sandboxes-page-client";

export default async function SandboxesPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	// Include history so a project whose sandboxes were all destroyed still
	// shows the page (with its history toggle) instead of the setup guide.
	const data = await fetchServerData<{ sandboxes: Sandbox[] }>(
		"GET",
		"/projects/{id}/sandboxes",
		{
			params: { path: { id: projectId }, query: { includeDestroyed: "true" } },
		},
	);

	if (!data?.sandboxes || data.sandboxes.length === 0) {
		return <SandboxesNotConfigured />;
	}

	return (
		<SandboxesPageClient
			projectId={projectId}
			initialSandboxes={data.sandboxes}
		/>
	);
}
