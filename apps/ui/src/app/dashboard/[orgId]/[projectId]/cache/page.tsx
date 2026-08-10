import { fetchServerData } from "@/lib/server-api";

import { CacheNotConfigured } from "./_components/cache-not-configured";
import { CachePageClient } from "./_components/cache-page-client";

interface CacheBinding {
	id: string;
	bindingName: string;
	cacheId: string;
	cacheName: string;
}

export default async function CachePage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const bindingsData = await fetchServerData<{ bindings: CacheBinding[] }>(
		"GET",
		"/projects/{id}/cache-bindings",
		{
			params: {
				path: {
					id: projectId,
				},
			},
		},
	);

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <CacheNotConfigured />;
	}

	return (
		<CachePageClient projectId={projectId} bindings={bindingsData.bindings} />
	);
}
