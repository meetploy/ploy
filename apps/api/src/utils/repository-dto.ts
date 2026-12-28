import { z } from "zod";

import type { tables } from "@meetploy/db";

type Repository = typeof tables.repository.$inferSelect;

export const repositoryProviderSchema = z.enum(["github", "ploy"]);

export const storageUpstreamSchema = z.object({
	owner: z.string(),
	name: z.string(),
	defaultBranch: z.string().optional(),
});

export const storageSyncStatusSchema = z.enum([
	"pending",
	"syncing",
	"synced",
	"failed",
]);

export const repositorySchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	provider: repositoryProviderSchema,
	githubId: z.number().nullable(),
	name: z.string(),
	fullName: z.string(),
	description: z.string().nullable(),
	private: z.boolean(),
	defaultBranch: z.string(),
	language: z.string().nullable(),
	stargazersCount: z.number(),
	forksCount: z.number(),
	openIssuesCount: z.number(),
	url: z.string(),
	cloneUrl: z.string(),
	sshUrl: z.string().nullable(),
	pushedAt: z.string().nullable(),
	/** Null when the creator of a Ploy Git repository deleted their account. */
	userId: z.string().nullable(),
	organizationId: z.string().nullable(),
	storageRepoId: z.string().nullable(),
	storageUpstream: storageUpstreamSchema.nullable(),
	storageSyncStatus: storageSyncStatusSchema.nullable(),
	storageSyncError: z.string().nullable(),
	storageSyncedAt: z.string().nullable(),
	status: z.enum(["active", "archived", "removed"]),
	syncEnabled: z.boolean(),
	lastSyncAt: z.string().nullable(),
});

export type RepositoryDto = z.infer<typeof repositorySchema>;

export function serializeRepository(repository: Repository): RepositoryDto {
	return {
		id: repository.id,
		createdAt: repository.createdAt.toISOString(),
		updatedAt: repository.updatedAt.toISOString(),
		provider: repository.provider,
		githubId: repository.githubId,
		name: repository.name,
		fullName: repository.fullName,
		description: repository.description,
		private: repository.private,
		defaultBranch: repository.defaultBranch,
		language: repository.language,
		stargazersCount: repository.stargazersCount,
		forksCount: repository.forksCount,
		openIssuesCount: repository.openIssuesCount,
		url: repository.url,
		cloneUrl: repository.cloneUrl,
		sshUrl: repository.sshUrl,
		pushedAt: repository.pushedAt?.toISOString() ?? null,
		userId: repository.userId,
		organizationId: repository.organizationId,
		storageRepoId: repository.storageRepoId,
		storageUpstream: repository.storageUpstream ?? null,
		storageSyncStatus: repository.storageSyncStatus ?? null,
		storageSyncError: repository.storageSyncError,
		storageSyncedAt: repository.storageSyncedAt?.toISOString() ?? null,
		status: repository.status,
		syncEnabled: repository.syncEnabled,
		lastSyncAt: repository.lastSyncAt?.toISOString() ?? null,
	};
}

/** Compact repository reference embedded in deployment responses. */
export const repositoryRefSchema = z.object({
	id: z.string(),
	name: z.string(),
	fullName: z.string(),
	provider: repositoryProviderSchema,
	url: z.string(),
	defaultBranch: z.string(),
});

export function serializeRepositoryRef(repository: Repository) {
	return {
		id: repository.id,
		name: repository.name,
		fullName: repository.fullName,
		provider: repository.provider,
		url: repository.url,
		defaultBranch: repository.defaultBranch,
	};
}
