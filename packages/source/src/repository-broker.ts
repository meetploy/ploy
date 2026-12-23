import { getGitHubAppInstallationCredential } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { GitHubAppCredentials } from "@meetploy/db";

export async function issueSelectedRepositoryCredential(
	installationId: number,
	repositoryId: number,
	operation: "read" | "push" | "pr" | "refs",
	mintDeadline?: number,
	app?: GitHubAppCredentials,
) {
	// "refs" lists branch heads and open pull requests: read-only. GitHub needs
	// contents:read for the branch list; nothing here writes.
	const permissions: Record<string, "read" | "write"> =
		operation === "pr"
			? { contents: "read", metadata: "read", pull_requests: "write" }
			: operation === "refs"
				? { contents: "read", metadata: "read", pull_requests: "read" }
				: {
						contents: operation === "push" ? "write" : "read",
						metadata: "read",
					};
	const deadline: [] | [number] =
		mintDeadline === undefined ? [] : [mintDeadline];
	const scope = { repositoryIds: [repositoryId] as [number], permissions };
	let credential: Awaited<
		ReturnType<typeof getGitHubAppInstallationCredential>
	>;
	try {
		credential = app
			? await getGitHubAppInstallationCredential(
					installationId,
					scope,
					mintDeadline,
					app,
				)
			: await getGitHubAppInstallationCredential(
					installationId,
					scope,
					...deadline,
				);
	} catch (error) {
		if (
			error instanceof Error &&
			error.name === "GitHubInstallationCredentialNotIssued"
		) {
			throw new RepositoryCredentialNotIssued(
				"Selected-repository signing admission unavailable; no credential issued",
				"status" in error && typeof error.status === "number"
					? error.status
					: undefined,
			);
		}
		throw error;
	}
	if (!credential) {
		throw new RepositoryCredentialNotIssued(
			"Selected-repository GitHub App access is unavailable",
		);
	}
	const expiresAt = Date.parse(credential.expiresAt);
	const scoped =
		!app || isExactScope(credential.scope, repositoryId, permissions);
	if (
		!scoped ||
		!Number.isFinite(expiresAt) ||
		expiresAt <= Date.now() ||
		expiresAt > Date.now() + 3_900_000
	) {
		// The token was minted: give it back before refusing it, never just drop it.
		const revoked = await revokeSelectedRepositoryCredential(
			credential.token,
		).catch(() => false);
		if (!revoked) {
			logger.error(
				scoped
					? "Could not revoke a GitHub credential refused for its expiry"
					: "Could not revoke a GitHub credential refused for its scope",
				{ installationId, repositoryId, operation },
			);
		}
		if (!scoped && revoked) {
			throw new RepositoryCredentialNotIssued(
				"GitHub credential was broader than requested and is revoked",
			);
		}
		throw new Error("Invalid GitHub credential expiry or scope");
	}
	return { token: credential.token, credentialExpiresAt: expiresAt };
}
/** Refuses a token GitHub reports as covering more than the one repository or permission set. */
function isExactScope(
	scope: object | undefined,
	repositoryId: number,
	requested: Record<string, "read" | "write">,
): boolean {
	const { permissions, repositories, repository_selection } = (scope ?? {}) as {
		permissions?: Record<string, unknown>;
		repositories?: { id?: unknown }[];
		repository_selection?: unknown;
	};
	return (
		!!permissions &&
		Object.entries(permissions).every(
			([name, level]) =>
				requested[name] === level ||
				(requested[name] === "write" && level === "read"),
		) &&
		(repositories === undefined
			? repository_selection === "selected"
			: Array.isArray(repositories) &&
				repositories.length === 1 &&
				repositories[0].id === repositoryId)
	);
}
export async function revokeSelectedRepositoryCredential(
	token: string,
): Promise<boolean> {
	const response = await fetch("https://api.github.com/installation/token", {
		method: "DELETE",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
		},
		signal: AbortSignal.timeout(10000),
		redirect: "error",
	});
	return response.status === 204 || response.status === 401;
}
export class RepositoryCredentialNotIssued extends Error {
	public override name = "RepositoryCredentialNotIssued";
	public constructor(
		message: string,
		public readonly status?: number,
	) {
		super(message);
	}
}
