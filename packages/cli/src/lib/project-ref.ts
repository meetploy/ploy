import { readPloyConfig } from "@meetploy/tools/cli";

import { ApiClientError, getApiClient } from "./api-client.js";

import type { paths } from "./api/v1.js";

type ProjectResponse =
	paths["/projects/{id}"]["get"]["responses"]["200"]["content"]["application/json"];
type RepositoryResponse =
	paths["/repositories/{repositoryId}"]["get"]["responses"]["200"]["content"]["application/json"];

export interface PloyGitTarget {
	projectId: string;
	repositoryId: string;
	repositoryName: string;
	defaultBranch: string;
	hasPrivatePreviews: boolean;
}

/** `--project`, then `PLOY_PROJECT_ID`, then `project:` in ploy.yaml. */
export async function resolveProjectId(
	flag: string | undefined,
	cwd: string = process.cwd(),
): Promise<string> {
	if (flag) {
		return flag;
	}
	if (process.env.PLOY_PROJECT_ID) {
		return process.env.PLOY_PROJECT_ID;
	}
	const config = await readPloyConfig(cwd).catch(() => null);
	if (config?.project) {
		return config.project;
	}
	throw new ApiClientError(
		"No project specified. Pass --project <id>, set PLOY_PROJECT_ID, or add 'project: <id>' to ploy.yaml.",
		400,
	);
}

/** Loads the project's repository and refuses anything but Ploy Git. */
export async function resolvePloyGitTarget(
	projectId: string,
): Promise<PloyGitTarget> {
	const client = await getApiClient();
	const project = (await client.GET("/projects/{id}", {
		params: { path: { id: projectId } },
	})) as {
		data?: ProjectResponse;
		response: Response;
	};
	if (!project.data) {
		throw new ApiClientError(
			"Project not found or you do not have access",
			project.response.status,
		);
	}
	const repositoryId = project.data.project.repositoryId;
	if (!repositoryId) {
		throw new ApiClientError("This project has no repository", 400);
	}
	const repository = (await client.GET("/repositories/{repositoryId}", {
		params: { path: { repositoryId } },
	})) as {
		data?: RepositoryResponse;
		response: Response;
	};
	if (!repository.data) {
		throw new ApiClientError(
			"Could not load the project's repository",
			repository.response.status,
		);
	}
	if (repository.data.repository.provider !== "ploy") {
		throw new ApiClientError(
			"This project deploys from GitHub. Push to its GitHub repository instead, or move it to Ploy Git in the project's Source settings.",
			400,
		);
	}
	return {
		projectId,
		repositoryId,
		repositoryName: repository.data.repository.name,
		defaultBranch: repository.data.repository.defaultBranch,
		hasPrivatePreviews: ["previews", "all"].includes(
			project.data.project.deploymentProtection,
		),
	};
}

export async function mintRemoteUrl(
	repositoryId: string,
	options: { ttlSeconds: number; readOnly?: boolean },
): Promise<{ remoteUrl: string; expiresAt: string }> {
	const client = await getApiClient();
	const { data, error, response } = await client.POST(
		"/repositories/{repositoryId}/remote-url",
		{
			params: { path: { repositoryId } },
			body: {
				permissions: options.readOnly ? ["read"] : ["read", "write"],
				ttlSeconds: options.ttlSeconds,
			},
		},
	);
	if (error || !data) {
		const message =
			error && typeof error === "object" && "message" in error
				? String(error.message)
				: "Failed to create a push URL";
		throw new ApiClientError(message, response.status);
	}
	return { remoteUrl: data.remoteUrl, expiresAt: data.expiresAt };
}
