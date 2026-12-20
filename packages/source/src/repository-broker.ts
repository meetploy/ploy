import { getGitHubAppInstallationCredential } from "@meetploy/db";
import { logger } from "@meetploy/logger";

export async function issueSelectedRepositoryCredential(
	installationId: number,
	repositoryId: number,
	operation: "read" | "push" | "pr" | "refs",
	mintDeadline?: number,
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
	let credential: Awaited<
		ReturnType<typeof getGitHubAppInstallationCredential>
	>;
	try {
		credential = await getGitHubAppInstallationCredential(
			installationId,
			{ repositoryIds: [repositoryId], permissions },
			...deadline,
		);
	} catch (error) {
		if (
			error instanceof Error &&
			error.name === "GitHubInstallationCredentialNotIssued"
		) {
			throw new RepositoryCredentialNotIssued(
				"Selected-repository signing admission unavailable; no credential issued",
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
	if (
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
				"Could not revoke a GitHub credential refused for its expiry",
				{ installationId, repositoryId, operation },
			);
		}
		throw new Error("Invalid GitHub credential expiry");
	}
	return { token: credential.token, credentialExpiresAt: expiresAt };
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
}
