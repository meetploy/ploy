import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { execStream } from "@/utils/exec-stream.js";

import {
	and,
	db,
	eq,
	getGitHubToken,
	lt,
	SourceMigrationKind,
	SourceMigrationStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { redactUrlCredentials } from "@meetploy/shared";
import {
	getPloyGitBackend,
	getSourceProvider,
	splitAuthenticatedUrl,
} from "@meetploy/source";

import { gitAuthEnv, type GitAuth } from "./git-operations.js";
import { acquireLock, releaseLock } from "./lock-manager.js";

type SourceMigration = typeof tables.sourceMigration.$inferSelect;
type Repository = typeof tables.repository.$inferSelect;

const MIGRATION_TTL_SECONDS = 60 * 60;
export const SOURCE_MIGRATION_TIMEOUT_MINUTES = 60;
const PUSH_REFSPECS = ["refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"];

const inFlight = new Set<string>();

interface GitEndpoint {
	cloneUrl: string;
	auth: GitAuth;
}

async function git(
	args: string[],
	endpoint: GitEndpoint | null,
	cwd?: string,
): Promise<string> {
	const result = await execStream(["git", ...args], {
		cwd,
		env: {
			GIT_TERMINAL_PROMPT: "0",
			...(endpoint ? gitAuthEnv(endpoint.cloneUrl, endpoint.auth) : {}),
		},
	});
	if (result.exitCode !== 0) {
		throw new Error(
			`git ${args[0]} failed: ${redactUrlCredentials(result.stderr.trim())}`,
		);
	}
	return result.stdout;
}

function endpointFromUrl(authenticatedUrl: string): GitEndpoint {
	const { cloneUrl, username, token } = splitAuthenticatedUrl(authenticatedUrl);
	return { cloneUrl, auth: { username, token } };
}

async function sourceEndpoint(repository: Repository): Promise<GitEndpoint> {
	const credentials = await getSourceProvider(repository).getCloneCredentials({
		ttlSeconds: MIGRATION_TTL_SECONDS,
	});
	return {
		cloneUrl: credentials.cloneUrl,
		auth: { username: credentials.username, token: credentials.token },
	};
}

async function targetEndpoint(
	migration: SourceMigration,
	target: Repository,
): Promise<GitEndpoint> {
	if (migration.kind === SourceMigrationKind.GITHUB_TO_PLOY) {
		if (!target.storageRepoId) {
			throw new Error("Target repository has no Ploy Git repository");
		}
		return endpointFromUrl(
			await getPloyGitBackend().getImportRemoteUrl(
				target.storageRepoId,
				MIGRATION_TTL_SECONDS,
			),
		);
	}
	const token = migration.requestedByUserId
		? await getGitHubToken(migration.requestedByUserId)
		: null;
	if (!token) {
		throw new Error(
			"GitHub authentication failed. Reconnect your GitHub account and try again.",
		);
	}
	return { cloneUrl: target.cloneUrl, auth: token };
}

async function loadRepositories(migration: SourceMigration) {
	const [from, to] = await Promise.all([
		migration.fromRepositoryId
			? db.query.repository.findFirst({
					where: { id: { eq: migration.fromRepositoryId } },
				})
			: undefined,
		migration.toRepositoryId
			? db.query.repository.findFirst({
					where: { id: { eq: migration.toRepositoryId } },
				})
			: undefined,
	]);
	if (!from || !to) {
		throw new Error("Source or target repository no longer exists");
	}
	return { from, to };
}

/** Copies every branch and tag from the old repository into the new one. */
export async function copyRepositoryHistory(
	migration: SourceMigration,
	workDir: string,
): Promise<{ from: Repository; to: Repository }> {
	const { from, to } = await loadRepositories(migration);
	const source = await sourceEndpoint(from);
	const target = await targetEndpoint(migration, to);
	const mirrorDir = join(workDir, `ploy-migration-${migration.id}.git`);

	await rm(mirrorDir, { recursive: true, force: true });
	try {
		await git(["clone", "--mirror", source.cloneUrl, mirrorDir], source);
		await git(["push", target.cloneUrl, ...PUSH_REFSPECS], target, mirrorDir);

		const expected = (
			await git(
				[
					"rev-parse",
					"--verify",
					"--quiet",
					`refs/heads/${from.defaultBranch}`,
				],
				null,
				mirrorDir,
			).catch(() => "")
		).trim();
		if (expected) {
			const remote = await git(
				["ls-remote", target.cloneUrl, `refs/heads/${from.defaultBranch}`],
				target,
				mirrorDir,
			);
			if (!remote.startsWith(expected)) {
				throw new Error(
					`The ${from.defaultBranch} branch did not arrive in the new repository`,
				);
			}
		}
	} finally {
		await rm(mirrorDir, { recursive: true, force: true });
	}
	return { from, to };
}

async function markFailure(migration: SourceMigration, error: unknown) {
	const message = redactUrlCredentials(
		error instanceof Error ? error.message : String(error),
	);
	await db
		.update(tables.sourceMigration)
		.set({
			status: SourceMigrationStatus.FAILURE,
			errorMessage: message,
			completedAt: new Date(),
		})
		.where(eq(tables.sourceMigration.id, migration.id));

	// A failed import leaves an empty Ploy Git repository behind; remove it so
	// the move can be retried under the same name.
	if (
		migration.kind === SourceMigrationKind.GITHUB_TO_PLOY &&
		migration.toRepositoryId
	) {
		const target = await db.query.repository.findFirst({
			where: { id: { eq: migration.toRepositoryId } },
			with: { projects: true },
		});
		if (target && target.projects.length === 0) {
			if (target.storageRepoId) {
				await getPloyGitBackend()
					.deleteRepo(target.storageRepoId)
					.catch(() => undefined);
			}
			await db
				.update(tables.sourceMigration)
				.set({ toRepositoryId: null })
				.where(eq(tables.sourceMigration.id, migration.id));
			await db
				.delete(tables.repository)
				.where(eq(tables.repository.id, target.id));
		}
	}
	logger.warn("Source move failed", {
		migrationId: migration.id,
		projectId: migration.projectId,
		error: message,
	});
}

export async function runSourceMigration(
	migration: SourceMigration,
	workDir: string,
): Promise<void> {
	try {
		const { to } = await copyRepositoryHistory(migration, workDir);
		await db.transaction(async (tx) => {
			await tx
				.update(tables.repository)
				.set({ syncEnabled: true })
				.where(eq(tables.repository.id, to.id));
			await tx
				.update(tables.project)
				.set({ repositoryId: to.id })
				.where(eq(tables.project.id, migration.projectId));
			await tx
				.update(tables.sourceMigration)
				.set({
					status: SourceMigrationStatus.SUCCESS,
					completedAt: new Date(),
				})
				.where(eq(tables.sourceMigration.id, migration.id));
		});
		logger.info("Source move completed", {
			migrationId: migration.id,
			projectId: migration.projectId,
			kind: migration.kind,
		});
	} catch (error) {
		await markFailure(migration, error);
	}
}

async function claim(
	migration: SourceMigration,
): Promise<SourceMigration | null> {
	const [claimed] = await db
		.update(tables.sourceMigration)
		.set({ status: SourceMigrationStatus.RUNNING, startedAt: new Date() })
		.where(
			and(
				eq(tables.sourceMigration.id, migration.id),
				eq(tables.sourceMigration.status, SourceMigrationStatus.PENDING),
			),
		)
		.returning();
	return claimed ?? null;
}

/** Picks up queued source moves and runs each in the background. */
export async function processPendingSourceMigrations(): Promise<void> {
	const pending = await db.query.sourceMigration.findMany({
		where: { status: { eq: SourceMigrationStatus.PENDING } },
		orderBy: (migration, { asc }) => [asc(migration.createdAt)],
		limit: 5,
	});
	const workDir = process.env.BUILD_DIR ?? "/tmp/build";

	for (const migration of pending) {
		if (inFlight.has(migration.id)) {
			continue;
		}
		const lockKey = `source-migration:${migration.id}`;
		const owner = await acquireLock(lockKey);
		if (!owner) {
			continue;
		}
		const claimed = await claim(migration);
		if (!claimed) {
			await releaseLock(lockKey, owner);
			continue;
		}
		inFlight.add(migration.id);
		void (async () => {
			try {
				await mkdir(workDir, { recursive: true });
				await runSourceMigration(claimed, workDir);
			} finally {
				inFlight.delete(migration.id);
				await releaseLock(lockKey, owner);
			}
		})().catch((error: unknown) => {
			logger.error(
				"Source move crashed",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}
}

/** Fails moves that have been running for longer than an hour. */
export async function checkSourceMigrationTimeouts(): Promise<void> {
	const cutoff = new Date(
		Date.now() - SOURCE_MIGRATION_TIMEOUT_MINUTES * 60 * 1000,
	);
	const timedOut = await db
		.update(tables.sourceMigration)
		.set({
			status: SourceMigrationStatus.FAILURE,
			errorMessage: "The move timed out",
			completedAt: new Date(),
		})
		.where(
			and(
				eq(tables.sourceMigration.status, SourceMigrationStatus.RUNNING),
				lt(tables.sourceMigration.startedAt, cutoff),
			),
		)
		.returning({ id: tables.sourceMigration.id });
	if (timedOut.length > 0) {
		logger.warn("Timed out source moves", { count: timedOut.length });
	}
}
