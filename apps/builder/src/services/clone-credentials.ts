import { getSourceProvider, SourceAuthError } from "@meetploy/source";

import type { GitAuth } from "./git-operations.js";
import type { tables } from "@meetploy/db";

type Repository = typeof tables.repository.$inferSelect;

const CLONE_TOKEN_TTL_SECONDS = 60 * 60;

export interface ResolvedCloneCredentials {
	cloneUrl: string;
	auth: GitAuth;
}

/**
 * Read-only credentials to clone a repository for a build. GitHub prefers a
 * repository-scoped App installation token and falls back to the owner's OAuth
 * token; Ploy Git mints a short-lived read-only token. Returns null when no
 * credential is available.
 */
export async function resolveCloneCredentials(
	repository: Repository,
): Promise<ResolvedCloneCredentials | null> {
	try {
		const credentials = await getSourceProvider(repository).getCloneCredentials(
			{ ttlSeconds: CLONE_TOKEN_TTL_SECONDS },
		);
		return {
			cloneUrl: credentials.cloneUrl,
			auth: { username: credentials.username, token: credentials.token },
		};
	} catch (error) {
		if (error instanceof SourceAuthError) {
			return null;
		}
		throw error;
	}
}
