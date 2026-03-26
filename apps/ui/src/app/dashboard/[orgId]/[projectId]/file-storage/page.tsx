import { fetchServerData } from "@/lib/server-api";

import { FileStorageNotConfigured } from "./_components/file-storage-not-configured";
import { FileStoragePageClient } from "./_components/file-storage-page-client";

interface FileStorageBinding {
	id: string;
	bindingName: string;
	fileStorageId: string;
	fileStorageName: string;
}

export default async function FileStoragePage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;

	const bindingsData = await fetchServerData<{
		bindings: FileStorageBinding[];
	}>("GET", "/projects/{id}/file-storage-bindings", {
		params: {
			path: {
				id: projectId,
			},
		},
	});

	if (!bindingsData?.bindings || bindingsData.bindings.length === 0) {
		return <FileStorageNotConfigured />;
	}

	return (
		<FileStoragePageClient
			projectId={projectId}
			bindings={bindingsData.bindings}
		/>
	);
}
