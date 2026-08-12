import { fetchServerData } from "@/lib/server-api";

import { EnvironmentVariablesSettings } from "./environment-variables";

interface EnvironmentVariable {
	id: string;
	createdAt: string;
	updatedAt: string;
	projectId: string;
	key: string;
	value?: string;
	kind: "secret" | "plaintext";
	environment: "production" | "preview";
}

interface EnvironmentVariablesData {
	variables: EnvironmentVariable[];
}

export const EnvironmentVariablesSettingsRsc = async ({
	projectId,
}: {
	projectId: string;
}) => {
	const variablesData = await fetchServerData<EnvironmentVariablesData>(
		"GET",
		"/environment-variables/{projectId}",
		{
			params: {
				path: {
					projectId,
				},
			},
		},
	);

	const variables = variablesData?.variables || [];

	return (
		<EnvironmentVariablesSettings
			projectId={projectId}
			initialVariables={variables}
		/>
	);
};
