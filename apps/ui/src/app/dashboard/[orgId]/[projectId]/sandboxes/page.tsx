import { fetchServerData } from "@/lib/server-api";

import { SandboxesNotConfigured } from "./_components/sandboxes-not-configured";
import { SandboxesPageClient } from "./_components/sandboxes-page-client";

interface Sandbox {
	id: string;
	externalId: string;
	status: string;
	image: string;
	createdAt: string;
	lastActiveAt: string;
	active: boolean;
}

export default async function SandboxesPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const data = await fetchServerData<{ sandboxes: Sandbox[] }>(
		"GET",
		"/projects/{id}/sandboxes",
		{ params: { path: { id: projectId } } },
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
