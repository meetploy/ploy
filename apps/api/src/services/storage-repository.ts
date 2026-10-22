import { HTTPException } from "hono/http-exception";

import {
	db,
	RepositoryProvider,
	StorageSyncStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isValidRepoSlug } from "@meetploy/shared";
import {
	buildStorageRepoId,
	getPloyGitBackend,
	isRepoAlreadyExistsError,
} from "@meetploy/source";

import type { StorageUpstream } from "@meetploy/db";

export interface CreatePloyRepositoryOptions {
	organizationId: string;
	userId: string;
	name: string;
	defaultBranch?: string;
	/** GitHub repository the new repository mirrors (GitHub sync). */
	upstream?: StorageUpstream;
	/** False while an import is still filling the repository. */
	syncEnabled?: boolean;
}

const BRANCH_PATTERN =
	/^(?!\/)(?!.*\/\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}(?<!\/)$/;

export function isValidBranchName(branch: string): boolean {
	return BRANCH_PATTERN.test(branch) && !branch.endsWith(".lock");
}

/**
 * Creates a Ploy Git repository in the hosted backend and its repository row.
 * The hosted repository is removed again when the row cannot be written.
 */
export async function createPloyRepository(
	options: CreatePloyRepositoryOptions,
) {
	const { organizationId, userId, name, upstream } = options;
	const defaultBranch =
		options.defaultBranch ?? upstream?.defaultBranch ?? "main";

	if (!isValidRepoSlug(name)) {
		throw new HTTPException(400, {
			message:
				"Repository names may only contain lowercase letters, numbers, '.', '_' and '-', and must start and end with a letter or number",
		});
	}
	if (!isValidBranchName(defaultBranch)) {
		throw new HTTPException(400, { message: "Invalid default branch name" });
	}

	const storageRepoId = buildStorageRepoId(organizationId, name);
	const existing = await db.query.repository.findFirst({
		where: { storageRepoId: { eq: storageRepoId } },
	});
	if (existing) {
		throw new HTTPException(409, {
			message: `A repository named "${name}" already exists in this organization`,
		});
	}

	const backend = getPloyGitBackend();
	try {
		await backend.createRepo(storageRepoId, { defaultBranch, upstream });
	} catch (error) {
		if (isRepoAlreadyExistsError(error)) {
			throw new HTTPException(409, {
				message: `A repository named "${name}" already exists in this organization`,
			});
		}
		throw error;
	}

	const cloneUrl = backend.cloneUrl(storageRepoId);
	try {
		const [repository] = await db
			.insert(tables.repository)
			.values({
				provider: RepositoryProvider.PLOY,
				name,
				fullName: storageRepoId,
				private: true,
				defaultBranch,
				url: cloneUrl,
				cloneUrl,
				userId,
				organizationId,
				storageRepoId,
				storageUpstream: upstream ?? null,
				storageSyncStatus: upstream ? StorageSyncStatus.PENDING : null,
				syncEnabled: options.syncEnabled ?? true,
			})
			.returning();
		logger.info("Created Ploy Git repository", {
			repositoryId: repository.id,
			organizationId,
			mirrorsGitHub: !!upstream,
		});
		return repository;
	} catch (error) {
		await backend.deleteRepo(storageRepoId).catch((cleanupError: unknown) => {
			logger.error("Failed to remove orphaned Ploy Git repository", {
				storageRepoId,
				error:
					cleanupError instanceof Error
						? cleanupError.message
						: String(cleanupError),
			});
		});
		throw error;
	}
}
