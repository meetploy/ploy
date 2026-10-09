import { getGitHubAppInstallationToken, getGitHubToken } from "@meetploy/db";
import { logger } from "@meetploy/logger";
/**
 * Token used to clone a repository for a build. Prefers a short-lived GitHub App
 * installation token narrowed to this one repository with read-only contents, so
 * code running in the build can't push or reach other repositories. Falls back
 * to the owner's OAuth token when the App can't mint one (e.g. not configured).
 */
export async function resolveCloneToken(repository: {
	id: string;
	userId: string;
}): Promise<string | null> {
	try {
		const appToken = await getGitHubAppInstallationToken(repository.id, {
			readOnly: true,
		});
		if (appToken) {
			return appToken;
		}
	} catch (error) {
		logger.warn("Could not mint a scoped clone token, using OAuth token", {
			repositoryId: repository.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return await getGitHubToken(repository.userId);
}
