import { RepositoryProvider } from "@meetploy/db";

import { getPloyGitBackend } from "./backend.js";
import { GitHubSourceProvider } from "./github-provider.js";
import { PloySourceProvider } from "./ploy-provider.js";

import type { Repository, SourceProvider } from "./types.js";

export function getSourceProvider(
	repository: Repository,
	options: { userId?: string } = {},
): SourceProvider {
	if (repository.provider === RepositoryProvider.PLOY) {
		return new PloySourceProvider(repository, getPloyGitBackend());
	}
	return new GitHubSourceProvider(repository, options.userId);
}
