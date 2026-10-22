import { ApiError } from "@pierre/storage";

import { getCodeStorage, isCodeStorageConfigured } from "./code-storage.js";
import { createLocalGitBackend } from "./local-git.js";

import type { GitPermission } from "./types.js";
import type { StorageUpstream } from "@meetploy/db";

export type { GitPermission } from "./types.js";

export interface PloyGitCommit {
	sha: string;
	message: string;
}

export interface PloyGitBranch {
	name: string;
	headSha: string;
}

/** Storage operations behind Ploy Git repositories. */
export interface PloyGitBackend {
	readonly kind: "code-storage" | "local";
	createRepo: (
		id: string,
		options: { defaultBranch: string; upstream?: StorageUpstream },
	) => Promise<void>;
	deleteRepo: (id: string) => Promise<void>;
	/** Remote URL without credentials, stored on the repository row. */
	cloneUrl: (id: string) => string;
	/** Remote URL embedding a short-lived credential. */
	getRemoteUrl: (
		id: string,
		options: { permissions: GitPermission[]; ttlSeconds: number },
	) => Promise<string>;
	/** Remote URL for bulk history import (does not trigger deployments). */
	getImportRemoteUrl: (id: string, ttlSeconds: number) => Promise<string>;
	listCommits: (
		id: string,
		options: { branch?: string; limit: number },
	) => Promise<PloyGitCommit[]>;
	getCommit: (id: string, sha: string) => Promise<PloyGitCommit | null>;
	listBranches: (id: string) => Promise<PloyGitBranch[]>;
	listFiles: (id: string, ref: string) => Promise<string[]>;
	readFile: (id: string, path: string, ref: string) => Promise<string | null>;
}

function isNotFound(error: unknown): boolean {
	return (
		error instanceof ApiError && (error.status === 404 || error.status === 409)
	);
}

export function isRepoAlreadyExistsError(error: unknown): boolean {
	return (
		(error instanceof ApiError && error.status === 409) ||
		(error instanceof Error && /already exists/i.test(error.message))
	);
}

function toStoragePermissions(
	permissions: GitPermission[],
): ("git:read" | "git:write")[] {
	return permissions.map((permission) =>
		permission === "write" ? "git:write" : "git:read",
	);
}

function createCodeStorageBackend(): PloyGitBackend {
	const store = getCodeStorage();
	const repo = (id: string) => store.repo({ id });
	const storageHost = (() => {
		const configured = store.getConfig().storageBaseUrl;
		return configured ?? `${String(process.env.PIERRE_ORG)}.code.storage`;
	})();

	return {
		kind: "code-storage",
		async createRepo(id, { defaultBranch, upstream }) {
			await store.createRepo({
				id,
				defaultBranch,
				...(upstream
					? {
							baseRepo: {
								owner: upstream.owner,
								name: upstream.name,
								...(upstream.defaultBranch
									? { defaultBranch: upstream.defaultBranch }
									: {}),
							},
						}
					: {}),
			});
		},
		async deleteRepo(id) {
			try {
				await store.deleteRepo({ id });
			} catch (error) {
				if (!isNotFound(error)) {
					throw error;
				}
			}
		},
		cloneUrl(id) {
			return `https://${storageHost}/${id}.git`;
		},
		async getRemoteUrl(id, { permissions, ttlSeconds }) {
			return await repo(id).getRemoteURL({
				permissions: toStoragePermissions(permissions),
				ttl: ttlSeconds,
			});
		},
		async getImportRemoteUrl(id, ttlSeconds) {
			return await repo(id).getImportRemoteURL({
				permissions: ["git:read", "git:write"],
				ttl: ttlSeconds,
			});
		},
		async listCommits(id, { branch, limit }) {
			try {
				const result = await repo(id).listCommits({
					...(branch ? { branch } : {}),
					limit,
				});
				return result.commits.map((commit) => ({
					sha: commit.sha,
					message: commit.message,
				}));
			} catch (error) {
				if (isNotFound(error)) {
					return [];
				}
				throw error;
			}
		},
		async getCommit(id, sha) {
			try {
				const { commit } = await repo(id).getCommit({ sha });
				return { sha: commit.sha, message: commit.message };
			} catch (error) {
				if (
					isNotFound(error) ||
					(error instanceof ApiError && error.status === 400)
				) {
					return null;
				}
				throw error;
			}
		},
		async listBranches(id) {
			const branches: PloyGitBranch[] = [];
			let cursor: string | undefined;
			do {
				// eslint-disable-next-line no-await-in-loop
				const page = await repo(id).listBranches({ cursor, limit: 100 });
				for (const branch of page.branches) {
					branches.push({ name: branch.name, headSha: branch.headSha });
				}
				cursor = page.hasMore ? page.nextCursor : undefined;
			} while (cursor);
			return branches;
		},
		async listFiles(id, ref) {
			const files: string[] = [];
			let cursor: string | undefined;
			do {
				// eslint-disable-next-line no-await-in-loop
				const page = await repo(id).listFiles({
					ref,
					recursive: true,
					cursor,
					limit: 1000,
				});
				for (const entry of page.entries) {
					if (entry.type === "blob") {
						files.push(entry.path);
					}
				}
				if (page.entries.length === 0) {
					files.push(...page.paths);
				}
				cursor = page.hasMore ? page.nextCursor : undefined;
			} while (cursor);
			return files;
		},
		async readFile(id, path, ref) {
			try {
				const response = await repo(id).getFileStream({ path, ref });
				if (!response.ok) {
					return null;
				}
				return await response.text();
			} catch (error) {
				if (isNotFound(error)) {
					return null;
				}
				throw error;
			}
		},
	};
}

export function getPloyGitBackend(): PloyGitBackend {
	return isCodeStorageConfigured()
		? createCodeStorageBackend()
		: createLocalGitBackend();
}
